param([switch]$ForActions)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$workspace = $repo
if ($env:OPENAGENT_BUILD_WORKSPACE) {
    if (![IO.Path]::IsPathFullyQualified($env:OPENAGENT_BUILD_WORKSPACE)) { throw 'Expected an absolute build workspace' }
    $workspace = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:OPENAGENT_BUILD_WORKSPACE))
    if ($workspace -notin @($repo, (Split-Path $repo -Parent))) { throw 'Build workspace must be the repository or its parent' }
}
$root = Join-Path $workspace 'tmp'
$dir = [IO.Directory]::CreateDirectory($root)
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Expected a real directory: $root" }
# Do not reuse a concurrent job's downloads, or remove previous runs' files.
$run = Join-Path $root ("w-" + [IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null
if ($ForActions) {
    foreach ($key in 'TEMP','TMP','TMPDIR','GOTMPDIR') { "$key=$run" | Out-File -LiteralPath $env:GITHUB_ENV -Encoding utf8 -Append }
} else { $run }
