import type { UserMessage } from "@liveagent/app/lib/agentTypes";
import {
  appendMessagesToConversation,
  appendRenderOnlyMessagesToConversation,
  type ConversationViewState,
  type RenderTimelineItem,
} from "../chat/conversation/conversationState";
import { isAuthoredUserMessage, unpersistedReplyAfter } from "./unpersistedReply";

// Protect individual inputs, not the history reader: an older background run can
// still commit results after a newer POST was rejected or its outcome is unknown.
const unacceptedInputs = new Map<
  string,
  Map<string | UserMessage, { message: UserMessage; attempt: symbol }>
>();

export function protectKBrainInput(conversationId: string, message: UserMessage): () => void {
  const key = message.id || message;
  const attempt = Symbol();
  const inputs = unacceptedInputs.get(conversationId) ?? new Map();
  inputs.set(key, { message, attempt });
  unacceptedInputs.set(conversationId, inputs);
  return () => {
    if (inputs.get(key)?.attempt !== attempt) return;
    inputs.delete(key);
    if (inputs.size === 0 && unacceptedInputs.get(conversationId) === inputs) {
      unacceptedInputs.delete(conversationId);
    }
  };
}

export function clearUnacceptedKBrainInputs(conversationId: string): void {
  unacceptedInputs.get(conversationId)?.clear();
  unacceptedInputs.delete(conversationId);
}

export function hasUnacceptedKBrainInput(conversationId: string): boolean {
  return unacceptedInputs.has(conversationId);
}

// Rebuild only our render overlays, never authoritative segments/context or CAS.
// Each overlay is placed before the NEXT user, not at the end of the transcript.
function withUnpersistedReplies(
  conversationId: string,
  state: ConversationViewState,
): ConversationViewState {
  const marker = "kbrain-recovery:";
  let items = state.transcript.items.flatMap<RenderTimelineItem>((item) => {
    if (item.kind !== "assistant") return [item];
    const rounds = item.rounds.filter((round) => !round.key.startsWith(marker));
    return rounds.length ? [{ ...item, rounds }] : [];
  });
  const messages = state.segments.flatMap((segment) => segment.messages);
  for (let index = 0; index < messages.length; index += 1) {
    const user = messages[index];
    if (user.role !== "user" || !user.id) continue;
    let end = index + 1;
    while (end < messages.length && !isAuthoredUserMessage(messages[end])) end += 1;
    const tail = messages.slice(index + 1, end);
    const reply = unpersistedReplyAfter(conversationId, user.id, tail);
    if (!reply) continue;
    let anchor = items.findIndex(
      (item) => item.kind === "user" && item.messageRef?.messageId === user.id,
    );
    if (anchor < 0) {
      // A page can begin inside an assistant group. Match that visible group's
      // source position to this user's authoritative tail; never use the last
      // visible group blindly (it may belong to a newer user).
      const tailMessages = new Set(tail);
      const group = items.findIndex((item) => {
        if (item.kind !== "assistant" || item.messageIndex === undefined) return false;
        const segment = state.segments.find((entry) => entry.segmentIndex === item.segmentIndex);
        const source = segment?.messages[item.messageIndex];
        return source !== undefined && tailMessages.has(source);
      });
      if (group < 0) continue;
      anchor = group - 1;
    }
    let insert = anchor + 1;
    while (insert < items.length) {
      const item = items[insert];
      if (item.kind !== "assistant" && !(item.kind === "user" && item.backgroundNotice)) break;
      insert += 1;
    }
    // The turn error is read from its LAST round. Move a duplicate persisted
    // error to the recovered suffix rather than clearing the suffix's outcome.
    // Only transcript metadata changes; the stored error remains authoritative.
    const prefix = items.slice(0, insert).map((item, i) => {
      if (i <= anchor || item.kind !== "assistant" || !reply.errorMessage) return item;
      return {
        ...item,
        rounds: item.rounds.map((round) =>
          round.meta?.errorMessage === reply.errorMessage
            ? { ...round, meta: { ...round.meta, errorMessage: undefined, errorDetail: undefined } }
            : round,
        ),
      };
    });
    const previous = prefix.at(-1);
    const previousRounds = previous?.kind === "assistant" ? previous.rounds.length : 0;
    const appended = appendRenderOnlyMessagesToConversation(
      { ...state, transcript: { ...state.transcript, items: prefix } },
      [reply],
    ).transcript.items;
    const last = appended.at(-1);
    if (last?.kind === "assistant") {
      const offset = appended.length === prefix.length ? previousRounds : 0;
      appended[appended.length - 1] = {
        ...last,
        rounds: last.rounds.map((round, i) =>
          i < offset ? round : { ...round, key: `${marker}${user.id}:${round.key}` },
        ),
      };
    }
    items = [...appended, ...items.slice(insert)];
  }
  return { ...state, transcript: { ...state.transcript, items } };
}

export function mergeUnacceptedKBrainInputs(
  conversationId: string,
  authority: ConversationViewState,
): ConversationViewState {
  const state = withUnpersistedReplies(conversationId, authority);
  const inputs = unacceptedInputs.get(conversationId);
  if (!inputs) return state;
  const committedIds = new Set(
    state.segments.flatMap((segment) =>
      segment.messages.flatMap((message) =>
        message.role === "user" && message.id ? [message.id] : [],
      ),
    ),
  );
  // Match identity only: identical text may belong to distinct rejected sends.
  const pending = [...inputs.values()]
    .map((input) => input.message)
    .filter((message) => !message.id || !committedIds.has(message.id));
  const merged = appendMessagesToConversation(state, pending);
  // Local overlays do not change the backend CAS token used by history actions.
  return merged === state
    ? state
    : { ...merged, transcript: { ...merged.transcript, revision: state.transcript.revision } };
}
