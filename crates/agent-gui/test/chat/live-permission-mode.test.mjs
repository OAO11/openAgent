import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

const loader = createTsModuleLoader();
const { createLivePermissionMode, notifyConversationSafetyModeChanged } = loader.loadModule("src/lib/tools/livePermissionMode.ts");
const { requestToolApproval, answerToolApproval, hasPendingToolApproval } = loader.loadModule("src/lib/tools/toolApproval.ts");
const eligible = { permission_id: "p", tool: "Bash", allow_in_always_mode: true };

function fixture(t, conversationId = t.name) {
  const controller = new AbortController();
  const live = createLivePermissionMode(conversationId, controller.signal);
  t.after(() => { controller.abort(); live.dispose(); });
  const request = (id, metadata = eligible, refusal) => {
    const pending = requestToolApproval({ toolCallId: id, toolName: "Bash", conversationId, summary: "fixture", signal: controller.signal, timeoutMs: null });
    const untrack = live.track(id, metadata, refusal);
    return pending.finally(untrack);
  };
  return { live, controller, request, select: (mode) => notifyConversationSafetyModeChanged(conversationId, mode) };
}

test("a local choice settles parallel pending approvals only in its own conversation", async (t) => {
  const a = fixture(t, "pane-a");
  const b = fixture(t, "pane-b");
  const first = a.request("parallel-1");
  const second = a.request("parallel-2");
  const other = b.request("other-pane");
  a.select("always");
  for (const result of await Promise.all([first, second])) assert.equal(result.decision, "approve");
  assert.equal(hasPendingToolApproval("other-pane"), true);
  b.controller.abort();
  assert.equal((await other).kind, "cancelled");
});

test("missing, false, and refused backend eligibility never auto-approve", async (t) => {
  const f = fixture(t);
  f.select("always");
  for (const [metadata, refusal] of [[{ ...eligible, allow_in_always_mode: undefined }], [{ ...eligible, allow_in_always_mode: false }], [eligible, "previous answer refused"]]) {
    assert.equal(f.live.canApprove(metadata, refusal), false);
    const pending = f.request("protected", metadata, refusal);
    assert.equal(hasPendingToolApproval("protected"), true);
    answerToolApproval("protected", "deny");
    assert.equal((await pending).decision, "deny");
  }
});

test("changing away from live always restores prompts and a denied call stays denied", async (t) => {
  const f = fixture(t);
  f.select("always");
  assert.equal(f.live.canApprove(eligible), true);
  f.select("ask");
  assert.equal(f.live.canApprove(eligible), false);
  const pending = f.request("denied-first");
  answerToolApproval("denied-first", "deny");
  f.select("always");
  assert.equal((await pending).decision, "deny");
});

test("stopped and disposed turns cannot reuse consent, including the next turn", async (t) => {
  const f = fixture(t, "reused-conversation");
  const pending = f.request("cancelled-first");
  f.controller.abort();
  f.select("always");
  assert.equal((await pending).kind, "cancelled");
  assert.equal(f.live.canApprove(eligible), false);
  const next = fixture(t, "reused-conversation");
  assert.equal(next.live.canApprove(eligible), false);
  next.select("always");
  next.live.dispose();
  assert.equal(next.live.canApprove(eligible), false);
});

test("consent changed during synchronous approval registration is applied after tracking", async (t) => {
  const f = fixture(t);
  f.select("always");
  assert.equal((await f.request("registration-race")).decision, "approve");
});
