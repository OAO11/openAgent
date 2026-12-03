// Run the installed CLI with the same build environment as the workspace scripts.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTempEnvironment } from "./build-temp.mjs";

const gui = fileURLToPath(new URL("../crates/agent-gui/", import.meta.url));
const require = createRequire(join(gui, "package.json"));
const cli = join(require.resolve("@tauri-apps/cli/package.json"), "..", "tauri.js");
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], { cwd: gui, stdio: "inherit", env: buildTempEnvironment(process.env) });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
