import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { root } from "./prepare-kbrain.mjs";

const target = "x86_64-pc-windows-msvc";
const hash = (data) => createHash("sha256").update(data).digest("hex");

test("prepare CLI builds a cold patched artifact when the builder imports preparation helpers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openagent-cold-prepare-"));
  try {
    const scripts = join(directory, "scripts", "release");
    const patches = join(directory, "patches", "kbrain");
    await mkdir(scripts, { recursive: true });
    await mkdir(patches, { recursive: true });
    await writeFile(join(scripts, "prepare-kbrain.mjs"), await readFile(join(root, "scripts/release/prepare-kbrain.mjs")));
    const patch = "cold-build fixture\n";
    await writeFile(join(patches, "openagent-fixture.patch"), patch);
    const lock = {
      schemaVersion: 1,
      repository: "https://github.com/Stack-Cairn/K-brain",
      sourceRevision: "1".repeat(40),
      protocol: "kbrain.agent.v1",
      requiredBackendFlags: ["-parent-stdio"],
      patches: [{ file: "openagent-fixture.patch", sha256: hash(patch) }],
      platforms: {
        [target]: { goos: "windows", goarch: "amd64", assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" } },
        "aarch64-pc-windows-msvc": { goos: "windows", goarch: "arm64", assets: { backend: "k-brain-windows-arm64.exe", computer: "k-brain-computer-windows-arm64.exe" } },
      },
    };
    await writeFile(join(scripts, "kbrain.lock.json"), JSON.stringify(lock));
    await writeFile(join(scripts, "build-kbrain-source.mjs"), `
import { readLock, platformFor } from "./prepare-kbrain.mjs";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
export async function buildSource(options) {
  const lock = await readLock(options.lock);
  const platform = platformFor(lock, options.target);
  const sha256 = {};
  await mkdir(options.output, { recursive: true });
  for (const kind of ["backend", "computer"]) {
    const data = Buffer.from(kind + " cold artifact");
    await writeFile(join(options.output, platform.assets[kind]), data);
    sha256[kind] = createHash("sha256").update(data).digest("hex");
  }
  const record = { schemaVersion: 1, repository: lock.repository, sourceRevision: lock.sourceRevision, protocol: lock.protocol, patches: lock.patches, platforms: { [options.target]: { assets: platform.assets, sha256 } } };
  await writeFile(join(options.output, "kbrain-artifact.json"), JSON.stringify(record));
  return record;
}
`);
    const env = { ...process.env, CI: "true" };
    for (const key of ["LIVEAGENT_KBRAIN_BINARY", "LIVEAGENT_KBRAIN_COMPUTER_BINARY", "LIVEAGENT_KBRAIN_ARTIFACT_DIR"]) delete env[key];
    const runPrepare = (arch, ...extra) => spawnSync(process.execPath, [join(scripts, "prepare-kbrain.mjs"), "--target", arch, "--release", ...extra], { cwd: directory, env, encoding: "utf8", timeout: 10_000 });
    const run = runPrepare(target);
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /source-artifact/);
    const output = join(directory, "crates/agent-gui/src-tauri/binaries");
    assert.equal(await readFile(join(output, `k-brain-${target}.exe`), "utf8"), "backend cold artifact");
    assert.equal(await readFile(join(output, `k-brain-computer-${target}.exe`), "utf8"), "computer cold artifact");
    const receipt = JSON.parse(await readFile(join(output, `k-brain-${target}.exe.json`), "utf8"));
    assert.deepEqual(receipt.patches, lock.patches);
    assert.equal(receipt.origin, "source-artifact");

    const nextTarget = "aarch64-pc-windows-msvc";
    const cache = join(directory, ".liveagent/kbrain-artifact");
    const recordPath = join(cache, "kbrain-artifact.json");
    const original = await readFile(recordPath, "utf8");
    const explicit = runPrepare(nextTarget, "--artifact-dir", cache);
    assert.equal(explicit.status, 1, explicit.stderr);
    assert.match(explicit.stderr, /artifact asset\/target mismatch/);
    assert.equal(await readFile(recordPath, "utf8"), original);

    const switched = runPrepare(nextTarget);
    assert.equal(switched.status, 0, switched.stderr);
    const rebuilt = JSON.parse(await readFile(recordPath, "utf8"));
    assert.deepEqual(rebuilt.platforms[nextTarget].assets, lock.platforms[nextTarget].assets);
    const switchedReceipt = JSON.parse(await readFile(join(output, `k-brain-${nextTarget}.exe.json`), "utf8"));
    assert.equal(switchedReceipt.target, nextTarget);
    assert.deepEqual(switchedReceipt.assets, lock.platforms[nextTarget].assets);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release workflow prepares a source artifact before entering the signing step", async () => {
  const workflow = await readFile(join(root, ".github/workflows/desktop-release.yml"), "utf8");
  const sourceBuild = workflow.indexOf("node scripts/release/build-kbrain-source.mjs");
  const signedBuild = workflow.indexOf("- name: Build signed Setup");
  assert.ok(sourceBuild >= 0 && sourceBuild < signedBuild);
});
