import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/kbrain-upstream.yml'), 'utf8');
const step = workflow.match(
  /      - name: Prepare candidate or resume an unpublished tag\r?\n        shell: pwsh\r?\n        run: \|\r?\n((?:          .*\r?\n)+)/,
);
assert.ok(step, 'The real candidate preparation step must be exercised');
const body = step[1].replace(/^          /gm, '');
// Match actions/runner's pwsh prefix and epilogue, not just PowerShell's default exit behavior.
const runnerScript = `$ErrorActionPreference = 'stop'\n${body}\nif ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }\n`;
const tag = 'v0.1.2';
const original = { releaseTag: 'v1.0.0', sourceRevision: 'a'.repeat(40) };
const candidate = { releaseTag: 'v1.0.1', sourceRevision: 'b'.repeat(40) };
// Keep isolated fixtures for failure diagnosis; callers can remove this directory after the run.
const fixtureParent = join(root, '.liveagent', 'upstream-publish-tests');
mkdirSync(fixtureParent, { recursive: true });
const fixtures = mkdtempSync(join(fixtureParent, 'run-'));

function run(command, args, cwd, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  const result = spawnSync(command, args, {
    cwd,
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(fixtures, 'no-global-config'), ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

function git(cwd, ...args) {
  const result = run('git', args, cwd);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const cwd = mkdtempSync(join(fixtures, 'repo-'));
  t.diagnostic(`Git fixture: ${cwd}`);
  mkdirSync(join(cwd, 'scripts/release'), { recursive: true });
  mkdirSync(join(cwd, 'candidate'));
  writeFileSync(join(cwd, 'scripts/release/kbrain.lock.json'), JSON.stringify(original));
  writeFileSync(join(cwd, 'candidate/kbrain.lock.json'), JSON.stringify(candidate, null, 2));
  writeFileSync(join(cwd, 'prepare.ps1'), runnerScript);
  git(cwd, 'init', '--initial-branch=main');
  git(cwd, 'config', 'user.name', 'Workflow test');
  git(cwd, 'config', 'user.email', 'workflow-test@example.invalid');
  git(cwd, 'add', 'scripts/release/kbrain.lock.json');
  git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Base lock');
  return cwd;
}

function prepare(cwd, extraEnv = {}) {
  return run('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', 'prepare.ps1'], cwd, {
    RELEASE_TAG: tag,
    ...extraEnv,
  });
}

function lock(cwd) {
  return JSON.parse(readFileSync(join(cwd, 'scripts/release/kbrain.lock.json'), 'utf8'));
}

function reserve(cwd, value) {
  writeFileSync(join(cwd, 'scripts/release/kbrain.lock.json'), JSON.stringify(value));
  git(cwd, 'add', 'scripts/release/kbrain.lock.json');
  git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-m', 'Reserved release lock');
  git(cwd, '-c', 'tag.gpgsign=false', 'tag', tag);
  const revision = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '--detach', 'HEAD~1');
  return revision;
}

test('missing tag copies the candidate and exits successfully with the runner epilogue', (t) => {
  const cwd = fixture(t);
  const before = git(cwd, 'rev-parse', 'HEAD');
  const result = prepare(cwd);
  assert.deepEqual(lock(cwd), candidate, 'Copy-Item must have succeeded before checking the exit code');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), before);
  assert.equal(git(cwd, 'tag', '--list'), '', 'Preparation must not create or publish a tag');
});

test('identical reserved lock resumes the tag successfully despite different JSON formatting', (t) => {
  const cwd = fixture(t);
  const revision = reserve(cwd, candidate);
  const result = prepare(cwd);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lock(cwd), candidate);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), revision);
  assert.equal(git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
});

test('different reserved lock is rejected without replacing the tag or its sources', (t) => {
  const cwd = fixture(t);
  const reserved = { ...candidate, sourceRevision: 'c'.repeat(40) };
  const revision = reserve(cwd, reserved);
  const result = prepare(cwd);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Existing tag has different backend sources/);
  assert.deepEqual(lock(cwd), reserved);
  assert.equal(git(cwd, 'rev-parse', tag), revision);
});

test('a genuine Git lookup failure aborts before copying the candidate', (t) => {
  const cwd = fixture(t);
  const result = prepare(cwd, { GIT_DIR: join(cwd, 'missing-git-directory') });
  assert.notEqual(result.status, 0);
  assert.deepEqual(lock(cwd), original, 'Git errors must not be treated as a missing tag');
  assert.match(result.stderr, /Cannot inspect release tag/);
});
