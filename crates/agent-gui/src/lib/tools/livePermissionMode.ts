import type { CommandSafetyMode } from "@liveagent/app/lib/settings";
import type { KBrainPermissionRequest } from "../kbrain/turn";
import { answerToolApproval } from "./toolApproval";

type Listener = (mode: CommandSafetyMode) => void;
const listeners = new Map<string, Set<Listener>>();

/** Only a local user action changes consent for the conversation being controlled.
 * Loading saved settings or changing another pane must not grant a running turn. */
export function notifyConversationSafetyModeChanged(
  conversationId: string,
  mode: CommandSafetyMode,
): void {
  for (const listener of [...(listeners.get(conversationId) ?? [])]) listener(mode);
}

/** K-brain freezes run options at acceptance. Apply an explicit mid-turn always
 * choice only to prompts the backend certifies that mode would allow. Never infer
 * permission from tool names, saved rules, or a missing field on older backends. */
export function createLivePermissionMode(conversationId: string, signal: AbortSignal) {
  let mode: CommandSafetyMode | undefined;
  let disposed = false;
  const pending = new Set<string>();
  const approve = (id: string) => {
    if (!disposed && !signal.aborted && mode === "always") {
      answerToolApproval(id, "approve", { conversationId });
    }
  };
  const listener: Listener = (next) => {
    mode = next;
    for (const id of [...pending]) approve(id);
  };
  const group = listeners.get(conversationId) ?? new Set<Listener>();
  const dispose = () => {
    disposed = true;
    group.delete(listener);
    if (group.size === 0 && listeners.get(conversationId) === group) {
      listeners.delete(conversationId);
    }
    pending.clear();
    signal.removeEventListener("abort", dispose);
  };
  if (!signal.aborted) {
    group.add(listener);
    listeners.set(conversationId, group);
    signal.addEventListener("abort", dispose, { once: true });
  }
  return {
    canApprove(request: KBrainPermissionRequest, refusal?: string): boolean {
      return (
        !disposed &&
        !signal.aborted &&
        mode === "always" &&
        request.allow_in_always_mode === true &&
        !refusal
      );
    },
    track(id: string, request: KBrainPermissionRequest, refusal?: string): () => void {
      if (!disposed && !signal.aborted && request.allow_in_always_mode === true && !refusal) {
        pending.add(id);
        // A settings change may have happened synchronously as the approval was registered.
        approve(id);
      }
      return () => {
        pending.delete(id);
      };
    },
    dispose,
  };
}
