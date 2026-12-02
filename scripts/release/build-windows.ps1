param(
    [Parameter(Mandatory=$true)][string]$Tag,
    [string]$SigningKeyPath,
    [string]$SigningPasswordPath
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') { throw 'Release builds require Windows x64' }
foreach ($target in @($env:CARGO_BUILD_TARGET, $env:TAURI_ENV_TARGET_TRIPLE)) {
    if ($target -and $target -ne 'x86_64-pc-windows-msvc') { throw "Unsupported Windows release target: $target" }
}
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$tempKeys = 'TEMP','TMP','TMPDIR','GOTMPDIR'
$previous = @{}
foreach ($key in $tempKeys + @('TAURI_SIGNING_PRIVATE_KEY','TAURI_SIGNING_PRIVATE_KEY_PASSWORD','LIVEAGENT_APP_VERSION','LIVEAGENT_KBRAIN_RELEASE','OPENAGENT_RELEASE_TAG','GITHUB_REPOSITORY','NODE_USE_ENV_PROXY')) {
    $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
try {
    $scratch = & (Join-Path $PSScriptRoot 'new-windows-build-temp.ps1')
    foreach ($key in $tempKeys) { [Environment]::SetEnvironmentVariable($key, $scratch, 'Process') }
    $versionOutput = & node (Join-Path $PSScriptRoot 'prepare-app-version-from-tag.mjs') $Tag --json
    if ($LASTEXITCODE -ne 0) { throw 'Invalid release tag' }
    $version = $versionOutput | ConvertFrom-Json
    if (!$env:TAURI_SIGNING_PRIVATE_KEY -and !$SigningKeyPath) { throw 'An openAgent updater signing key is required' }
    if ($SigningKeyPath) { $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -LiteralPath $SigningKeyPath -Raw).Trim() }
    if ($SigningPasswordPath) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = (Get-Content -LiteralPath $SigningPasswordPath -Raw).Trim() }
    $env:LIVEAGENT_APP_VERSION = $version.appVersion
    $env:LIVEAGENT_KBRAIN_RELEASE = '1'
    $env:OPENAGENT_RELEASE_TAG = $version.releaseTag
    $env:GITHUB_REPOSITORY = 'OAO11/openAgent'
    $env:NODE_USE_ENV_PROXY = '1'
    Push-Location $repo
    try {
        $overlay = 'crates/agent-gui/src-tauri/tauri.version.generated.conf.json'
        & node scripts/release/prepare-app-version-from-tag.mjs $Tag --tauri-config $overlay
        if ($LASTEXITCODE -ne 0) { throw 'Version configuration failed' }
        & node scripts/release/prepare-kbrain.mjs --release
        if ($LASTEXITCODE -ne 0) { throw 'Locked K-brain preparation failed' }
        & node scripts/release/smoke-kbrain.mjs
        if ($LASTEXITCODE -ne 0) { throw 'K-brain version or protocol smoke check failed' }
        & npx.cmd --yes pnpm@10.32.1 --filter liveagent tauri build --target x86_64-pc-windows-msvc --bundles nsis --config src-tauri/tauri.windows.release.conf.json --config src-tauri/tauri.version.generated.conf.json
        if ($LASTEXITCODE -ne 0) { throw 'Windows Setup build failed' }
        $buildTempRoot = Split-Path -Parent $scratch
        $installer = Join-Path $buildTempRoot "target/x86_64-pc-windows-msvc/release/bundle/nsis/openAgent_$($version.appVersion)_x64-setup.exe"
        if (!(Test-Path -LiteralPath ($installer+'.sig'))) { throw 'Signed updater installer is missing' }
        $output = if ($env:OPENAGENT_BUILD_WORKSPACE) { Join-Path $buildTempRoot "result/releases/$Tag" } else { Join-Path $repo "dist/releases/$Tag" }
        if ((Test-Path -LiteralPath $output) -and (Get-ChildItem -LiteralPath $output -Force)) { throw 'Refusing nonempty release output directory' }
        New-Item -ItemType Directory -Force $output | Out-Null
        $name = "openAgent-$Tag-Windows-x64-Setup.exe"
        Copy-Item -LiteralPath $installer -Destination (Join-Path $output $name)
        Copy-Item -LiteralPath ($installer+'.sig') -Destination (Join-Path $output ($name+'.sig'))
        & node scripts/release/create-tauri-updater-manifest.mjs $output (Join-Path $output 'latest.json')
        if ($LASTEXITCODE -ne 0) { throw 'Updater manifest generation failed' }
        & node scripts/release/verify-updater-artifact.mjs (Join-Path $output $name) crates/agent-gui/src-tauri/updater-public-key.txt
        if ($LASTEXITCODE -ne 0) { throw 'Updater signature verification failed' }
        $checksums = @($name, ($name+'.sig'), 'latest.json') | ForEach-Object {
            $hash = (Get-FileHash -LiteralPath (Join-Path $output $_) -Algorithm SHA256).Hash.ToLowerInvariant()
            "$hash  $_"
        }
        [IO.File]::WriteAllLines((Join-Path $output 'SHA256SUMS.txt'), $checksums)
        Write-Output "Release artifacts: $output"
    } finally { Pop-Location }
} finally {
    foreach ($key in $previous.Keys) {
        if ($null -eq $previous[$key]) { Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
    }
}
