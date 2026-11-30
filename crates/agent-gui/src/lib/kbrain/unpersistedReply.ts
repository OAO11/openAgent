import type { AssistantMessage, Message } from "@liveagent/app/lib/agentTypes";
import type { ChatHistoryWindowRecord } from "../chat/history/chatHistory";

// App-session recovery only: missing final/partial content from any model call
// and terminal outcomes remain render-only, never history or model context.
// Conversation + original user identity prevents cross-session or newer-user leaks.
const pendingReplies = new Map<string, AssistantMessage>();
const REPLY_LIMIT = 64;
const replyKey = (conversationId: string, userMessageId: string) =>
  JSON.stringify([conversationId, userMessageId]);

export function isAuthoredUserMessage(message: Message): boolean {
  return (
    message.role === "user" &&
    !(message as Message & { liveAgentBackgroundNotice?: boolean }).liveAgentBackgroundNotice
  );
}

export function unpersistedReplyAfter(
  conversationId: string,
  userMessageId: string,
  tail: Message[],
): AssistantMessage | undefined {
  const reply = pendingReplies.get(replyKey(conversationId, userMessageId));
  return reply ? missingReply(tail, reply) : undefined;
}

function missingReply(tail: Message[], reply: AssistantMessage): AssistantMessage | undefined {
  const assistants = tail.filter(
    (message): message is AssistantMessage => message.role === "assistant",
  );
  const persisted = assistants.flatMap((message) => message.content);
  const storedCalls = new Set(
    persisted.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])),
  );
  // A stored call commits its preceding model message, even when that snapshot
  // corrected the streamed commentary. Compare only the uncommitted suffix;
  // a wording change before a tool must not erase the conclusion after it.
  let liveStart = 0;
  let storedStart = 0;
  for (let index = 0; index < reply.content.length; index += 1) {
    const part = reply.content[index];
    if (part.type !== "toolCall") continue;
    const storedIndex = persisted.findIndex(
      (block) => block.type === "toolCall" && block.id === part.id,
    );
    if (storedIndex >= storedStart) {
      liveStart = index + 1;
      storedStart = storedIndex + 1;
    }
  }
  const persistedSuffix = persisted.slice(storedStart);
  let storedText = persistedSuffix
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  let storedThinking = persistedSuffix
    .filter((part) => part.type === "thinking")
    .map((part) => part.thinking)
    .join("");
  const content: AssistantMessage["content"] = [];
  for (const part of reply.content.slice(liveStart)) {
    if (part.type === "toolCall") {
      if (!storedCalls.has(part.id)) content.push(part);
    } else if (part.type === "text" || part.type === "thinking") {
      const value = part.type === "text" ? part.text : part.thinking;
      const stored = part.type === "text" ? storedText : storedThinking;
      let consumed = 0;
      while (
        consumed < value.length &&
        consumed < stored.length &&
        value[consumed] === stored[consumed]
      )
        consumed += 1;
      // Different authoritative prose is not a stale prefix. Never replay the
      // entire run on top of a corrected/persisted answer.
      if (consumed < Math.min(value.length, stored.length)) return undefined;
      if (part.type === "text") storedText = stored.slice(consumed);
      else storedThinking = stored.slice(consumed);
      const missing = value.slice(consumed);
      if (missing)
        content.push(
          part.type === "text" ? { ...part, text: missing } : { ...part, thinking: missing },
        );
    } else if (
      !assistants.some((message) =>
        message.content.some((stored) => JSON.stringify(stored) === JSON.stringify(part)),
      )
    ) {
      content.push(part);
    }
  }
  if (storedText || storedThinking) return undefined;
  const last = assistants.at(-1);
  const hasOutcome =
    last?.stopReason === reply.stopReason &&
    (reply.stopReason !== "error" || last.errorMessage === reply.errorMessage);
  const missingOutcome = ["error", "aborted", "length"].includes(reply.stopReason) && !hasOutcome;
  return content.length || missingOutcome ? { ...reply, content } : undefined;
}

export function restoreUnpersistedReply(
  window: ChatHistoryWindowRecord,
  reply: AssistantMessage,
  userMessageId?: string,
): { window: ChatHistoryWindowRecord; renderOnly: AssistantMessage | null } {
  // A visible page can start mid-turn; the active context still includes its user.
  const messages =
    window.activeSegment?.messages ?? window.segments.flatMap((segment) => segment.messages);
  let userIndex = messages.length - 1;
  while (userIndex >= 0) {
    const message = messages[userIndex];
    if (message.role === "user" && (!userMessageId || message.id === userMessageId)) break;
    userIndex -= 1;
  }
  const user = messages[userIndex];
  const id = userMessageId ?? (user?.role === "user" ? user.id : undefined);
  const conversationId = window.conversation?.id;
  if (!id || !conversationId) return { window, renderOnly: null };
  const key = replyKey(conversationId, id);
  pendingReplies.delete(key);
  pendingReplies.set(key, reply);
  if (pendingReplies.size > REPLY_LIMIT)
    pendingReplies.delete(pendingReplies.keys().next().value as string);
  // Keep the recovery even if this stale history has not reached our user yet.
  const tail = userIndex < 0 ? [] : messages.slice(userIndex + 1);
  const nextUser = tail.findIndex(isAuthoredUserMessage);
  return {
    window,
    renderOnly: missingReply(nextUser < 0 ? tail : tail.slice(0, nextUser), reply) ?? null,
  };
}
