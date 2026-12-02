param([switch]$ForActions, [string]$ResultGroup, [scriptblock]$WithEnvironment)
$ErrorActionPreference = 'Stop'
$arguments = @(Join-Path $PSScriptRoot 'windows-build-environment.mjs')
if ($ResultGroup) { $arguments += $ResultGroup }
$json = & node.exe @arguments
if ($LASTEXITCODE -ne 0) { throw 'Cannot initialize project build directories' }
$paths = ($json | ConvertFrom-Json).PSObject.Properties
if ($ForActions) {
    foreach ($entry in $paths) { "$($entry.Name)=$($entry.Value)" | Out-File -LiteralPath $env:GITHUB_ENV -Encoding utf8 -Append }
} elseif ($WithEnvironment) {
    $previousPaths = @{}
    try {
        foreach ($entry in $paths) {
            $previousPaths[$entry.Name] = [Environment]::GetEnvironmentVariable($entry.Name, 'Process')
            [Environment]::SetEnvironmentVariable($entry.Name, $entry.Value, 'Process')
        }
        & $WithEnvironment $env:TEMP
    } finally {
        foreach ($key in $previousPaths.Keys) {
            if ($null -eq $previousPaths[$key]) { Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue }
            else { [Environment]::SetEnvironmentVariable($key, $previousPaths[$key], 'Process') }
        }
    }
} else { $paths['TEMP'].Value }
