import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildTempEnvironment, newBuildTemp } from "../build-temp.mjs";
import { root } from "./prepare-kbrain.mjs";

const keys = ["TEMP", "TMP", "TMPDIR", "GOTMPDIR"];
function fixture(t) {
  const dir = newBuildTemp("tmp-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  const tmp = join(dir, "tmp");
  assert.deepEqual(JSON.parse(result.stdout), [args, keys.map(() => tmp)]);
  // Only this fixture's initially empty tmp is replaced; the real project tmp is never changed.
  renameSync(tmp, join(dir, "original-tmp"));
  symlinkSync(join(dir, "scripts"), tmp, process.platform === "win32" ? "junction" : "dir");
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
  for (const invalid of ["..", join(checkout, "elsewhere")]) assert.notEqual(check(invalid).status, 0);
  if (process.platform === "win32") {
    const ps = join(checkout, "scripts/release/new-windows-build-temp.ps1");
    copyFileSync(join(root, "scripts/release/new-windows-build-temp.ps1"), ps);
    const result = run("pwsh", ["-NoProfile", "-NonInteractive", "-File", ps], checkout, { OPENAGENT_BUILD_WORKSPACE: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim().startsWith(join(dir, "tmp", "w-")));
  }
  assert.equal(existsSync(join(checkout, "tmp")), false);
});

test("Windows release sets tmp before version checking and restores the caller on failure", { skip: process.platform !== "win32" }, (t) => {
  const dir = fixture(t);
  for (const file of ["build-windows.ps1", "new-windows-build-temp.ps1"]) copyFileSync(join(root, "scripts/release", file), join(dir, "scripts/release", file));
  const command = `
$ErrorActionPreference = 'Stop'
$old = $env:TEMP
function node {
  if ((Split-Path $env:TEMP -Parent) -ne (Join-Path $old 'tmp') -or !(Test-Path -LiteralPath $env:TEMP -PathType Container)) { throw 'wrong release temp' }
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
  assert.deepEqual(lines, keys.map(key => `${key}=${tmp}`));
  assert.ok(tmp.startsWith(join(dir, "tmp", "w-")) && existsSync(tmp));
});

test("Linux AppImage extraction uses project tmp and preserves the input on failure", { skip: process.platform !== "linux" }, (t) => {
  const dir = fixture(t);
  const script = join(dir, "scripts/release/postprocess-linux-appimage.sh");
  copyFileSync(join(root, "scripts/release/postprocess-linux-appimage.sh"), script);
  const input = join(dir, "test.AppImage");
  const original = '#!/bin/sh\nprintf "%s\\n" "$TEMP" "$TMP" "$TMPDIR" "$GOTMPDIR" "$PWD" > "$REPORT"\nexit 12\n';
  writeFileSync(input, original, { mode: 0o700 });
  const report = join(dir, "report");
  const result = run("bash", [script, input], dir, { REPORT: report });
  assert.equal(result.status, 12, result.stderr);
  const [scratch, ...rest] = readFileSync(report, "utf8").trim().split("\n");
  assert.ok(scratch.startsWith(join(dir, "tmp", "appimage.")));
  assert.deepEqual(rest, [scratch, scratch, scratch, join(scratch, "extract")]);
  assert.equal(existsSync(scratch), false);
  assert.equal(readFileSync(input, "utf8"), original);
});
