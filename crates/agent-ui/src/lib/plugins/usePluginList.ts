// Live plugin list: one read, then long-poll GET /v1/plugins?since=<revision>&wait=30 so
// edits on disk, other clients' changes and backend restarts show up without a refresh.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PluginList, PluginsClient, PluginsHttpError } from "./types";

const RETRY_DELAY_MS = 3000;
/** A long-poll answered faster than this without a change is not waiting: slow down. */
const MIN_POLL_MS = 500;

export type PluginListState = {
  list: PluginList | null;
  error: string | null;
  loading: boolean;
  /** Replaces the list with a mutation's answer (they all return the full list). */
  adopt: (list: PluginList) => void;
  /** Re-reads right away, e.g. after a panel URL stopped working. */
  refresh: () => Promise<void>;
};

/**
 * Whether `next` should replace `current`: any revision change counts, including a lower
 * one (the backend restarted and counts from zero again).
 */
export function shouldAdoptPluginList(current: PluginList | null, next: PluginList) {
  return !current || current.revision !== next.revision || current.workdir !== next.workdir;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export function usePluginList(client: PluginsClient | null | undefined, workdir?: string) {
  const [list, setList] = useState<PluginList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(client));
  const listRef = useRef<PluginList | null>(null);

  // A distinct identity per client/workdir lifetime also rejects A -> B -> A answers.
  const context = useMemo(() => ({ client, workdir }), [client, workdir]);
  const activeRef = useRef<{
    context: typeof context;
    controller: AbortController;
  } | null>(null);

  // Invalidate callbacks on commit, before passive effects or late promise continuations.
  // A fresh controller on setup keeps StrictMode's effect replay usable.
  useLayoutEffect(() => {
    const controller = new AbortController();
    activeRef.current = { context, controller };
    listRef.current = null;
    setList(null);
    setError(null);
    setLoading(Boolean(context.client));
    return () => {
      activeRef.current = null;
      controller.abort();
    };
  }, [context]);

  const adopt = useCallback(
    (next: PluginList) => {
      const active = activeRef.current;
      if (!context.client || active?.context !== context || active.controller.signal.aborted)
        return;
      listRef.current = next;
      setList(next);
      setError(null);
    },
    [context],
  );

  const refresh = useCallback(async () => {
    const active = activeRef.current;
    if (!context.client || active?.context !== context) return;
    const { signal } = active.controller;
    if (signal.aborted) return;
    try {
      const next = await context.client.list({ workdir: context.workdir, signal });
      if (!signal.aborted) adopt(next);
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    }
  }, [adopt, context]);

  useEffect(() => {
    const active = activeRef.current;
    const { client, workdir } = context;
    if (!client || active?.context !== context) return;
    const { controller } = active;
    const { signal } = controller;
    void (async () => {
      while (!signal.aborted) {
        const current = listRef.current;
        const started = Date.now();
        try {
          const next = await client.list(
            current ? { workdir, since: current.revision, wait: 30, signal } : { workdir, signal },
          );
          if (signal.aborted) return;
          const changed = shouldAdoptPluginList(listRef.current, next);
          if (changed) adopt(next);
          setError(null);
          if (current && !changed && Date.now() - started < MIN_POLL_MS) {
            await sleep(RETRY_DELAY_MS, signal);
          }
        } catch (failure) {
          if (signal.aborted) return;
          setError(errorText(failure));
          // 501: this backend has no plugin support; nothing will change by asking again.
          if ((failure as PluginsHttpError | undefined)?.status === 501) return;
          await sleep(RETRY_DELAY_MS, signal);
        } finally {
          if (!signal.aborted) setLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [adopt, context]);

  return { list, error, loading, adopt, refresh } satisfies PluginListState;
}
