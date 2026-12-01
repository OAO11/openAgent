import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "../helpers/load-ts-module.mjs";

const loader = createTsModuleLoader();
const { adoptRestoredSystem, consumeRestoredSystem } = loader.loadModule("src/lib/backup/restoredSystem.ts");

test("adopting a committed system patch consumes only that update's save", async () => {
  const prev = { system: { workdir: "fixture", executionMode: "chat" }, customProviders: [] };
  const next = adoptRestoredSystem(prev, { executionMode: "tools" });
  assert.equal(next.system.workdir, "fixture");
  assert.equal(next.system.executionMode, "tools");
  assert.equal(next.customProviders, prev.customProviders);
  assert.equal(consumeRestoredSystem(next), false);
  const { persistSettings } = loader.loadModule("src/lib/settings/storage.ts");
  assert.deepEqual(Object.keys(await persistSettings(prev, next)), []);
  assert.equal(consumeRestoredSystem(prev), false);
});
