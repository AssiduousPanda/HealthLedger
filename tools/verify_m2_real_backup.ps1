# HealthLedger Vault — Zero-Secret M2 Real-Backup Exit-Gate Runner
# Uses masked SecureString prompts so passphrases and recovery keys never echo
# or enter PowerShell command history. Cleans up temporary vault copies by default.

param(
  [string]$ZipPath = "",
  [switch]$LiveSupabase,
  [switch]$KeepTempOutput
)

$ErrorActionPreference = "Stop"

function Convert-SecureStringToPlainText {
  param([System.Security.SecureString]$SecureValue)
  if ($null -eq $SecureValue -or $SecureValue.Length -eq 0) {
    return ""
  }
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

if (-not $LiveSupabase -and [string]::IsNullOrWhiteSpace($ZipPath)) {
  Add-Type -AssemblyName System.Windows.Forms
  $dialog = New-Object System.Windows.Forms.OpenFileDialog
  $dialog.Title = "Select your HealthLedger v1 Backup (.hlvault.zip)"
  $dialog.Filter = "HealthLedger v1 Backup (*.hlvault.zip)|*.hlvault.zip|All files (*.*)|*.*"
  $downloads = Join-Path $HOME "Downloads"
  if (Test-Path $downloads) {
    $dialog.InitialDirectory = $downloads
  }
  $dialogResult = $dialog.ShowDialog()
  if ($dialogResult -ne [System.Windows.Forms.DialogResult]::OK) {
    Write-Host "Cancelled."
    exit 0
  }
  $ZipPath = $dialog.FileName
}

if (-not $LiveSupabase -and -not (Test-Path $ZipPath)) {
  throw "Backup archive not found: $ZipPath"
}

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$scratchRoot = Join-Path $env:TEMP "hlv2-m2-gate-$timestamp"
$vaultDir = Join-Path $scratchRoot "vault"
$trustDir = Join-Path $scratchRoot "trust"
$outZip = Join-Path $scratchRoot "migrated.hlvault2.zip"
$outReport = Join-Path $scratchRoot "migration-report.md"

New-Item -ItemType Directory -Path $scratchRoot -Force | Out-Null

$savedV1Pass = $env:HL_V1_PASSPHRASE
$savedV1Rec = $env:HL_V1_RECOVERY_KEY
$savedV2Pass = $env:HL_V2_PASSPHRASE
$savedV1Email = $env:HL_V1_EMAIL
$savedV1Password = $env:HL_V1_PASSWORD

try {
  $secPass = Read-Host "Enter v1 Master Passphrase (or press Enter to use v1 64-hex Recovery Key)" -AsSecureString
  $plainPass = Convert-SecureStringToPlainText -SecureValue $secPass
  if (-not [string]::IsNullOrEmpty($plainPass)) {
    $env:HL_V1_PASSPHRASE = $plainPass
    Remove-Item Env:HL_V1_RECOVERY_KEY -ErrorAction SilentlyContinue
  } else {
    $secRec = Read-Host "Enter v1 64-hex Recovery Key" -AsSecureString
    $plainRec = Convert-SecureStringToPlainText -SecureValue $secRec
    if ([string]::IsNullOrWhiteSpace($plainRec)) {
      throw "Either a v1 Master Passphrase or 64-hex Recovery Key is required."
    }
    $env:HL_V1_RECOVERY_KEY = $plainRec.Trim()
    Remove-Item Env:HL_V1_PASSPHRASE -ErrorAction SilentlyContinue
  }

  # Ephemeral passphrase used only for this isolated dry-run scratch vault
  $env:HL_V2_PASSPHRASE = [guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")

  $nodeArgs = @(
    "tools/migrate_v1_to_v2.mjs",
    "--out-vault", $vaultDir,
    "--out-trust", $trustDir,
    "--out-zip", $outZip,
    "--out-report", $outReport,
    "--verify-recovery",
    "--print-report"
  )

  if ($LiveSupabase) {
    $email = Read-Host "Enter v1 Supabase email"
    $secSupaPw = Read-Host "Enter v1 Supabase password" -AsSecureString
    $env:HL_V1_EMAIL = $email.Trim()
    $env:HL_V1_PASSWORD = Convert-SecureStringToPlainText -SecureValue $secSupaPw
    $nodeArgs += "--live-supabase"
  } else {
    $nodeArgs += @("--zip", $ZipPath)
  }

  Write-Host "`nRunning M2 migration dry-run & full recovery verification..."
  & node @nodeArgs
  if ($LASTEXITCODE -ne 0) {
    throw "M2 migration dry-run failed with exit code $LASTEXITCODE"
  }

  Write-Host "`nPHI-free migration report saved to: $outReport"
  if ($KeepTempOutput) {
    Write-Host "Keeping temporary vault output at: $scratchRoot"
  }
} finally {
  if ($null -ne $savedV1Pass) { $env:HL_V1_PASSPHRASE = $savedV1Pass } else { Remove-Item Env:HL_V1_PASSPHRASE -ErrorAction SilentlyContinue }
  if ($null -ne $savedV1Rec) { $env:HL_V1_RECOVERY_KEY = $savedV1Rec } else { Remove-Item Env:HL_V1_RECOVERY_KEY -ErrorAction SilentlyContinue }
  if ($null -ne $savedV2Pass) { $env:HL_V2_PASSPHRASE = $savedV2Pass } else { Remove-Item Env:HL_V2_PASSPHRASE -ErrorAction SilentlyContinue }
  if ($null -ne $savedV1Email) { $env:HL_V1_EMAIL = $savedV1Email } else { Remove-Item Env:HL_V1_EMAIL -ErrorAction SilentlyContinue }
  if ($null -ne $savedV1Password) { $env:HL_V1_PASSWORD = $savedV1Password } else { Remove-Item Env:HL_V1_PASSWORD -ErrorAction SilentlyContinue }

  if (-not $KeepTempOutput) {
    foreach ($p in @($vaultDir, $trustDir, $outZip)) {
      if (Test-Path $p) {
        Remove-Item -Path $p -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
    Write-Host "Cleaned up temporary dry-run vault/trust/zip copies."
  }
}
