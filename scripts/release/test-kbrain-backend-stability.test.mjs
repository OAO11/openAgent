import assert from "node:assert/strict";
import { join } from "node:path";
import { buildTempRoot } from "../build-temp.mjs";
import test from "node:test";
import { backendStabilityCommands, backendStabilityEnvironment, runBackendStability, skippedMemoryStressTests } from "./test-kbrain-backend-stability.mjs";

test("backend stability runs actual Go packages serially, not a textual patch assertion", () => {
  const [command] = backendStabilityCommands();
  assert.deepEqual(command.slice(0, 6), ["test", "-p", "1", "./internal/ai", "./internal/agent", "./internal/backend"]);
  assert.equal(command.at(-1), skippedMemoryStressTests);
  assert.ok(command.includes("-count=1"));
});

test("full regression covers the entire Go module and optional build covers both binaries", () => {
  const commands = backendStabilityCommands({ full: true, build: true, artifact: "artifact" });
  assert.ok(commands[0].includes("./..."));
  assert.equal(commands.length, 3);
  for (const command of commands.slice(1)) assert.deepEqual(command.slice(0, 3), ["build", "-p", "1"]);
  assert.equal(commands[1].at(-1), "./cmd/kn");
  assert.equal(commands[2].at(-1), "./cmd/k-brain-computer");
});

test("runner clears inherited application state and bounds git discovery", () => {
  const keys = ["OPENAGENT_DATA_DIR", "OPENAGENT_HOME", "OPENAGENT_DEV_HOME", "OPENAGENT_CONFIG_DIR"];
  const parent = Object.fromEntries(keys.map((key) => [key, "installed-profile"]));
  parent.K_BRAIN_HOME = parent.LIVEAGENT_HOME = "installed-profile";
  parent.OPENAGENT_BUILTIN_PROMPTS = "installed-prompts";
  parent.LIVEAGENT_BACKEND_TOKEN = "host-token";
  parent.OPENAGENT_IMAGE_RENDERER_EXE = "installed-renderer";
  parent.APPDATA = parent.LOCALAPPDATA = parent.XDG_CONFIG_HOME = "real-profile";
  const env = backendStabilityEnvironment({ ...parent, GOCACHE: 'old-cache' }, "isolated-state", "isolated-home");
  for (const key of keys) assert.equal(env[key], "isolated-home");
  assert.equal(env.K_BRAIN_HOME, "");
  assert.equal(env.LIVEAGENT_HOME, "");
  for (const key of ["TEMP", "TMP", "TMPDIR", "GOTMPDIR"]) assert.equal(env[key], "isolated-state");
  assert.equal(env.GIT_CEILING_DIRECTORIES, "isolated-state");
  assert.equal(env.GOCACHE, join(buildTempRoot, "go", "build"));
  assert.equal(env.OPENAGENT_BUILTIN_PROMPTS, undefined);
  assert.equal(env.LIVEAGENT_BACKEND_TOKEN, undefined);
  assert.equal(env.OPENAGENT_IMAGE_RENDERER_EXE, "");
  for (const key of ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) assert.ok(env[key].startsWith("isolated-home"));
  assert.equal(parent.OPENAGENT_DATA_DIR, "installed-profile");
});

test("runner requires an explicit local source checkout", () => {
  assert.throws(() => runBackendStability([]), /--source/);
  assert.throws(() => backendStabilityCommands({ build: true }), /artifact/);
});
