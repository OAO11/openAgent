import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { ensureBuildDir } from "./build-temp.mjs";
import { join } from "node:path";

export function defaultDevStateDir(repoRoot, userKey) {
  // Resolve junctions so aliases of one checkout share a state directory.
  const checkout = realpathSync(repoRoot);
  const key = createHash("sha256").update(checkout).digest("hex").slice(0, 12);
  return ensureBuildDir(`liveagent-dev-stack-${userKey}-${key}`);
}

export function missingDevDependency(repoRoot, service) {
  const entries =
    service === "desktop"
      ? [
          "crates/agent-gui/node_modules/vite/bin/vite.js",
          "crates/agent-gui/node_modules/@tauri-apps/cli/tauri.js",
        ]
      : [];
  return entries.find((entry) => !existsSync(join(repoRoot, entry)));
}
