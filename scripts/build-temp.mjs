import { lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const buildTempRoot = fileURLToPath(new URL("../tmp", import.meta.url));

export function ensureBuildTemp() {
  try { mkdirSync(buildTempRoot, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  // Never follow a tmp symlink/junction into a profile or another checkout.
  if (!lstatSync(buildTempRoot).isDirectory()) throw new Error(`Expected a real directory: ${buildTempRoot}`);
  return buildTempRoot;
}

export function newBuildTemp(prefix) {
  if (!/^[a-z0-9-]+$/i.test(prefix)) throw new Error("Invalid build temp prefix");
  return mkdtempSync(join(ensureBuildTemp(), prefix));
}

export function buildTempEnvironment(parent, directory) {
  // Windows subprocesses resolve case-equivalent environment names only once.
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => !/^(TMP|TEMP|TMPDIR|GOTMPDIR)$/i.test(key)));
  return { ...env, TEMP: directory, TMP: directory, TMPDIR: directory, GOTMPDIR: directory };
}
