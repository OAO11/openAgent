import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { buildTempRoot, ensureBuildTemp } from "../build-temp.mjs";
import { test } from "node:test";
import { buildSource } from "./build-kbrain-source.mjs";
import { readLock, resolveTarget } from "./prepare-kbrain.mjs";

test("source build pins checkout and hashes both sidecars", async () => {
  const output = await mkdtemp(join(ensureBuildTemp(), "kbrain-build-test-"));
  try {
    const lock = await readLock();
    const calls = [];
    const record = await buildSource({ output, sourceDir: output, run(command, args, options) {
      calls.push({ command, args, options });
      if (command === "git" && args.includes("rev-parse")) return lock.sourceRevision;
      if (command === "go") writeFileSync(args[args.indexOf("-o") + 1], args.at(-1));
    } });
    assert.equal(calls[1].args.at(-1), lock.sourceRevision);
    assert.equal(record.releaseTag, lock.releaseTag);
    const flags = calls.find(call => call.command === "go").args;
    assert.ok(flags[flags.indexOf("-ldflags") + 1].includes(`main.version=${lock.releaseTag}`));
    assert.deepEqual(record.patches, lock.patches);
    assert.equal(calls.filter(call => call.command === "git" && call.args.includes("apply")).length, (lock.patches?.length ?? 0) * 2);
    assert.equal(calls.find(call => call.command === "go").options.env.CGO_ENABLED, "0");
    assert.deepEqual(calls.filter(c => c.command === "go").map(c => c.args.at(-1)), ["./cmd/kn", "./cmd/k-brain-computer"]);
    assert.match(record.platforms[resolveTarget()].sha256.backend, /^[a-f0-9]{64}$/);
    assert.deepEqual(JSON.parse(await readFile(join(output, "kbrain-artifact.json"))), record);
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("failed build removes stale artifact receipt", async () => {
  const output = await mkdtemp(join(ensureBuildTemp(), "kbrain-build-fail-"));
  try {
    await writeFile(join(output, "kbrain-artifact.json"), "{}");
    await assert.rejects(buildSource({ output, run() { throw new Error("checkout failed"); } }), /checkout failed/);
    await assert.rejects(readFile(join(output, "kbrain-artifact.json")), { code: "ENOENT" });
  } finally { await rm(output, { recursive: true, force: true }); }
});

test("source-build tests isolate application state while preserving compiler caches", async (t) => {
  const output = await mkdtemp(join(ensureBuildTemp(), "kbrain-build-isolated-"));
  const saved = process.env.LIVEAGENT_HOME;
  process.env.LIVEAGENT_HOME = "installed-profile";
  t.after(async () => {
    if (saved === undefined) delete process.env.LIVEAGENT_HOME;
    else process.env.LIVEAGENT_HOME = saved;
    await rm(output, { recursive: true, force: true });
  });
  const lock = await readLock();
  const tests = [];
  const testCommands = [];
  let scratch;
  await buildSource({ output, test: true, run(command, args, options) {
    if (!scratch) scratch = dirname(args.at(-1)); // git clone destination: <private>/source
    assert.equal(dirname(scratch), buildTempRoot);
    assert.ok(existsSync(scratch));
    for (const key of ["TEMP", "TMP", "TMPDIR", "GOTMPDIR"]) assert.equal(options.env[key], scratch, `${command} ${args[0]}: ${key}`);
    if (command === "git" && args.includes("rev-parse")) return lock.sourceRevision;
    if (command === "go" && args[0] === "env") return JSON.stringify({ GOCACHE: "compiler-cache", GOPATH: "module-cache", GOMODCACHE: "module-cache/pkg/mod" });
    if (command === "go" && args[0] === "test") { tests.push(options.env); testCommands.push(args); }
    if (command === "go" && args[0] === "build") writeFileSync(args[args.indexOf("-o") + 1], args.at(-1));
  } });
  assert.equal(existsSync(scratch), false);
  assert.ok(tests.length >= 3);
  const backendTests = testCommands.find((args) => args.includes("./internal/backend"));
  const filter = new RegExp(backendTests[backendTests.indexOf("-run") + 1]);
  assert.ok(filter.test("TestInterruptedSubagentTerminalWaitsForSettlement"));
  assert.ok(filter.test("TestOpenAgentJoinedSubagentsFinishBeforeTerminal"));
  for (const name of [
    "TestChildSessionInheritsParentSessionDenyRule",
    "TestChildSessionInheritsLiveAncestorRules",
    "TestChildPermissionRechecksAncestorRuleBeforeRegisteringWaiter",
    "TestChildRunOptionsInheritPermissions",
    "TestReadOnlyRoleDoesNotOfferClientToolsByName",
    "TestStartSessionSuggestedAsksInFullAccessAndChildKeepsOptions",
    "TestStoppedChildReportRunHoldsUntilUserRun",
    "TestStopEndsNamedRoles",
    "TestChildReportDelegatedTaskStartsParentRun",
  ]) assert.ok(filter.test(name), `Release must exercise upstream integration: ${name}`);
  for (const env of tests) {
    assert.equal(env.LIVEAGENT_HOME, "");
    assert.equal(env.K_BRAIN_HOME, "");
    assert.equal(env.GOCACHE, join(buildTempRoot, "go", "build"));
    assert.notEqual(env.HOME, process.env.HOME);
    assert.equal(env.HOME, env.USERPROFILE);
    assert.equal(env.OPENAGENT_DATA_DIR, env.HOME);
    assert.equal(env.OPENAGENT_IMAGE_RENDERER_EXE, "");
  }
});

test("a mismatched source tag cannot claim a stable version", async () => {
  const output = await mkdtemp(join(ensureBuildTemp(), "kbrain-tag-mismatch-"));
  try {
    let built = false;
    await assert.rejects(buildSource({ output, run(command, args) {
      if (command === "git" && args.includes("rev-parse")) return "0".repeat(40);
      if (command === "go") built = true;
    } }), /release tag does not match/);
    assert.equal(built, false);
  } finally { await rm(output, { recursive: true, force: true }); }
});
