import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { newBuildTemp } from "../../../../scripts/build-temp.mjs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../../scripts/release/create-tauri-updater-manifest.mjs", import.meta.url));
const tag = "v9.9.9";
const setup = `openAgent-${tag}-Windows-x64-Setup.exe`;
const msi = `openAgent-${tag}-Windows-x64.msi`;

function fixture(t) {
  const dir = newBuildTemp("updater-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "latest.json");
  const notes = join(dir, "notes.md");
  writeFileSync(notes, "Release notes\n");
  return {
    out,
    pair(name, sig) {
      writeFileSync(join(dir, name), "fixture");
      writeFileSync(join(dir, `${name}.sig`), sig);
    },
    run() {
      return spawnSync(process.execPath, [script, dir, out, notes], {
        env: { ...process.env, OPENAGENT_RELEASE_TAG: tag, GITHUB_REPOSITORY: "OAO11/openAgent" },
        encoding: "utf8",
      });
    },
  };
}

for (const nsis of [false, true]) {
  test(`Windows x64 manifest uses ${nsis ? "NSIS" : "MSI"} as its fallback`, (t) => {
    const f = fixture(t);
    f.pair(msi, "msi-signature");
    if (nsis) f.pair(setup, "nsis-signature");
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const { version, notes, platforms } = JSON.parse(readFileSync(f.out, "utf8"));
    assert.equal(version, "9.9.9");
    assert.equal(notes, "Release notes");
    const url = (name) => `https://github.com/OAO11/openAgent/releases/download/${tag}/${name}`;
    const expected = { "windows-x86_64-msi": { signature: "msi-signature", url: url(msi) } };
    if (nsis) expected["windows-x86_64-nsis"] = { signature: "nsis-signature", url: url(setup) };
    expected["windows-x86_64"] = expected[nsis ? "windows-x86_64-nsis" : "windows-x86_64-msi"];
    assert.deepEqual(platforms, expected);
  });
}

for (const name of ["other-Linux-x86_64.AppImage", "other-macOS-x64.app.tar.gz", "other-Windows-arm64-Setup.exe"]) {
  test(`rejects ${name} even alongside a signed Windows x64 installer`, (t) => {
    const f = fixture(t);
    f.pair(setup, "signature");
    f.pair(name, "unsupported");
    const result = f.run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unsupported updater target/);
    assert.equal(existsSync(f.out), false);
  });
}
