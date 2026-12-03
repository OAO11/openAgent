# Windows x64 desktop E2E

Run from this directory in PowerShell. The seven specs use WDIO and a loopback fake model provider. The desktop target needs a signed-in Windows desktop, the local workspace dependencies, an x64 debug `openAgent.exe`, local K-brain, `tauri-driver.exe`, and `msedgedriver.exe` compatible with the installed **WebView2 Runtime**. Drivers are resolved from PATH or absolute `E2E_TAURI_DRIVER` / `E2E_MSEDGEDRIVER` paths. No driver or K-brain download is attempted.

```powershell
node scripts/check-fixtures.mjs    # no WDIO, driver, browser or app required
node scripts/build-app.mjs         # optional; local pnpm + offline Rust/MSVC toolchain required
# If you built above, set E2E_APP_BINARY using the command printed by the build.
node scripts/run.mjs               # desktop (pnpm test also works)
node scripts/run.mjs web           # local Chrome + compatible chromedriver.exe, not Tauri
```

Default app: `<checkout>/../tmp/target/debug/openAgent.exe`. The only alternative is the debug path printed by `build:app`. Do not copy a release executable there: Windows release builds deliberately ignore developer home overrides. K-brain defaults to `<checkout>/../tmp/kbrain/binaries/k-brain-x86_64-pc-windows-msvc.exe`; `E2E_KBRAIN_BINARY` can select a prepared executable under the checkout or its sibling `tmp`. For web, `E2E_CHROMEDRIVER` can select an absolute local driver path. For builds, provision dependencies/caches **beforehand**; use scratch-local `CARGO_HOME` and `RUSTUP_HOME` containing the offline dependencies/toolchain if needed. There is no install or bundling step.

Each invocation allocates `<checkout>/../tmp/desktop-e2e-XXXXXX`. Worker homes, workspaces, WebView2 or Chrome profiles, temp files, screenshots and logs stay there. Settings survive app restart within a spec but are not shared with the next spec. Old runs are never emptied or recursively deleted. `E2E_RUN_DIR` and `E2E_ARTIFACTS_DIR` are rejected; redirected scratch paths are rejected too. Logs and failure screenshots/HTML are in `artifacts/` inside the printed run directory.

The fixture check uses inert files and substitutes process creation/readiness at the WDIO hook boundary. It verifies driver arguments, both targets, isolation, and path rejection, **not** WebDriver protocol compatibility or a live UI.
