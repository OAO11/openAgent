import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("check profiles start without Go cache environment variables", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "check-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (["PATH", "GOCACHE", "GOLANGCI_LINT_CACHE"].includes(key.toUpperCase())) delete env[key];
  }
  // An empty executable search directory stops at the first mise step. No profile commands run.
  Object.assign(env, { PATH: dir, LIVEAGENT_CHECK_LOG_DIR: dir, LIVEAGENT_CHECK_KEEP_GOING: "0" });
  for (const profile of ["fast", "all", "strict"]) {
    env.LIVEAGENT_CHECK_REPORT_PATH = join(dir, `${profile}.json`);
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "check.mjs"), profile], { env, encoding: "utf8" });
    assert.equal(child.status, 1, child.stderr);
    const report = JSON.parse(readFileSync(env.LIVEAGENT_CHECK_REPORT_PATH, "utf8"));
    assert.equal(report.profile, profile);
    assert.equal(report.steps.length, 1);
    assert.equal(report.steps[0].exitCode, 127);
  }
});
