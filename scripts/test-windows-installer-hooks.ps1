param(
    [string]$MakeNsis = "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe",
    [string]$Rustc = 'rustc.exe'
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('openagent-hook-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $scratch | Out-Null
$name = 'openagent-hook-' + [guid]::NewGuid().ToString('N')
$exe = Join-Path $scratch "$name.exe"
& $Rustc (Join-Path $PSScriptRoot 'fixtures\installer-lock.rs') -o $exe
if ($LASTEXITCODE -ne 0) { throw 'Failed to build lock fixture' }
$hook = Join-Path $repo 'crates\agent-gui\src-tauri\windows\installer-hooks.nsh'
$generated = & "$PSScriptRoot/fixtures/bundle-installer-hooks.ps1" $repo $scratch $name $exe $hook
$template = Get-Content $generated.FullName -Raw
$call = '!insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"'
foreach ($phase in 'Install','Uninstall') {
    $body = [regex]::Match($template, "(?ms)^Section $phase\s+(.*?)^SectionEnd").Groups[1].Value
    $pre = "!insertmacro NSIS_HOOK_PRE$($phase.ToUpper())"
    if (!$body.Contains($pre) -or $body.IndexOf($call) -le $body.IndexOf($pre)) { throw "Changed stock $phase call order" }
}
Push-Location $generated.DirectoryName
try {
    & $MakeNsis /V4 installer.nsi > "$scratch/compile.log"
    if ($LASTEXITCODE -ne 0) { throw 'Failed to trace full installer compilation' }
} finally { Pop-Location }
$expanded = Get-Content "$scratch/compile.log" -Raw
if ($expanded -match '(?im)^Plugin command: KillProcess' -or
    [regex]::Matches($expanded,'(?im)^Plugin command: FindProcessCurrentUser').Count -ne 2) { throw 'Unexpected process commands in compiled installer' }
$utils = Join-Path $generated.DirectoryName 'utils.nsh'
$plugin = [regex]::Match($template, '(?m)^!define ADDITIONALPLUGINSPATH "([^"]+)"').Groups[1].Value
# Keep real plugin, includes, call order and section namespaces. Substitute only
# disposable file operations; never run the bundled installer or touch shell/registry.
$source = @'
Unicode true
!include LogicLib.nsh
!include FileFunc.nsh
!include "@UTILS@"
!include "@HOOK@"
!addplugindir "@PLUGIN@"
!define MAINBINARYNAME "@PARENT@"
!define PRODUCTNAME "Fixture"
Name "Installer process regression fixture"
OutFile "fixture.exe"
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent
Var DeleteAppDataCheckboxState
Var UpdateMode
Section Install
  ${GetOptions} $CMDLINE "/ROOT=" $INSTDIR
  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif
  @CALL@
  WriteUninstaller "$INSTDIR\fixture-un.exe"
SectionEnd
Section Uninstall
  ${GetOptions} $CMDLINE "/ROOT=" $INSTDIR
  ${GetOptions} $CMDLINE "/DELETE=" $DeleteAppDataCheckboxState
  ${GetOptions} $CMDLINE "/UPDATE=" $UpdateMode
  !insertmacro NSIS_HOOK_PREUNINSTALL
  @CALL@
  Delete "$INSTDIR\program-sentinel"
  ${If} $DeleteAppDataCheckboxState = 1
    Delete "$INSTDIR\legacy-preview\sentinel"
  ${EndIf}
  !insertmacro NSIS_HOOK_POSTUNINSTALL
SectionEnd
'@
$source.Replace('@UTILS@',$utils).Replace('@HOOK@',$hook).Replace('@PLUGIN@',$plugin).Replace('@PARENT@',$name).Replace('@CALL@',$call) | Set-Content "$scratch/fixture.nsi"
Push-Location $scratch
try {
    & $MakeNsis /V2 fixture.nsi
    if ($LASTEXITCODE -ne 0) { throw 'Failed to compile isolated fixture' }
} finally { Pop-Location }
function Run-Fixture($binary, $root, [string[]]$flags) {
    $argsList = @('/S', "/ROOT=`"$root`"") + $flags
    if ($binary -eq 'fixture-un.exe') { $argsList += "_?=$scratch" } # run in-place and wait for the actual result
    (Start-Process "$scratch/$binary" -ArgumentList $argsList -WindowStyle Hidden -PassThru -Wait).ExitCode
}
function New-Root($dir) {
    $root = Join-Path $scratch $dir
    New-Item -ItemType Directory "$root/data", "$root/legacy-preview" | Out-Null
    'keep preview' | Set-Content "$root/legacy-preview/sentinel"
    'config' | Set-Content "$root/data/config.sqlite"
    'app' | Set-Content "$root/program-sentinel"
    $root
}
$results = @()
function Result($case, $pass) { $script:results += [pscustomobject]@{case=$case; pass=[bool]$pass} }
if ((Run-Fixture 'fixture.exe' $scratch @()) -ne 0 -or !(Test-Path "$scratch/fixture-un.exe")) { throw 'Install without matching process failed' }
foreach ($flag in '0','1','explicit') {
    foreach ($update in 0,1) {
        $root = New-Root "flags-$flag-$update"
        $flags = if ($flag -eq 'explicit') { @('/DELETE=0','/DELETEAPPDATA') } else { @("/DELETE=$flag") }
        $rc = Run-Fixture 'fixture-un.exe' $root (@($flags) + "/UPDATE=$update")
        Result "delete=$flag update=$update" ($rc -eq 0 -and !(Test-Path "$root/program-sentinel") -and ((Test-Path "$root/data/config.sqlite") -eq ($flag -eq '0' -or $update -eq 1)) -and (Test-Path "$root/legacy-preview/sentinel"))
    }
}
$root = New-Root "installed user's app"
$ready = "$scratch/preview-ready"
$preview = Start-Process $exe -ArgumentList 'child', "`"$scratch/preview.sqlite`"", "`"$ready`"" -WindowStyle Hidden -PassThru
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!(Test-Path $ready) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }
    if (!(Test-Path $ready)) { throw 'Preview did not start' }
    foreach ($binary in 'fixture.exe','fixture-un.exe') {
        foreach ($update in 0,1) {
            $rc = Run-Fixture $binary $root @('/DELETE=1',"/UPDATE=$update",'/DELETEAPPDATA')
            Result "preview only: $binary update=$update" ($rc -ne 0 -and !$preview.HasExited -and !(Test-Path "$root/fixture-un.exe") -and (Test-Path "$root/program-sentinel") -and (Test-Path "$root/data/config.sqlite") -and (Test-Path "$root/legacy-preview/sentinel"))
        }
    }
} finally { if (!$preview.HasExited) { $preview.Kill(); $preview.WaitForExit() } }
$lock = [IO.File]::Open("$root/data/config.sqlite", 'Open', 'ReadWrite', 'None')
try {
    $rc = Run-Fixture 'fixture-un.exe' $root @('/DELETE=1','/UPDATE=0')
    Result 'persistent lock reports failure' ($rc -ne 0 -and (Test-Path "$root/data/config.sqlite") -and !(Test-Path "$root/program-sentinel"))
} finally { $lock.Dispose() }
$results | ConvertTo-Json | Set-Content "$scratch/results.json"
$results | Format-Table
Write-Output "Fixture output: $scratch"
if (@($results | Where-Object { !$_.pass }).Count -ne 0) { throw 'Installer regression failed' }
