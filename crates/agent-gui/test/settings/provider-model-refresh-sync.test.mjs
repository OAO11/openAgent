import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createDomTestEnv } from "../helpers/dom-test-env.mjs";

let vm;
let discover;
const env = await createDomTestEnv({
  mocks: {
    [fileURLToPath(new URL("../../../agent-ui/src/pages/settings/ProviderModalView.tsx", import.meta.url))]: {
      ProviderModalView: ({ viewModel }) => { vm = viewModel; return null; },
    },
    "@liveagent/adapters/providerSettings": {
      providerCredentialsRedacted: true,
      revealStoredProviderApiKey: async () => "",
      discoverProviderModels: (request) => discover(request),
    },
    "@liveagent/ui/i18n/index": { useLocale: () => ({ t: (key) => key }) },
    "@liveagent/app/lib/providers/usageQuery": { testProviderUsage: async () => null },
    "@liveagent/ui/lib/models/thinkingLive": { loadThinkingLiveSupplement: async () => {} },
    "../../src-tauri/icons/custom/ccswitch.png": { default: "ccswitch.png" },
    "../../src-tauri/icons/custom/cherrystudio.png": { default: "cherrystudio.png" },
  },
});
const { ProviderModal } = env.loadModule("@liveagent/ui/pages/settings/ProviderModal.tsx");
const { mergeFetchedModels } = env.loadModule("@liveagent/ui/pages/settings/providerUtils.ts");
const model = { contextWindow: 200000, maxOutputToken: 8192, limitsSource: "provider" };
const ids = ["one", "two", "three", "four", "retired-five", "retired-six"];
const provider = {
  id: "relay", name: "Relay", type: "codex", baseUrl: "https://fixture.invalid/v1",
  apiKey: "", apiKeyConfigured: true,
  models: ids.map((id) => ({ ...model, id })),
  activeModels: ["one", "retired-five"],
  modelOrder: [...ids].reverse(),
};
const upstream = provider.models.slice(0, 4);
const modelIds = (models) => Array.from(models, (item) => item.id);

async function open(initialData = provider, refreshMode = "manual") {
  discover = async () => structuredClone(upstream);
  let saved;
  const root = env.createRoot(document.body.appendChild(document.createElement("div")));
  await env.act(async () => root.render(env.React.createElement(ProviderModal, {
    providerType: "codex", initialData: structuredClone(initialData),
    onSave: (data) => { saved = data; }, onClose: () => {},
  })));
  return {
    saved: () => saved,
    refresh: () => env.act(async () => {
      if (refreshMode === "automatic") await new Promise((resolve) => setTimeout(resolve, 1000));
      else vm.handleRefresh();
    }),
    close: () => env.act(async () => root.unmount()),
  };
}

for (const refreshMode of ["manual", "automatic"]) {
  test(`${refreshMode} refresh synchronizes six models to four and cleans selection, order and removed drafts`, async () => {
    const view = await open(provider, refreshMode);
    try {
      await env.act(async () => vm.openModelSettings("retired-five"));
      await env.act(async () => vm.setEditingModel((draft) => ({ ...draft, contextWindow: "invalid" })));
      await view.refresh();
      assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
      assert.deepEqual(Array.from(vm.activeModels), ["one"]);
      assert.equal(vm.editingModel.model.id, "one");
      await env.act(async () => vm.handleSave());
      assert.deepEqual(modelIds(view.saved().models), ids.slice(0, 4));
      assert.deepEqual(Array.from(view.saved().activeModels), ["one"]);
      assert.deepEqual(Array.from(view.saved().modelOrder), ["four", "three", "two", "one"]);
    } finally { await view.close(); }
  });

  test(`${refreshMode} refresh keeps user limits, capabilities, disabled models and pending edits for surviving models`, async () => {
    const custom = { ...provider.models[0], limitsSource: "user", contextWindow: 1000000,
      supports1M: true, inputModalities: ["text", "image"], promptCacheHintMode: "auto" };
    const view = await open({ ...provider, models: [custom, ...provider.models.slice(1)] }, refreshMode);
    try {
      await env.act(async () => vm.openModelSettings("one"));
      await env.act(async () => vm.setEditingModel((draft) => ({ ...draft, maxOutputToken: "16384" })));
      discover = async () => [...upstream, { ...model, id: "new-model" }, upstream[0]];
      await view.refresh();
      assert.deepEqual(modelIds(vm.models), [...ids.slice(0, 4), "new-model"]);
      assert.equal(vm.models[0].contextWindow, 1000000);
      assert.equal(vm.models[0].supports1M, true);
      assert.deepEqual(Array.from(vm.models[0].inputModalities), ["text", "image"]);
      assert.equal(vm.models[0].promptCacheHintMode, "auto");
      assert.equal(vm.editingModel.maxOutputToken, "16384");
      assert.deepEqual(Array.from(vm.activeModels), ["one"]);
      await env.act(async () => vm.handleSave());
      assert.equal(view.saved().models[0].maxOutputToken, 16384);
    } finally { await view.close(); }
  });

  test(`failed ${refreshMode} refresh preserves the model list, activation and draft`, async () => {
    const view = await open(provider, refreshMode);
    try {
      const draft = vm.editingModel;
      discover = async () => { throw new Error("model discovery failed (HTTP 502)"); };
      await view.refresh();
      assert.deepEqual(modelIds(vm.models), ids);
      assert.deepEqual(Array.from(vm.activeModels), provider.activeModels);
      assert.equal(vm.editingModel, draft);
      assert.equal(vm.fetchError, "model discovery failed (HTTP 502)");
    } finally { await view.close(); }
  });

  test(`a successful empty ${refreshMode} refresh removes all models and permits saving`, async () => {
    const view = await open(provider, refreshMode);
    try {
      discover = async () => [];
      await view.refresh();
      assert.equal(vm.models.length, 0);
      assert.equal(vm.activeModels.size, 0);
      assert.equal(vm.editingModel, null);
      await env.act(async () => vm.handleSave());
      assert.equal(view.saved().models.length, 0);
      assert.equal(view.saved().activeModels.length, 0);
    } finally { await view.close(); }
  });
}

test("out-of-order manual refresh results cannot restore retired models", async () => {
  const view = await open();
  try {
    let resolveOld;
    discover = () => new Promise((resolve) => { resolveOld = resolve; });
    await view.refresh();
    discover = async () => structuredClone(upstream);
    await view.refresh();
    await env.act(async () => resolveOld(provider.models));
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
    assert.equal(vm.fetchingModels, false);
  } finally { await view.close(); }
});

test("opening a provider synchronizes models without a manual refresh or an implicit save", async () => {
  const view = await open();
  try {
    let calls = 0;
    discover = async () => {
      calls += 1;
      return structuredClone(upstream);
    };
    await env.act(async () => new Promise((resolve) => setTimeout(resolve, 1000)));
    assert.equal(calls, 1);
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
    assert.deepEqual(Array.from(vm.activeModels), ["one"]);
    assert.equal(view.saved(), undefined, "discovery only updates the open editor until Save");
    await env.act(async () => vm.handleSave());
    assert.deepEqual(modelIds(view.saved().models), ids.slice(0, 4));
    assert.deepEqual(Array.from(view.saved().modelOrder), ["four", "three", "two", "one"]);
    assert.equal(view.saved().apiKey, "");
    assert.equal(view.saved().apiKeyConfigured, true);
  } finally { await view.close(); }
});

test("manual refresh cancels pending automatic discovery", async () => {
  const view = await open();
  try {
    let calls = 0;
    discover = async () => {
      calls += 1;
      return structuredClone(upstream);
    };
    await view.refresh();
    await env.act(async () => new Promise((resolve) => setTimeout(resolve, 1000)));
    assert.equal(calls, 1);
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
  } finally { await view.close(); }
});

test("a late automatic refresh cannot undo a newer manual refresh", async () => {
  const view = await open();
  try {
    let resolveAutomatic;
    discover = () => new Promise((resolve) => { resolveAutomatic = resolve; });
    await env.act(async () => new Promise((resolve) => setTimeout(resolve, 1000)));
    assert.equal(typeof resolveAutomatic, "function", "automatic discovery is already in flight");
    discover = async () => structuredClone(upstream);
    await view.refresh();
    await env.act(async () => resolveAutomatic(provider.models));
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
    assert.deepEqual(Array.from(vm.activeModels), ["one"]);
    assert.equal(vm.fetchingModels, false);
  } finally { await view.close(); }
});

test("saved synchronization survives settings serialization and reopening without stale model choices", async () => {
  const settings = env.loadModule("src/lib/settings/index.ts");
  const { buildModelOptions } = env.loadModule("@liveagent/ui/lib/models/modelOptions.ts");
  const { customProviderFromKBrain, kBrainSettingsUpdateFromAppSettings } = env.loadModule("src/lib/kbrain/providerSettings.ts");
  const initial = settings.normalizeSettings({
    customProviders: [provider],
    selectedModel: { customProviderId: provider.id, model: "retired-five" },
  });
  const view = await open();
  let loaded;
  try {
    await view.refresh();
    await env.act(async () => vm.handleSave());
    const next = settings.updateCustomProviders(initial, [{ ...view.saved(), id: provider.id }]);
    assert.notEqual(next.selectedModel?.model, "retired-five");
    assert.deepEqual(Array.from(buildModelOptions(next), (option) => option.model), ["one"]);
    const update = kBrainSettingsUpdateFromAppSettings(initial, next);
    assert.deepEqual(modelIds(update.providers[0].models), ids.slice(0, 4));
    assert.equal(Object.hasOwn(update.providers[0], "apiKey"), false);
    loaded = customProviderFromKBrain({ ...update.providers[0], apiKeyConfigured: true });
    assert.deepEqual(modelIds(loaded.models), ids.slice(0, 4));
  } finally { await view.close(); }
  const reopened = await open(loaded);
  try {
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
    assert.deepEqual(Array.from(vm.activeModels), ["one"]);
    await reopened.refresh();
    assert.deepEqual(modelIds(vm.models), ids.slice(0, 4));
  } finally { await reopened.close(); }
});

test("import merging still preserves existing models absent from discovery", () => {
  const result = mergeFetchedModels(upstream, provider.models);
  assert.deepEqual(modelIds(result), ids);
});
