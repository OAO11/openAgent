import assert from "node:assert/strict";
import test from "node:test";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

// Exercise the hook and the shared pane together. No PTY, SSH or Tauri transport.
test("failed list retries preserve bindings, cached sessions and lease ownership", async (t) => {
  const session = { id: "original", running: true, updatedAt: 1 };
  let lists = 0, creates = 0, closes = 0, acquisitions = 0;
  let unavailable = true, leaseBusy = true;
  const client = {
    subscribe: () => () => {},
    list: async () => {
      lists++;
      if (unavailable) throw Error("offline");
      return [session];
    },
    create: async () => { creates++; throw Error("unexpected create"); },
    close: async () => { closes++; },
  };
  let pane, project;
  const env = await createDomTestEnv({ mocks: {
    "../../../lib/host": { isKBrainBrowserHost: () => false },
    "../../../lib/terminal/tauriTerminalClient": { tauriTerminalClient: client },
    "../workbench/terminalPaneRuntime": {},
    "../chatPageUtils": {},
    "@liveagent/app/shims/tauriCore": {},
    "@liveagent/app/shims/tauriEvent": { listen: async () => () => {} },
    "@liveagent/ui/components/IconSet": {},
    "../../i18n/index": { useLocale: () => ({ t: translate }) },
    "../project-tools/rightDockModel": {},
    "../ui/button": {},
    "./surfaces/SshTerminalPaneSurface": {},
    "./surfaces/LocalTerminalPaneSurface": { LocalTerminalPaneSurface: (props) => { pane = props; return null; } },
  } });
  const translate = (key) => key;
  const { useProjectTerminals } = env.loadModule("src/pages/chat/workspace/useProjectTerminals.tsx");
  const { TerminalPaneHost } = env.loadModule("@liveagent/ui/components/workbench/TerminalPaneHost.tsx");
  const { createTerminalPaneBindingStore } = env.loadModule("@liveagent/ui/lib/workbench/terminalPaneBindingStore.ts");
  const bindings = createTerminalPaneBindingStore({ storage: null });
  bindings.set("pane", session.id);
  const surface = { surfaceId: "pane", kind: "localTerminal", launchSpec: {} };
  const lease = { acquire() { acquisitions++; if (leaseBusy) throw Error("lease busy"); return () => {}; } };
  const { createTerminalPaneAutoLaunchRegistry } = env.loadModule("@liveagent/ui/lib/workbench/terminalPaneRuntime.ts");
  const autoLaunch = createTerminalPaneAutoLaunchRegistry();
  autoLaunch.authorize("pane");
  const params = { terminalProjectPathKey: "project-A", t: translate };
  function Harness() {
    project = useProjectTerminals(params);
    return env.React.createElement(TerminalPaneHost, { client, surface, lease, bindings, autoLaunch,
      paneId: "pane", sessions: project.terminalSessions, listStatus: project.terminalListStatus,
      onRetryList: project.retryTerminalList });
  }
  const root = env.createRoot(document.createElement("div"));
  t.after(async () => { await env.act(async () => root.unmount()); env.cleanup(); });
  await env.act(async () => root.render(env.React.createElement(Harness)));
  assert.equal(project.terminalListStatus, "failed");
  assert.equal(pane.errorMessage, "workbench.terminalListFailed");
  await env.act(async () => pane.onRetry());
  assert.equal(lists, 2);
  assert.equal(bindings.get("pane"), session.id);
  unavailable = false;
  await env.act(async () => pane.onRetry());
  assert.equal(project.terminalListStatus, "ready");
  assert.equal(pane.errorMessage, "lease busy");
  leaseBusy = false;
  await env.act(async () => pane.onRetry());
  assert.equal(acquisitions, 2);
  assert.equal(pane.phase, "ready");
  unavailable = true;
  params.terminalProjectPathKey = "project-B";
  await env.act(async () => root.render(env.React.createElement(Harness)));
  assert.equal(project.terminalListStatus, "failed");
  assert.equal(pane.session, session);
  // Even a cached exit is not authority to close while list is unavailable.
  await env.act(async () => project.setTerminalSessions([{ ...session, running: false }]));
  assert.equal(pane.errorMessage, "workbench.terminalListFailed");
  unavailable = false;
  await env.act(async () => pane.onRetry());
  assert.equal(pane.phase, "ready");
  assert.equal(bindings.get("pane"), session.id);
  assert.deepEqual([creates, closes], [0, 0]);
});
