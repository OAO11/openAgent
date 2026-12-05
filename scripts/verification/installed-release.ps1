param(
  [ValidatePattern('^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')]
  [string]$OldVersion = '0.1.25',
  [ValidatePattern('^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')]
  [string]$NewVersion = '0.1.26',
  [ValidatePattern('^[0-9a-fA-F]{64}$')]
  [string]$OldSha256 = '91df2bb44e6af3acf680a53c06d8043df0e5c3797864b6e755fd4cd636253c99',
  [ValidatePattern('^[0-9a-fA-F]{64}$')]
  [string]$NewSha256 = '14a1c2b2a4a6476053150af220548f80a89648020f425613ddd5026e3b063a16'
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') { throw 'This destructive acceptance fixture is restricted to an ephemeral Windows Actions runner' }
if ([version]$NewVersion -le [version]$OldVersion) { throw 'The upgrade target must be newer than the installed version' }
$root = Join-Path $env:RUNNER_TEMP 'openagent-acceptance'
$evidence = Join-Path $root 'evidence'
$installRoot = Join-Path $root 'installed app'
$downloads = Join-Path $root 'downloads'
New-Item -ItemType Directory -Force $evidence,$downloads | Out-Null
$script:results = @()
$script:appProcess = $null
function Check([string]$name,[bool]$passed,$detail) {
  $script:results += [pscustomobject]@{ name=$name; passed=$passed; detail=$detail; at=[DateTime]::UtcNow.ToString('o') }
  $script:results | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence 'results.json') -Encoding utf8
  if (!$passed) { throw "Acceptance failed: $name" }
  Write-Output "PASS $name"
}
function Run-Installer([string]$file,[string]$flags) {
  $p = Start-Process -FilePath $file -ArgumentList $flags -WindowStyle Hidden -PassThru
  if (!$p.WaitForExit(120000)) { $p.Kill($true); throw "Installer timed out: $file" }
  $p.ExitCode
}
function Check-Installation([string]$version) {
  $exe = Get-Item -LiteralPath (Join-Path $installRoot 'openAgent.exe')
  Check "binary version $version" ($exe.VersionInfo.ProductVersion -eq $version) $exe.VersionInfo.ProductVersion
  $registry = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\openAgent'
  Check "registered version $version" ($registry.DisplayVersion -eq $version -and $registry.InstallLocation.Trim('"') -eq $installRoot) @{version=$registry.DisplayVersion;location=$registry.InstallLocation}
  Check "uninstaller exists $version" (Test-Path -LiteralPath (Join-Path $installRoot 'uninstall.exe')) $null
  $links = @()
  $shell = New-Object -ComObject WScript.Shell
  foreach ($base in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'))) {
    foreach ($file in @(Get-ChildItem -LiteralPath $base -Recurse -Filter 'openAgent.lnk' -ErrorAction SilentlyContinue)) {
      $shortcut=$shell.CreateShortcut($file.FullName)
      $links += @{path=$file.FullName;target=$shortcut.TargetPath;icon=$shortcut.IconLocation}
    }
  }
  Check "shortcut targets $version" ($links.Count -gt 0 -and @($links | Where-Object { $_.target -ne (Join-Path $installRoot 'openAgent.exe') }).Count -eq 0) $links
}
function Save-StartupDiagnostics([string]$phase) {
  $processes = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(openAgent|msedgewebview2|k-brain|hypervbrain).*\.exe$' } | Select-Object Name,ProcessId,ParentProcessId,ExecutablePath,CommandLine)
  $windows = @(Get-Process | Where-Object { $_.ProcessName -match 'openAgent|msedgewebview2' } | Select-Object Id,ProcessName,MainWindowHandle,MainWindowTitle,Responding)
  $runtime = @()
  foreach ($base in @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients','HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients')) {
    if (Test-Path -LiteralPath $base) { $runtime += @(Get-ChildItem -LiteralPath $base | Get-ItemProperty | Select-Object name,pv,location) }
  }
  $app = if ($script:appProcess) { @{pid=$script:appProcess.Id;hasExited=$script:appProcess.HasExited;exitCode=if ($script:appProcess.HasExited) {$script:appProcess.ExitCode} else {$null}} } else {$null}
  $events = @(Get-WinEvent -FilterHashtable @{LogName='Application';StartTime=(Get-Date).AddMinutes(-10);Level=2} -MaxEvents 15 -ErrorAction SilentlyContinue | Select-Object TimeCreated,ProviderName,Message)
  $files = @(Get-ChildItem -LiteralPath $installRoot -File -Recurse -ErrorAction SilentlyContinue | Select-Object FullName,Length)
  @{phase=$phase;app=$app;processes=$processes;windows=$windows;runtime=$runtime;events=$events;files=$files} | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence "diagnostics-$phase.json") -Encoding utf8
}
function Start-App([string]$mode) {
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=19326'
  # Elevated Windows runners ignore environment and HKCU WebView2 overrides.
  # Use the documented HKLM override scoped to the acceptance executable.
  # https://learn.microsoft.com/microsoft-edge/webview2/concepts/security
  $policy='HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
  New-Item -Path $policy -Force | Out-Null
  New-ItemProperty -LiteralPath $policy -Name 'openAgent.exe' -Value '--remote-debugging-port=19326' -PropertyType String -Force | Out-Null
  $script:appProcess=Start-Process -FilePath (Join-Path $installRoot 'openAgent.exe') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $evidence "app-$mode-stdout.log") -RedirectStandardError (Join-Path $evidence "app-$mode-stderr.log")
  Save-StartupDiagnostics "$mode-before"
  & node scripts/verification/installed-ui.mjs $mode $evidence $installRoot
  $uiExitCode=$LASTEXITCODE
  Save-StartupDiagnostics "$mode-after"
  Check "real app startup $mode" ($uiExitCode -eq 0 -and !$script:appProcess.HasExited) @{pid=$script:appProcess.Id}
}
function Stop-App {
  & node scripts/verification/installed-ui.mjs exit $evidence $installRoot
  if ($LASTEXITCODE -ne 0) { throw 'Could not request graceful shutdown' }
  Check 'graceful app exit' ($script:appProcess.WaitForExit(30000)) $null
  $deadline=[DateTime]::UtcNow.AddSeconds(20)
  do {
    $children=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installRoot,[StringComparison]::OrdinalIgnoreCase) })
    if ($children.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  Check 'installed backend processes stopped' ($children.Count -eq 0) @($children | Select-Object Name,ProcessId)
}
try {
  Check 'clean runner has no existing installation' (!(Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\openAgent')) $null
  $versions=@($OldVersion,$NewVersion)
  $expected=@{}
  $expected[$OldVersion]=$OldSha256.ToLowerInvariant()
  $expected[$NewVersion]=$NewSha256.ToLowerInvariant()
  foreach ($version in $versions) {
    $dir=Join-Path $downloads $version
    New-Item -ItemType Directory -Force $dir | Out-Null
    gh release download "v$version" --repo OAO11/openAgent --dir $dir --pattern '*.exe' --pattern '*.sig' --pattern 'latest.json' --pattern 'SHA256SUMS.txt'
    if ($LASTEXITCODE -ne 0) { throw 'Release download failed' }
    $setup=Join-Path $dir "openAgent-v$version-Windows-x64-Setup.exe"
    Check "published installer hash $version" ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLower() -eq $expected[$version]) $expected[$version]
    & node scripts/release/verify-updater-artifact.mjs $setup crates/agent-gui/src-tauri/updater-public-key.txt
    if ($LASTEXITCODE -ne 0) { throw 'Updater signature verification failed' }
  }
  $old=Join-Path $downloads "$OldVersion/openAgent-v$OldVersion-Windows-x64-Setup.exe"
  $new=Join-Path $downloads "$NewVersion/openAgent-v$NewVersion-Windows-x64-Setup.exe"
  Check "fresh install $OldVersion" ((Run-Installer $old "/S /D=$installRoot") -eq 0) $null
  Check-Installation $OldVersion
  Start-App 'seed'
  $sentinel=Join-Path $installRoot 'data/acceptance-sentinel.txt'
  'preserve actual installed application data' | Set-Content -LiteralPath $sentinel -Encoding utf8
  $sentinelHash=(Get-FileHash -LiteralPath $sentinel).Hash
  $blocked=Run-Installer $new "/S /UPDATE /D=$installRoot"
  Check 'upgrade refuses a running app without terminating it' ($blocked -ne 0 -and !$script:appProcess.HasExited) @{exitCode=$blocked;pid=$script:appProcess.Id}
  Check-Installation $OldVersion
  Stop-App
  Check "upgrade $OldVersion to $NewVersion" ((Run-Installer $new "/S /UPDATE /D=$installRoot") -eq 0) $null
  Check-Installation $NewVersion
  Check 'data file survives upgrade' ((Get-FileHash -LiteralPath $sentinel).Hash -eq $sentinelHash) $null
  Start-App 'upgraded'
  Stop-App
  $uninstaller=Join-Path $installRoot 'uninstall.exe'
  Check 'default uninstall succeeds' ((Run-Installer $uninstaller "/S _?=$installRoot") -eq 0) $null
  Check 'default uninstall retains data and removes executable' ((Test-Path -LiteralPath $sentinel) -and !(Test-Path -LiteralPath (Join-Path $installRoot 'openAgent.exe'))) $null
  Check 'uninstall removes product registry' (!(Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\openAgent')) $null
  Check "reinstall $NewVersion with retained data" ((Run-Installer $new "/S /D=$installRoot") -eq 0) $null
  Check-Installation $NewVersion
  Start-App 'reinstalled'
  Stop-App
  Check 'explicit data removal uninstall succeeds' ((Run-Installer $uninstaller "/S /DELETEAPPDATA _?=$installRoot") -eq 0) $null
  Check 'explicit uninstall removes installation data' (!(Test-Path -LiteralPath (Join-Path $installRoot 'data'))) $null
  Check 'explicit uninstall removes application and registration' (!(Test-Path -LiteralPath (Join-Path $installRoot 'openAgent.exe')) -and !(Test-Path -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\openAgent')) $null
} catch {
  $failure=$_
  try { Save-StartupDiagnostics 'failure' } catch { Write-Warning "Diagnostic collection failed: $_" }
  $failure | Out-String | Set-Content -LiteralPath (Join-Path $evidence 'failure.txt') -Encoding utf8
  throw
} finally {
  if ($script:appProcess -and !$script:appProcess.HasExited) { $script:appProcess.Kill($true) }
  Remove-ItemProperty -LiteralPath 'HKLM:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments' -Name 'openAgent.exe' -ErrorAction SilentlyContinue
  $script:results | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence 'results.json') -Encoding utf8
}
