import type { AssistantMessage, ToolCall } from "@liveagent/app/lib/agentTypes";
import { normalizeHostedSearchBlock } from "@liveagent/ui/lib/chat/hostedSearch";
import type { KBrainMessage } from "./types";

/** The run contains several model messages. Never move their prose across tools. */
export function createAssistantProjection() {
  const content: AssistantMessage["content"] = [];
  // message.created closes one model invocation, including length continuations
  // that have no intervening tool. Subsequent deltas belong to a new message.
  let sealedEnd = 0;
  let nextDeltaStartsMessage = false;
  const startDelta = () => {
    if (nextDeltaStartsMessage) {
      sealedEnd = content.length;
      nextDeltaStartsMessage = false;
    }
  };
  const messageStarts = new Map<string, number>();
  const appendText = (text: string) => {
    startDelta();
    const last = content.at(-1);
    if (last?.type === "text" && content.length > sealedEnd) last.text += text;
    else if (text) content.push({ type: "text", text });
  };
  const appendThinking = (thinking: string) => {
    startDelta();
    const last = content.at(-1);
    if (last?.type === "thinking" && content.length > sealedEnd) last.thinking += thinking;
    else if (thinking) content.push({ type: "thinking", thinking });
  };
  const upsertCall = (call: ToolCall) => {
    const index = content.findIndex((part) => part.type === "toolCall" && part.id === call.id);
    if (index < 0) content.push(call);
    else content[index] = call;
  };
  const snapshot = (message: KBrainMessage, calls: ToolCall[]) => {
    // A tool-bearing snapshot may arrive before OR after tool.call. Its prose
    // belongs before those calls, not after them as a supposed final answer.
    const ids = new Set(calls.map((call) => call.id));
    const firstCall = content.findIndex((part) => part.type === "toolCall" && ids.has(part.id));
    let end = firstCall < 0 ? content.length : firstCall;
    let start = end;
    const floor = (message.id ? messageStarts.get(message.id) : undefined) ?? sealedEnd;
    while (start > floor && content[start - 1]?.type !== "toolCall") start -= 1;
    if (message.id) messageStarts.set(message.id, start);
    for (const type of ["thinking", "text"] as const) {
      const text = (message.content ?? [])
        .filter((part) => part.type === type)
        .map((part) => part.text ?? "")
        .join("");
      // Empty snapshots on failure/cancel must not erase already streamed text.
      if (!text) continue;
      const indexes: number[] = [];
      for (let i = start; i < end; i += 1) if (content[i]?.type === type) indexes.push(i);
      let reconciled = text;
      if (type === "text") {
        const streamed = indexes
          .map((index) => {
            const part = content[index];
            return part.type === "text" ? part.text : "";
          })
          .join("");
        // Older backends emit only the last message snapshot. Preserve an exact
        // preceding suffix match, or the explicit continuation separator plus a
        // partial prefix of the snapshot. Never guess from natural language.
        const separator = streamed.lastIndexOf("\n\n");
        if (streamed.length > text.length && streamed.endsWith(text)) {
          reconciled = streamed;
        } else if (separator >= 0 && text.startsWith(streamed.slice(separator + 2))) {
          reconciled = streamed.slice(0, separator + 2) + text;
        }
      }
      const block = type === "text" ? { type, text: reconciled } : { type, thinking: text };
      if (indexes.length) {
        content[indexes[0]] = block;
        for (const index of indexes.slice(1).reverse()) {
          content.splice(index, 1);
          end -= 1;
        }
      } else {
        content.splice(end, 0, block);
        end += 1;
      }
    }
    for (const search of message.hosted_search ?? []) {
      const block = normalizeHostedSearchBlock(search);
      if (block) {
        const index = content.findIndex(
          (part) => part.type === "hostedSearch" && part.id === block.id,
        );
        if (index >= 0) content[index] = block;
        else content.splice(end++, 0, block);
      }
    }
    for (const call of calls) upsertCall(call);
    sealedEnd = content.length;
    nextDeltaStartsMessage = false;
  };
  return {
    content,
    appendText,
    appendThinking,
    upsertCall,
    snapshot,
    modelCompleted: () => {
      nextDeltaStartsMessage = true;
    },
  };
}
