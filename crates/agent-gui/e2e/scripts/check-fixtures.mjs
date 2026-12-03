// Contract test: exercise the actual WDIO worker hooks without WDIO, an app,
// drivers, network downloads, or an installed profile. All .exe files are inert.
import assert from "node:assert/strict";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { e2eDir, newRun, runPath } from "../support/env.mjs";

process.env.E2E_RUN_ID = newRun();
const root = runPath();
const checkout = join(root, "fixture checkout"), suite = join(checkout, "crates/agent-gui/e2e");
async function put(path, text = "not an executable") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { flag: "wx" });
  return path;
}
await mkdir(join(checkout, "scripts"), { recursive: true });
await cp(new URL("../../../../scripts/build-temp.mjs", import.meta.url), join(checkout, "scripts/build-temp.mjs"));
process.env.OPENAGENT_BUILD_WORKSPACE = root;
await mkdir(join(suite, "support"), { recursive: true });
for (const file of ["wdio.conf.mjs", "support/env.mjs", "support/fake-provider.mjs"]) await cp(join(e2eDir, file), join(suite, file));
// Replace only OS process creation and readiness probes in the scratch copy.
await put(join(suite, "support/processes.mjs"), `export const calls = [];
export async function startProcess(command,args,options) {
  const call = {command,args,...options}; calls.push(call); return {stop() { call.stopped = true; }};
}
export function assertPortFree() {} export function waitForPort() {} export function waitForHttp() {}`);
const fixture = path => pathToFileURL(join(suite, path)).href;
const sentinel = await put(join(root, "unrelated/profile.json"), "untouched");
for (const key of ["OPENAGENT_HOME", "OPENAGENT_CONFIG_DIR", "LIVEAGENT_HOME", "K_BRAIN_HOME", "WEBVIEW2_USER_DATA_FOLDER"]) process.env[key] = dirname(sentinel);
process.env.E2E_TAURI_DRIVER = await put(join(root, "tools/tauri-driver.exe"));
process.env.E2E_MSEDGEDRIVER = await put(join(root, "tools/msedgedriver.exe"));
process.env.E2E_CHROMEDRIVER = await put(join(root, "tools/chromedriver.exe"));
const backend = await put(join(root, "tmp/kbrain/binaries/k-brain-x86_64-pc-windows-msvc.exe"));
delete process.env.E2E_KBRAIN_BINARY;
delete process.env.LIVEAGENT_KBRAIN_BINARY;
const app = await put(join(root, "tmp/target/debug/openAgent.exe"));
const helpers = await import(fixture("support/env.mjs"));
process.env.E2E_RUN_ID = helpers.newRun();
const run = helpers.runPath();
const id = process.env.E2E_RUN_ID;
for (const unsafe of ["..", root, "desktop-e2e-../../unrelated"]) {
  process.env.E2E_RUN_ID = unsafe;
  assert.throws(helpers.runPath);
}
process.env.E2E_RUN_ID = "desktop-e2e-Linked";
await symlink(dirname(sentinel), join(dirname(run), process.env.E2E_RUN_ID), "junction");
assert.throws(helpers.runPath, /redirected/);
process.env.E2E_RUN_ID = id;
process.env.E2E_RUN_DIR = dirname(sentinel);
assert.throws(helpers.newRun, /Custom scratch/);
delete process.env.E2E_RUN_DIR;
assert.equal(helpers.resolveKBrainBinary(), backend);
process.env.E2E_KBRAIN_BINARY = backend;
process.env.E2E_APP_BINARY = join(checkout, "target/debug/openAgent.exe");
assert.throws(helpers.appBinary, /debug binary/);
process.env.E2E_APP_BINARY = join(root, "installed/openAgent.exe");
assert.throws(helpers.appBinary, /shared tmp debug/);
delete process.env.E2E_APP_BINARY;
const edge = process.env.E2E_MSEDGEDRIVER;
process.env.E2E_MSEDGEDRIVER = join(root, "missing/msedgedriver.exe");
assert.throws(helpers.desktopDriver, /Missing local msedgedriver/);
process.env.E2E_MSEDGEDRIVER = edge;
const { config } = await import(fixture("wdio.conf.mjs"));
const { calls } = await import(fixture("support/processes.mjs"));
assert.equal(config.capabilities[0]["tauri:options"].application, app);
for (const spec of ["01-launch", "07-onboarding"]) {
  await config.beforeSession({}, config.capabilities[0], [`${spec}.e2e.mjs`]);
  const call = calls.at(-1);
  assert.equal(call.command, process.env.E2E_TAURI_DRIVER);
  assert.deepEqual(call.args, ["--port", String(helpers.ports.tauriDriver), "--native-port", String(helpers.ports.native), "--native-driver", edge]);
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "WEBVIEW2_USER_DATA_FOLDER", "OPENAGENT_DEV_HOME", "OPENAGENT_HOME", "OPENAGENT_CONFIG_DIR", "OPENAGENT_DATA_DIR", "K_BRAIN_HOME", "LIVEAGENT_HOME", "LIVEAGENT_CONFIG_DIR"]) {
    assert.ok(call.env[key].startsWith(run + sep), key);
  }
  assert.equal(call.env.LIVEAGENT_KBRAIN_BINARY, process.env.E2E_KBRAIN_BINARY);
  assert.equal(call.env.LIVEAGENT_SKIP_ONBOARDING, spec === "07-onboarding" ? undefined : "1");
  assert.equal(JSON.parse(await readFile(join(call.env.OPENAGENT_HOME, "config.json"))).defaultProvider, "e2e");
  await config.afterSession();
  assert.ok(call.stopped);
}
assert.notEqual(calls[0].env.HOME, calls[1].env.HOME);
// Re-import in a fresh process so web mode sees its own target and profile.
const web = spawnSync(process.execPath, ["--input-type=module", "-e", `
import assert from 'node:assert/strict';
const {config} = await import(${JSON.stringify(fixture("wdio.conf.mjs"))});
const {calls} = await import(${JSON.stringify(fixture("support/processes.mjs"))});
const caps = config.capabilities[0]; assert.equal(caps.browserName,'chrome');
await config.beforeSession({},caps,['02-chat-stream.e2e.mjs']);
assert.equal(calls[0].command,process.env.E2E_KBRAIN_BINARY);
assert.equal(calls[1].command,process.env.E2E_CHROMEDRIVER);
assert.ok(caps['goog:chromeOptions'].args.includes('--user-data-dir='+calls[0].cwd.replace(/workspace$/, 'chrome-profile')));
await config.afterSession(); assert.ok(calls.every(c => c.stopped));
`], { env: { ...calls[0].env, E2E_TARGET: "web" }, encoding: "utf8" });
assert.equal(web.status, 0, web.stderr);
assert.equal(await readFile(sentinel, "utf8"), "untouched");
console.log(`PASS: desktop/web hook fixtures, fresh homes, driver args, tmp boundaries and sentinel (${relative(dirname(root), root)})`);
