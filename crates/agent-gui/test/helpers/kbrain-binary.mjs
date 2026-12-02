import { prepare } from "../../../../scripts/release/prepare-kbrain.mjs";
import { access, rm } from "node:fs/promises";
import { newBuildTemp } from "../../../../scripts/build-temp.mjs";
import { isAbsolute, join } from "node:path";
import { after } from "node:test";

let prepared;
let directory;

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function prepareBinary() {
  directory = newBuildTemp("kbrain-release-test-");
  return prepare({ release: true, output: directory });
}

// Use the same pinned, checksum-verified packaged binaries as desktop packaging.
export async function getKBrainBinary() {
  const sourceBinary = process.env.LIVEAGENT_KBRAIN_BINARY;
  if (sourceBinary) {
    if (!isAbsolute(sourceBinary)) throw new Error("LIVEAGENT_KBRAIN_BINARY must be absolute");
    await access(sourceBinary);
    return sourceBinary;
  }
  prepared ??= prepareBinary();
  return (await prepared).binary;
}
