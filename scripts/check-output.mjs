import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildTempRoot, ensureBuildDir } from "./build-temp.mjs";

// Relative output names are relative to the build temp root, not the caller's cwd.
function segments(value) {
  const rel = relative(buildTempRoot, resolve(buildTempRoot, value));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`Output must be under ${buildTempRoot}: ${value}`);
  }
  return rel ? rel.split(sep) : [];
}

export function outputDirectory(value) {
  return ensureBuildDir(...segments(value));
}

export function outputFile(value) {
  const file = resolve(buildTempRoot, value);
  const dir = outputDirectory(dirname(file));
  const name = basename(file);
  if (/[<>:"|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
    throw new Error(`Invalid output filename: ${name}`);
  }
  const target = join(dir, name);
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink > 1)) throw new Error(`Expected a regular output file: ${target}`);
  return target;
}
