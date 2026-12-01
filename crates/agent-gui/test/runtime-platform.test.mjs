import assert from "node:assert/strict";
import test from "node:test";
import { createTsModuleLoader } from "./helpers/load-ts-module.mjs";

test("the desktop host platform is fixed, without probing the browser or backend", () => {
  const loader = createTsModuleLoader();
  assert.equal(loader.loadModule("src/lib/runtimePlatform.ts").RUNTIME_PLATFORM, "windows");
});
