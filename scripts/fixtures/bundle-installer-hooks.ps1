# Compile (never execute) the pinned CLI's full stock template against a dummy binary.
# Return its generated script so the runtime fixture uses real include/call sites.
param($Repo, $Scratch, $ParentName, $ParentExe, $HookPath)
$gui = Join-Path $Repo 'crates/agent-gui'
$cli = Join-Path $gui 'node_modules/@tauri-apps/cli'
$version = (Get-Content "$cli/package.json" -Raw | ConvertFrom-Json).version
if ($version -ne '2.11.4') { throw "Review the NSIS template contract for Tauri CLI $version" }
$project = Join-Path $Scratch 'bundle-fixture'
$previousTarget = $env:CARGO_TARGET_DIR
if (!$previousTarget) { throw 'Run through the Windows installer-hooks test with a project build environment' }
# Never mix stock-template output with production bundles or another fixture run.
$target = Join-Path $previousTarget $ParentName
New-Item -ItemType Directory -Force "$project/src", "$target/release" | Out-Null
@"
[package]
name = "$ParentName"
version = "0.1.0"
edition = "2021"
"@ | Set-Content "$project/Cargo.toml"
'fn main() {}' | Set-Content "$project/src/main.rs"
Copy-Item $ParentExe "$project/target/release/$ParentName.exe"
$nsis = @{ installerHooks = $HookPath; installMode = 'currentUser'; compression = 'none' }
@{ productName = 'OpenAgentFixture'; version = '0.1.0'; identifier = 'test.openagent.fixture'; bundle = @{
    active = $true; icon = @("$gui/src-tauri/icons/icon-windows.ico"); windows = @{ nsis = $nsis }
} } | ConvertTo-Json -Depth 8 | Set-Content "$project/tauri.conf.json"
Push-Location $project
try {
    & node "$cli/tauri.js" bundle --bundles nsis *> "$Scratch/bundle.log"
    if ($LASTEXITCODE -ne 0) { throw (Get-Content "$Scratch/bundle.log" -Raw) }
} finally { Pop-Location }
$script = @(Get-ChildItem "$project/target" -Recurse -Filter installer.nsi)
if ($script.Count -ne 1) { throw 'Expected one generated installer.nsi' }
$script[0]
