import { useCallback } from "react";
import { createKBrainClient } from "../../../lib/kbrain/client";
import { getKBrainSessionId } from "../../../lib/kbrain/mapping";
import { getConfiguredKBrainConnection } from "../../../lib/kbrain/runtimeConnection";

const activeCompactions = new Map<string, AbortController>();

export function cancelManualCompaction(conversationId: string): boolean {
  const active = activeCompactions.get(conversationId.trim());
  if (!active) return false;
  active.abort();
  return true;
}

export type ManualCompactionResult = {
  status: "compacted" | "failed" | "busy" | "skipped";
  message?: string;
};

export type ManualCompactionRequest = {
  conversationId?: string;
  operationId?: string;
  onAccepted?: () => void;
};

export function useManualCompaction(options?: {
  onCompleted?: (conversationId: string) => Promise<void>;
  onRunning?: (conversationId: string, running: boolean) => void;
}) {
  return useCallback(
    async (request?: ManualCompactionRequest): Promise<ManualCompactionResult> => {
      const conversationId = request?.conversationId?.trim();
      const connection = getConfiguredKBrainConnection();
      const sessionId = conversationId
        ? getKBrainSessionId(conversationId, connection?.baseUrl)
        : undefined;
      if (!conversationId || !sessionId || !connection) {
        return {
          status: "skipped",
          message: "No backend session is available for compaction.",
        };
      }

      const client = createKBrainClient(connection);
      if (activeCompactions.has(conversationId)) {
        return {
          status: "busy",
          message: "The session is already compacting.",
        };
      }
      const controller = new AbortController();
      activeCompactions.set(conversationId, controller);
      const timeout = AbortSignal.timeout(130_000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      let runId: string | undefined;
      let terminal = false;
      let cancellation: Promise<void> | undefined;
      const cancelBackend = () => {
        if (runId && !terminal) cancellation ??= client.cancelRun(sessionId, runId, AbortSignal.timeout(5_000)).catch(() => undefined);
        return cancellation;
      };
      signal.addEventListener("abort", cancelBackend, { once: true });
      try {
        options?.onRunning?.(conversationId, true);
        const session = await client.getSession(sessionId, signal);
        signal.throwIfAborted();
        if (!session.revision) throw new Error("Session revision is unavailable.");
        const clientRequestId =
          request?.operationId?.trim() ||
          `liveagent-compact-${conversationId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const accepted = await client.compactSession(sessionId, {
          client_request_id: clientRequestId,
          expected_revision: session.revision,
        }, signal);
        runId = accepted.run_id;
        signal.throwIfAborted();
        request?.onAccepted?.();
        const stream = new AbortController();
        let result: ManualCompactionResult = {
          status: "failed",
          message: "Compaction ended without a result.",
        };
        await client
          .subscribe(
            sessionId,
            accepted.accepted_seq - 1,
            {
              onEvent(event) {
                if (event.run_id !== accepted.run_id) return;
                if (event.type === "compaction.completed") {
                  const payload = event.payload as { status?: string; error?: string } | undefined;
                  result =
                    payload?.status === "completed"
                      ? { status: "compacted" }
                      : {
                          status: "failed",
                          message: payload?.error ?? "Compaction failed.",
                        };
                  terminal = true;
                  stream.abort();
                } else if (event.type === "run.cancelled") {
                  result = {
                    status: "skipped",
                    message: "Compaction cancelled.",
                  };
                  terminal = true;
                  stream.abort();
                } else if (event.type === "run.failed") {
                  const payload = event.payload as { error?: string } | undefined;
                  result = {
                    status: "failed",
                    message: payload?.error ?? "Compaction failed.",
                  };
                  terminal = true;
                  stream.abort();
                }
              },
            },
            AbortSignal.any([signal, stream.signal]),
          )
          .catch((error) => {
            if (!terminal) throw error;
          });
        if (!terminal) signal.throwIfAborted();
        if (result.status === "compacted") await options?.onCompleted?.(conversationId);
        return result;
      } catch (error) {
        if (controller.signal.aborted) return { status: "skipped", message: "Compaction cancelled." };
        const status = (error as { status?: number }).status;
        if (status === 409) return { status: "busy", message: "The session is busy." };
        return {
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        signal.removeEventListener("abort", cancelBackend);
        await cancelBackend();
        activeCompactions.delete(conversationId);
        options?.onRunning?.(conversationId, false);
      }
    },
    [options],
  );
}
