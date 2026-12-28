# Prepare the runtime directory to be embedded into the exe:
# Node runtime + project code + trimmed dependencies.
# Windows-native replacement for the author-specific build-runtime.sh.
# Usage (from project root):
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\launcher\build-runtime.ps1
$ErrorActionPreference = 'Stop'

# Project root = parent dir of this script
$ROOT = Split-Path -Parent $PSScriptRoot
$DST = Join-Path $PSScriptRoot 'runtime'
$NODE_EXE = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $NODE_EXE) { throw 'node.exe not found. Install Node.js 20+ and add it to PATH.' }

Write-Host "ROOT      = $ROOT"
Write-Host "DST       = $DST"
Write-Host "NODE_EXE  = $NODE_EXE"

Write-Host '=== Clean old runtime ==='
if (Test-Path $DST) {
  foreach ($lockDir in @('.windows\gui-browser-profile', '.windows\gui-consoles-profile')) {
    $p = Join-Path $DST $lockDir
    if (Test-Path $p) { Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue }
  }
  Remove-Item $DST -Recurse -Force -ErrorAction Stop
}
New-Item -ItemType Directory -Force -Path $DST | Out-Null

function Copy-Tree {
  param([string]$Src, [string]$Dst, [string[]]$ExcludeDirs = @(), [string[]]$ExcludeFiles = @())
  if (-not (Test-Path $Src)) { throw "Source missing: $Src" }
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  $xd = @(); foreach ($d in $ExcludeDirs) { if ($d) { $xd += $d } }
  $xf = @(); foreach ($f in $ExcludeFiles) { if ($f) { $xf += $f } }
  $rcArgs = @($Src, $Dst, '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
  if ($xd.Count) { $rcArgs += '/XD'; $rcArgs += $xd }
  if ($xf.Count) { $rcArgs += '/XF'; $rcArgs += $xf }
  & robocopy @rcArgs | Out-Null
  $code = $LASTEXITCODE
  if ($code -ge 8) { throw "robocopy failed (exit=$code): $Src -> $Dst" }
}

Write-Host '=== Copy node.exe ==='
Copy-Item $NODE_EXE (Join-Path $DST 'node.exe') -Force

Write-Host '=== Copy project skeleton ==='
Copy-Item (Join-Path $ROOT 'package.json') (Join-Path $DST 'package.json') -Force
if (Test-Path (Join-Path $ROOT 'package-lock.json')) {
  Copy-Item (Join-Path $ROOT 'package-lock.json') (Join-Path $DST 'package-lock.json') -Force
}

Write-Host '=== Copy windows/ (exclude tests) ==='
Copy-Tree -Src (Join-Path $ROOT 'windows') -Dst (Join-Path $DST 'windows') `
  -ExcludeDirs @('test', 'tests', '.git') -ExcludeFiles @('*.test.mjs', '*.log', '*.pid')

Write-Host '=== Copy naver-api/ (exclude tests and runtime data) ==='
Copy-Tree -Src (Join-Path $ROOT 'naver-api') -Dst (Join-Path $DST 'naver-api') `
  -ExcludeDirs @('test', 'tests', '.git') -ExcludeFiles @('*.test.mjs', '*.log', '*.pid')

Write-Host '=== Copy root node_modules/ (patchright etc.) ==='
Copy-Tree -Src (Join-Path $ROOT 'node_modules') -Dst (Join-Path $DST 'node_modules') `
  -ExcludeDirs @('.cache', '.bin', 'test', 'tests', '.git') -ExcludeFiles @('*.md', '*.log')

Write-Host '=== Trim cycletls: keep only Windows x64 index.exe / index.js / index.d.ts ==='
$ct = Join-Path $DST 'naver-api\node_modules\cycletls\dist'
if (Test-Path $ct) {
  Get-ChildItem $ct -Recurse -File | Where-Object {
    $_.Name -notin @('index.exe', 'index.js', 'index.d.ts')
  } | Remove-Item -Force -ErrorAction SilentlyContinue
}

Write-Host '=== Clean runtime data (data / instance leftovers) ==='
$dataDir = Join-Path $DST 'naver-api\data'
if (Test-Path $dataDir) {
  Get-ChildItem $dataDir -Recurse -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
} else {
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
}
$winDir = Join-Path $DST '.windows'
if (Test-Path $winDir) {
  Get-ChildItem $winDir -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '\.(log|meta|pid|port|dataroot)$' -or $_.Name -eq 'gui-token.txt' } |
    Remove-Item -Force -ErrorAction SilentlyContinue
}

Write-Host '=== Write version tag ==='
Set-Content -Path (Join-Path $DST '.version') -Value 'NaverAPI-Embedded-V11.21' -NoNewline -Encoding ascii

Write-Host '=== Result ==='
$size = (Get-ChildItem $DST -Recurse -File | Measure-Object Length -Sum).Sum
$count = (Get-ChildItem $DST -Recurse -File).Count
Write-Host ("runtime total size: {0:N2} MB" -f ($size / 1MB))
Write-Host "runtime file count: $count"
Write-Host "node.exe: $((Get-Item (Join-Path $DST 'node.exe')).Length) bytes"
Write-Host 'runtime ready.'
