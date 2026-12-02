// WebdriverIO drives either the Windows debug app (WebView2) or local Chrome.
import { cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { startFakeProvider } from "./support/fake-provider.mjs";
import { appBinary, catalogPath, catalogUrl, createIsolatedHome, desktopDriver, guiDir, localTool, pnpmCommand, ports, resolveKBrainBinary, runPath, target, toolMarkerFile } from "./support/env.mjs";
import { assertPortFree, startProcess, waitForHttp, waitForPort } from "./support/processes.mjs";

const artifactsDir = join(runPath(), "artifacts");
const backendToken = "e2e-token";
const desktop = target === "tauri";
let provider, vite, driver, backend, specHome, specName;
const specArtifactsDir = () => join(artifactsDir, specName ?? "unknown");
const slug = text => text.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);

async function collectHomeLogs(home, destination) {
  const queue = [home];
  while (queue.length) {
    const dir = queue.pop();
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(webview2|cache|CacheStorage|IndexedDB|node_modules)$/i.test(entry.name)) queue.push(path);
      } else if (entry.isFile() && (/\.(log|jsonl)$/i.test(entry.name) || /[\\/]logs[\\/]/i.test(path))) {
        if ((await stat(path)).size > 20 * 1024 * 1024) continue;
        const out = join(destination, relative(home, path));
        await mkdir(dirname(out), { recursive: true });
        await cp(path, out);
      }
    }
  }
}

const capabilities = desktop ? { "tauri:options": { application: appBinary() } } : {
  browserName: "chrome",
  "goog:chromeOptions": {
    ...(process.env.E2E_CHROME_BINARY ? { binary: process.env.E2E_CHROME_BINARY } : {}),
    args: [...(process.env.E2E_HEADED ? [] : ["--headless=new"]), "--window-size=1400,900", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--proxy-server=http://127.0.0.1:9"],
  },
};

async function stopWorker() {
  try { await driver?.stop(); } finally { await backend?.stop(); }
  driver = backend = undefined;
}

export const config = {
  runner: "local", specs: ["./specs/**/*.e2e.mjs"], maxInstances: 1, capabilities: [capabilities],
  hostname: "127.0.0.1", port: ports.tauriDriver, path: "/",
  logLevel: process.env.E2E_LOG_LEVEL || "warn", outputDir: join(artifactsDir, "wdio-logs"),
  bail: 0, waitforTimeout: 15_000, connectionRetryTimeout: 120_000, connectionRetryCount: 2,
  framework: "mocha", reporters: ["spec"],
  mochaOpts: { ui: "bdd", timeout: Number(process.env.E2E_TEST_TIMEOUT || 180_000), retries: Number(process.env.E2E_RETRIES ?? 0) },

  async onPrepare() {
    await mkdir(artifactsDir, { recursive: true });
    provider = await startFakeProvider({ port: ports.provider, markerFile: toolMarkerFile(), catalogPath });
    if (!desktop) {
      try {
        const [command, ...prefix] = pnpmCommand();
        await assertPortFree(ports.vite);
        vite = await startProcess(command, [...prefix, "exec", "node", "e2e/scripts/vite.mjs"], {
          cwd: guiDir, env: { ...process.env, VITE_KBRAIN_URL: `http://127.0.0.1:${ports.backend}`, VITE_KBRAIN_TOKEN: backendToken, VITE_LIVEAGENT_MODEL_CATALOG_URL: catalogUrl, VITE_LIVEAGENT_SKIP_ONBOARDING: "1" },
          logFile: join(artifactsDir, "vite.log"), name: "vite",
        });
        await waitForHttp(`http://127.0.0.1:${ports.vite}/`, { timeoutMs: 120_000 });
      } catch (error) { await vite?.stop(); await provider.close(); throw error; }
    }
  },
  async onComplete() {
    try {
      if (provider) await writeFile(join(artifactsDir, "fake-provider-requests.json"), `${JSON.stringify(provider.requests, null, 2)}\n`);
    } finally { await provider?.close(); await vite?.stop(); }
  },

  async beforeSession(_config, caps, specs) {
    specName = basename(specs[0] ?? "spec").replace(/\.e2e\.mjs$/, "");
    specHome = await createIsolatedHome(specName);
    const kn = resolveKBrainBinary();
    const env = { ...specHome.env, LIVEAGENT_KBRAIN_BINARY: kn, ...(specName.includes("onboarding") ? {} : { LIVEAGENT_SKIP_ONBOARDING: "1" }) };
    const options = name => ({ cwd: specHome.workspace, env, logFile: join(specArtifactsDir(), `${name}.log`), name });
    await assertPortFree(ports.tauriDriver);
    try {
      if (desktop) {
        // reloadSession must reopen this spec's WebView profile so local UI settings survive.
        caps["tauri:options"].webviewOptions = { userDataFolder: specHome.env.WEBVIEW2_USER_DATA_FOLDER };
        await assertPortFree(ports.native);
        driver = await startProcess(...desktopDriver(), options("tauri-driver"));
      } else {
        caps["goog:chromeOptions"].args.push(`--user-data-dir=${join(specHome.base, "chrome-profile")}`);
        await assertPortFree(ports.backend);
        backend = await startProcess(kn, ["backend", "-listen", `127.0.0.1:${ports.backend}`, "-token", backendToken, "-data-dir", specHome.dataRoot], options("kbrain"));
        await waitForHttp(`http://127.0.0.1:${ports.backend}/v1/health`, { headers: { authorization: `Bearer ${backendToken}` }, timeoutMs: 30_000 });
        driver = await startProcess(localTool("E2E_CHROMEDRIVER", "chromedriver.exe"), [`--port=${ports.tauriDriver}`], options("chromedriver"));
      }
      await waitForPort(ports.tauriDriver, { process: driver, timeoutMs: 30_000 });
    } catch (error) { await stopWorker(); throw error; }
  },
  async before() {
    if (!desktop) await browser.url(`http://127.0.0.1:${ports.vite}/`);
    const { waitForLaunch } = await import("./support/app.mjs");
    await waitForLaunch();
    globalThis.e2e = { home: specHome, target };
  },
  async afterTest(test, _context, { passed }) {
    if (passed && process.env.E2E_SCREENSHOTS !== "always") return;
    const name = `${passed ? "pass" : "FAIL"}-${slug(test.parent)}-${slug(test.title)}`;
    try { await browser.saveScreenshot(join(specArtifactsDir(), `${name}.png`)); }
    catch (error) { console.warn(`screenshot failed: ${error.message}`); }
    if (!passed) {
      try { await writeFile(join(specArtifactsDir(), `${name}.html`), await browser.execute(() => document.documentElement.outerHTML)); }
      catch { /* The page may already be gone; retain the process log. */ }
    }
  },
  async afterSession() {
    await stopWorker();
    if (specHome) await collectHomeLogs(specHome.home, join(specArtifactsDir(), "home-logs"));
  },
};
