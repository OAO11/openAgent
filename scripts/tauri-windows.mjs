// Run the installed CLI directly so the build environment also applies to filtered package scripts.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTempEnvironment, ensureBuildDir } from "./build-temp.mjs";

const gui = fileURLToPath(new URL("../crates/agent-gui/", import.meta.url));
const require = createRequire(join(gui, "package.json"));
const args = process.argv.slice(2);
if (["build", "dev", "bundle"].includes(args[0]) && process.env.OPENAGENT_BUILD_WORKSPACE) {
  const binaries = ensureBuildDir("kbrain", "binaries");
  // Put defaults first: e.g. E2E may intentionally override externalBin in a later --config.
  args.splice(1, 0, "--config", JSON.stringify({
    build: { frontendDist: relative(join(gui, "src-tauri"), ensureBuildDir("result", "gui")).replaceAll("\\", "/") },
    bundle: { externalBin: ["k-brain", "k-brain-computer"].map(name => join(binaries, name)) },
  }));
}
const cli = join(require.resolve("@tauri-apps/cli/package.json"), "..", "tauri.js");
const result = spawnSync(process.execPath, [cli, ...args], { cwd: gui, stdio: "inherit", env: buildTempEnvironment(process.env) });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
