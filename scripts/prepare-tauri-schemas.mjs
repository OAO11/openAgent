// Tauri writes editor schemas to gen/schemas, even when CARGO_TARGET_DIR is set.
import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBuildDir, newBuildTemp } from "./build-temp.mjs";

const gen = fileURLToPath(new URL("../crates/agent-gui/src-tauri/gen", import.meta.url));
mkdirSync(gen, { recursive: true });
if (!lstatSync(gen).isDirectory()) throw new Error(`Expected a real directory: ${gen}`);
const schemas = join(gen, "schemas");
const target = ensureBuildDir("tauri", "schemas");
const existing = lstatSync(schemas, { throwIfNoEntry: false });
if (existing?.isSymbolicLink()) {
  if (relative(target, realpathSync.native(schemas))) throw new Error(`Unexpected schema junction: ${schemas}`);
} else {
  if (existing) {
    const names = new Set(["acl-manifests.json", "capabilities.json", "desktop-schema.json", "windows-schema.json"]);
    if (!existing.isDirectory() || readdirSync(schemas, { withFileTypes: true }).some(f => !f.isFile() || !names.has(f.name))) {
      throw new Error(`Refusing to move unknown schema files: ${schemas}`);
    }
    // Preserve a previous build's generated schemas without overwriting either copy.
    renameSync(schemas, join(newBuildTemp("old-schemas-"), "schemas"));
  }
  symlinkSync(target, schemas, "junction");
}
