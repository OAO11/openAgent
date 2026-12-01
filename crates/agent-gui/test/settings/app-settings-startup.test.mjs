import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileFunction } from "node:vm";
import { transformSync } from "esbuild";
import * as jsxRuntime from "react/jsx-runtime";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

// Mount the real App, including its tray listener and save queue. Only compile
// this single TSX file; no application module, native service or network is loaded.
test("boot read failures are read-only and retryable; stale reloads cannot replace edits", async (t) => {
  const env = await createDomTestEnv();
  const { React, act } = env;
  const noop = () => {};
  const pass = ({ children }) => children;
  const defaults = { locale: "en-US", theme: "light", system: { workdir: "" },
    customSettings: { chatTranscript: {} }, retryErrorSettings: {}, updates: {}, skills: { enabled: false } };
  const saved = { ...defaults, locale: "zh-CN", system: { workdir: "stored" }, skills: { selected: ["stored-skill"] } };
  let read = async () => { throw Error("settings unavailable"); };
  let boot, chat, action, finishReload;
  const writes = [], syncs = [];
  const mocks = {
    react: React, "react/jsx-runtime": jsxRuntime,
    "./lib/settings": { getDefaultSettings: () => defaults, normalizeSettings: (s) => s,
      resolveWorkspaceProjects: (s) => s, resolveEffectiveTheme: () => "light", THEME_OPTIONS: ["dark"] },
    "./lib/settings/storage": { loadPersistedSettingsWithDefaults: () => read(), persistSettings: async (prev, next) => { writes.push({ prev, next }); return {}; } },
    "./lib/settings/legacyProviderImport": { rejectedLegacyProviders: () => [], subscribeRejectedLegacyProviders: () => noop },
    "./lib/settings/errors": { getSettingsErrorMessage: (e) => e.message },
    "./agent-ui-adapters/kbrainSkills": { kbrainSkillsAdapter: { list: async () => { throw Error("skills unavailable"); } } },
    "./lib/kbrain/workspaceSkills": { syncWorkspaceSkillsOverridesOnce: async (s) => { syncs.push(s); } },
    "@liveagent/app/shims/tauriCore": { invoke: async () => false },
    "@liveagent/app/shims/tauriEvent": { listen: async (event, cb) => { if (event === "app:action") action = cb; return noop; } },
    "@liveagent/ui/components/AppErrorBoundary": { AppErrorBoundary: pass },
    "@liveagent/ui/components/chat/processDisclosure": { ProcessDisclosureProvider: pass },
    "@liveagent/ui/i18n/index": { LocaleContext: React.createContext(null), t: (key) => key, useLocaleContextValue: noop },
    "@liveagent/ui/lib/settings/useSettingsOverlay": { useSettingsOverlay: () => ({ openSettingsOverlay: noop }) },
    "@liveagent/ui/components/ui/confirm-dialog": { useConfirmDialog: () => ({}) },
    "./components/input-context-menu/NativeInputContextMenu": { useNativeInputContextMenu: () => ({}) },
    "./components/app/AppBootShell": { AppBootShell(props) { boot = props; return null; } },
    "./components/cron/CronPromptRunner": { CronPromptRunner: () => null },
    "@liveagent/ui/lib/automation/index": { initAutomation: noop },
    "./pages/ChatPage": { ChatPage(props) { chat = props; return null; } },
    "./lib/host": { isKBrainBrowserHost: () => true },
  };
  // Unrelated chrome, notifications, model catalogs and scheduled jobs are inert.
  const inert = new Proxy({}, { get: () => noop });
  const source = readFileSync(new URL("../../src/App.tsx", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "tsx", jsx: "automatic", format: "cjs",
    supported: { "dynamic-import": false }, define: { "import.meta.env": "{}", __LIVEAGENT_APP_VERSION__: '"test"' } });
  const module = { exports: {} };
  compileFunction(code, ["module", "require"])(module, (name) => mocks[name] ?? inert);
  const root = env.createRoot(document.createElement("div"));
  t.after(async () => { await act(async () => root.unmount()); env.cleanup(); });
  await act(async () => root.render(React.createElement(module.exports.default)));
  assert.equal(chat, undefined);
  assert.equal(boot.stall.message, "settings unavailable");
  await act(async () => action({ payload: { action: "set-theme", value: "dark" } }));
  assert.equal(writes.length, 0);
  read = async () => ({ settings: saved, defaultWorkdir: "runtime" });
  await act(async () => boot.stall.onAction());
  assert.equal(chat.settings.locale, saved.locale);
  assert.deepEqual(chat.settings.skills, saved.skills);
  assert.equal(chat.settings.system.workdir, "stored");
  assert.equal(syncs.length, 0);
  read = () => new Promise((resolve) => { finishReload = resolve; });
  await act(async () => chat.onOpenSettings());
  await act(async () => chat.setSettings((s) => ({ ...s, theme: "dark" })));
  await act(async () => finishReload({ settings: saved, defaultWorkdir: "obsolete" }));
  assert.equal(chat.settings.theme, "dark");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].prev, saved);
});
