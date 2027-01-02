import { useMemo, useState } from 'react';
import { CheckCircle2, Cloud, Copy, Inbox, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  type QrCompanionPairingPayloadV2,
  renderQrCodeSvgV2,
  type SyncRunResultV2,
} from '../../../../../packages/core/src/index';
import { useIngestQueue } from '../../worker/ingestClient';
import { useVaultSession } from '../../worker/vaultClient';

const STORAGE_KEY = 'hl_v2_cloud_sync_config';

interface SavedCloudConfig {
  syncUrl: string;
  publishableKey: string;
  email: string;
}

function loadSavedCloudConfig(): SavedCloudConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { syncUrl: '', publishableKey: '', email: '' };
    const parsed = JSON.parse(raw) as Partial<SavedCloudConfig>;
    return {
      syncUrl: typeof parsed.syncUrl === 'string' ? parsed.syncUrl : '',
      publishableKey: typeof parsed.publishableKey === 'string' ? parsed.publishableKey : '',
      email: typeof parsed.email === 'string' ? parsed.email : '',
    };
  } catch {
    return { syncUrl: '', publishableKey: '', email: '' };
  }
}

interface CloudSyncSectionProps {
  onOpenImportQueue?: () => void;
}

export function CloudSyncSection({ onOpenImportQueue }: CloudSyncSectionProps) {
  const session = useVaultSession();
  const ingest = useIngestQueue();
  const initial = loadSavedCloudConfig();

  const [syncUrl, setSyncUrl] = useState(initial.syncUrl);
  const [publishableKey, setPublishableKey] = useState(initial.publishableKey);
  const [email, setEmail] = useState(initial.email);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<SyncRunResultV2 | null>(null);
  const [inboxMsg, setInboxMsg] = useState<string | null>(null);
  const [pairing, setPairing] = useState<QrCompanionPairingPayloadV2 | null>(null);
  const [copied, setCopied] = useState(false);

  const isConfigured = Boolean(syncUrl.trim() && publishableKey.trim());
  const pairingQrSvg = useMemo(
    () => (pairing ? renderQrCodeSvgV2(JSON.stringify(pairing), { pixelSize: 208 }) : null),
    [pairing],
  );

  function persistConfig() {
    const next: SavedCloudConfig = {
      syncUrl: syncUrl.trim(),
      publishableKey: publishableKey.trim(),
      email: email.trim(),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }

  function handleDisconnect() {
    localStorage.removeItem(STORAGE_KEY);
    setSyncUrl('');
    setPublishableKey('');
    setEmail('');
    setPassword('');
    setLastSync(null);
    setInboxMsg(null);
    setPairing(null);
    setError(null);
  }

  async function handleSyncNow() {
    setBusy(true);
    setError(null);
    setInboxMsg(null);
    try {
      persistConfig();
      const res = await session.syncNow({
        syncUrl: syncUrl.trim(),
        publishableKey: publishableKey.trim(),
        email: email.trim() || undefined,
        password: password || undefined,
      });
      setLastSync(res);
      setPassword('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePullInbox() {
    setBusy(true);
    setError(null);
    setInboxMsg(null);
    try {
      persistConfig();
      const pulled = await session.pullPendingInbox({
        syncUrl: syncUrl.trim(),
        publishableKey: publishableKey.trim(),
        email: email.trim() || undefined,
        password: password || undefined,
      });
      setPassword('');
      if (pulled.items.length > 0) {
        ingest.enqueueFiles(
          pulled.items.map((item) => ({
            name: item.fileName,
            mimeType: item.mimeType,
            bytes: item.bytes,
          })),
          true,
        );
        for (const item of pulled.items) {
          await session.ackPendingInbox({
            syncUrl: syncUrl.trim(),
            publishableKey: publishableKey.trim(),
            inboxId: item.inboxId,
            status: 'processed',
          });
        }
        setInboxMsg(
          `Decrypted ${pulled.items.length} mobile item(s) — queued for processing in Import Queue.`,
        );
        onOpenImportQueue?.();
      } else if (pulled.failedItems.length > 0) {
        setError(`Could not decrypt ${pulled.failedItems.length} inbox item(s): ${pulled.failedItems[0].error}`);
      } else {
        setInboxMsg('No pending mobile inbox items right now.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleShowPairing() {
    setError(null);
    setCopied(false);
    try {
      persistConfig();
      const payload = await session.getQrPairingPayload({
        syncUrl: syncUrl.trim(),
        publishableKey: publishableKey.trim(),
      });
      setPairing(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopyPairing() {
    if (!pairing) return;
    await navigator.clipboard.writeText(JSON.stringify(pairing));
    setCopied(true);
  }

  return (
    <section
      className="rounded-xl p-5"
      style={{
        backgroundColor: 'var(--bg-surface)',
        border: '1px solid var(--border-hairline)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cloud size={16} style={{ color: 'var(--primary)' }} aria-hidden="true" />
          <h2 className="text-sm font-semibold">Cloud sync &amp; iPhone companion (optional Tier 1)</h2>
        </div>
        <span
          className="rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums"
          style={{
            backgroundColor: isConfigured ? 'var(--accent-tint)' : 'var(--bg-subtle)',
            color: isConfigured ? 'var(--accent-primary)' : 'var(--text-muted)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          {isConfigured
            ? lastSync
              ? `Synced · Seq ${lastSync.latestSeq}`
              : 'Configured'
            : 'Tier 0 Offline'}
        </span>
      </div>

      <p className="mt-1 max-w-[65ch] text-sm" style={{ color: 'var(--text-muted)' }}>
        Connect your own free Supabase project for encrypted multi-device sync, Cloud-Only Disaster Recovery, and the locked X25519 mobile inbox. Password stays in memory only.
      </p>

      <div
        className="mt-3 flex items-start gap-2 rounded-lg px-3 py-2 text-xs"
        style={{
          backgroundColor: 'var(--status-amber-bg)',
          border: '1px solid var(--status-amber-border)',
          color: 'var(--status-amber)',
        }}
      >
        <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>
          Security requirement: disable public signups (<code>enable_signup = false</code>) in Supabase Auth immediately after creating your owner account.
        </span>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Supabase project URL</span>
          <input
            type="url"
            value={syncUrl}
            onChange={(e) => setSyncUrl(e.target.value)}
            placeholder="https://your-project-ref.supabase.co"
            className="mt-1 w-full px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Publishable key</span>
          <input
            type="text"
            value={publishableKey}
            onChange={(e) => setPublishableKey(e.target.value)}
            placeholder="sb_publishable_..."
            className="mt-1 w-full px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Owner email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full px-3 py-2 text-sm"
          />
        </label>
        <label className="block text-sm">
          <span style={{ color: 'var(--text-muted)' }}>Owner password (session only)</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Required on first sync after unlock"
            className="mt-1 w-full px-3 py-2 text-sm"
          />
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          disabled={busy || !isConfigured}
          onClick={() => void handleSyncNow()}
          className="hl-transition inline-flex items-center gap-1.5 rounded-md px-4 py-2 text-sm font-semibold"
          style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
        >
          <RefreshCw size={14} />
          {busy ? 'Syncing...' : 'Sync now'}
        </button>
        <button
          type="button"
          disabled={busy || !isConfigured}
          onClick={() => void handlePullInbox()}
          className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <Inbox size={14} />
          Pull mobile inbox
        </button>
        <button
          type="button"
          disabled={busy || !isConfigured}
          onClick={() => void handleShowPairing()}
          className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-sm font-medium"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          1-QR pairing payload
        </button>
        {isConfigured ? (
          <button
            type="button"
            onClick={handleDisconnect}
            className="hl-transition ml-auto text-sm underline underline-offset-2"
            style={{ color: 'var(--text-muted)' }}
          >
            Disconnect
          </button>
        ) : null}
      </div>

      {lastSync ? (
        <div
          className="mt-3 rounded-lg px-3.5 py-2.5 text-sm tabular-nums"
          style={{
            backgroundColor: 'var(--accent-tint)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 size={15} style={{ color: 'var(--accent-primary)' }} />
            <span>
              Seq {lastSync.latestSeq} · Pushed {lastSync.commandsPushed} / Pulled {lastSync.commandsPulled} · Blobs +{lastSync.blobsUploaded}/-{lastSync.blobsDownloaded} · Checkpoints kept {lastSync.checkpointsRetained}
              {lastSync.checkpointsPruned > 0 ? ` (pruned ${lastSync.checkpointsPruned})` : ''}
              {lastSync.pendingInboxCount > 0 ? ` · Pending inbox: ${lastSync.pendingInboxCount}` : ''}
            </span>
          </div>
          {lastSync.forkResolved ? (
            <div className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              Cloud branch won fork resolution ({lastSync.quarantinedCount ?? 0} local item(s) archived under {lastSync.quarantineFolder}).
            </div>
          ) : null}
        </div>
      ) : null}

      {inboxMsg ? (
        <p className="mt-3 text-sm" style={{ color: 'var(--accent-primary)' }}>
          {inboxMsg}
        </p>
      ) : null}

      {pairing ? (
        <div
          className="mt-3 space-y-3 rounded-lg p-4"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <div className="flex items-center justify-between gap-2 text-xs font-medium">
            <span>Companion pairing QR (public X25519 key only — no vault secret)</span>
            <button
              type="button"
              onClick={() => void handleCopyPairing()}
              className="inline-flex items-center gap-1 underline underline-offset-2"
              style={{ color: 'var(--accent-primary)' }}
            >
              <Copy size={12} />
              {copied ? 'Copied' : 'Copy JSON'}
            </button>
          </div>
          <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
            {pairingQrSvg ? (
              <div
                role="img"
                aria-label="HealthLedger Companion 1-QR Pairing Code"
                className="shrink-0 overflow-hidden rounded-lg bg-white p-2"
                style={{ border: '1px solid var(--border-hairline)' }}
                dangerouslySetInnerHTML={{ __html: pairingQrSvg }}
              />
            ) : null}
            <pre className="min-w-0 flex-1 overflow-x-auto text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
              {JSON.stringify(pairing, null, 2)}
            </pre>
          </div>
        </div>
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
  );
}
