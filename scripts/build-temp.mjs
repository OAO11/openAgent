import { lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspace = dirname(repo);
const configured = process.env.OPENAGENT_BUILD_WORKSPACE;
if (configured && (!isAbsolute(configured) || relative(workspace, configured))) {
  throw new Error("Build workspace must be the absolute path of the repository's parent");
}
export const buildTempRoot = join(workspace, "tmp");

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
    JITI_FS_CACHE: ensureBuildDir("jiti"),
    NODE_COMPILE_CACHE: ensureBuildDir("node-compile-cache"), COREPACK_HOME: ensureBuildDir("corepack"),
    npm_config_cache: ensureBuildDir("npm", "cache"), npm_config_store_dir: ensureBuildDir("pnpm", "store"),
    npm_config_cache_dir: ensureBuildDir("pnpm", "cache"),
  };
  // On Windows a differently cased inherited key can shadow the intended value.
  const keys = new Set(Object.keys(paths).map(key => key.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(parent).filter(([key]) => !keys.has(key.toUpperCase()))), ...paths };
}
