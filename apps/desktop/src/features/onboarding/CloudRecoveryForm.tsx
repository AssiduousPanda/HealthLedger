import { useState } from 'react';
import { CloudDownload } from 'lucide-react';
import { getOrCreateDeviceId } from '../../lib/platformHost';
import { useVaultSession } from '../../worker/vaultClient';

interface CloudRecoveryFormProps {
  vaultPath: string;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onError: (message: string | null) => void;
}

export function CloudRecoveryForm({
  vaultPath,
  busy,
  onBusyChange,
  onError,
}: CloudRecoveryFormProps) {
  const session = useVaultSession();
  const [syncUrl, setSyncUrl] = useState('');
  const [publishableKey, setPublishableKey] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [householdId, setHouseholdId] = useState('');
  const [credMode, setCredMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [secret, setSecret] = useState('');

  async function handleRecover(e: React.FormEvent) {
    e.preventDefault();
    if (!vaultPath.trim()) {
      onError('Choose an empty destination VaultDirectory folder first.');
      return;
    }
    if (!syncUrl.trim() || !publishableKey.trim()) {
      onError('Enter your Supabase project URL and publishable key.');
      return;
    }
    if (!email.trim() || !password) {
      onError('Enter your Supabase owner email and password.');
      return;
    }
    if (!householdId.trim()) {
      onError('Enter your household UUID.');
      return;
    }
    if (!secret.trim()) {
      onError('Enter your Master Passphrase or 64-character Recovery Key.');
      return;
    }

    onBusyChange(true);
    onError(null);
    try {
      await session.recoverFromCloud(vaultPath.trim(), {
        deviceId: getOrCreateDeviceId(),
        syncUrl: syncUrl.trim(),
        publishableKey: publishableKey.trim(),
        email: email.trim(),
        password,
        householdId: householdId.trim().toLowerCase(),
        credential:
          credMode === 'passphrase'
            ? { mode: 'passphrase', passphrase: secret }
            : { mode: 'recovery', recoveryKey: secret.trim() },
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      onBusyChange(false);
    }
  }

  return (
    <form onSubmit={handleRecover} className="mt-5 space-y-3.5">
      <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
        Restore your encrypted ledger, documents, and inbox secrets from your Tier-1 Supabase project into an empty local folder.
      </p>

      <label className="block text-sm">
        <span style={{ color: 'var(--text-muted)' }}>Supabase project URL</span>
        <input
          type="url"
          value={syncUrl}
          onChange={(e) => setSyncUrl(e.target.value)}
          placeholder="https://your-project-ref.supabase.co"
          className="mt-1 w-full px-3 py-2 text-sm"
          required
        />
      </label>

      <label className="block text-sm">
        <span style={{ color: 'var(--text-muted)' }}>Supabase publishable key</span>
        <input
          type="text"
          value={publishableKey}
          onChange={(e) => setPublishableKey(e.target.value)}
          placeholder="sb_publishable_..."
          className="mt-1 w-full px-3 py-2 text-sm"
          required
        />
      </label>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Owner email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full px-3 py-2 text-sm"
            required
          />
        </label>
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Owner password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="mt-1 w-full px-3 py-2 text-sm"
            required
          />
        </label>
      </div>

      <label className="block text-sm">
        <span style={{ color: 'var(--text-muted)' }}>Household UUID</span>
        <input
          type="text"
          value={householdId}
          onChange={(e) => setHouseholdId(e.target.value)}
          placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
          className="mt-1 w-full px-3 py-2 text-sm tabular-nums"
          required
        />
      </label>

      <div
        role="radiogroup"
        aria-label="Vault unlock credential"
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
            aria-checked={credMode === m}
            onClick={() => setCredMode(m)}
            className="hl-transition rounded-md px-2 py-1 font-medium"
            style={{
              backgroundColor: credMode === m ? 'var(--bg-surface)' : 'transparent',
              color: credMode === m ? 'var(--text-ink)' : 'var(--text-muted)',
            }}
          >
            {label}
          </button>
        ))}
      </div>

      <label className="block text-sm">
        <span style={{ color: 'var(--text-muted)' }}>
          {credMode === 'passphrase' ? 'Vault master passphrase' : '64-character recovery key'}
        </span>
        <input
          type="password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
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
        <CloudDownload size={15} />
        {busy ? 'Verifying & restoring vault...' : 'Recover vault from cloud'}
      </button>
    </form>
  );
}
