// Local-only Windows debug build; no installers or stub sidecars.
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { buildTempRoot } from "../../../../scripts/build-temp.mjs";
import { appBinary, catalogUrl, createIsolatedHome, guiDir, newRun, pnpmCommand, runPath } from "../support/env.mjs";

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("build:app needs Windows x64");
process.env.E2E_RUN_ID = newRun();
const { env } = await createIsolatedHome("build");
const [command, ...prefix] = pnpmCommand();
Object.assign(env, {
  CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: join(runPath(), "target"),
  VITE_LIVEAGENT_MODEL_CATALOG_URL: catalogUrl,
});
function run(...args) {
  const result = spawnSync(command, [...prefix, ...args], { cwd: guiDir, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const frontendDist = process.env.E2E_SKIP_FRONTEND_BUILD ? join(buildTempRoot, "result", "gui") : join(runPath(), "dist");
if (!process.env.E2E_SKIP_FRONTEND_BUILD) {
  run("typecheck");
  run("exec", "node", "e2e/scripts/vite.mjs", "build");
}
const config = join(runPath(), "tauri.e2e.json");
await writeFile(config, JSON.stringify({
  identifier: "com.oao11.openagent.e2e", build: { beforeBuildCommand: "", frontendDist: relative(join(guiDir, "src-tauri"), frontendDist).replaceAll("\\", "/") }, bundle: { externalBin: [] },
}), { flag: "wx" });
run("exec", "tauri", "build", "--debug", "--no-bundle", "--config", config);
process.env.E2E_APP_BINARY = join(env.CARGO_TARGET_DIR, "debug/openAgent.exe");
console.log(`Built debug app. For this PowerShell session:\n$env:E2E_APP_BINARY = '${appBinary().replaceAll("'", "''")}'`);
