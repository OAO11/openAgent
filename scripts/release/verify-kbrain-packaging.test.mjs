import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { ensureBuildTemp } from "../build-temp.mjs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyBundle, verifyPreparedBinaries, verifyTauriConfiguration } from "./verify-kbrain-packaging.mjs";
import { root } from "./prepare-kbrain.mjs";

const target = "x86_64-pc-windows-msvc";
const lock = join(root, "scripts/release/kbrain.lock.json");
const { sourceRevision: revision, releaseTag, patches } = JSON.parse(await readFile(lock, "utf8"));

function sha256(data) { return createHash("sha256").update(data).digest("hex"); }

async function executable(path, data) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, data);
  await chmod(path, 0o755);
}

test("Tauri base and release configs retain both external binaries and preparation hooks", async () => {
  const result = await verifyTauriConfiguration();
  assert.deepEqual(result.externalBin, ["../../../../tmp/kbrain/binaries/k-brain", "../../../../tmp/kbrain/binaries/k-brain-computer"]);
  assert.match(result.beforeDevCommand, /prepare:kbrain/);
  assert.match(result.beforeBuildCommand, /prepare:kbrain/);
});

test("Windows release uses the shared signed NSIS build and existing tag", async () => {
  const workflow = await readFile(join(root, ".github/workflows/desktop-release.yml"), "utf8");
  const config = JSON.parse(await readFile(join(root, "crates/agent-gui/src-tauri/tauri.windows.release.conf.json"), "utf8"));
  assert.match(workflow, /runs-on: windows-latest/);
  assert.match(workflow, /ref: \$\{\{ inputs\.tag \}\}/);
  assert.match(workflow, /run: \.\/scripts\/release\/build-windows\.ps1 -Tag \$env:RELEASE_TAG/);
  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.deepEqual(config.bundle.targets, ["nsis"]);
  assert.equal(config.bundle.createUpdaterArtifacts, true);
});

test("signed artifact uploads use a resolved Windows directory without parent traversal", async () => {
  for (const file of ["desktop-release.yml", "kbrain-upstream.yml"]) {
    const workflow = await readFile(join(root, ".github/workflows", file), "utf8");
    const path = /name: openAgent-Windows-x64\s+path: ([^\r\n]+)/.exec(workflow)?.[1];
    assert.equal(path, "${{ steps.signed_artifacts.outputs.directory }}/*", file);
    assert.match(workflow, /Resolve-Path -LiteralPath "\.\.\/tmp\/result\/releases\/\$env:RELEASE_TAG"/);
  }
});

test("release delegates K-brain to locked preparation and verifies the signed artifact", async () => {
  const workflow = await readFile(join(root, ".github/workflows/desktop-release.yml"), "utf8");
  const build = await readFile(join(root, "scripts/release/build-windows.ps1"), "utf8");
  assert.doesNotMatch(workflow, /kbrain-backend:|kbrain-source-|go build|KBRAIN_REPO_ROOT|git clone.*K-brain/);
  assert.match(workflow, /uses: actions\/setup-go@v6\s+with:\s+go-version: '1\.27\.0'/);
  assert.match(build, /node scripts\/release\/prepare-kbrain\.mjs --release/);
  assert.match(build, /node scripts\/release\/verify-updater-artifact\.mjs/);
  assert.match(build, /if \(\$LASTEXITCODE -ne 0\) \{ throw 'Locked K-brain preparation failed'/);
  assert.match(build, /if \(\$LASTEXITCODE -ne 0\) \{ throw 'Updater signature verification failed'/);
  const ci = await readFile(join(root, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /scripts\/release\/verify-kbrain-packaging\.test\.mjs/);
});

test("prepared backend and computer helper receipts use the locked target and checksums", async () => {
  const directory = await mkdtemp(join(ensureBuildTemp(), "liveagent-kbrain-package-"));
  try {
    const backend = Buffer.from("backend fixture");
    const computer = Buffer.from("computer fixture");
    const backendName = `k-brain-${target}.exe`;
    const computerName = `k-brain-computer-${target}.exe`;
    await executable(join(directory, backendName), backend);
    await executable(join(directory, computerName), computer);
    await writeFile(join(directory, `${backendName}.json`), JSON.stringify({
      sourceRevision: revision, releaseTag, patches,
      protocol: "kbrain.agent.v1",
      target,
      assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" },
      sha256: { backend: sha256(backend), computer: sha256(computer) },
    }));
    const result = await verifyPreparedBinaries({ binaryDir: directory, target, lock });
    assert.equal(await readFile(result.computer, "utf8"), "computer fixture");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("packaging rejects a non-x64 target before reading sidecars", async () => {
  await assert.rejects(verifyBundle(".", "aarch64-pc-windows-msvc", lock), /Unsupported K-brain target/);
});

test("verifies the Windows portable layout and rejects duplicate backend files", async () => {
  const directory = await mkdtemp(join(ensureBuildTemp(), "liveagent-kbrain-portable-"));
  const windowsLock = join(directory, "windows-lock.json");
  try {
    const manifest = JSON.parse(await readFile(lock, "utf8"));
    await writeFile(windowsLock, JSON.stringify(manifest));
    const bundle = join(directory, "LiveAgent");
    await mkdir(bundle, { recursive: true });
    const backend = Buffer.from("portable backend");
    const computer = Buffer.from("portable computer");
    await executable(join(bundle, "k-brain.exe"), backend);
    await executable(join(bundle, "k-brain-computer.exe"), computer);
    const result = await verifyBundle(directory, "x86_64-pc-windows-msvc", windowsLock, { hashes: { backend: sha256(backend), computer: sha256(computer) } });
    assert.equal(result.backend, join(bundle, "k-brain.exe"));
    await assert.rejects(() => verifyBundle(directory, target, windowsLock, { hashes: { backend: sha256(computer), computer: sha256(computer) } }), /SHA-256/);
    await executable(join(directory, "duplicate", "k-brain.exe"), backend);
    await assert.rejects(() => verifyBundle(directory, "x86_64-pc-windows-msvc", windowsLock, { hashes: { backend: sha256(backend), computer: sha256(computer) } }), /exactly one backend and one computer/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
