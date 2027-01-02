import { useRef, useState } from 'react';
import { Camera, CheckCircle2, FileUp, Lock, RefreshCw, ScanFace } from 'lucide-react';
import { assertCompanionPrf } from '../lib/pwaPlatform';
import { usePwaSession } from '../worker/pwaVaultClient';

interface LockedCaptureScreenProps {
  compact?: boolean;
}

export function LockedCaptureScreen({ compact = false }: LockedCaptureScreenProps) {
  const {
    profile,
    prfRecord,
    capabilities,
    outboxCount,
    captureToOutbox,
    flushOutbox,
    unlockLedger,
  } = usePwaSession();

  const cameraRef = useRef<HTMLInputElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [credMode, setCredMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handlePickedFile(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError(null);
    setStatusMsg(null);
    try {
      const buf = await file.arrayBuffer();
      await captureToOutbox({
        fileName: file.name || `receipt-${Date.now()}.jpg`,
        mimeType: file.type || 'application/octet-stream',
        bytes: new Uint8Array(buf),
      });
      setStatusMsg('Encrypted with X25519 and queued for processing on your Desktop.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleFlush() {
    setBusy(true);
    setError(null);
    try {
      const res = await flushOutbox();
      setStatusMsg(
        res.uploaded > 0
          ? `Uploaded ${res.uploaded} sealed item(s) — queued for processing on Desktop.`
          : res.remaining > 0
            ? `${res.remaining} item(s) still waiting for connection.`
            : 'Outbox is empty.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleFaceIdUnlock() {
    if (!prfRecord) return;
    setBusy(true);
    setError(null);
    try {
      const { rpId, prfOutput } = await assertCompanionPrf(prfRecord);
      await unlockLedger({ mode: 'prf', prfRecord, rpId, prfOutput }, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleUnlockSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!secret.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (credMode === 'passphrase') {
        await unlockLedger({ mode: 'passphrase', passphrase: secret }, true);
      } else {
        await unlockLedger({ mode: 'recovery', recoveryKey: secret.trim() }, true);
      }
      setSecret('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={compact ? 'space-y-4' : 'pwa-safe-top pwa-safe-bottom mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-5 px-5 py-8'}>
      {!compact ? (
        <header>
          <h1 className="text-2xl font-bold tracking-tight">HealthLedger Companion</h1>
          <p className="mt-1 text-sm tabular-nums" style={{ color: 'var(--on-surface-variant)' }}>
            Locked · Household {profile?.householdId.slice(0, 8)}…
          </p>
        </header>
      ) : null}

      <section
        className="space-y-3 rounded-2xl p-5"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <h2 className="text-base font-semibold">Locked receipt &amp; EOB capture</h2>
        <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
          Encrypts photos or PDFs immediately with your pinned X25519 public key — zero vault unlock needed.
        </p>

        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            void handlePickedFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept="image/*,application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            void handlePickedFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => cameraRef.current?.click()}
            className="pwa-transition flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold"
            style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
          >
            <Camera size={17} aria-hidden="true" />
            Take photo
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="pwa-transition flex items-center justify-center gap-2 rounded-xl py-3 text-sm font-medium"
            style={{
              backgroundColor: 'var(--surface-subtle)',
              border: '1px solid var(--outline)',
            }}
          >
            <FileUp size={17} aria-hidden="true" />
            Upload PDF
          </button>
        </div>

        <div className="flex items-center justify-between pt-1 text-sm">
          <span className="tabular-nums" style={{ color: 'var(--on-surface-variant)' }}>
            Encrypted outbox: <strong>{outboxCount}</strong> waiting
          </span>
          {outboxCount > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleFlush()}
              className="inline-flex items-center gap-1 font-medium"
              style={{ color: 'var(--primary)' }}
            >
              <RefreshCw size={14} aria-hidden="true" />
              Flush now
            </button>
          ) : null}
        </div>
      </section>

      {!compact ? (
        <section
          className="space-y-3.5 rounded-2xl p-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <h2 className="text-base font-semibold">Unlock read-only ledger</h2>

          {prfRecord && capabilities?.canEnrollWebAuthnPrf ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleFaceIdUnlock()}
              className="pwa-transition flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold"
              style={{
                backgroundColor: 'var(--primary-container)',
                color: 'var(--on-primary-container)',
                border: '1px solid var(--primary)',
              }}
            >
              <ScanFace size={18} aria-hidden="true" />
              Unlock with Face ID
            </button>
          ) : null}

          <div
            role="radiogroup"
            aria-label="Unlock method"
            className="grid grid-cols-2 rounded-lg p-1 text-sm"
            style={{ backgroundColor: 'var(--surface-subtle)' }}
          >
            {([
              ['passphrase', 'Passphrase'],
              ['recovery', 'Recovery key'],
            ] as const).map(([m, label]) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={credMode === m}
                onClick={() => setCredMode(m)}
                className="pwa-transition rounded-md py-1.5 font-medium"
                style={{
                  backgroundColor: credMode === m ? 'var(--surface)' : 'transparent',
                  color: credMode === m ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <form onSubmit={(e) => void handleUnlockSubmit(e)} className="space-y-3">
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={credMode === 'passphrase' ? 'Master passphrase' : '64-hex recovery key'}
              className="w-full px-3 py-2.5"
              required
            />
            <button
              type="submit"
              disabled={busy}
              className="pwa-transition flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold"
              style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
            >
              <Lock size={15} aria-hidden="true" />
              {busy ? 'Decrypting...' : 'Unlock ledger'}
            </button>
          </form>
        </section>
      ) : null}

      {statusMsg ? (
        <p
          className="flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-sm"
          style={{
            backgroundColor: 'var(--success-container)',
            color: 'var(--on-success-container)',
          }}
        >
          <CheckCircle2 size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{statusMsg}</span>
        </p>
      ) : null}

      {error ? (
        <p
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-sm"
          style={{
            backgroundColor: 'var(--error-container)',
            color: 'var(--on-error-container)',
            border: '1px solid var(--error-border)',
          }}
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
