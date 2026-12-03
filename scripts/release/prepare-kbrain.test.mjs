import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { access, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { newBuildTemp } from "../build-temp.mjs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { platformFor, readLock, resolveTarget, root } from "./prepare-kbrain.mjs";

process.env.LIVEAGENT_KBRAIN_DOWNLOAD_RETRY_DELAY_MS = "0";

const revision = "e6743be5600046f5c0fb3db256dbf2c49abf66af";
const baseLock = {
  schemaVersion: 1,
  repository: "https://github.com/Stack-Cairn/K-brain",
  sourceRevision: revision,
  protocol: "kbrain.agent.v1",
  requiredBackendFlags: ["-parent-stdio"],
  artifactPrefix: "kbrain-source-",
  platforms: {
    "x86_64-pc-windows-msvc": { goos: "windows", goarch: "amd64", assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" } },
  },
  downloads: {},
};
const temporaryDirectories = [];
const workspace = newBuildTemp("prepare-workspace-");
after(() => rm(workspace, { recursive: true, force: true }));
const checkout = join(workspace, "checkout");
await mkdir(join(checkout, "scripts/release"), { recursive: true });
for (const file of ["scripts/build-temp.mjs", "scripts/release/prepare-kbrain.mjs"]) {
  await copyFile(join(root, file), join(checkout, file));
}
await cp(join(root, "patches/kbrain"), join(checkout, "patches/kbrain"), { recursive: true });
const previousWorkspace = process.env.OPENAGENT_BUILD_WORKSPACE;
let prepare;
try {
  process.env.OPENAGENT_BUILD_WORKSPACE = workspace;
  ({ prepare } = await import(pathToFileURL(join(checkout, "scripts/release/prepare-kbrain.mjs")).href));
} finally {
  if (previousWorkspace === undefined) delete process.env.OPENAGENT_BUILD_WORKSPACE;
  else process.env.OPENAGENT_BUILD_WORKSPACE = previousWorkspace;
}

async function fixtureLock(overrides = {}) {
  const directory = newBuildTemp("liveagent-kbrain-test-");
  temporaryDirectories.push(directory);
  const path = join(directory, "lock.json");
  await writeFile(path, JSON.stringify({ ...baseLock, ...overrides }));
  return { directory, path };
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

let server;
let requests = 0;
function startServer(body, status = 200, failFirst = 0, failStatus = 504) {
  return new Promise((resolve) => {
    server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(requests <= failFirst ? failStatus : status);
      response.end(requests <= failFirst ? "gateway timeout" : body);
    }).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}/k-brain`));
  });
}

afterEach(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  server = undefined;
  requests = 0;
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});


test("maps the supported Tauri targets and rejects unsupported targets", () => {
  for (const unsupported of ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "aarch64-pc-windows-msvc"]) {
    assert.throws(() => resolveTarget(unsupported), /Unsupported K-brain target/);
    assert.throws(() => resolveTarget(undefined, { CARGO_BUILD_TARGET: unsupported }), /Unsupported K-brain target/);
  }
  assert.throws(() => resolveTarget(undefined, {}, "win32", "arm64"), /Unsupported K-brain target/);
  assert.equal(resolveTarget(undefined, {}, "win32", "x64"), "x86_64-pc-windows-msvc");
  assert.throws(() => platformFor(baseLock, "aarch64-unknown-linux-gnu"), /Unsupported K-brain target/);
});

test("downloads a pinned HTTP fixture, verifies it, and reuses its checksum cache", async () => {
  const backendBody = Buffer.from("fixture k-brain backend and computer\n");
  const computerBody = backendBody;
  const backendUrl = await startServer(backendBody);
  const backendHash = sha256(backendBody);
  const computerHash = sha256(computerBody);
  const lock = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: backendUrl, computer: backendUrl }, sha256: { backend: backendHash, computer: backendHash } },
  } });
  const firstOutput = join(lock.directory, "first");
  const secondOutput = join(lock.directory, "second");
  const first = await prepare({ lock: lock.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: firstOutput });
  const second = await prepare({ lock: lock.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: secondOutput });
  const staleArtifact = join(lock.directory, "stale-artifact");
  await mkdir(staleArtifact);
  await writeFile(join(staleArtifact, "kbrain-artifact.json"), JSON.stringify({ sourceRevision: "stale" }));
  const release = await prepare({ lock: lock.path, target: "x86_64-pc-windows-msvc", artifactDir: staleArtifact, release: true, output: join(lock.directory, "release") });
  assert.equal(release.origin, "locked-download");
  assert.equal(release.sha256.backend, backendHash);
  assert.equal(requests, 2);
  assert.equal(await readFile(first.binary, "utf8"), backendBody.toString());
  assert.equal(await readFile(first.computerBinary, "utf8"), computerBody.toString());
  assert.equal(await readFile(second.computerBinary, "utf8"), computerBody.toString());
  assert.equal(first.sha256.computer, computerHash);
  for (const asset of Object.values(baseLock.platforms["x86_64-pc-windows-msvc"].assets)) {
    assert.deepEqual(await readFile(join(workspace, "tmp/kbrain/cache", backendHash, asset)), backendBody);
  }
});

test("uses an explicit absolute local development binary and refuses it for release", async () => {
  const lock = await fixtureLock();
  const local = join(lock.directory, "local-k-brain");
  await writeFile(local, "local fixture");
  const helper = join(lock.directory, "k-brain-computer-windows-x64.exe");
  await writeFile(helper, "local helper fixture");
  const output = join(lock.directory, "output");
  const options = { lock: lock.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output, localBinary: local, localComputerBinary: helper };
  // Overrides are a development-only path: the CI environment itself must refuse them,
  // so the development half runs with CI unset (the suite runs on CI too).
  const previousCI = process.env.CI;
  try {
    delete process.env.CI;
    const result = await prepare(options);
    assert.equal(result.origin, "development-override");
    process.env.CI = "true";
    await assert.rejects(() => prepare(options), /forbidden/);
  } finally {
    if (previousCI === undefined) delete process.env.CI;
    else process.env.CI = previousCI;
  }
  await assert.rejects(() => prepare({ ...options, release: true }), /forbidden/);
});

test("blocks checksum mismatches and failed downloads without leaving a runtime fallback", async () => {
  const body = Buffer.from("unexpected fixture binary\n");
  const url = await startServer(body);
  const mismatch = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: url, computer: url }, sha256: { backend: "0".repeat(64), computer: "0".repeat(64) } },
  } });
  const output = join(mismatch.directory, "output");
  await assert.rejects(() => prepare({ lock: mismatch.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output, release: true }), /SHA-256 mismatch/);
  await assert.rejects(() => access(join(output, "k-brain-x86_64-pc-windows-msvc.exe")));
  await new Promise((resolve) => server.close(resolve));
  server = undefined;
  const failed = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: url, computer: url }, sha256: { backend: "0".repeat(64), computer: "0".repeat(64) } },
  } });
  await assert.rejects(() => prepare({ lock: failed.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: join(failed.directory, "output") }), /download failed|fetch failed|ENOTFOUND|network/i);
  const noDownloads = await fixtureLock();
  await assert.rejects(() => prepare({ lock: noDownloads.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: join(noDownloads.directory, "output") }), /No pinned K-brain backend and computer artifacts/);
});

test("retries transient 5xx download failures but not 4xx answers", async () => {
  const body = Buffer.from("fixture k-brain after a gateway timeout\n");
  const hash = sha256(body);
  const url = await startServer(body, 200, 2);
  const flaky = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: url, computer: url }, sha256: { backend: hash, computer: hash } },
  } });
  const prepared = await prepare({ lock: flaky.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: join(flaky.directory, "output"), release: true });
  assert.equal(prepared.sha256.backend, hash);
  assert.equal(requests, 4); // two 504s, then the backend and the computer binary
  await new Promise((resolve) => server.close(resolve));
  requests = 0;

  const missingUrl = await startServer(body, 404);
  const missing = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: missingUrl, computer: missingUrl }, sha256: { backend: "1".repeat(64), computer: "1".repeat(64) } },
  } });
  await assert.rejects(() => prepare({ lock: missing.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: join(missing.directory, "output") }), /HTTP 404/);
  assert.equal(requests, 1);
  await new Promise((resolve) => server.close(resolve));
  requests = 0;

  const downUrl = await startServer(body, 200, 99, 503);
  const down = await fixtureLock({ downloads: {
    "x86_64-pc-windows-msvc": { sourceRevision: revision, assets: { backend: "k-brain-windows-x64.exe", computer: "k-brain-computer-windows-x64.exe" }, urls: { backend: downUrl, computer: downUrl }, sha256: { backend: "2".repeat(64), computer: "2".repeat(64) } },
  } });
  await assert.rejects(() => prepare({ lock: down.path, target: "x86_64-pc-windows-msvc", artifactDir: false, output: join(down.directory, "output") }), /HTTP 503/);
  assert.equal(requests, 6);
});

test("rejects an invalid lock before downloading", async () => {
  const lock = await fixtureLock({ sourceRevision: "not-a-revision" });
  await assert.rejects(() => readLock(lock.path), /Invalid K-brain lock/);
});


test("local artifact records require valid SHA-256 for both sidecars", async () => {
  const { patches } = await readLock();
  const lock = await fixtureLock({ patches });
  const target = "x86_64-pc-windows-msvc";
  const { assets } = baseLock.platforms[target];
  const output = join(lock.directory, "output");
  const options = { lock: lock.path, target, artifactDir: lock.directory, output };
  const hashes = {};
  for (const kind of ["backend", "computer"]) {
    await writeFile(join(lock.directory, assets[kind]), kind);
    hashes[kind] = sha256(kind);
  }
  async function writeRecord(sha256) {
    await writeFile(join(lock.directory, "kbrain-artifact.json"), JSON.stringify({
      ...baseLock, patches, platforms: { [target]: { assets, sha256 } },
    }));
  }
  await writeRecord(hashes);
  const valid = await prepare(options);
  assert.equal(valid.origin, "source-artifact");
  assert.deepEqual(valid.sha256, hashes);
  for (const kind of ["backend", "computer"]) {
    for (const invalid of [undefined, "", null, "f".repeat(63), "g".repeat(64), [hashes[kind]]]) {
      await writeRecord({ ...hashes, [kind]: invalid });
      await assert.rejects(prepare(options), new RegExp(`Missing or invalid SHA-256 for ${kind}`));
    }
    await writeRecord({ ...hashes, [kind]: "0".repeat(64) });
    await assert.rejects(prepare(options), new RegExp(`SHA-256 mismatch for ${kind}`));
  }
  await writeRecord(undefined);
  await assert.rejects(prepare(options), /Missing or invalid SHA-256 for backend/);
  for (const path of [valid.binary, valid.computerBinary, `${valid.binary}.json`]) {
    await assert.rejects(access(path), { code: "ENOENT" });
  }
});

test("patched locks reject a modified patch and an artifact built without the locked patch", async () => {
  const actual = await readLock();
  assert.ok(actual.patches.length);
  const broken = await fixtureLock({ patches: [{ ...actual.patches[0], sha256: "0".repeat(64) }] });
  await assert.rejects(readLock(broken.path), /patch checksum mismatch/);
  const valid = await fixtureLock({ patches: actual.patches });
  const artifact = join(valid.directory, "artifact");
  await mkdir(artifact);
  await writeFile(join(artifact, "kbrain-artifact.json"), JSON.stringify({ ...baseLock, patches: [] }));
  await assert.rejects(prepare({ lock: valid.path, target: "x86_64-pc-windows-msvc", artifactDir: artifact, output: join(valid.directory, "output") }), /does not match lock/);
});
