import { invokeFs } from "../../lib/tools/fsBackend";

// Shared across previews, not per <img>. The budget is encoded file bytes retained
// by ObjectURLs, not browser-decoded pixels. Rust also enforces the 25 MiB limit.
// At most two base64 responses can be in flight; they cannot be aborted by IPC.
const MAX_CONCURRENT_READS = 2;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_RETAINED_BYTES = 64 * 1024 * 1024;

export type WorkspaceImageState =
  | { status: "loading" }
  | { status: "loaded"; url: string }
  | { status: "error"; reason: "unavailable" | "budget" | "tooLarge" };

type Entry = {
  key: string;
  workdir: string;
  path: string;
  state: WorkspaceImageState;
  listeners: Set<(state: WorkspaceImageState) => void>;
  running: boolean;
  bytes: number;
};

const entries = new Map<string, Entry>();
const queue = new Set<Entry>();
let running = 0;
let retainedBytes = 0;

function publish(entry: Entry, state: WorkspaceImageState) {
  entry.state = state;
  for (const listener of entry.listeners) listener(state);
}

function dispose(entry: Entry) {
  queue.delete(entry);
  if (entry.state.status === "loaded") {
    URL.revokeObjectURL(entry.state.url);
    retainedBytes -= entry.bytes;
  }
  entries.delete(entry.key);
}

async function read(entry: Entry) {
  try {
    const response = await invokeFs<{ mimeType: string; data: string }>("fs_read_workspace_image", {
      workdir: entry.workdir,
      path: entry.path,
    });
    if (!entry.listeners.size) return;
    // The backend returns base64, not a prior stat. Check its decoded size before
    // allocating the binary string, typed array or Blob (and avoid a second copy).
    const padding = response.data.endsWith("==") ? 2 : response.data.endsWith("=") ? 1 : 0;
    const size = (response.data.length / 4) * 3 - padding;
    if (size > MAX_IMAGE_BYTES) {
      publish(entry, { status: "error", reason: "tooLarge" });
    } else if (retainedBytes + size > MAX_RETAINED_BYTES) {
      publish(entry, { status: "error", reason: "budget" });
    } else {
      const binary = window.atob(response.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes.buffer], { type: response.mimeType }));
      entry.bytes = size;
      retainedBytes += size;
      publish(entry, { status: "loaded", url });
    }
  } catch {
    if (entry.listeners.size) publish(entry, { status: "error", reason: "unavailable" });
  } finally {
    entry.running = false;
    running--;
    if (!entry.listeners.size) dispose(entry);
    drain();
  }
}

function drain() {
  for (const entry of queue) {
    if (running >= MAX_CONCURRENT_READS) break;
    queue.delete(entry);
    entry.running = true;
    running++;
    void read(entry);
  }
}

// path is the canonical, scope-relative output of classifyWorkspaceMarkdownTarget
// (including skill:// scope). Only visible consumers subscribe. Last release
// evicts the URL immediately; scrolling back may reread an evicted resource.
export function subscribeWorkspaceImage(
  workdir: string,
  path: string,
  listener: (state: WorkspaceImageState) => void,
): () => void {
  const key = JSON.stringify([workdir, path]);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      key,
      workdir,
      path,
      state: { status: "loading" },
      listeners: new Set(),
      running: false,
      bytes: 0,
    };
    entries.set(key, entry);
    queue.add(entry);
  }
  const current = entry;
  current.listeners.add(listener);
  listener(current.state);
  drain();
  return () => {
    current.listeners.delete(listener);
    // Keep in-flight entries to deduplicate a reappearing consumer, but never
    // decode their response if nobody still needs it.
    if (!current.listeners.size && !current.running) dispose(current);
  };
}
