import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Fingerprint, FolderOpen, Sparkles, Upload } from 'lucide-react';
import { probeLocalOllamaV2 } from '../../../../../packages/core/src/index';
import {
  checkWatchFolderCloudSync,
  type CloudPathCheck,
  completeWatchFolderFile,
  isTauriRuntime,
  listWatchFolderFiles,
  loadWatchFolderPath,
  pickVaultDirectory,
  readWatchFolderFile,
  saveWatchFolderPath,
  type WatchFolderFileEntry,
} from '../../lib/platformHost';
import { THEME_OPTIONS, type ThemeId } from '../../lib/theme';
import {
  enrollWindowsHelloPrf,
  loadLocalPrfRecord,
  removeLocalPrfRecord,
  saveLocalPrfRecord,
} from '../../lib/webauthnClient';
import { useIngestQueue } from '../../worker/ingestClient';
import { useVaultSession } from '../../worker/vaultClient';
import { CloudSyncSection } from '../sync/CloudSyncSection';

interface SettingsPanelProps {
  theme: ThemeId;
  onChangeTheme: (theme: ThemeId) => void;
  onOpenImportQueue?: () => void;
}

function guessMimeType(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

export function SettingsPanel({ theme, onChangeTheme, onOpenImportQueue }: SettingsPanelProps) {
  const session = useVaultSession();
  const ingest = useIngestQueue();
  const [prfRev, setPrfRev] = useState(0);
  const [aiStatus, setAiStatus] = useState<string | null>(null);
  const [aiModels, setAiModels] = useState<string[]>([]);
  const hasPrf = prfRev >= 0 && Boolean(loadLocalPrfRecord(session.householdId));
  const [prfMsg, setPrfMsg] = useState<string | null>(null);

  const [newPass, setNewPass] = useState('');
  const [newPassConfirm, setNewPassConfirm] = useState('');
  const [passMsg, setPassMsg] = useState<string | null>(null);

  const [watchFolder, setWatchFolder] = useState<string | null>(() => loadWatchFolderPath());
  const [cloudCheck, setCloudCheck] = useState<CloudPathCheck>({ isCloudSynced: false, provider: null });
  const [watchFiles, setWatchFiles] = useState<WatchFolderFileEntry[]>([]);
  const [watchMsg, setWatchMsg] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshWatchFolder = useCallback(async (folderPath: string | null) => {
    if (!folderPath) {
      setCloudCheck({ isCloudSynced: false, provider: null });
      setWatchFiles([]);
      return;
    }
    const cloud = await checkWatchFolderCloudSync(folderPath);
    let files: WatchFolderFileEntry[] = [];
    try {
      files = await listWatchFolderFiles(folderPath);
    } catch {
      files = [];
    }
    setCloudCheck(cloud);
    setWatchFiles(files);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (!watchFolder) return;
      const cloud = await checkWatchFolderCloudSync(watchFolder);
      let files: WatchFolderFileEntry[] = [];
      try {
        files = await listWatchFolderFiles(watchFolder);
      } catch {
        files = [];
      }
      if (!cancelled) {
        setCloudCheck(cloud);
        setWatchFiles(files);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [watchFolder]);

  async function handleEnrollHello() {
    setBusy(true);
    setError(null);
    setPrfMsg(null);
    try {
      const enrolled = await enrollWindowsHelloPrf(session.householdId, 'HealthLedger Vault');
      const record = await session.enrollPrf({
        rpId: enrolled.rpId,
        credentialIdB64Url: enrolled.credentialIdB64Url,
        prfOutput: enrolled.prfOutput,
      });
      saveLocalPrfRecord(record);
      setPrfRev((n) => n + 1);
      setPrfMsg('Windows Hello enrolled locally on this device.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function handleRemoveHello() {
    removeLocalPrfRecord(session.householdId);
    setPrfRev((n) => n + 1);
    setPrfMsg('Local Windows Hello wrap removed. Passphrase and recovery key remain active.');
  }

  async function handleRotatePassphrase(e: React.FormEvent) {
    e.preventDefault();
    if (newPass.length < 8) {
      setError('New passphrase must be at least 8 characters.');
      return;
    }
    if (newPass !== newPassConfirm) {
      setError('New passphrases do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    setPassMsg(null);
    try {
      const nextVersion = await session.rotatePassphrase(newPass);
      setNewPass('');
      setNewPassConfirm('');
      setPassMsg(`Master passphrase rotated. Keyring version is now ${nextVersion}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePickWatchFolder() {
    setError(null);
    setWatchMsg(null);
    const picked = await pickVaultDirectory('Choose Optional Shortcut Watch Folder');
    if (!picked) return;
    saveWatchFolderPath(picked);
    setWatchFolder(picked);
  }

  function handleClearWatchFolder() {
    saveWatchFolderPath(null);
    setWatchFolder(null);
    setWatchFiles([]);
    setWatchMsg(null);
  }

  async function handleImportWatchFile(fileName: string) {
    if (!watchFolder) return;
    setBusy(true);
    setError(null);
    setWatchMsg(null);
    try {
      const bytes = await readWatchFolderFile(watchFolder, fileName);
      await session.writeBlobAndCommit({
        bytes,
        docType: 'other',
        filename: fileName,
        mimeType: guessMimeType(fileName),
      });
      await completeWatchFolderFile(watchFolder, fileName, 'archive');
      await refreshWatchFolder(watchFolder);
      setWatchMsg(`Encrypted and imported ${fileName} into your vault.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleQueueWatchFiles() {
    if (!watchFolder || watchFiles.length === 0) return;
    setBusy(true);
    setError(null);
    setWatchMsg(null);
    try {
      const batch: Array<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }> = [];
      for (const f of watchFiles) {
        const bytes = await readWatchFolderFile(watchFolder, f.fileName);
        batch.push({ name: f.fileName, mimeType: guessMimeType(f.fileName), bytes });
      }
      ingest.enqueueFiles(batch, true);
      setWatchMsg(`Queued ${batch.length} file(s) for processing in Import Queue.`);
      onOpenImportQueue?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTestOllama() {
    setAiStatus('Checking local Ollama...');
    const res = await probeLocalOllamaV2(ingest.aiConfig.ollamaBaseUrl);
    if (res.ok) {
      setAiModels(res.models);
      setAiStatus(
        res.models.length > 0
          ? `Connected (${res.models.length} model${res.models.length === 1 ? '' : 's'} available).`
          : 'Connected to Ollama, but no models are installed yet.',
      );
    } else {
      setAiModels([]);
      setAiStatus(res.error ?? 'Could not reach local Ollama.');
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Settings</h1>

      <section
        className="rounded-xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <h2 className="text-sm font-semibold">Appearance</h2>
        <div
          role="radiogroup"
          aria-label="Theme"
          className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3"
        >
          {THEME_OPTIONS.map((opt) => {
            const active = theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onChangeTheme(opt.id)}
                className="hl-transition rounded-lg p-3.5 text-left"
                style={{
                  backgroundColor: active ? 'var(--accent-tint)' : 'var(--bg-canvas)',
                  border: `1px solid ${active ? 'var(--accent-primary)' : 'var(--border-hairline)'}`,
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold">{opt.label}</span>
                  <span className="flex gap-1" aria-hidden="true">
                    {opt.swatches.map((hex) => (
                      <span
                        key={hex}
                        className="h-3.5 w-3.5 rounded-full"
                        style={{ backgroundColor: hex, border: '1px solid rgba(128,128,128,0.35)' }}
                      />
                    ))}
                  </span>
                </div>
                <p className="mt-1.5 text-sm" style={{ color: 'var(--text-muted)' }}>
                  {opt.summary}
                </p>
              </button>
            );
          })}
        </div>
      </section>

      <section
        className="rounded-xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <h2 className="text-sm font-semibold">Windows Hello unlock</h2>
        <p className="mt-1 max-w-[65ch] text-sm" style={{ color: 'var(--text-muted)' }}>
          Stores a device-only WebAuthn PRF wrap on this computer. It is never written into synced keyring.json.
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={handleEnrollHello}
            className="hl-transition inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-semibold"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            <Fingerprint size={15} />
            {hasPrf ? 'Re-enroll Windows Hello' : 'Enable Windows Hello'}
          </button>
          {hasPrf ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleRemoveHello}
              className="hl-transition rounded-md px-4 py-2 text-sm font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              Remove from this device
            </button>
          ) : null}
        </div>
        {prfMsg ? (
          <p className="mt-3 flex items-center gap-2 text-sm" style={{ color: 'var(--accent-primary)' }}>
            <CheckCircle2 size={15} />
            <span>{prfMsg}</span>
          </p>
        ) : null}
      </section>

      <section
        className="grid grid-cols-1 gap-6 md:grid-cols-2"
      >
        <div
          className="rounded-xl p-5"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <h2 className="text-sm font-semibold">Rotate master passphrase</h2>
          <form onSubmit={handleRotatePassphrase} className="mt-3 space-y-3">
            <label className="block text-sm">
              <span style={{ color: 'var(--text-muted)' }}>New passphrase</span>
              <input
                type="password"
                value={newPass}
                onChange={(e) => setNewPass(e.target.value)}
                className="mt-1 w-full px-3 py-2 text-sm"
              />
            </label>
            <label className="block text-sm">
              <span style={{ color: 'var(--text-muted)' }}>Confirm new passphrase</span>
              <input
                type="password"
                value={newPassConfirm}
                onChange={(e) => setNewPassConfirm(e.target.value)}
                className="mt-1 w-full px-3 py-2 text-sm"
              />
            </label>
            <button
              type="submit"
              disabled={busy}
              className="hl-transition rounded-md px-4 py-2 text-sm font-semibold"
              style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
            >
              Update passphrase
            </button>
          </form>
          {passMsg ? (
            <p className="mt-3 text-sm" style={{ color: 'var(--accent-primary)' }}>
              {passMsg}
            </p>
          ) : null}
        </div>

        <div
          className="rounded-xl p-5"
          style={{
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          <h2 className="text-sm font-semibold">Auto-lock timeout</h2>
          <p className="mt-1 text-sm" style={{ color: 'var(--text-muted)' }}>
            Zeroizes key buffers, closes SQLite, and terminates the vault worker after idle time.
          </p>
          <label className="mt-3 block text-sm">
            <span style={{ color: 'var(--text-muted)' }}>Lock after inactivity</span>
            <select
              value={String(session.autoLockMinutes)}
              onChange={(e) => session.setAutoLockMinutes(Number(e.target.value))}
              className="mt-1 w-full px-3 py-2 text-sm"
            >
              <option value="5">5 minutes</option>
              <option value="15">15 minutes</option>
              <option value="30">30 minutes</option>
              <option value="60">60 minutes</option>
              <option value="0">Never (manual lock only)</option>
            </select>
          </label>
        </div>
      </section>

      <section
        className="rounded-xl p-5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={16} style={{ color: 'var(--primary)' }} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Local AI assistant (Ollama — optional)</h2>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={ingest.aiConfig.enabled}
              onChange={(e) =>
                ingest.setAiConfig({ ...ingest.aiConfig, enabled: e.target.checked })
              }
            />
            <span>{ingest.aiConfig.enabled ? 'Enabled (fallback only)' : 'Off (deterministic only)'}</span>
          </label>
        </div>
        <p className="mt-1 max-w-[65ch] text-sm" style={{ color: 'var(--text-muted)' }}>
          Deterministic PDF &amp; OCR parsing works 100% offline without Ollama. Enable only if you want an optional localhost model fallback for incomplete scans.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
          <label className="block text-sm">
            <span style={{ color: 'var(--text-muted)' }}>Localhost URL</span>
            <input
              type="text"
              value={ingest.aiConfig.ollamaBaseUrl}
              onChange={(e) =>
                ingest.setAiConfig({ ...ingest.aiConfig, ollamaBaseUrl: e.target.value })
              }
              className="mt-1 w-full px-3 py-2 text-sm"
            />
          </label>
          <label className="block text-sm">
            <span style={{ color: 'var(--text-muted)' }}>Model</span>
            {aiModels.length > 0 ? (
              <select
                value={ingest.aiConfig.textModel}
                onChange={(e) =>
                  ingest.setAiConfig({ ...ingest.aiConfig, textModel: e.target.value })
                }
                className="mt-1 w-full px-3 py-2 text-sm"
              >
                {aiModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={ingest.aiConfig.textModel}
                onChange={(e) =>
                  ingest.setAiConfig({ ...ingest.aiConfig, textModel: e.target.value })
                }
                className="mt-1 w-full px-3 py-2 text-sm"
              />
            )}
          </label>
          <div className="flex items-end">
            <button
              type="button"
              onClick={() => void handleTestOllama()}
              className="hl-transition w-full rounded-md px-4 py-2 text-sm font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              Test connection
            </button>
          </div>
        </div>
        {aiStatus ? (
          <p className="mt-2.5 text-sm" style={{ color: 'var(--text-muted)' }}>
            {aiStatus}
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
        <h2 className="text-sm font-semibold">Optional plaintext shortcut watch folder</h2>
        <p className="mt-1 max-w-[65ch] text-sm" style={{ color: 'var(--text-muted)' }}>
          Pick a drop folder for raw PDFs or receipt images queued for encrypted import into your vault.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          {isTauriRuntime() ? (
            <button
              type="button"
              onClick={handlePickWatchFolder}
              className="hl-transition inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
              }}
            >
              <FolderOpen size={15} />
              Choose watch folder
            </button>
          ) : (
            <span className="text-sm" style={{ color: 'var(--text-muted)' }}>
              Folder watching requires the packaged Windows desktop app.
            </span>
          )}
          {watchFolder ? (
            <button
              type="button"
              onClick={handleClearWatchFolder}
              className="hl-transition text-sm underline underline-offset-2"
              style={{ color: 'var(--text-muted)' }}
            >
              Disable watch folder
            </button>
          ) : null}
        </div>

        {watchFolder ? (
          <div className="mt-3 space-y-3">
            <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
              Watching: <span style={{ color: 'var(--text-ink)' }}>{watchFolder}</span>
            </div>

            {cloudCheck.isCloudSynced ? (
              <div
                className="flex items-start gap-2.5 rounded-lg px-4 py-3 text-sm"
                style={{
                  backgroundColor: 'var(--status-amber-bg)',
                  border: '1px solid var(--status-amber-border)',
                  color: 'var(--status-amber)',
                }}
              >
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                <span>
                  This folder is inside {cloudCheck.provider}. Unencrypted files dropped here are synced in plaintext by {cloudCheck.provider} until imported and removed.
                </span>
              </div>
            ) : null}

            {watchFiles.length > 0 ? (
              <div className="space-y-2">
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleQueueWatchFiles()}
                    className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium"
                    style={{
                      backgroundColor: 'var(--primary)',
                      color: 'var(--on-primary)',
                    }}
                  >
                    Queue all in Import Queue ({watchFiles.length})
                  </button>
                </div>
                <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
                {watchFiles.map((f) => (
                  <div
                    key={f.fileName}
                    className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
                    style={{ borderTop: '1px solid var(--border-hairline)' }}
                  >
                    <span className="tabular-nums">
                      {f.fileName} ({Math.max(1, Math.round(f.byteSize / 1024))} KB)
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleImportWatchFile(f.fileName)}
                      className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1 font-medium"
                      style={{
                        backgroundColor: 'var(--accent-primary)',
                        color: 'var(--accent-ink)',
                      }}
                    >
                      <Upload size={14} />
                      Encrypt and import
                    </button>
                  </div>
                ))}
                </div>
              </div>
            ) : (
              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                No pending files in this watch folder.
              </p>
            )}
          </div>
        ) : null}

        {watchMsg ? (
          <p className="mt-3 text-sm" style={{ color: 'var(--accent-primary)' }}>
            {watchMsg}
          </p>
        ) : null}
      </section>

      <CloudSyncSection onOpenImportQueue={onOpenImportQueue} />

      {error ? (
        <p
          className="rounded-md px-3 py-2 text-sm"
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
  );
}
