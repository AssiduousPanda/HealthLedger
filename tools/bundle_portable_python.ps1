<#
.SYNOPSIS
  Bundles a portable, offline 2046 HLV2 recovery kit for Windows x64.
.DESCRIPTION
  Downloads the pinned CPython embeddable zip + prebuilt binary wheels for
  `cryptography` and `argon2-cffi`, packages `tools/recover_vault.py`,
  `docs/HLV2-FORMAT.md`, and the golden vectors JSON into
  `dist-recovery/hlv2-recovery-kit-win-x64.zip`, and executes `--verify-vectors`.
  Run outside the sandbox (requires network access for Python.org / PyPI).
#>
param(
  [string]$PythonVersion = "3.12.8",
  [string]$OutDir = "dist-recovery"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$workDir = Join-Path $OutDir "staging-win-x64"
$wheelCache = Join-Path $OutDir "wheel-cache"
$wheelsDir = Join-Path $workDir "wheels"
$runtimeDir = Join-Path $workDir "python"

New-Item -ItemType Directory -Force -Path $wheelCache | Out-Null
# Preserve any previously downloaded wheels before resetting staging
if (Test-Path $wheelsDir) {
  Get-ChildItem $wheelsDir -Filter "*.whl" | Copy-Item -Destination $wheelCache -Force
}

if (Test-Path $workDir) { Remove-Item -Recurse -Force $workDir }
New-Item -ItemType Directory -Force -Path $wheelsDir | Out-Null
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

$embedUrl = "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip"
$embedZip = Join-Path $OutDir "python-$PythonVersion-embed-amd64.zip"
if (-not (Test-Path $embedZip)) {
  Write-Host "Downloading embeddable Python $PythonVersion..."
  Invoke-WebRequest -Uri $embedUrl -OutFile $embedZip
}
Expand-Archive -Path $embedZip -DestinationPath $runtimeDir -Force

$pyExe = Join-Path $runtimeDir "python.exe"
# Enable site-packages & unzip wheels directly into runtime/Lib/site-packages
$pth = Get-ChildItem $runtimeDir -Filter "python*._pth" | Select-Object -First 1
(Get-Content $pth.FullName) -replace "^#import site", "import site" | Set-Content $pth.FullName
Add-Content -Path $pth.FullName -Value "Lib\site-packages"

$cachedWheels = Get-ChildItem $wheelCache -Filter "*.whl" -ErrorAction SilentlyContinue
if (-not $cachedWheels -or $cachedWheels.Count -eq 0) {
  Write-Host "Downloading Windows x64 wheels (cryptography, argon2-cffi)..."
  $hostPy = (Get-Command python -ErrorAction SilentlyContinue).Source
  if (-not $hostPy -or $hostPy -match "WindowsApps") {
    $fallback = Join-Path $env:LOCALAPPDATA "Programs\Python\Python312\python.exe"
    if (Test-Path $fallback) { $hostPy = $fallback }
  }
  if (-not $hostPy) { throw "Could not find host Python 3.12 to run pip download." }
  & $hostPy -m pip download --only-binary=:all: --platform win_amd64 --python-version 3.12 --dest $wheelCache `
    "cryptography>=43.0.0" "argon2-cffi>=23.1.0"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
  Write-Host "Using cached wheels from $wheelCache ($($cachedWheels.Count) files)..."
}
Get-ChildItem $wheelCache -Filter "*.whl" | Copy-Item -Destination $wheelsDir -Force

$siteDir = Join-Path $runtimeDir "Lib\site-packages"
New-Item -ItemType Directory -Force -Path $siteDir | Out-Null
# PowerShell 5.1 Expand-Archive rejects .whl extensions; extract via bundled Python zipfile
& $pyExe -c "import glob, os, sys, zipfile; site=sys.argv[1]; wheels=sorted(glob.glob(os.path.join(sys.argv[2], '*.whl'))); [zipfile.ZipFile(w).extractall(site) for w in wheels]; print(f'Extracted {len(wheels)} wheels into {site}')" $siteDir $wheelsDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Copy-Item "tools\recover_vault.py" -Destination (Join-Path $workDir "recover_vault.py")
Copy-Item "docs\HLV2-FORMAT.md" -Destination (Join-Path $workDir "HLV2-FORMAT.md")
Copy-Item "packages\core\src\crypto\vectors\hlv2-v2-vectors.json" -Destination (Join-Path $workDir "hlv2-v2-vectors.json")
Set-Content -Path (Join-Path $workDir "recover-vault.bat") -Encoding ASCII -Value '@"%~dp0python\python.exe" "%~dp0recover_vault.py" %*'

Write-Host "Verifying golden vectors with bundled portable Python..."
& $pyExe (Join-Path $workDir "recover_vault.py") --verify-vectors (Join-Path $workDir "hlv2-v2-vectors.json")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$outZip = Join-Path $OutDir "hlv2-recovery-kit-win-x64.zip"
if (Test-Path $outZip) { Remove-Item -Force $outZip }
Compress-Archive -Path "$workDir\*" -DestinationPath $outZip
Write-Host "Created portable recovery kit: $outZip"
