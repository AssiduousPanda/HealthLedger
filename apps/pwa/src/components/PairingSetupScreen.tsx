import { useRef, useState } from 'react';
import { Camera, QrCode, ShieldAlert } from 'lucide-react';
import {
  type PairedCompanionProfileV2,
  parseQrCompanionPairingPayloadV2,
} from '../../../../packages/core/src/index';
import { tryDecodeQrFromImage } from '../lib/pwaPlatform';
import { usePwaSession } from '../worker/pwaVaultClient';

export function PairingSetupScreen() {
  const { pairAndSignIn } = usePwaSession();
  const [rawJson, setRawJson] = useState('');
  const [parsedProfile, setParsedProfile] = useState<PairedCompanionProfileV2 | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  function applyRawPayload(raw: string) {
    setError(null);
    const payload = parseQrCompanionPairingPayloadV2(raw);
    setParsedProfile({
      format: 'HLV2-COMPANION-PROFILE',
      version: 2,
      syncUrl: payload.syncUrl,
      publishableKey: payload.publishableKey,
      householdId: payload.householdId,
      pinnedInboxPubKeyX25519B64: payload.inboxPubKeyX25519B64,
      pairedAt: new Date().toISOString(),
    });
  }

  async function handleQrImagePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const decoded = await tryDecodeQrFromImage(file);
      if (!decoded) {
        setError('Could not read a QR code automatically on this browser. Paste the pairing JSON from Desktop instead.');
        return;
      }
      setRawJson(decoded);
      applyRawPayload(decoded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleParseManual() {
    try {
      applyRawPayload(rawJson);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!parsedProfile) {
      setError('Scan or paste your Desktop 1-QR pairing payload first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await pairAndSignIn({
        profile: parsedProfile,
        email: email.trim(),
        password,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="pwa-safe-top pwa-safe-bottom flex min-h-dvh flex-col justify-center px-5 py-8"
      style={{ backgroundColor: 'var(--surface-canvas)', color: 'var(--on-surface)' }}
    >
      <div className="mx-auto w-full max-w-md space-y-5">
        <header>
          <h1 className="text-2xl font-bold tracking-tight">Pair your iPhone</h1>
          <p className="mt-1 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
            Scan the 1-QR pairing code from Desktop Settings → Cloud sync &amp; iPhone companion.
          </p>
        </header>

        <section
          className="space-y-4 rounded-2xl p-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => void handleQrImagePick(e)}
          />

          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="pwa-transition flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold"
            style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
          >
            <Camera size={18} aria-hidden="true" />
            Scan or choose pairing QR photo
          </button>

          <label className="block text-sm">
            <span style={{ color: 'var(--on-surface-variant)' }}>Or paste pairing JSON</span>
            <textarea
              rows={3}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              placeholder='{"format":"HLV2-QR-PAIRING","version":2,...}'
              className="mt-1.5 w-full px-3 py-2 text-sm tabular-nums"
            />
          </label>

          <button
            type="button"
            onClick={handleParseManual}
            disabled={!rawJson.trim()}
            className="pwa-transition flex w-full items-center justify-center gap-2 rounded-lg py-2 text-sm font-medium"
            style={{
              backgroundColor: 'var(--surface-subtle)',
              border: '1px solid var(--outline)',
            }}
          >
            <QrCode size={16} aria-hidden="true" />
            Verify pairing payload
          </button>

          {parsedProfile ? (
            <div
              className="rounded-lg px-3 py-2 text-xs tabular-nums"
              style={{
                backgroundColor: 'var(--success-container)',
                color: 'var(--on-success-container)',
              }}
            >
              Pinned household {parsedProfile.householdId.slice(0, 8)}… · Public X25519 inbox key verified.
            </div>
          ) : null}
        </section>

        {parsedProfile ? (
          <form
            onSubmit={(e) => void handleSubmit(e)}
            className="space-y-3.5 rounded-2xl p-5"
            style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
          >
            <h2 className="text-base font-semibold">Sign in to your Supabase project</h2>
            <div
              className="flex items-start gap-2 rounded-lg px-3 py-2 text-xs"
              style={{
                backgroundColor: 'var(--warning-container)',
                color: 'var(--on-warning-container)',
                border: '1px solid var(--warning-border)',
              }}
            >
              <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>Ensure public signups remain disabled (enable_signup = false) in Supabase Auth.</span>
            </div>

            <label className="block text-sm">
              <span style={{ color: 'var(--on-surface-variant)' }}>Owner email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-1 w-full px-3 py-2.5"
                required
              />
            </label>
            <label className="block text-sm">
              <span style={{ color: 'var(--on-surface-variant)' }}>Owner password</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1 w-full px-3 py-2.5"
                required
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="pwa-transition w-full rounded-xl py-3 text-sm font-semibold"
              style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
            >
              {busy ? 'Pairing device...' : 'Pair & save pinned inbox key'}
            </button>
          </form>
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
    </div>
  );
}
