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

$workDir = Join-Path $OutDir "staging-win-x64"
$wheelsDir = Join-Path $workDir "wheels"
$runtimeDir = Join-Path $workDir "python"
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

Write-Host "Downloading Windows x64 wheels (cryptography, argon2-cffi)..."
$pyExe = Join-Path $runtimeDir "python.exe"
# Enable site-packages & unzip wheels directly into runtime/Lib/site-packages
$pth = Get-ChildItem $runtimeDir -Filter "python*._pth" | Select-Object -First 1
(Get-Content $pth.FullName) -replace "^#import site", "import site" | Set-Content $pth.FullName
Add-Content -Path $pth.FullName -Value "Lib\site-packages"

pip download --only-binary=:all: --platform win_amd64 --python-version 3.12 --dest $wheelsDir `
  "cryptography>=43.0.0" "argon2-cffi>=23.1.0"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$siteDir = Join-Path $runtimeDir "Lib\site-packages"
New-Item -ItemType Directory -Force -Path $siteDir | Out-Null
Get-ChildItem $wheelsDir -Filter "*.whl" | ForEach-Object {
  Expand-Archive -Path $_.FullName -DestinationPath $siteDir -Force
}

Copy-Item "tools\recover_vault.py" -Destination (Join-Path $workDir "recover_vault.py")
Copy-Item "docs\HLV2-FORMAT.md" -Destination (Join-Path $workDir "HLV2-FORMAT.md")
Copy-Item "packages\core\src\crypto\vectors\hlv2-v2-vectors.json" -Destination (Join-Path $workDir "hlv2-v2-vectors.json")

Write-Host "Verifying golden vectors with bundled portable Python..."
& $pyExe (Join-Path $workDir "recover_vault.py") --verify-vectors (Join-Path $workDir "hlv2-v2-vectors.json")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$outZip = Join-Path $OutDir "hlv2-recovery-kit-win-x64.zip"
if (Test-Path $outZip) { Remove-Item -Force $outZip }
Compress-Archive -Path "$workDir\*" -DestinationPath $outZip
Write-Host "Created portable recovery kit: $outZip"
