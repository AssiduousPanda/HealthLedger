import { useEffect, useState } from 'react';
import { Fingerprint, FolderOpen, KeyRound, Lock, ShieldCheck, Upload } from 'lucide-react';
import type { LocalDevicePrfRecord } from '../../../../../packages/core/src/index';
import {
  getOrCreateDeviceId,
  isTauriRuntime,
  loadRecentVaults,
  pickOpenZipFile,
  pickVaultDirectory,
  type RecentVaultEntry,
} from '../../lib/platformHost';
import { assertWindowsHelloPrf, loadLocalPrfRecord } from '../../lib/webauthnClient';
import { useVaultSession } from '../../worker/vaultClient';
import { CloudRecoveryForm } from './CloudRecoveryForm';
import { RecoveryKeyQuizModal } from './RecoveryKeyQuizModal';

type OnboardingMode = 'open' | 'create' | 'migrate' | 'cloud';

interface PendingQuizState {
  recoveryKey: string;
  householdName: string;
  migrationSummary?: {
    parityChecks: number;
    parityPassed: boolean;
    unexplainedDeltas: number;
    expenses: number;
    payments: number;
    documents: number;
  };
}

export function VaultOnboardingScreen() {
  const session = useVaultSession();
  const [mode, setMode] = useState<OnboardingMode>(() =>
    loadRecentVaults().length > 0 ? 'open' : 'create',
  );
  const [recentVaults] = useState<RecentVaultEntry[]>(() => loadRecentVaults());
  const [vaultPath, setVaultPath] = useState<string>(() => {
    const first = loadRecentVaults()[0]?.path;
    return first ?? (isTauriRuntime() ? '' : 'local-browser-vault');
  });

  // Open state
  const [openCredentialMode, setOpenCredentialMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [openPassphrase, setOpenPassphrase] = useState('');
  const [openRecoveryKey, setOpenRecoveryKey] = useState('');
  const [detectedPrf, setDetectedPrf] = useState<LocalDevicePrfRecord | null>(null);

  // Create state
  const [householdName, setHouseholdName] = useState('My Household');
  const [primaryPersonName, setPrimaryPersonName] = useState('');
  const [hsaCustodianName, setHsaCustodianName] = useState('Fidelity');
  const [hsaOpenedDate, setHsaOpenedDate] = useState(new Date().toISOString().slice(0, 10));
  const [createPassphrase, setCreatePassphrase] = useState('');
  const [createPassphraseConfirm, setCreatePassphraseConfirm] = useState('');

  // Migrate v1 zip state
  const [v1ZipName, setV1ZipName] = useState('');
  const [v1ZipBytes, setV1ZipBytes] = useState<Uint8Array | null>(null);
  const [v1CredMode, setV1CredMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [v1Secret, setV1Secret] = useState('');
  const [v2MigPassphrase, setV2MigPassphrase] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingQuiz, setPendingQuiz] = useState<PendingQuizState | null>(null);

  useEffect(() => {
    if (mode !== 'open' || !vaultPath.trim()) {
      return;
    }
    let cancelled = false;
    session
      .peekKeyring(vaultPath.trim())
      .then((info) => {
        if (cancelled) return;
        if (info.exists && info.householdId) {
          setDetectedPrf(loadLocalPrfRecord(info.householdId));
        } else {
          setDetectedPrf(null);
        }
      })
      .catch(() => {
        if (!cancelled) setDetectedPrf(null);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, vaultPath, session]);

  async function handleBrowseFolder() {
    const picked = await pickVaultDirectory('Choose VaultDirectory Folder');
    if (picked) setVaultPath(picked);
  }

  async function handlePickV1Zip() {
    setError(null);
    const picked = await pickOpenZipFile('v1');
    if (picked) {
      setV1ZipName(picked.name);
      setV1ZipBytes(picked.bytes);
    }
  }

  async function handleOpen(e: React.FormEvent) {
    e.preventDefault();
    if (!vaultPath.trim()) {
      setError('Choose a VaultDirectory folder first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const deviceId = getOrCreateDeviceId();
      if (openCredentialMode === 'passphrase') {
        if (!openPassphrase) throw new Error('Enter your Master Passphrase.');
        await session.openVault(vaultPath.trim(), { deviceId, mode: 'passphrase', passphrase: openPassphrase });
      } else {
        if (!openRecoveryKey.trim()) throw new Error('Enter your 64-character Recovery Key.');
        await session.openVault(vaultPath.trim(), { deviceId, mode: 'recovery', recoveryKey: openRecoveryKey.trim() });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleWindowsHelloUnlock() {
    if (!detectedPrf || !vaultPath.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const { rpId, prfOutput } = await assertWindowsHelloPrf(detectedPrf);
      await session.openVault(vaultPath.trim(), {
        deviceId: getOrCreateDeviceId(),
        mode: 'prf',
        prfRecord: detectedPrf,
        rpId,
        prfOutput,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!vaultPath.trim()) {
      setError('Choose a VaultDirectory folder first.');
      return;
    }
    if (createPassphrase.length < 8) {
      setError('Use a passphrase of at least 8 characters.');
      return;
    }
    if (createPassphrase !== createPassphraseConfirm) {
      setError('Passphrases do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await session.createVault(vaultPath.trim(), {
        deviceId: getOrCreateDeviceId(),
        householdName,
        primaryPersonName: primaryPersonName || householdName,
        hsaCustodianName,
        hsaOpenedDate,
        passphrase: createPassphrase,
      });
      setPendingQuiz({
        recoveryKey: created.recoveryKey,
        householdName,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleMigrate(e: React.FormEvent) {
    e.preventDefault();
    if (!vaultPath.trim()) {
      setError('Choose a destination folder for the new v2 vault.');
      return;
    }
    if (!v1ZipBytes) {
      setError('Select a v1 .hlvault.zip backup archive first.');
      return;
    }
    if (!v1Secret.trim()) {
      setError('Enter your v1 passphrase or 64-character recovery key.');
      return;
    }
    if (v2MigPassphrase.length < 8) {
      setError('Choose a new v2 passphrase of at least 8 characters.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await session.migrateV1Zip(vaultPath.trim(), {
        deviceId: getOrCreateDeviceId(),
        zipBytes: v1ZipBytes,
        v1Credential:
          v1CredMode === 'passphrase'
            ? { mode: 'passphrase', passphrase: v1Secret }
            : { mode: 'recovery', recoveryKey: v1Secret.trim() },
        v2Passphrase: v2MigPassphrase,
      });
      const findCheck = (name: string) =>
        res.parityReport.checks.find((c) => c.name === name)?.v2Value ?? 0;
      setPendingQuiz({
        recoveryKey: res.recoveryKey,
        householdName: 'Migrated v2 Vault',
        migrationSummary: {
          parityChecks: res.parityReport.checks.length,
          parityPassed: res.parityReport.passed,
          unexplainedDeltas: res.deltaReport.unexplainedExpenseDeltas.length,
          expenses: findCheck('count.expenses'),
          payments: findCheck('count.payment_transactions'),
          documents: findCheck('count.documents'),
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (pendingQuiz) {
    return (
      <div className="min-h-dvh p-6" style={{ backgroundColor: 'var(--bg-canvas)' }}>
        {pendingQuiz.migrationSummary ? (
          <div
            className="mx-auto mb-4 max-w-2xl rounded-xl p-4 text-sm"
            style={{
              backgroundColor: 'var(--accent-tint)',
              border: '1px solid var(--accent-primary)',
              color: 'var(--text-ink)',
            }}
          >
            <div className="flex items-center gap-2 font-semibold">
              <ShieldCheck size={16} />
              <span>
                Migration verified: {pendingQuiz.migrationSummary.parityPassed ? 'Parity diff 0' : 'Check failed'}
                {' '}({pendingQuiz.migrationSummary.parityChecks} checks,{' '}
                {pendingQuiz.migrationSummary.unexplainedDeltas} unexplained deltas)
              </span>
            </div>
            <div className="mt-1 tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {pendingQuiz.migrationSummary.expenses} expenses, {pendingQuiz.migrationSummary.payments} payments,{' '}
              {pendingQuiz.migrationSummary.documents} documents moved to genesis checkpoint seq 0.
            </div>
          </div>
        ) : null}
        <RecoveryKeyQuizModal
          recoveryKey={pendingQuiz.recoveryKey}
          householdName={pendingQuiz.householdName}
          onConfirmed={() => setPendingQuiz(null)}
        />
      </div>
    );
  }

  return (
    <div
      className="flex min-h-dvh flex-col items-center justify-center p-6"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-ink)' }}
    >
      <div className="w-full max-w-xl">
        <header className="mb-6 flex items-baseline justify-between gap-4">
          <h1 className="text-2xl font-bold tracking-tight">HealthLedger Vault</h1>
          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
            {isTauriRuntime() ? 'Local desktop vault' : 'Browser preview storage'}
          </span>
        </header>

        <div
          className="rounded-xl p-6"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div
            role="tablist"
            aria-label="Vault action"
            className="grid grid-cols-2 gap-1 rounded-lg p-1 text-sm font-medium sm:grid-cols-4"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            {([
              ['open', 'Open vault'],
              ['create', 'Create vault'],
              ['migrate', 'Import v1'],
              ['cloud', 'Cloud recovery'],
            ] as const).map(([id, label]) => {
              const active = mode === id;
              return (
                <button
                  key={id}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  onClick={() => {
                    setMode(id);
                    setError(null);
                  }}
                  className="hl-transition rounded-md px-3 py-1.5"
                  style={{
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <div className="mt-5">
            <label className="block text-sm">
              <span className="font-medium">Vault folder</span>
              <div className="mt-1.5 flex gap-2">
                <input
                  type="text"
                  value={vaultPath}
                  onChange={(e) => setVaultPath(e.target.value)}
                  placeholder={isTauriRuntime() ? 'C:\\Users\\You\\HealthLedgerVault' : 'local-browser-vault'}
                  className="w-full px-3 py-2 text-sm"
                />
                {isTauriRuntime() ? (
                  <button
                    type="button"
                    onClick={handleBrowseFolder}
                    className="hl-transition inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-2 text-sm font-medium"
                    style={{
                      backgroundColor: 'var(--bg-subtle)',
                      border: '1px solid var(--border-hairline)',
                    }}
                  >
                    <FolderOpen size={15} />
                    Browse
                  </button>
                ) : null}
              </div>
            </label>

            {mode === 'open' && recentVaults.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-2 text-sm">
                <span style={{ color: 'var(--text-muted)' }}>Recent:</span>
                {recentVaults.slice(0, 3).map((rv) => (
                  <button
                    key={rv.path}
                    type="button"
                    onClick={() => setVaultPath(rv.path)}
                    className="hl-transition underline underline-offset-2"
                    style={{ color: 'var(--accent-primary)' }}
                  >
                    {rv.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {mode === 'open' ? (
            <form onSubmit={handleOpen} className="mt-5 space-y-4">
              {mode === 'open' && vaultPath.trim() && detectedPrf ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleWindowsHelloUnlock}
                  className="hl-transition flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-tint)',
                    border: '1px solid var(--accent-primary)',
                    color: 'var(--accent-primary)',
                  }}
                >
                  <Fingerprint size={17} />
                  Unlock with Windows Hello
                </button>
              ) : null}

              <div
                role="radiogroup"
                aria-label="Unlock method"
                className="grid grid-cols-2 rounded-lg p-1 text-sm"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
              >
                {([
                  ['passphrase', 'Master passphrase'],
                  ['recovery', 'Recovery key'],
                ] as const).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={openCredentialMode === m}
                    onClick={() => setOpenCredentialMode(m)}
                    className="hl-transition rounded-md px-2 py-1 font-medium"
                    style={{
                      backgroundColor: openCredentialMode === m ? 'var(--bg-surface)' : 'transparent',
                      color: openCredentialMode === m ? 'var(--text-ink)' : 'var(--text-muted)',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {openCredentialMode === 'passphrase' ? (
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>Master passphrase</span>
                  <input
                    type="password"
                    value={openPassphrase}
                    onChange={(e) => setOpenPassphrase(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm"
                    autoFocus
                  />
                </label>
              ) : (
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>64-character recovery key</span>
                  <input
                    type="password"
                    value={openRecoveryKey}
                    onChange={(e) => setOpenRecoveryKey(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm tabular-nums"
                    placeholder="8 groups of 8 hex characters"
                  />
                </label>
              )}

              <button
                type="submit"
                disabled={busy}
                className="hl-transition flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-semibold"
                style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
              >
                <Lock size={15} />
                {busy ? 'Unlocking vault...' : 'Unlock vault'}
              </button>
            </form>
          ) : null}

          {mode === 'create' ? (
            <form onSubmit={handleCreate} className="mt-5 space-y-3.5">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>Household name</span>
                  <input
                    type="text"
                    value={householdName}
                    onChange={(e) => setHouseholdName(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm"
                    required
                  />
                </label>
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>Primary member</span>
                  <input
                    type="text"
                    value={primaryPersonName}
                    onChange={(e) => setPrimaryPersonName(e.target.value)}
                    placeholder="Full name"
                    className="mt-1 w-full px-3 py-2 text-sm"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>HSA custodian</span>
                  <input
                    type="text"
                    value={hsaCustodianName}
                    onChange={(e) => setHsaCustodianName(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm"
                  />
                </label>
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>HSA established date</span>
                  <input
                    type="date"
                    value={hsaOpenedDate}
                    onChange={(e) => setHsaOpenedDate(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm tabular-nums"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>New master passphrase</span>
                  <input
                    type="password"
                    value={createPassphrase}
                    onChange={(e) => setCreatePassphrase(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm"
                    required
                  />
                </label>
                <label className="block text-sm">
                  <span style={{ color: 'var(--text-muted)' }}>Confirm passphrase</span>
                  <input
                    type="password"
                    value={createPassphraseConfirm}
                    onChange={(e) => setCreatePassphraseConfirm(e.target.value)}
                    className="mt-1 w-full px-3 py-2 text-sm"
                    required
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="hl-transition flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-semibold"
                style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
              >
                <KeyRound size={15} />
                {busy ? 'Creating encrypted vault...' : 'Create encrypted vault'}
              </button>
            </form>
          ) : null}

          {mode === 'migrate' ? (
            <form onSubmit={handleMigrate} className="mt-5 space-y-3.5">
              <div>
                <button
                  type="button"
                  onClick={handlePickV1Zip}
                  className="hl-transition flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    border: '1px solid var(--border-hairline)',
                  }}
                >
                  <Upload size={15} />
                  {v1ZipName ? `Selected: ${v1ZipName}` : 'Choose v1 .hlvault.zip backup'}
                </button>
              </div>
              <div
                role="radiogroup"
                aria-label="v1 credential type"
                className="grid grid-cols-2 rounded-lg p-1 text-sm"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
              >
                {([
                  ['passphrase', 'v1 passphrase'],
                  ['recovery', 'v1 recovery key'],
                ] as const).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={v1CredMode === m}
                    onClick={() => setV1CredMode(m)}
                    className="hl-transition rounded-md px-2 py-1 font-medium"
                    style={{
                      backgroundColor: v1CredMode === m ? 'var(--bg-surface)' : 'transparent',
                      color: v1CredMode === m ? 'var(--text-ink)' : 'var(--text-muted)',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="block text-sm">
                <span style={{ color: 'var(--text-muted)' }}>
                  {v1CredMode === 'passphrase' ? 'v1 master passphrase' : 'v1 64-character recovery key'}
                </span>
                <input
                  type="password"
                  value={v1Secret}
                  onChange={(e) => setV1Secret(e.target.value)}
                  className="mt-1 w-full px-3 py-2 text-sm"
                  required
                />
              </label>
              <label className="block text-sm">
                <span style={{ color: 'var(--text-muted)' }}>New v2 master passphrase</span>
                <input
                  type="password"
                  value={v2MigPassphrase}
                  onChange={(e) => setV2MigPassphrase(e.target.value)}
                  className="mt-1 w-full px-3 py-2 text-sm"
                  required
                />
              </label>
              <button
                type="submit"
                disabled={busy}
                className="hl-transition flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-semibold"
                style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
              >
                <ShieldCheck size={15} />
                {busy ? 'Migrating and verifying parity...' : 'Migrate v1 backup to v2'}
              </button>
            </form>
          ) : null}

          {mode === 'cloud' ? (
            <CloudRecoveryForm
              vaultPath={vaultPath}
              busy={busy}
              onBusyChange={setBusy}
              onError={setError}
            />
          ) : null}

          {error ? (
            <p
              className="mt-4 rounded-md px-3 py-2 text-sm"
              style={{
                backgroundColor: 'var(--status-crimson-bg)',
                border: '1px solid var(--status-crimson-border)',
                color: 'var(--status-crimson)',
              }}
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
