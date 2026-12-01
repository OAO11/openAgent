// Load the GUI's real Vite config but keep Vite's own cache/config intermediates
// and the E2E frontend build outside the checkout.
import { build, createServer } from "vite";
import { join } from "node:path";
import { guiDir, ports, runPath } from "../support/env.mjs";

const config = { root: guiDir, cacheDir: join(runPath(), "vite-cache"), configLoader: "runner" };
if (process.argv[2] === "build") {
  await build({ ...config, build: { outDir: join(runPath(), "dist"), emptyOutDir: false } });
} else {
  const server = await createServer({ ...config, server: { host: "127.0.0.1", port: ports.vite, strictPort: true } });
  await server.listen();
}
