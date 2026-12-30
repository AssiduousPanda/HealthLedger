<#
.SYNOPSIS
  Runs Cargo inside `apps/desktop/src-tauri` using a Visual Studio MSVC toolchain
  that actually provides desktop `lib\x64\msvcrt.lib` (avoiding incomplete side-by-side
  VS installations such as VS 18 Community with only `onecore` libs).
#>
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$CargoArgs
)

$ErrorActionPreference = "Stop"

if (-not $CargoArgs -or $CargoArgs.Count -eq 0) {
  $CargoArgs = @("check")
}

$vsCandidates = @(
  "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools",
  "${env:ProgramFiles}\Microsoft Visual Studio\2022\Community",
  "${env:ProgramFiles}\Microsoft Visual Studio\2022\Professional",
  "${env:ProgramFiles}\Microsoft Visual Studio\2022\Enterprise",
  "${env:ProgramFiles}\Microsoft Visual Studio\18\Community",
  "${env:ProgramFiles(x86)}\Microsoft Visual Studio\18\BuildTools"
)

$vcvars = $null
foreach ($root in $vsCandidates) {
  $candidateBat = Join-Path $root "VC\Auxiliary\Build\vcvars64.bat"
  if (Test-Path $candidateBat) {
    $hasMsvcrt = Get-ChildItem (Join-Path $root "VC\Tools\MSVC\*\lib\x64\msvcrt.lib") -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hasMsvcrt) {
      $vcvars = $candidateBat
      break
    }
  }
}

if (-not $vcvars) {
  throw "Could not find a Visual Studio installation with both vcvars64.bat and lib\x64\msvcrt.lib."
}

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) {
  $env:PATH = "$cargoBin;$env:PATH"
}

$srcTauriDir = Join-Path $PSScriptRoot "src-tauri"
$argLine = ($CargoArgs | ForEach-Object { if ($_ -match "\s") { "`"$_`"" } else { $_ } }) -join " "
Write-Host "Using MSVC environment: $vcvars"
cmd.exe /d /s /c "call `"$vcvars`" >nul && cd /d `"$srcTauriDir`" && cargo $argLine"
exit $LASTEXITCODE
