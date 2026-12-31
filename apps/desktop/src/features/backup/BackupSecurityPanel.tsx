import { useState } from 'react';
import { Archive, CheckCircle2, GitFork, ShieldCheck } from 'lucide-react';
import {
  loadLastDrillAt,
  pickOpenZipFile,
  saveLastDrillAt,
  saveZipFile,
} from '../../lib/platformHost';
import { useVaultSession } from '../../worker/vaultClient';

export function BackupSecurityPanel() {
  const session = useVaultSession();
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [verifyMode, setVerifyMode] = useState<'passphrase' | 'recovery'>('recovery');
  const [verifySecret, setVerifySecret] = useState('');
  const [verifyZipName, setVerifyZipName] = useState('');
  const [verifyZipBytes, setVerifyZipBytes] = useState<Uint8Array | null>(null);
  const [verifySummary, setVerifySummary] = useState<string | null>(null);
  const [lastDrillAt, setLastDrillAt] = useState<string | null>(() => loadLastDrillAt());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleExportBackup() {
    setBusy(true);
    setError(null);
    setExportMsg(null);
    try {
      const { zipBytes, filename, checkpointSeq } = await session.exportBackupZip();
      const savedTo = await saveZipFile(filename, zipBytes);
      if (savedTo) {
        setExportMsg(`Saved zero-tail backup at checkpoint seq ${checkpointSeq}: ${savedTo}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePickVerifyArchive() {
    setError(null);
    setVerifySummary(null);
    const picked = await pickOpenZipFile('v2');
    if (picked) {
      setVerifyZipName(picked.name);
      setVerifyZipBytes(picked.bytes);
    }
  }

  async function handleVerifyDrill(e: React.FormEvent) {
    e.preventDefault();
    if (!verifyZipBytes) {
      setError('Select a .hlvault2.zip backup archive first.');
      return;
    }
    if (!verifySecret.trim()) {
      setError('Enter your passphrase or 64-character recovery key.');
      return;
    }
    setBusy(true);
    setError(null);
    setVerifySummary(null);
    try {
      const res = await session.verifyBackupZip(
        verifyZipBytes,
        verifyMode === 'passphrase'
          ? { mode: 'passphrase', passphrase: verifySecret }
          : { mode: 'recovery', recoveryKey: verifySecret.trim() },
      );
      const nowIso = new Date().toISOString();
      saveLastDrillAt(nowIso);
      setLastDrillAt(nowIso);
      setVerifySecret('');
      setVerifySummary(
        `Verified offline restore: ${res.expenseCount} expenses, ${res.documentCount} documents, ${res.blobCount} blobs at seq ${res.latestSeq}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveFork(branchIndex: number) {
    if (!session.forkInfo) return;
    const branch = session.forkInfo.branches[branchIndex];
    if (!branch) return;
    setBusy(true);
    setError(null);
    try {
      const out = await session.resolveFork({
        winningDeviceId: branch.deviceId,
        forkAncestorSeq: session.forkInfo.forkAncestorSeq,
        winningLatestSeq: branch.headSeq,
        winningLatestCommandHash: branch.headCommandHash,
      });
      setExportMsg(
        `Fork resolved on ${branch.deviceId}. Quarantined ${out.quarantinedCount} file(s) to ${out.quarantineFolder}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Backup and recovery drill</h1>

      {session.status === 'read_only_fork_detected' && session.forkInfo ? (
        <section
          className="rounded-xl p-5"
          style={{
            backgroundColor: 'var(--status-amber-bg)',
            border: '1px solid var(--status-amber-border)',
          }}
        >
          <div className="flex items-center gap-2 font-semibold" style={{ color: 'var(--status-amber)' }}>
            <GitFork size={16} />
            <span>Divergent command branch detected at seq {session.forkInfo.forkAncestorSeq}</span>
          </div>
          <p className="mt-1.5 text-sm" style={{ color: 'var(--text-ink)' }}>
            Choose which local branch to keep. Losing commands, heads, and checkpoints will move into quarantine.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            {session.forkInfo.branches.map((branch, idx) => (
              <button
                key={`${branch.deviceId}-${branch.headSeq}`}
                type="button"
                disabled={busy}
                onClick={() => handleResolveFork(idx)}
                className="hl-transition rounded-md px-4 py-2 text-sm font-medium"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                Keep {branch.deviceId} (seq {branch.headSeq}, {branch.commands.length} command(s))
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <section
        className="rounded-xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <h2 className="text-sm font-semibold">Export encrypted backup archive</h2>
        <p className="mt-1 max-w-[65ch] text-sm" style={{ color: 'var(--text-muted)' }}>
          Creates a zero-tail checkpoint and exports your keyring, ledger snapshot, and all encrypted document blobs into a portable .hlvault2.zip file.
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-4">
          <button
            type="button"
            disabled={busy || session.status !== 'writable'}
            onClick={handleExportBackup}
            className="hl-transition inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-semibold"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            <Archive size={15} />
            Export .hlvault2.zip
          </button>
          <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
            Current checkpoint seq {session.checkpointSeq}
          </span>
        </div>
        {exportMsg ? (
          <p className="mt-3 flex items-center gap-2 text-sm" style={{ color: 'var(--accent-primary)' }}>
            <CheckCircle2 size={15} />
            <span>{exportMsg}</span>
          </p>
        ) : null}
      </section>

      <section
        className="rounded-xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">Verify backup offline (yearly drill)</h2>
          <span className="text-sm tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {lastDrillAt ? `Last verified ${lastDrillAt.slice(0, 10)}` : 'Never verified'}
          </span>
        </div>

        <form onSubmit={handleVerifyDrill} className="mt-4 max-w-lg space-y-3.5">
          <button
            type="button"
            onClick={handlePickVerifyArchive}
            className="hl-transition rounded-md px-4 py-2 text-sm font-medium"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
            }}
          >
            {verifyZipName ? `Archive: ${verifyZipName}` : 'Choose .hlvault2.zip archive'}
          </button>

          <div
            role="radiogroup"
            aria-label="Verification credential"
            className="grid grid-cols-2 rounded-lg p-1 text-sm"
            style={{ backgroundColor: 'var(--bg-subtle)' }}
          >
            {([
              ['recovery', 'Recovery key'],
              ['passphrase', 'Master passphrase'],
            ] as const).map(([m, label]) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={verifyMode === m}
                onClick={() => setVerifyMode(m)}
                className="hl-transition rounded-md px-2 py-1 font-medium"
                style={{
                  backgroundColor: verifyMode === m ? 'var(--bg-surface)' : 'transparent',
                  color: verifyMode === m ? 'var(--text-ink)' : 'var(--text-muted)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="block text-sm">
            <span style={{ color: 'var(--text-muted)' }}>
              {verifyMode === 'recovery' ? '64-character recovery key' : 'Master passphrase'}
            </span>
            <input
              type="password"
              value={verifySecret}
              onChange={(e) => setVerifySecret(e.target.value)}
              className="mt-1 w-full px-3 py-2 text-sm"
              autoComplete="off"
            />
          </label>

          <button
            type="submit"
            disabled={busy}
            className="hl-transition inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-semibold"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            <ShieldCheck size={15} />
            Run offline restore check
          </button>
        </form>

        {verifySummary ? (
          <p className="mt-3 flex items-center gap-2 text-sm" style={{ color: 'var(--accent-primary)' }}>
            <CheckCircle2 size={15} />
            <span>{verifySummary}</span>
          </p>
        ) : null}

        {error ? (
          <p
            className="mt-3 rounded-md px-3 py-2 text-sm"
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
      </section>
    </div>
  );
}
