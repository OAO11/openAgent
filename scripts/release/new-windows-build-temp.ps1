param([switch]$ForActions)
$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$root = Join-Path $repo 'tmp'
$dir = [IO.Directory]::CreateDirectory($root)
if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Expected a real directory: $root" }
# Do not reuse a concurrent job's downloads, or remove previous runs' files.
$run = Join-Path $root ("w-" + [IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null
if ($ForActions) {
    foreach ($key in 'TEMP','TMP','TMPDIR','GOTMPDIR') { "$key=$run" | Out-File -LiteralPath $env:GITHUB_ENV -Encoding utf8 -Append }
} else { $run }
