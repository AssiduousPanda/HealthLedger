'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const SESSION_FILENAME = 'vault-session.enc';

function getSessionPath(userDataDir) {
  return path.join(userDataDir, SESSION_FILENAME);
}

function canUseOsEncryption(safeStorage) {
  return Boolean(
    safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable() &&
      typeof safeStorage.encryptString === 'function' &&
      typeof safeStorage.decryptString === 'function',
  );
}

/**
 * Encrypts and stores the Household DEK wrapped via OS keychain/DPAPI (safeStorage).
 * Refuses to persist any DEK in plaintext if OS encryption is unavailable.
 */
function saveTrustedSession(userDataDir, safeStorage, payload) {
  if (!canUseOsEncryption(safeStorage)) {
    return { ok: false, error: 'OS encryption unavailable' };
  }
  if (
    !payload ||
    typeof payload.userId !== 'string' ||
    !payload.userId ||
    typeof payload.householdId !== 'string' ||
    !payload.householdId ||
    typeof payload.dekBase64 !== 'string' ||
    !payload.dekBase64
  ) {
    return { ok: false, error: 'Invalid trusted session payload' };
  }

  fs.mkdirSync(userDataDir, { recursive: true });
  const record = {
    userId: payload.userId,
    householdId: payload.householdId,
    dekBase64: payload.dekBase64,
    lastPassphraseUnlockAt: Number(payload.lastPassphraseUnlockAt) || Date.now(),
    savedAt: Date.now(),
  };

  const encrypted = safeStorage.encryptString(JSON.stringify(record));
  fs.writeFileSync(getSessionPath(userDataDir), encrypted);
  return { ok: true, lastPassphraseUnlockAt: record.lastPassphraseUnlockAt };
}

function readTrustedRecord(userDataDir, safeStorage) {
  if (!canUseOsEncryption(safeStorage)) {
    return null;
  }
  const filePath = getSessionPath(userDataDir);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const encrypted = fs.readFileSync(filePath);
    const json = safeStorage.decryptString(encrypted);
    const parsed = JSON.parse(json);
    if (
      !parsed ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.householdId !== 'string' ||
      typeof parsed.dekBase64 !== 'string'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Returns non-secret metadata about the saved trusted device session.
 * Never returns dekBase64.
 */
function getTrustedSessionMeta(userDataDir, safeStorage) {
  const rec = readTrustedRecord(userDataDir, safeStorage);
  if (!rec) {
    return {
      hasSession: false,
      userId: null,
      householdId: null,
      lastPassphraseUnlockAt: null,
    };
  }
  return {
    hasSession: true,
    userId: rec.userId,
    householdId: rec.householdId,
    lastPassphraseUnlockAt: Number(rec.lastPassphraseUnlockAt) || null,
  };
}

function loadTrustedSessionDek(userDataDir, safeStorage, expected) {
  if (!canUseOsEncryption(safeStorage)) {
    return { ok: false, error: 'OS encryption unavailable' };
  }
  const rec = readTrustedRecord(userDataDir, safeStorage);
  if (!rec) {
    return { ok: false, error: 'No trusted device session saved on this PC' };
  }
  if (
    !expected ||
    rec.userId !== expected.userId ||
    rec.householdId !== expected.householdId
  ) {
    return { ok: false, error: 'Saved session belongs to a different account or household' };
  }
  return {
    ok: true,
    dekBase64: rec.dekBase64,
    lastPassphraseUnlockAt: Number(rec.lastPassphraseUnlockAt) || null,
  };
}

function clearTrustedSession(userDataDir) {
  const filePath = getSessionPath(userDataDir);
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to clear session' };
  }
}

function runWinRtPowerShell(script) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, stdout: '', error: 'NonWindows' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 60000, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: String(stdout || '').trim(), error: err.message });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || '').trim() });
      },
    );
  });
}

function checkWindowsHelloAvailability() {
  if (process.platform !== 'win32') {
    return Promise.resolve({ available: false, status: 'NonWindows' });
  }
  const psScript = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
Function AwaitWinRt($op, $resType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resType).Invoke($null, @($op))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
$avail = AwaitWinRt ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
Write-Output $avail.ToString()
`;
  return runWinRtPowerShell(psScript).then((res) => {
    if (!res.ok) {
      return { available: false, status: res.error || 'Unavailable' };
    }
    const status = res.stdout.split(/\r?\n/).pop()?.trim() || 'Unavailable';
    return {
      available: status === 'Available',
      status,
    };
  });
}

function verifyWindowsHello(promptMessage = 'Unlock HealthLedger Vault') {
  if (process.platform !== 'win32') {
    return Promise.resolve({ verified: false, status: 'NonWindows' });
  }
  const safeMsg = String(promptMessage || 'Unlock HealthLedger Vault').replace(/'/g, "''");
  const psScript = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
Function AwaitWinRt($op, $resType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resType).Invoke($null, @($op))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
$res = AwaitWinRt ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync('${safeMsg}')) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
Write-Output $res.ToString()
`;
  return runWinRtPowerShell(psScript).then((res) => {
    if (!res.ok) {
      return { verified: false, status: res.error || 'Failed' };
    }
    const status = res.stdout.split(/\r?\n/).pop()?.trim() || 'Canceled';
    return {
      verified: status === 'Verified',
      status,
    };
  });
}

module.exports = {
  SESSION_FILENAME,
  saveTrustedSession,
  getTrustedSessionMeta,
  loadTrustedSessionDek,
  clearTrustedSession,
  checkWindowsHelloAvailability,
  verifyWindowsHello,
};
