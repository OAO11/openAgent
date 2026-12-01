// Local-only E2E paths. No directory supplied by the environment is ever emptied.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FAKE_MODEL_ID, FAKE_PROVIDER_ID } from "./fake-provider.mjs";

export const e2eDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const guiDir = dirname(e2eDir);
export const repoRoot = resolve(guiDir, "../..");
const scratch = resolve(repoRoot, "../tmp");
export const target = process.env.E2E_TARGET ?? "tauri";
if (!["web", "tauri"].includes(target)) throw new Error(`Unknown E2E_TARGET: ${target}`);
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("E2E tests require Windows x64");

function noRedirect(path) {
  if (relative(path, realpathSync.native(path)) !== "") throw new Error(`Refusing redirected path: ${path}`);
  return path;
}

export function newRun() {
  if (process.env.E2E_RUN_DIR || process.env.E2E_ARTIFACTS_DIR) throw new Error("Custom scratch/artifact paths are not supported");
  noRedirect(dirname(scratch));
  mkdirSync(scratch, { recursive: true });
  noRedirect(scratch);
  return basename(mkdtempSync(join(scratch, "desktop-e2e-")));
}

export function runPath() {
  const id = process.env.E2E_RUN_ID ?? "";
  if (!/^desktop-e2e-[A-Za-z0-9]{6}$/.test(id)) throw new Error("Use the E2E package scripts to allocate a fresh run");
  return noRedirect(join(scratch, id));
}
function port(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid ${name}: ${value}`);
  return value;
}
export const ports = {
  provider: port("E2E_FAKE_PROVIDER_PORT", 47390), backend: port("E2E_KBRAIN_PORT", 47391),
  vite: port("E2E_VITE_PORT", 47392), tauriDriver: port("E2E_TAURI_DRIVER_PORT", 4444), native: port("E2E_NATIVE_DRIVER_PORT", 4445),
};
export const catalogPath = "/__e2e/model-catalog.json";
export const catalogUrl = `http://127.0.0.1:${ports.provider}${catalogPath}`;
export const toolMarkerFile = () => join(runPath(), "tool-marker.txt");

export function appBinary() {
  const checkoutApp = join(repoRoot, "target", "debug", "openAgent.exe");
  const path = process.env.E2E_APP_BINARY || checkoutApp;
  const staged = /^desktop-e2e-[A-Za-z0-9]{6}\/target\/debug\/openAgent\.exe$/i.test(relative(scratch, path).replaceAll("\\", "/"));
  if (!isAbsolute(path) || (!staged && relative(checkoutApp, path))) throw new Error(`Only the checkout debug binary or an E2E scratch debug build is allowed: ${path}`);
  return noRedirect(path);
}

export function resolveKBrainBinary() {
  const name = "k-brain-x86_64-pc-windows-msvc.exe";
  const path = process.env.E2E_KBRAIN_BINARY || process.env.LIVEAGENT_KBRAIN_BINARY || join(guiDir, "src-tauri", "binaries", name);
  const canonical = realpathSync.native(path);
  const allowed = [repoRoot, scratch].some(root => {
    const rel = relative(root, canonical);
    return rel && !isAbsolute(rel) && !rel.startsWith("..");
  });
  if (!isAbsolute(path) || !allowed || !/^(?:k-brain(?:-[\w-]+)?|kn)(?:\.exe)?$/i.test(basename(canonical)) || !statSync(canonical).isFile()) throw new Error(`Expected a local K-brain binary in the checkout or sibling tmp: ${path}`);
  return canonical;
}

export function localTool(variable, name) {
  const explicit = process.env[variable];
  const candidates = explicit ? [explicit] : (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(p => join(p, name));
  const file = candidates.find(p => isAbsolute(p) && basename(p).toLowerCase() === name.toLowerCase() && existsSync(p) && statSync(p).isFile());
  if (!file) throw new Error(`Missing local ${name}; set ${variable} to its absolute path (no downloads)`);
  return realpathSync.native(file);
}

export function desktopDriver() {
  return [localTool("E2E_TAURI_DRIVER", "tauri-driver.exe"), ["--port", String(ports.tauriDriver), "--native-port", String(ports.native), "--native-driver", localTool("E2E_MSEDGEDRIVER", "msedgedriver.exe")]];
}

export function pnpmCommand() {
  // Execute the local JS CLI directly. No cmd.exe interpolation of paths or JSON.
  const cli = [process.env.npm_execpath, ...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(p => join(p, "node_modules/pnpm/bin/pnpm.cjs"))]
    .find(p => p && isAbsolute(p) && /pnpm\.c?js$/i.test(p) && existsSync(p));
  if (cli) return [process.execPath, cli];
  return [localTool("E2E_PNPM_BINARY", process.platform === "win32" ? "pnpm.exe" : "pnpm")];
}

export function kbrainConfig() {
  return { defaultProvider: FAKE_PROVIDER_ID, defaultModel: FAKE_MODEL_ID, providers: {
    [FAKE_PROVIDER_ID]: { name: "E2E Fake", api: "openai-completions", apiKey: "e2e-key", baseUrl: `http://127.0.0.1:${ports.provider}/v1`, models: [{ id: FAKE_MODEL_ID, contextWindow: 32000, maxTokens: 1024 }] },
  } };
}

export async function createIsolatedHome(name) {
  const base = await mkdtemp(join(runPath(), `${name.replace(/[^a-zA-Z0-9_-]+/g, "-")}-`));
  const home = join(base, "home"), workspace = join(base, "workspace"), dataRoot = join(home, ".openagent"), temp = join(base, "temp");
  const dirs = {
    HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"),
    WEBVIEW2_USER_DATA_FOLDER: join(home, "webview2"),
    PNPM_HOME: join(home, "pnpm"), npm_config_store_dir: join(home, "pnpm-store"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local/share"), XDG_STATE_HOME: join(home, ".local/state"),
    OPENAGENT_DEV_HOME: home, OPENAGENT_HOME: dataRoot, OPENAGENT_CONFIG_DIR: dataRoot, OPENAGENT_DATA_DIR: dataRoot,
    LIVEAGENT_HOME: dataRoot, LIVEAGENT_CONFIG_DIR: dataRoot, K_BRAIN_HOME: dataRoot,
    npm_config_cache: join(home, "npm-cache"), COREPACK_HOME: join(home, "corepack"),
  };
  for (const dir of new Set([workspace, ...Object.values(dirs)])) await mkdir(dir, { recursive: true });
  await writeFile(join(dataRoot, "config.json"), `${JSON.stringify(kbrainConfig(), null, 2)}\n`, { flag: "wx" });
  // Ignore inherited installation paths (including differently cased Windows keys).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:OPENAGENT_|LIVEAGENT_|KBRAIN_|K_BRAIN_|WEBVIEW2_|VITE_|NODE_OPTIONS$|NODE_COMPILE_CACHE$)/i.test(k) && !Object.keys(dirs).some(d => d.toLowerCase() === k.toLowerCase()) && !/^(homedrive|homepath|https?_proxy|all_proxy|no_proxy)$/i.test(k)));
  Object.assign(env, dirs, { HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9", NO_PROXY: "localhost,127.0.0.1,::1", COREPACK_ENABLE_NETWORK: "0", npm_config_offline: "true" });
  if (process.platform === "win32") Object.assign(env, { HOMEDRIVE: parse(home).root.slice(0, 2), HOMEPATH: home.slice(2) });
  return { base, home, dataRoot, workspace, env };
}
