// Use the exact pnpm that started this package script (including npx/corepack).
import { spawnSync } from "node:child_process";
import { buildTempEnvironment, ensureBuildTemp } from "./build-temp.mjs";

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run this build via the workspace pnpm scripts");
const standalone = /\.exe$/i.test(pnpm);
const args = process.argv.slice(2);
const result = spawnSync(standalone ? pnpm : process.execPath, standalone ? args : [pnpm, ...args], {
  stdio: "inherit", env: buildTempEnvironment(process.env, ensureBuildTemp()),
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
