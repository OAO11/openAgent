import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

test("temporary fs_list failures preserve missing paths; a successful retry clears a confirmed miss", async (t) => {
  let failure;
  const env = await createDomTestEnv({ mocks: {
    "@liveagent/app/shims/tauriCore": { invoke: async (command, args) => {
      assert.equal(command, "fs_list");
      assert.equal(args.workdir, "/fixture/workspace");
      if (failure) throw failure;
      return { entries: [] };
    } },
  } });
  t.after(() => env.cleanup());
  const { useWorkspaceProjects } = env.loadModule("src/pages/chat/workspace/useWorkspaceProjects.ts");
  const { getDefaultSettings } = env.loadModule("src/lib/settings/index.ts");
  const { createSidebarStore } = env.loadModule("@liveagent/ui/lib/sidebar/store.ts");
  const sidebarStore = createSidebarStore({}); // not started: no sidebar backend calls
  let settings = getDefaultSettings();
  let check;
  const errors = [];
  function Host() {
    check = useWorkspaceProjects({ settings, setSettings: (update) => { settings = update(settings); },
      sidebarStore, workdir: "", isAgentMode: false, t: (key) => key,
      setErrorMessage: (message) => errors.push(message),
    }).checkWorkspaceProjectDirectory;
    return null;
  }
  const root = env.createRoot(document.createElement("div"));
  try {
    await env.act(() => root.render(env.React.createElement(Host)));
    const project = { path: "/fixture/workspace" };
    for (const code of ["io", "other"]) {
      failure = { code, message: "temporarily unreadable" };
      assert.equal(await check(project), false);
      assert.deepEqual(settings.system.missingWorkspaceProjectPaths, []);
      assert.equal(errors.at(-1), failure.message);
    }
    failure = { code: "invalid_workdir", message: "no such directory" };
    assert.equal(await check(project), false);
    assert.deepEqual(settings.system.missingWorkspaceProjectPaths, [project.path]);
    failure = new Error("IPC unavailable");
    assert.equal(await check(project), false);
    assert.deepEqual(settings.system.missingWorkspaceProjectPaths, [project.path]);
    failure = null;
    assert.equal(await check(project), true);
    assert.deepEqual(settings.system.missingWorkspaceProjectPaths, []);
  } finally {
    await env.act(() => root.unmount());
  }
});
