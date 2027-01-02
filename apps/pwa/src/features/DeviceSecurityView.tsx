import { useState } from 'react';
import { ScanFace, ShieldAlert, Trash2 } from 'lucide-react';
import { enrollCompanionPrf, type PwaThemeId } from '../lib/pwaPlatform';
import { usePwaSession } from '../worker/pwaVaultClient';

interface DeviceSecurityViewProps {
  theme: PwaThemeId;
  onChangeTheme: (theme: PwaThemeId) => void;
}

export function DeviceSecurityView({ theme, onChangeTheme }: DeviceSecurityViewProps) {
  const {
    profile,
    prfRecord,
    capabilities,
    storagePersisted,
    keyringVersion,
    enrollFaceId,
    removeFaceId,
    clearOfflineCache,
    unpairDevice,
  } = usePwaSession();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleEnroll() {
    if (!profile) return;
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      const enrolled = await enrollCompanionPrf(profile.householdId);
      await enrollFaceId(enrolled);
      setMsg('Face ID (WebAuthn PRF) saved locally on this device only.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section
        className="space-y-3 rounded-2xl p-4"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <h2 className="text-base font-semibold">Biometric unlock (local only)</h2>
        <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
          {capabilities?.biometricReason ?? 'Checking device capabilities…'}
        </p>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy || !capabilities?.canEnrollWebAuthnPrf}
            onClick={() => void handleEnroll()}
            className="pwa-transition inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold disabled:opacity-45"
            style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
          >
            <ScanFace size={16} />
            {prfRecord ? 'Re-enroll Face ID' : 'Enable Face ID'}
          </button>
          {prfRecord ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void removeFaceId()}
              className="rounded-lg px-3.5 py-2 text-sm font-medium"
              style={{ backgroundColor: 'var(--surface-subtle)', border: '1px solid var(--outline)' }}
            >
              Remove
            </button>
          ) : null}
        </div>
        {msg ? <p className="text-xs" style={{ color: 'var(--primary)' }}>{msg}</p> : null}
        {error ? <p className="text-xs" style={{ color: 'var(--on-error-container)' }}>{error}</p> : null}
      </section>

      <section
        className="space-y-2 rounded-2xl p-4 text-sm"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <h2 className="text-base font-semibold">Appearance</h2>
        <div
          role="radiogroup"
          aria-label="Theme"
          className="grid grid-cols-3 gap-1 rounded-lg p-1"
          style={{ backgroundColor: 'var(--surface-subtle)' }}
        >
          {(['stone', 'spruce', 'editorial'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={theme === id}
              onClick={() => onChangeTheme(id)}
              className="pwa-transition rounded-md py-1.5 font-medium capitalize"
              style={{
                backgroundColor: theme === id ? 'var(--surface)' : 'transparent',
                color: theme === id ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              }}
            >
              {id}
            </button>
          ))}
        </div>
        <div className="pt-2 text-xs tabular-nums" style={{ color: 'var(--on-surface-variant)' }}>
          Persistent storage: {storagePersisted ? 'Granted' : 'Standard'} · Keyring v{keyringVersion}
        </div>
      </section>

      <section
        className="space-y-2.5 rounded-2xl p-4 text-sm"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex items-center gap-2 font-semibold">
          <ShieldAlert size={16} style={{ color: 'var(--on-warning-container)' }} />
          <span>Lost phone rollover</span>
        </div>
        <p className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>
          If this phone is lost or stolen: sign out all Supabase sessions and rotate your password, verify your Desktop vault, pause the compromised Supabase project, create a fresh Supabase project with 0001_v2_sync.sql, and re-pair your replacement phone.
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={() => void clearOfflineCache()}
            className="rounded-lg px-3 py-2 text-xs font-medium"
            style={{ backgroundColor: 'var(--surface-subtle)', border: '1px solid var(--outline)' }}
          >
            Clear offline cache
          </button>
          <button
            type="button"
            onClick={() => void unpairDevice()}
            className="inline-flex items-center gap-1 rounded-lg px-3 py-2 text-xs font-medium"
            style={{
              backgroundColor: 'var(--error-container)',
              color: 'var(--on-error-container)',
            }}
          >
            <Trash2 size={13} />
            Unpair device
          </button>
        </div>
      </section>
    </div>
  );
}
