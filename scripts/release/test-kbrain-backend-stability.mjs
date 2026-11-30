#!/usr/bin/env node
// Run against a local checkout with the locked patch stack already applied.
// No clone, network fetch, installation, deletion, or user profile is performed.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const skippedMemoryStressTests =
  "TestOpenAgentCheckpoint(LargeDirectoryDeleteStaysBounded|AggregateBudgetPreservesSmallFiles)";

export function backendStabilityCommands({ full = false, build = false, artifact } = {}) {
  const commands = [[
    "test", "-p", "1", ...(full ? ["./..."] : ["./internal/ai", "./internal/agent", "./internal/backend"]),
    "-count=1", "-timeout=2m", "-skip", full ? `${skippedMemoryStressTests}|TestBrowserInstall` : skippedMemoryStressTests,
  ]];
  if (build) {
    if (!artifact) throw new Error("artifact directory is required for builds");
    const suffix = process.platform === "win32" ? ".exe" : "";
    commands.push(["build", "-p", "1", "-o", path.join(artifact, `k-brain${suffix}`), "./cmd/kn"]);
    commands.push(["build", "-p", "1", "-o", path.join(artifact, `k-brain-computer${suffix}`), "./cmd/k-brain-computer"]);
  }
  return commands;
}

export function backendStabilityEnvironment(parent, caches, state, home) {
  const clean = Object.fromEntries(Object.entries(parent).filter(([key]) =>
    !/^(LIVEAGENT_|OPENAGENT_|K_BRAIN_)/i.test(key)));
  return {
    ...clean, ...caches, GOMAXPROCS: "2", HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share"),
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    // The upstream test guard accepts only descendants of the OS temp root.
    // Clear inherited overrides so tests' own t.Setenv(K_BRAIN_HOME, ...) wins.
    TMP: state, TEMP: state, TMPDIR: state,
    // Temporary fixtures below this worktree must still behave as non-repos.
    GIT_CEILING_DIRECTORIES: state,
    K_BRAIN_HOME: "", LIVEAGENT_HOME: "",
    OPENAGENT_DATA_DIR: home, OPENAGENT_HOME: home,
    OPENAGENT_DEV_HOME: home, OPENAGENT_CONFIG_DIR: home,
    OPENAGENT_IMAGE_RENDERER_EXE: "", OPENAGENT_TEST_IMAGE_RENDERER_EXE: "",
  };
}

export function runBackendStability(args = process.argv.slice(2)) {
  const sourceArg = args.find((arg) => arg.startsWith("--source="));
  if (!sourceArg) throw new Error("Use --source=<local patched K-brain checkout> [--full] [--build]");
  const source = path.resolve(sourceArg.slice("--source=".length));
  // A short private temp root also keeps Windows git-worktree fixtures below
  // MAX_PATH; nesting them below an already-long source checkout breaks Git.
  const state = mkdtempSync(path.join(tmpdir(), "oa-go-"));
  const home = path.join(state, "home");
  const artifact = path.join(state, "artifact");
  mkdirSync(home, { recursive: true });
  mkdirSync(artifact, { recursive: true });
  // Preserve compiler/module caches before moving the test process's home away
  // from the real desktop profile. Application state goes to the private temp root.
  const caches = JSON.parse(execFileSync("go", ["env", "-json", "GOPATH", "GOCACHE", "GOMODCACHE"], {
    cwd: source, encoding: "utf8",
  }));
  const env = backendStabilityEnvironment(process.env, caches, state, home);
  for (const command of backendStabilityCommands({ full: args.includes("--full"), build: args.includes("--build"), artifact })) {
    console.log(`GOMAXPROCS=2 go ${command.join(" ")}`);
    const result = spawnSync("go", command, { cwd: source, env, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runBackendStability(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
