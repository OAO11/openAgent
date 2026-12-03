import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildTempEnvironment, newBuildTemp } from "../build-temp.mjs";
import { root } from "./prepare-kbrain.mjs";

test("Tauri outputs resolve to the same sibling tmp as the build scripts", () => {
  const tauriDir = join(root, "crates", "agent-gui", "src-tauri");
  const config = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
  const tmp = join(root, "..", "tmp");
  assert.equal(join(tauriDir, config.build.frontendDist), join(tmp, "result", "gui"));
  assert.deepEqual(config.bundle.externalBin.map(name => join(tauriDir, name)),
    ["k-brain", "k-brain-computer"].map(name => join(tmp, "kbrain", "binaries", name)));
});

test("schema setup uses a reusable junction and preserves unknown files", t => {
  const checkout = fixture(t);
  const schemas = join(checkout, "crates", "agent-gui", "src-tauri", "gen", "schemas");
  for (const file of ["build-temp.mjs", "prepare-tauri-schemas.mjs"]) {
    copyFileSync(join(root, "scripts", file), join(checkout, "scripts", file));
  }
  const setup = () => run(process.execPath, ["scripts/prepare-tauri-schemas.mjs"], checkout);
  mkdirSync(schemas, { recursive: true });
  const note = join(schemas, "notes.txt");
  writeFileSync(note, "preserve");
  assert.notEqual(setup().status, 0);
  assert.equal(readFileSync(note, "utf8"), "preserve");
  renameSync(note, join(checkout, "notes.txt"));
  for (let n = 0; n < 2; n++) { const result = setup(); assert.equal(result.status, 0, result.stderr); }
  writeFileSync(join(schemas, "capabilities.json"), "fixture");
  assert.equal(readFileSync(join(checkout, "..", "tmp", "tauri", "schemas", "capabilities.json"), "utf8"), "fixture");
});

const keys = ["TEMP", "TMP", "TMPDIR", "GOTMPDIR"];
function fixture(t) {
  const workspace = newBuildTemp("tmp-test-");
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const dir = join(workspace, "checkout");
  mkdirSync(join(dir, "scripts", "release"), { recursive: true });
  return dir;
}
function run(command, args, cwd, extra = {}) {
  const env = buildTempEnvironment(process.env, cwd);
  delete env.OPENAGENT_BUILD_WORKSPACE; // Fixtures own their checkout unless the test explicitly overrides it.
  const result = spawnSync(command, args, { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  return result;
}

test("workspace build forwards arguments and refuses a redirected tmp", (t) => {
  const dir = fixture(t);
  for (const file of ["build-temp.mjs", "build-pnpm.mjs"]) copyFileSync(join(root, "scripts", file), join(dir, "scripts", file));
  const stub = join(dir, "pnpm fixture.cjs");
  writeFileSync(stub, `console.log(JSON.stringify([process.argv.slice(2),${JSON.stringify(keys)}.map(k=>process.env[k])]))`);
  const args = ["--filter", "name with spaces", "build"];
  const build = () => run(process.execPath, [join(dir, "scripts/build-pnpm.mjs"), ...args], join(dir, "scripts"), { npm_execpath: stub });
  const result = build();
  assert.equal(result.status, 0, result.stderr);
  const tmp = join(dir, "..", "tmp");
  assert.deepEqual(JSON.parse(result.stdout), [args, keys.map(() => tmp)]);
  // Only this fixture's initially empty tmp is replaced; the real project tmp is never changed.
  renameSync(tmp, join(dir, "original-tmp"));
  symlinkSync(join(dir, "scripts"), tmp, "junction");
  const refused = build();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Expected a real directory/);
});

test("a nested checkout can use its containing workspace's tmp", (t) => {
  const dir = fixture(t);
  const checkout = join(dir, "repo");
  mkdirSync(join(checkout, "scripts", "release"), { recursive: true });
  const script = join(checkout, "scripts", "build-temp.mjs");
  copyFileSync(join(root, "scripts/build-temp.mjs"), script);
  const check = (workspace) => run(process.execPath, ["--input-type=module", "-e", "import {ensureBuildTemp} from './scripts/build-temp.mjs'; console.log(ensureBuildTemp())"], checkout, { OPENAGENT_BUILD_WORKSPACE: workspace });
  const accepted = check(dir);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout.trim(), join(dir, "tmp"));
  for (const invalid of ["..", checkout, join(checkout, "elsewhere")]) assert.notEqual(check(invalid).status, 0);
  if (process.platform === "win32") {
    const ps = join(checkout, "scripts/release/new-windows-build-temp.ps1");
    copyFileSync(join(root, "scripts/release/windows-build-environment.mjs"), join(checkout, "scripts/release/windows-build-environment.mjs"));
    copyFileSync(join(root, "scripts/release/new-windows-build-temp.ps1"), ps);
    const result = run("pwsh", ["-NoProfile", "-NonInteractive", "-File", ps], checkout, { OPENAGENT_BUILD_WORKSPACE: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim().startsWith(join(dir, "tmp", "w-")));
  }
  assert.equal(existsSync(join(checkout, "tmp")), false);
});

test("Windows release sets tmp before version checking and restores the caller on failure", { skip: process.platform !== "win32" }, (t) => {
  const dir = fixture(t);
  copyFileSync(join(root, "scripts/build-temp.mjs"), join(dir, "scripts/build-temp.mjs"));
  for (const file of ["build-windows.ps1", "new-windows-build-temp.ps1", "windows-build-environment.mjs"]) copyFileSync(join(root, "scripts/release", file), join(dir, "scripts/release", file));
  const command = `
$ErrorActionPreference = 'Stop'
$old = $env:TEMP
function node {
  if ((Split-Path $env:TEMP -Parent) -ne (Join-Path (Split-Path $old -Parent) 'tmp') -or !(Test-Path -LiteralPath $env:TEMP -PathType Container)) { throw 'wrong release temp' }
  foreach ($key in 'TMP','TMPDIR','GOTMPDIR') { if ([Environment]::GetEnvironmentVariable($key) -ne $env:TEMP) { throw "wrong child $key" } }
  throw 'fixture reached version check'
}
try { & ./scripts/release/build-windows.ps1 -Tag 'fixture'; throw 'missing failure' }
catch { if ($_.Exception.Message -ne 'fixture reached version check') { throw } }
foreach ($key in 'TEMP','TMP','TMPDIR','GOTMPDIR') { if ([Environment]::GetEnvironmentVariable($key) -ne $old) { throw "not restored: $key" } }
& ./scripts/release/new-windows-build-temp.ps1 -ForActions
`;
  const githubEnv = join(dir, "job-env");
  const result = run("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], dir, { GITHUB_ENV: githubEnv });
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(githubEnv, "utf8").trim().split(/\r?\n/);
  const tmp = lines[0].slice("TEMP=".length);
  const values = Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  for (const key of keys) assert.equal(values[key], tmp);
  assert.equal(values.GOCACHE, join(dir, "..", "tmp", "go", "build"));
  assert.ok(tmp.startsWith(join(dir, "..", "tmp", "w-")) && existsSync(tmp));
});
