import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

// Mount the production panel, data hook and both views. Stub the host, capture
// the toolbar callbacks and render popup shells inline (jsdom has no layout).
const A = "/workspace/a";
const B = "/workspace/b";
const noop = () => null;
const t = (key) => key;
let context, data, discard, virtualOptions;
const env = await createDomTestEnv({ mocks: {
  "@liveagent/ui/i18n/namespaces/gitReview": {},
  "@liveagent/ui/i18n/index": { useLocale: () => ({ t }) },
  "../RightDockContext": { useRightDockToolContext: () => context },
  "../../../lib/workspace-activity/useWorkspaceInvalidation": { useWorkspaceInvalidation: noop },
  "@liveagent/app/shims/tauriOpener": {},
  "@liveagent/ui/components/IconSet": new Proxy({}, { get: () => noop }),
  "../../chat/fileTypeIcons": { getFileTypeIcon: () => noop },
  "./CommitComposer": { GitCommitComposer: noop },
  "./LazyDiffView": { DiffReviewCard: noop, DiffContent: noop },
  "../../ui/button": { Button: "button" },
  "@liveagent/ui/components/ui/context-menu": {
    ContextMenuPopup: ({ children }) => children, ContextMenuItem: "button", ContextMenuSeparator: noop,
  },
  "./Toolbar": {
    GitReviewToolbar: (props) => { data = props.data; return null; },
    GitDiscardConfirmModal: (props) => { discard = props; return props.target ? "discard?" : null; },
    GitBranchFromCommitModal: noop, GitRemoteSetupModal: noop, GitOperationNoticeToast: noop,
  },
  "@tanstack/react-virtual": { useVirtualizer: (options) => {
    virtualOptions = options;
    return { getTotalSize: () => 0, getVirtualItems: () => [] };
  } },
} });
const { act, createRoot, React } = env;
const { GitReviewPanel } = env.loadModule("@liveagent/ui/components/project-tools/git-review/index.tsx");
const { emptyGitRepositoryState } = env.loadModule("@liveagent/ui/lib/git/types.ts");
const ready = (cwd) => ({ ...emptyGitRepositoryState(cwd), repoRoot: cwd, status: "ready", head: "main",
  entries: [{ path: "same.txt", kind: "modified", worktreeStatus: "M", indexStatus: "." }],
});
const ok = { ok: true };
const diff = { files: [], binaryFiles: [], patch: "", stat: "" };
async function panel(testContext, client = {}) {
  context = { cwd: "/workspace", clients: { git: {
    discoverRepositories: async () => ({ repositories: [A,B].map(root => ({ root })) }),
    status: async (cwd) => ready(cwd), diff: async () => diff, ...client,
  }, workspaceActivity: {} }, git: {}, fileTree: {}, capabilities: { gitWriteEnabled: true } };
  const element = document.createElement("div");
  const root = createRoot(element);
  testContext.after(() => act(() => root.unmount()));
  await act(async () => root.render(React.createElement(GitReviewPanel)));
  assert.equal(data.cwd, A);
  assert.equal(data.writeDisabled, false);
  return element;
}
const select = (cwd) => act(async () => data.selectRepository(cwd));
test.after(() => env.cleanup());

test("discard confirmation belongs to its repository, including A -> B -> A", async (tc) => {
  const writes = [];
  const element = await panel(tc, { discardAll: async (cwd) => { writes.push(cwd); return ok; } });
  act(() => element.querySelector('[aria-label="projectTools.gitReview.changesActions"]').click());
  act(() => [...element.querySelectorAll("button")].find(b => b.textContent.includes("discardAllChanges")).click());
  assert.equal(discard.target.kind, "all");
  const confirmA = discard.onConfirm;
  await select(B);
  assert.equal(discard.target, null);
  await select(A);
  await act(confirmA);
  assert.deepEqual(writes, []);
});

test("pending or rejected status cannot authorize writes; a fresh status restores them", async (tc) => {
  const pending = Promise.withResolvers();
  let statusB = () => pending.promise;
  const writes = [];
  const write = async () => { writes.push(data.cwd); return ok; };
  await panel(tc, { status: async cwd => cwd === B ? statusB() : ready(cwd) });
  await select(B);
  const run = data.runOperation;
  assert.deepEqual(data.state.entries, []);
  assert.equal(await run("stage", write), false);
  await act(async () => pending.reject(new Error("cannot read B")));
  assert.equal(data.error, "cannot read B");
  assert.equal(data.writeDisabled, true);
  assert.equal(await run("stage", write), false);
  statusB = () => ready(B);
  await act(() => data.refresh());
  const runReady = data.runOperation;
  await act(async () => assert.equal(await runReady("stage", write), true));
  statusB = () => Promise.reject(new Error("lost B"));
  await act(() => data.refresh({ silent: true, force: false }));
  assert.equal(data.state.status, "error");
  assert.equal(await runReady("stage", write), false);
  statusB = () => ({ ...ready(B), entries: [] });
  await act(() => data.refresh({ silent: true, force: false }));
  assert.equal(data.error, "");
  assert.equal(data.writeDisabled, false);
  assert.deepEqual(writes, [B]);
});

test("late mutation cannot refresh, notify or unlock a same-name operation in B", async (tc) => {
  const calls = [];
  await panel(tc, { status: async cwd => { calls.push(cwd); return ready(cwd); } });
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  let aResult, bResult;
  act(() => { aResult = data.runOperation("push", () => a.promise, "push"); });
  await select(B);
  act(() => { bResult = data.runOperation("push", () => b.promise, "push"); });
  const before = [...calls];
  await act(async () => { a.resolve(ok); assert.equal(await aResult, false); });
  assert.deepEqual(calls, before);
  assert.equal(data.operationNotice, null);
  assert.equal(data.busy, "push");
  await act(async () => { b.resolve(ok); assert.equal(await bResult, true); });
  assert.equal(data.busy, "");
  assert.equal(data.operationNotice.kind, "success");
});

test("late checkout error cannot open a conflict prompt in the new repository", async tc => {
  const gate = Promise.withResolvers();
  await panel(tc, { switchBranch: () => gate.promise });
  let result;
  act(() => { result = data.switchBranch("old-topic"); });
  await select(B);
  await act(async () => {
    gate.reject(new Error("would be overwritten by checkout"));
    assert.equal(await result, false);
  });
  assert.equal(data.branchSwitchConflict, null);
  assert.equal(data.error, "");
});

for (const flow of ["stash", "remote"]) {
  test(`switch during ${flow} setup cancels the follow-up git call`, async tc => {
    const gate = Promise.withResolvers(), calls = [];
    await panel(tc, {
      switchBranch: async cwd => { calls.push(cwd); throw new Error("would be overwritten by checkout"); },
      stashPush: () => gate.promise, setRemote: () => gate.promise,
      push: async cwd => { calls.push(cwd); return ok; },
    });
    let operation;
    if (flow === "stash") {
      await act(() => data.switchBranch("topic"));
      assert.equal(data.branchSwitchConflict.branch, "topic");
      act(() => { operation = data.stashAndSwitchBranch(); });
    } else {
      await act(() => data.runOperation("push", async () => { throw new Error("还没有设置远端仓库"); }, "push"));
      assert.equal(data.remoteSetupOpen, true);
      act(() => data.setRemoteSetupUrl("https://example.invalid/repo"));
      act(() => { operation = data.saveRemoteAndContinue(); });
    }
    const before = [...calls];
    await select(B);
    assert.equal(data.remoteSetupOpen, false);
    assert.equal(data.branchSwitchConflict, null);
    await act(async () => { gate.resolve(ok); assert.equal(await operation, false); });
    assert.deepEqual(calls, before);
  });
}

test("history key getter survives unrelated updates and follows expanded file rows", async tc => {
  const commit = { sha: "abc", shortSha: "abc", refs: [], parents: [], subject: "test", files: [{ path: "x", status: "M" }] };
  await panel(tc, { log: async cwd => ({ commits: [commit], state: ready(cwd) }) });
  await act(async () => data.setReviewMode("history"));
  const key = virtualOptions.getItemKey;
  assert.equal(key(0), "commit:abc");
  act(() => data.setRemoteSetupUrl("unrelated"));
  assert.equal(virtualOptions.getItemKey, key);
  act(() => data.selectCommitRow(commit));
  assert.equal(virtualOptions.getItemKey(1), "file:abc:M::x");
});
