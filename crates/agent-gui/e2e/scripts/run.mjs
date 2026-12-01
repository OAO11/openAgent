import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

if (process.argv[2] === "web") process.env.E2E_TARGET = "web";
const { appBinary, createIsolatedHome, desktopDriver, e2eDir, localTool, newRun, resolveKBrainBinary, runPath, target } = await import("../support/env.mjs");
if (target === "tauri") {
  desktopDriver();
  appBinary();
} else {
  localTool("E2E_CHROMEDRIVER", "chromedriver.exe");
}
process.env.E2E_KBRAIN_BINARY = resolveKBrainBinary();
const require = createRequire(import.meta.url);
const pkg = join(e2eDir, "node_modules", "@wdio", "cli", "package.json");
const cli = join(dirname(pkg), require(pkg).bin.wdio);
process.env.E2E_RUN_ID = newRun();
const { env } = await createIsolatedHome("launcher");
console.log(`E2E run: ${runPath()}`);
const args = process.argv.slice(process.argv[2] === "web" ? 3 : 2);
const result = spawnSync(process.execPath, [cli, "run", "wdio.conf.mjs", ...args], { env, cwd: e2eDir, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
