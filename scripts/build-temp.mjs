import { lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = process.env.OPENAGENT_BUILD_WORKSPACE || repo;
if (!isAbsolute(workspace) || (relative(repo, workspace) && relative(dirname(repo), workspace))) {
  throw new Error("Build workspace must be the absolute path of the repository or its parent");
}
export const buildTempRoot = join(resolve(workspace), "tmp");

function ensureDirectory(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory: ${path}`);
  return path;
}

export function ensureBuildTemp() {
  return ensureDirectory(buildTempRoot);
}

export function ensureBuildDir(...segments) {
  let path = ensureBuildTemp();
  for (const part of segments) {
    if (!/^[a-z0-9_-][a-z0-9._-]*$/i.test(part) || part.endsWith(".")) throw new Error(`Invalid build directory: ${part}`);
    path = ensureDirectory(join(path, part)); // Reject junctions before entering the next directory.
  }
  return path;
}

export function newBuildTemp(prefix) {
  if (!/^[a-z0-9-]+$/i.test(prefix)) throw new Error("Invalid build temp prefix");
  return mkdtempSync(join(ensureBuildTemp(), prefix));
}

export function buildTempEnvironment(parent, directory = ensureBuildTemp()) {
  const paths = {
    TEMP: directory, TMP: directory, TMPDIR: directory, GOTMPDIR: directory,
    GOCACHE: ensureBuildDir("go", "build"), GOMODCACHE: ensureBuildDir("go", "mod"), GOPATH: ensureBuildDir("go", "path"),
    CARGO_TARGET_DIR: ensureBuildDir("target"), CARGO_HOME: ensureBuildDir("cargo", "home"),
    npm_config_cache: ensureBuildDir("npm", "cache"), npm_config_store_dir: ensureBuildDir("pnpm", "store"),
  };
  // On Windows a differently cased inherited key can shadow the intended value.
  const keys = new Set(Object.keys(paths).map(key => key.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(parent).filter(([key]) => !keys.has(key.toUpperCase()))), ...paths };
}
