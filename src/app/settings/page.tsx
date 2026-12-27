'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, Cpu, Fingerprint, LogOut, Palette, Save, ShieldCheck, Trash2 } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault, type PendingPasskeyEnrollment } from '@/components/vault/VaultProvider';
import { checkOllamaHealth, deleteOllamaModel, type OllamaModelDetail } from '@/lib/ai/ollama';
import {
  AI_PRESETS,
  DEFAULT_LOCAL_AI_SETTINGS,
  OLLAMA_RUNTIME_SIZE_GB,
  RECOMMENDED_TEXT_MODELS,
  RECOMMENDED_VISION_MODELS,
  estimateLocalAiDiskUsage,
  findMatchingPresetId,
  isModelInstalled,
  loadLocalAiOptOut,
  loadLocalAiSettings,
  saveLocalAiOptOut,
  saveLocalAiSettings,
  type LocalAiSettings,
  type ScannedExtractionMode,
} from '@/lib/ai/settings';
import { THEME_OPTIONS, loadTheme, saveTheme, type ThemeId } from '@/lib/theme';

interface DesktopOllamaBridge {
  isDesktop?: boolean;
  ollamaApi?: {
    getStatus: () => Promise<{
      installed: boolean;
      running: boolean;
      models: string[];
      freeDiskGb: number | null;
    }>;
    installAndPull: (payload: {
      textModel: string;
      visionModel: string;
      scannedMode: ScannedExtractionMode;
    }) => Promise<{
      ok: boolean;
      installed?: boolean;
      running?: boolean;
      models?: string[];
      freeDiskGb?: number | null;
      needsManualDownload?: boolean;
      downloadUrl?: string;
      error?: string;
    }>;
    onProgress: (cb: (msg: string) => void) => () => void;
  };
}

function getDesktopOllamaApi() {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { __HEALTHLEDGER_DESKTOP__?: DesktopOllamaBridge })
    .__HEALTHLEDGER_DESKTOP__?.ollamaApi;
}
import { evaluatePassphraseStrength } from '@/lib/crypto/diceware';
import {
  PrfUnsupportedError,
  isWebAuthnAvailable,
  suggestDeviceName,
} from '@/lib/crypto/webauthnPrf';
import { formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  AUTO_LOCK_OPTIONS,
  PASSPHRASE_CADENCE_OPTIONS,
} from '@/lib/vault/lockPolicy';
import { clearLocalDeviceStorage, purgeAllHouseholdData } from '@/lib/vault/purgeVault';

export default function SettingsPage() {
  const {
    household,
    user,
    passkeys,
    lockPolicy,
    updateLockPolicy,
    isDesktopApp,
    desktopTrustedReady,
    windowsHelloAvailable,
    passphraseCadenceStatus,
    forgetTrustedDevice,
    refreshAccountState,
    rotatePassphrase,
    enrollPasskey,
    completePasskeyEnrollment,
    removePasskey,
    signOut,
  } = useVault();

  const [hhName, setHhName] = useState(household?.name ?? '');
  const [hsaDate, setHsaDate] = useState(household?.hsa_establishment_date ?? '');
  const [hhBusy, setHhBusy] = useState(false);
  const [hhMessage, setHhMessage] = useState<string | null>(null);

  const [currentPass, setCurrentPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [passBusy, setPassBusy] = useState(false);
  const [passMessage, setPassMessage] = useState<string | null>(null);
  const [passError, setPassError] = useState<string | null>(null);

  const [webAuthnReady, setWebAuthnReady] = useState(false);
  const [rpId, setRpId] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [enrollPassphrase, setEnrollPassphrase] = useState('');
  const [pendingPasskey, setPendingPasskey] = useState<PendingPasskeyEnrollment | null>(null);
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [enrollMsg, setEnrollMsg] = useState<string | null>(null);
  const [enrollErr, setEnrollErr] = useState<string | null>(null);
  const [originUrl, setOriginUrl] = useState('https://your-vercel-domain.vercel.app');

  const [aiSettings, setAiSettings] = useState<LocalAiSettings>(DEFAULT_LOCAL_AI_SETTINGS);
  const [aiOptedOut, setAiOptedOut] = useState(false);
  const [aiMsg, setAiMsg] = useState<string | null>(null);
  const [aiErr, setAiErr] = useState<string | null>(null);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiInstalling, setAiInstalling] = useState(false);
  const [aiProgress, setAiProgress] = useState<string | null>(null);
  const [hasDesktopBridge, setHasDesktopBridge] = useState(false);
  const [ollamaInstalled, setOllamaInstalled] = useState(false);
  const [ollamaConnected, setOllamaConnected] = useState<boolean | null>(null);
  const [installedModels, setInstalledModels] = useState<string[]>([]);
  const [installedModelDetails, setInstalledModelDetails] = useState<OllamaModelDetail[]>([]);
  const [deletingModel, setDeletingModel] = useState<string | null>(null);
  const [freeDiskGb, setFreeDiskGb] = useState<number | null>(null);
  const [customTextMode, setCustomTextMode] = useState(false);
  const [customVisionMode, setCustomVisionMode] = useState(false);
  const [activeTheme, setActiveTheme] = useState<ThemeId>('stone');

  const [purgeConfirmText, setPurgeConfirmText] = useState('');
  const [purgeBusy, setPurgeBusy] = useState<'records' | 'full' | null>(null);
  const [purgeMsg, setPurgeMsg] = useState<string | null>(null);
  const [purgeErr, setPurgeErr] = useState<string | null>(null);

  async function handlePurgeVault(mode: 'records' | 'full') {
    if (!household || purgeConfirmText.trim() !== 'DELETE EVERYTHING') return;
    setPurgeBusy(mode);
    setPurgeErr(null);
    setPurgeMsg(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const res = await purgeAllHouseholdData(supabase, household.id, {
        deleteHouseholdAndVault: mode === 'full',
        userId: user?.id,
      });

      if (mode === 'full') {
        try {
          await forgetTrustedDevice();
        } catch {
          // Ignore if desktop trusted session is not configured
        }
        clearLocalDeviceStorage();
        setPurgeConfirmText('');
        await signOut();
        return;
      }

      setPurgeConfirmText('');
      await refreshAccountState();
      setPurgeMsg(
        `Wiped ${res.clearedTables.length} Supabase tables and ${res.deletedStorageObjects} encrypted file${res.deletedStorageObjects === 1 ? '' : 's'} from phi-vault. Your account and encryption keys remain active for a fresh start.`,
      );
    } catch (err) {
      setPurgeErr(err instanceof Error ? err.message : 'Failed to purge stored data.');
    } finally {
      setPurgeBusy(null);
    }
  }

  async function refreshOllamaDetection(baseUrl: string) {
    const desktopOllama = getDesktopOllamaApi();
    if (desktopOllama) {
      const status = await desktopOllama.getStatus();
      setOllamaInstalled(status.installed);
      setOllamaConnected(status.running);
      setInstalledModels(status.models);
      setFreeDiskGb(status.freeDiskGb);
      if (status.running) {
        const health = await checkOllamaHealth(baseUrl);
        if (health.ok && health.modelDetails) {
          setInstalledModelDetails(health.modelDetails);
        }
      } else {
        setInstalledModelDetails([]);
      }
      return {
        installed: status.installed,
        running: status.running,
        models: status.models,
      };
    }

    const health = await checkOllamaHealth(baseUrl);
    setOllamaInstalled(health.ok);
    setOllamaConnected(health.ok);
    setInstalledModels(health.models);
    setInstalledModelDetails(health.modelDetails ?? []);
    return {
      installed: health.ok,
      running: health.ok,
      models: health.models,
    };
  }

  useEffect(() => {
    let cancelled = false;
    const id = setTimeout(() => {
      setWebAuthnReady(isWebAuthnAvailable());
      setRpId(window.location.hostname);
      setOriginUrl(window.location.origin);
      setDeviceName(suggestDeviceName());
      setActiveTheme(loadTheme());
      const optedOut = loadLocalAiOptOut();
      setAiOptedOut(optedOut);
      setHasDesktopBridge(Boolean(getDesktopOllamaApi()));
      const loaded = loadLocalAiSettings();
      setAiSettings(loaded);
      setCustomTextMode(
        !RECOMMENDED_TEXT_MODELS.some((m) => m.id === loaded.textModel),
      );
      setCustomVisionMode(
        !RECOMMENDED_VISION_MODELS.some((m) => m.id === loaded.visionModel),
      );
      if (!optedOut) {
        const desktopOllama = getDesktopOllamaApi();
        if (desktopOllama) {
          void desktopOllama.getStatus().then((status) => {
            if (cancelled) return;
            setOllamaInstalled(status.installed);
            setOllamaConnected(status.running);
            setInstalledModels(status.models);
            setFreeDiskGb(status.freeDiskGb);
            if (status.running) {
              void checkOllamaHealth(loaded.ollamaBaseUrl).then((health) => {
                if (!cancelled && health.ok && health.modelDetails) {
                  setInstalledModelDetails(health.modelDetails);
                }
              });
            }
          });
        } else {
          void checkOllamaHealth(loaded.ollamaBaseUrl).then((health) => {
            if (cancelled) return;
            setOllamaInstalled(health.ok);
            setOllamaConnected(health.ok);
            setInstalledModels(health.models);
            setInstalledModelDetails(health.modelDetails ?? []);
          });
        }
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, []);

  function handleSaveAiSettings(e: React.FormEvent) {
    e.preventDefault();
    setAiErr(null);
    setAiMsg(null);
    try {
      const saved = saveLocalAiSettings(aiSettings);
      setAiSettings(saved);
      setAiMsg('Local AI settings saved.');
    } catch (err) {
      setAiErr(err instanceof Error ? err.message : 'Invalid Local AI settings');
    }
  }

  async function handleTestOllama() {
    setAiErr(null);
    setAiMsg(null);
    setAiTesting(true);
    try {
      const status = await refreshOllamaDetection(aiSettings.ollamaBaseUrl);
      if (!status.running) {
        setAiErr(
          status.installed
            ? 'Ollama is already installed on this PC, but its background service is not running yet. Start Ollama from the Start Menu (or click Install / Download below) and retry.'
            : 'Ollama is not installed or running on this PC yet.',
        );
      } else {
        setAiMsg(
          status.models.length > 0
            ? `Connected to local Ollama (${status.models.length} installed model${status.models.length === 1 ? '' : 's'} detected and added to dropdowns).`
            : 'Connected to local Ollama, but no AI models are downloaded yet.',
        );
      }
    } finally {
      setAiTesting(false);
    }
  }

  async function handleInstallOllamaAndModels() {
    const desktopOllama = getDesktopOllamaApi();
    if (!desktopOllama) return;
    setAiErr(null);
    setAiMsg(null);
    setAiInstalling(true);
    setAiProgress('Checking existing Ollama installation and free space...');
    const unsubscribe = desktopOllama.onProgress((msg) => setAiProgress(msg));
    try {
      const saved = saveLocalAiSettings(aiSettings);
      setAiSettings(saved);
      const res = await desktopOllama.installAndPull({
        textModel: saved.textModel,
        visionModel: saved.visionModel,
        scannedMode: saved.scannedMode,
      });
      if (!res.ok) {
        setAiErr(res.error ?? 'Ollama setup did not complete.');
      } else {
        setOllamaInstalled(Boolean(res.installed ?? true));
        setOllamaConnected(Boolean(res.running ?? true));
        if (Array.isArray(res.models)) setInstalledModels(res.models);
        if (res.freeDiskGb !== undefined) setFreeDiskGb(res.freeDiskGb);
        setAiMsg('Local Ollama and selected AI models are installed and ready to use.');
      }
    } catch (err) {
      setAiErr(err instanceof Error ? err.message : 'Ollama installation failed.');
    } finally {
      unsubscribe();
      setAiInstalling(false);
      setAiProgress(null);
    }
  }

  function handleSetAiOptOut(nextOptOut: boolean) {
    saveLocalAiOptOut(nextOptOut);
    setAiOptedOut(nextOptOut);
    setAiErr(null);
    setAiMsg(null);
    if (!nextOptOut) {
      void refreshOllamaDetection(aiSettings.ollamaBaseUrl);
    }
  }

  const diskEstimate = estimateLocalAiDiskUsage({
    settings: aiSettings,
    ollamaInstalled,
    installedModels,
  });

  async function handleEnrollPasskey(e: React.FormEvent) {
    e.preventDefault();
    setEnrollErr(null);
    setEnrollMsg(null);
    setEnrollBusy(true);
    try {
      const result = await enrollPasskey(enrollPassphrase, deviceName);
      if (result.status === 'needs_confirmation') {
        setPendingPasskey(result.pending);
        setEnrollMsg(
          'Step 1 complete! Tap "Activate Face ID / Passkey" below to finish setup.',
        );
      } else {
        setPendingPasskey(null);
        setEnrollPassphrase('');
        setEnrollMsg(
          'Passkey enrolled with WebAuthn PRF. This device can now unlock the vault with one tap.',
        );
      }
    } catch (err) {
      if (err instanceof PrfUnsupportedError) {
        setEnrollErr(err.message);
      } else {
        setEnrollErr(
          err instanceof Error ? err.message : 'Failed to enroll Passkey / Face ID unlock.',
        );
      }
    } finally {
      setEnrollBusy(false);
    }
  }

  async function handleCompletePasskeyEnrollment() {
    if (!pendingPasskey) return;
    setEnrollErr(null);
    setEnrollMsg(null);
    setEnrollBusy(true);
    try {
      await completePasskeyEnrollment(pendingPasskey, enrollPassphrase);
      setPendingPasskey(null);
      setEnrollPassphrase('');
      setEnrollMsg(
        'Passkey enrolled with WebAuthn PRF. This device can now unlock the vault with one tap.',
      );
    } catch (err) {
      if (err instanceof PrfUnsupportedError) {
        setEnrollErr(err.message);
        setPendingPasskey(null);
      } else {
        setEnrollErr(
          err instanceof Error
            ? err.message
            : 'Could not activate Passkey / Face ID unlock. Check your master passphrase and try again.',
        );
      }
    } finally {
      setEnrollBusy(false);
    }
  }

  async function handleSaveHousehold(e: React.FormEvent) {
    e.preventDefault();
    if (!household) return;
    setHhBusy(true);
    setHhMessage(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { error } = await supabase
        .from('households')
        .update({
          name: hhName.trim() || 'My Household',
          hsa_establishment_date: hsaDate || null,
        })
        .eq('id', household.id);
      if (error) throw new Error(error.message);
      await refreshAccountState();
      setHhMessage('Household settings saved.');
    } catch (err) {
      setHhMessage(err instanceof Error ? err.message : 'Failed to save');
    } finally {
      setHhBusy(false);
    }
  }

  async function handleRotatePassphrase(e: React.FormEvent) {
    e.preventDefault();
    setPassError(null);
    setPassMessage(null);

    const strength = evaluatePassphraseStrength(newPass);
    if (!strength.valid) {
      setPassError(strength.reason ?? 'Choose a stronger passphrase.');
      return;
    }
    if (newPass !== confirmPass) {
      setPassError('New passphrase confirmation does not match.');
      return;
    }

    setPassBusy(true);
    try {
      await rotatePassphrase(currentPass, newPass);
      setCurrentPass('');
      setNewPass('');
      setConfirmPass('');
      setPassMessage(
        'Master passphrase rotated. Your Household DEK was re-wrapped without re-encrypting vault rows.',
      );
    } catch (err) {
      setPassError(err instanceof Error ? err.message : 'Passphrase rotation failed');
    } finally {
      setPassBusy(false);
    }
  }

  return (
    <AppShell>
      <div className="max-w-3xl space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A]">Vault settings</h1>
          <p className="text-sm text-[#475569]">Signed in as {user?.email}</p>
        </div>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <Palette className="h-5 w-5 text-[#0F5132]" />
            <div>
              <h2 className="text-lg font-semibold text-[#0F172A]">Appearance &amp; theme</h2>
              <p className="text-sm text-[#475569]">
                Applies immediately across your workspace and saves on this device.
              </p>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {THEME_OPTIONS.map((opt) => {
              const selected = activeTheme === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setActiveTheme(saveTheme(opt.id))}
                  className={`hl-transition rounded-xl border p-4 text-left ${
                    selected
                      ? 'border-[#0F5132] bg-[#ECFDF5] ring-1 ring-[#0F5132]'
                      : 'border-[#E2E6EC] bg-[#EEF1F4] hover:border-[#94A3B8]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[#0F172A]">{opt.label}</span>
                    <span className="flex items-center gap-1" aria-hidden="true">
                      {opt.swatches.map((hex, i) => (
                        <span
                          key={i}
                          className="h-3.5 w-3.5 rounded-full border border-[#CBD5E1]"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-[#475569]">{opt.summary}</p>
                </button>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6">
          <h2 className="text-lg font-semibold text-[#0F172A]">Household & HSA establishment</h2>
          <form onSubmit={handleSaveHousehold} className="mt-4 space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="s-hh-name" className="block text-sm font-medium text-[#0F172A]">
                  Household name
                </label>
                <input
                  id="s-hh-name"
                  type="text"
                  value={hhName}
                  onChange={(e) => setHhName(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="s-hsa-date" className="block text-sm font-medium text-[#0F172A]">
                  HSA establishment date
                </label>
                <input
                  id="s-hsa-date"
                  type="date"
                  value={hsaDate}
                  onChange={(e) => setHsaDate(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm tabular-nums focus:border-[#0F5132] focus:outline-none"
                />
              </div>
            </div>

            {hhMessage && <p className="text-sm text-[#0F5132]">{hhMessage}</p>}

            <button
              type="submit"
              disabled={hhBusy}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {hhBusy ? 'Saving...' : 'Save household settings'}
            </button>
          </form>
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-5">
          <div>
            <h2 className="text-lg font-semibold text-[#0F172A]">
              Vault Locking &amp; Trusted Device
            </h2>
            <p className="mt-1 text-sm text-[#475569]">
              Keep your vault unlocked while your PC stays unlocked, or lock automatically when
              Windows locks/sleeps and unlock with Windows Hello (master passphrase required
              periodically like 1Password).
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="lock-idle-select" className="block text-sm font-medium text-[#0F172A]">
                Inactivity auto-lock timer
              </label>
              <select
                id="lock-idle-select"
                value={lockPolicy.autoLockMinutes}
                onChange={(e) => updateLockPolicy({ autoLockMinutes: Number(e.target.value) })}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
              >
                {AUTO_LOCK_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="lock-cadence-select" className="block text-sm font-medium text-[#0F172A]">
                Require Master Passphrase cadence
              </label>
              <select
                id="lock-cadence-select"
                value={lockPolicy.passphraseCadenceDays}
                onChange={(e) => updateLockPolicy({ passphraseCadenceDays: Number(e.target.value) })}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
              >
                {PASSPHRASE_CADENCE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-xs text-[#475569]">
                {lockPolicy.passphraseCadenceDays === 0
                  ? 'Master passphrase required every time you unlock.'
                  : passphraseCadenceStatus.passphraseRequired
                    ? 'Master passphrase verification will be requested on next unlock.'
                    : `Next master passphrase check in ${passphraseCadenceStatus.daysRemaining} day${
                        passphraseCadenceStatus.daysRemaining === 1 ? '' : 's'
                      }.`}
              </p>
            </div>
          </div>

          {isDesktopApp && (
            <div className="space-y-3 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 font-medium text-[#0F172A]">
                  <input
                    type="checkbox"
                    checked={lockPolicy.trustedDeviceEnabled}
                    onChange={(e) => updateLockPolicy({ trustedDeviceEnabled: e.target.checked })}
                    className="rounded border-[#CBD5E1]"
                  />
                  Trust this PC (encrypt session key with Windows DPAPI keychain)
                </label>
                {desktopTrustedReady && (
                  <button
                    type="button"
                    onClick={() => void forgetTrustedDevice()}
                    className="rounded border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-1 text-xs font-medium text-[#B91C1C] hover:bg-[#FEE2E2]"
                  >
                    Forget this PC
                  </button>
                )}
              </div>

              <label className="flex items-center gap-2 text-xs text-[#475569]">
                <input
                  type="checkbox"
                  checked={lockPolicy.requireWindowsHelloOnUnlock}
                  disabled={!lockPolicy.trustedDeviceEnabled}
                  onChange={(e) =>
                    updateLockPolicy({ requireWindowsHelloOnUnlock: e.target.checked })
                  }
                  className="rounded border-[#CBD5E1]"
                />
                <span>
                  Require Windows Hello prompt on unlock ({windowsHelloAvailable ? 'Windows Hello ready' : 'PIN/biometrics not detected — falls back to quick unlock'})
                </span>
              </label>

              <label className="flex items-center gap-2 text-xs text-[#475569]">
                <input
                  type="checkbox"
                  checked={lockPolicy.lockOnOsSleepOrLock}
                  onChange={(e) => updateLockPolicy({ lockOnOsSleepOrLock: e.target.checked })}
                  className="rounded border-[#CBD5E1]"
                />
                <span>Automatically lock vault when Windows locks screen or goes to sleep</span>
              </label>
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <Fingerprint className="h-5 w-5 text-[#0F5132]" />
            <h2 className="text-lg font-semibold text-[#0F172A]">
              Passkey / Face ID vault unlock (WebAuthn PRF)
            </h2>
          </div>

          <p className="text-sm text-[#475569]">
            Enrolls a platform passkey (iPhone Face ID, Mac Touch ID, or Windows Hello) to unwrap
            your Household DEK in one tap. Passkeys bind to domain{' '}
            <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5 text-xs">
              {rpId || 'this origin'}
            </code>
            ; if migrating domains later, unlock via Master Passphrase and re-enroll.
          </p>

          {passkeys.length > 0 && (
            <div className="divide-y divide-[#E2E6EC] rounded-lg border border-[#E2E6EC]">
              {passkeys.map((pk) => (
                <div
                  key={pk.id}
                  className="flex items-center justify-between px-4 py-3 text-sm"
                >
                  <div>
                    <p className="font-medium text-[#0F172A]">{pk.device_name}</p>
                    <p className="text-xs text-[#475569] tabular-nums">
                      Enrolled {formatDate(pk.created_at)}
                      {pk.last_used_at ? ` · Last used ${formatDate(pk.last_used_at)}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      setEnrollErr(null);
                      try {
                        await removePasskey(pk.id);
                      } catch (err) {
                        setEnrollErr(
                          err instanceof Error ? err.message : 'Failed to remove passkey',
                        );
                      }
                    }}
                    aria-label={`Remove ${pk.device_name}`}
                    className="text-[#475569] hover:text-[#B91C1C]"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {!webAuthnReady ? (
            <p className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5 text-sm text-[#B45309]">
              WebAuthn is not available in this browser context. Master Passphrase unlock remains
              active.
            </p>
          ) : (
            <form onSubmit={handleEnrollPasskey} className="space-y-4 border-t border-[#E2E6EC] pt-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label htmlFor="pk-device" className="block text-sm font-medium text-[#0F172A]">
                    Device label
                  </label>
                  <input
                    id="pk-device"
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    required
                    className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="pk-pass" className="block text-sm font-medium text-[#0F172A]">
                    Confirm master passphrase
                  </label>
                  <input
                    id="pk-pass"
                    type="password"
                    value={enrollPassphrase}
                    onChange={(e) => setEnrollPassphrase(e.target.value)}
                    required
                    autoComplete="off"
                    className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                  />
                </div>
              </div>

              {enrollErr && (
                <p className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2 text-sm text-[#B91C1C]">
                  {enrollErr}
                </p>
              )}
              {enrollMsg && (
                <p className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-3.5 py-2 text-sm text-[#0F5132]">
                  {enrollMsg}
                </p>
              )}

              {pendingPasskey ? (
                <div className="space-y-3 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-4">
                  <p className="text-xs text-[#0F5132]">
                    <strong>Step 2 of 2 (iOS / Safari):</strong> Tap below to verify Face ID once
                    more and activate biometric vault unlock for{' '}
                    <strong>{pendingPasskey.deviceName}</strong>.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={enrollBusy || !enrollPassphrase}
                      onClick={() => void handleCompletePasskeyEnrollment()}
                      className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      <Fingerprint className="h-4 w-4" />
                      {enrollBusy ? 'Activating Face ID...' : 'Activate Face ID / Passkey'}
                    </button>
                    <button
                      type="button"
                      disabled={enrollBusy}
                      onClick={() => {
                        setPendingPasskey(null);
                        setEnrollMsg(null);
                        setEnrollErr(null);
                      }}
                      className="rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="submit"
                  disabled={enrollBusy || !enrollPassphrase}
                  className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                >
                  <Fingerprint className="h-4 w-4" />
                  {enrollBusy ? 'Creating PRF passkey...' : 'Enroll this device'}
                </button>
              )}
            </form>
          )}
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Cpu className="h-5 w-5 text-[#0F5132]" />
              <div>
                <h2 className="text-lg font-semibold text-[#0F172A]">
                  Local AI Assistant (Optional · Private on Your PC)
                </h2>
                <p className="text-sm text-[#475569]">
                  Lets HealthLedger automatically read bill PDFs and photos using{' '}
                  <strong>Ollama</strong> on your own computer so medical files are never sent to
                  cloud AI services.
                </p>
              </div>
            </div>
            {aiOptedOut ? (
              <button
                type="button"
                onClick={() => handleSetAiOptOut(false)}
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#0B3D26]"
              >
                Enable Local AI Setup
              </button>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={aiTesting || aiInstalling}
                  onClick={() => void handleTestOllama()}
                  className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:opacity-50"
                >
                  {aiTesting ? 'Checking PC...' : 'Check Connection & Refresh Models'}
                </button>
                <button
                  type="button"
                  disabled={aiInstalling}
                  onClick={() => handleSetAiOptOut(true)}
                  className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-3 py-2 text-xs font-medium text-[#475569] hover:bg-[#EEF1F4] disabled:opacity-50"
                >
                  No thanks, opt out
                </button>
              </div>
            )}
          </div>

          {aiOptedOut ? (
            <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 text-sm text-[#475569]">
              <p className="font-medium text-[#0F172A]">Local AI is turned off (opted out).</p>
              <p className="mt-1 text-xs leading-relaxed">
                Nothing is downloaded or running in the background. All expense tracking, CSV/Excel
                claims imports, HSA substantiation, plan simulation, portals, and encrypted backups
                continue to work normally. You can re-enable Local AI anytime above.
              </p>
            </div>
          ) : (
            <>
              {ollamaConnected === true ? (
                <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-3.5 text-sm text-[#0F5132]">
                  <p className="font-medium">
                    Existing Ollama install detected and running ({installedModels.length} downloaded
                    model{installedModels.length === 1 ? '' : 's'} ready on this PC).
                  </p>
                  {diskEstimate.modelsToPull.length === 0 && (
                    <p className="mt-1 text-xs text-[#065F46]">
                      Your selected models are already downloaded — 0 GB extra disk space needed.
                    </p>
                  )}
                </div>
              ) : ollamaInstalled ? (
                <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3.5 text-sm text-[#92400E]">
                  <p className="font-medium">
                    Existing Ollama install detected on this PC (not currently running).
                  </p>
                  <p className="mt-1 text-xs leading-relaxed">
                    Start Ollama from your Windows Start Menu (or click the download/setup button
                    below to start it and verify your chosen models).
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3.5 text-sm text-[#92400E]">
                  <p className="font-medium">
                    No previous Ollama installation was found on this PC (optional).
                  </p>
                  <p className="mt-1 text-xs leading-relaxed">
                    Choose a preset below to preview the exact disk space required before
                    installing, or click <strong>No thanks, opt out</strong> above to skip Local AI
                    completely.
                  </p>
                </div>
              )}

              <div>
                <p className="text-sm font-medium text-[#0F172A]">
                  Step 1 · Pick a setup that matches your computer
                </p>
                <div className="mt-2 grid gap-3 sm:grid-cols-3">
                  {AI_PRESETS.map((preset) => {
                    const active = findMatchingPresetId(aiSettings) === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setCustomTextMode(false);
                          setCustomVisionMode(false);
                          setAiSettings((prev) => ({
                            ...prev,
                            ...preset.settings,
                          }));
                        }}
                        className={`hl-transition rounded-xl border p-3.5 text-left ${
                          active
                            ? 'border-[#0F5132] bg-[#ECFDF5]/60 ring-1 ring-[#0F5132]'
                            : 'border-[#E2E6EC] bg-[#F7F8F9] hover:border-[#94A3B8]'
                        }`}
                      >
                        <p className="text-sm font-semibold text-[#0F172A]">{preset.label}</p>
                        <p className="mt-1 text-xs font-medium text-[#0F5132]">
                          {preset.recommendedFor}
                        </p>
                        <p className="mt-1.5 text-xs leading-relaxed text-[#475569]">
                          {preset.summary}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <form onSubmit={handleSaveAiSettings} className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="ai-scan" className="block text-sm font-medium text-[#0F172A]">
                  How to read scanned PDFs &amp; bill photos
                </label>
                <select
                  id="ai-scan"
                  value={aiSettings.scannedMode}
                  onChange={(e) =>
                    setAiSettings((prev) => ({
                      ...prev,
                      scannedMode: e.target.value as ScannedExtractionMode,
                    }))
                  }
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                >
                  <option value="vision">
                    Read image directly with Vision AI (Recommended for photos)
                  </option>
                  <option value="ocr_then_text">
                    Extract text in browser first, then Text AI (Faster without GPU)
                  </option>
                </select>
                <p className="mt-1 text-xs text-[#475569]">
                  {aiSettings.scannedMode === 'vision'
                    ? 'Best accuracy on smartphone bill photos, handwritten totals, and multi-column EOB tables.'
                    : 'Runs built-in browser OCR first so your PC only needs the lighter Text model.'}
                </p>
              </div>

              <div>
                <label htmlFor="ai-text-model" className="block text-sm font-medium text-[#0F172A]">
                  Text model (digital PDFs, OCR &amp; health insights)
                </label>
                <select
                  id="ai-text-model"
                  value={
                    customTextMode ||
                    (!RECOMMENDED_TEXT_MODELS.some((m) => m.id === aiSettings.textModel) &&
                      !installedModels.includes(aiSettings.textModel))
                      ? '__custom__'
                      : aiSettings.textModel
                  }
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomTextMode(true);
                    } else {
                      setCustomTextMode(false);
                      setAiSettings((prev) => ({ ...prev, textModel: e.target.value }));
                    }
                  }}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                >
                  {installedModels.length > 0 && (
                    <optgroup label="Installed on this PC">
                      {installedModels.map((modelId) => (
                        <option key={`inst-t-${modelId}`} value={modelId}>
                          {modelId} (Installed)
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Recommended models">
                    {RECOMMENDED_TEXT_MODELS.filter(
                      (m) => !installedModels.includes(m.id),
                    ).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} · {m.sizeHint}
                      </option>
                    ))}
                  </optgroup>
                  <option value="__custom__">Custom Ollama model name...</option>
                </select>
                {customTextMode && (
                  <input
                    aria-label="Custom text model name"
                    type="text"
                    value={aiSettings.textModel}
                    onChange={(e) =>
                      setAiSettings((prev) => ({ ...prev, textModel: e.target.value }))
                    }
                    placeholder="e.g. llama3.1:8b"
                    className="mt-2 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                  />
                )}
                <p className="mt-1 text-xs text-[#475569]">
                  {RECOMMENDED_TEXT_MODELS.find((m) => m.id === aiSettings.textModel)
                    ?.description ??
                    `Uses "${aiSettings.textModel}" in Ollama for text PDFs and AI summaries.`}
                </p>
              </div>

              <div>
                <label htmlFor="ai-vis-model" className="block text-sm font-medium text-[#0F172A]">
                  Vision model (for photographed receipts &amp; scanned bills)
                </label>
                <select
                  id="ai-vis-model"
                  value={
                    customVisionMode ||
                    (!RECOMMENDED_VISION_MODELS.some((m) => m.id === aiSettings.visionModel) &&
                      !installedModels.includes(aiSettings.visionModel))
                      ? '__custom__'
                      : aiSettings.visionModel
                  }
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomVisionMode(true);
                    } else {
                      setCustomVisionMode(false);
                      setAiSettings((prev) => ({ ...prev, visionModel: e.target.value }));
                    }
                  }}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                >
                  {installedModels.length > 0 && (
                    <optgroup label="Installed on this PC">
                      {installedModels.map((modelId) => (
                        <option key={`inst-v-${modelId}`} value={modelId}>
                          {modelId} (Installed)
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Recommended vision models">
                    {RECOMMENDED_VISION_MODELS.filter(
                      (m) => !installedModels.includes(m.id),
                    ).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} · {m.sizeHint}
                      </option>
                    ))}
                  </optgroup>
                  <option value="__custom__">Custom vision model name...</option>
                </select>
                {customVisionMode && (
                  <input
                    aria-label="Custom vision model name"
                    type="text"
                    value={aiSettings.visionModel}
                    onChange={(e) =>
                      setAiSettings((prev) => ({ ...prev, visionModel: e.target.value }))
                    }
                    placeholder="e.g. minicpm-v"
                    className="mt-2 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                  />
                )}
                <p className="mt-1 text-xs text-[#475569]">
                  {aiSettings.scannedMode === 'ocr_then_text'
                    ? 'Skipped when using browser OCR + Text mode above.'
                    : (RECOMMENDED_VISION_MODELS.find((m) => m.id === aiSettings.visionModel)
                        ?.description ??
                      `Uses "${aiSettings.visionModel}" in Ollama to read images directly.`)}
                </p>
              </div>
            </div>

                <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#0F172A]">
                      Disk Space Estimate Before Installing
                    </span>
                    <span className="font-semibold text-[#0F5132] tabular-nums">
                      {diskEstimate.totalGb === 0
                        ? '0 GB needed (ready on this PC)'
                        : `~${diskEstimate.totalGb} GB total download`}
                    </span>
                  </div>
                  <ul className="mt-2 space-y-1 text-[#475569]">
                    <li>
                      • Ollama app:{' '}
                      {ollamaInstalled
                        ? 'Already installed (0 GB)'
                        : `~${OLLAMA_RUNTIME_SIZE_GB} GB download`}
                    </li>
                    <li>
                      • Text model ({aiSettings.textModel}):{' '}
                      {isModelInstalled(installedModels, aiSettings.textModel)
                        ? 'Already downloaded (0 GB)'
                        : `~${diskEstimate.textModelGb} GB`}
                    </li>
                    <li>
                      • Vision model ({aiSettings.visionModel}):{' '}
                      {aiSettings.scannedMode !== 'vision'
                        ? 'Skipped in OCR mode (0 GB)'
                        : isModelInstalled(installedModels, aiSettings.visionModel)
                          ? 'Already downloaded (0 GB)'
                          : `~${diskEstimate.visionModelGb} GB`}
                    </li>
                    {freeDiskGb !== null && (
                      <li className="pt-1 font-medium text-[#0F172A]">
                        • Free disk space on this PC: {freeDiskGb} GB
                        {freeDiskGb < diskEstimate.totalGb + 5 && (
                          <span className="ml-1.5 text-[#B45309]">
                            (Low disk space — consider the CPU-Only preset or smaller `llama3.2:3b` model)
                          </span>
                        )}
                      </li>
                    )}
                  </ul>
                </div>

                {installedModelDetails.length > 0 && (
                  <div className="rounded-lg border border-[#E2E6EC] bg-white p-3.5 text-xs space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#0F172A]">
                        Downloaded Ollama models on this PC
                      </span>
                      <span className="tabular-nums text-[#475569]">
                        Total:{' '}
                        {(
                          installedModelDetails.reduce((s, m) => s + m.sizeBytes, 0) /
                          (1024 * 1024 * 1024)
                        ).toFixed(1)}{' '}
                        GB
                      </span>
                    </div>
                    <ul className="divide-y divide-[#E2E6EC]">
                      {installedModelDetails.map((m) => {
                        const sizeGb = (m.sizeBytes / (1024 * 1024 * 1024)).toFixed(1);
                        const isBusy = deletingModel === m.name;
                        return (
                          <li
                            key={m.name}
                            className="flex items-center justify-between gap-3 py-2"
                          >
                            <div className="min-w-0">
                              <span className="font-medium text-[#0F172A]">{m.name}</span>
                              <span className="ml-2 tabular-nums text-[#475569]">
                                {sizeGb} GB
                                {m.parameterSize ? ` · ${m.parameterSize}` : ''}
                                {m.quantization ? ` · ${m.quantization}` : ''}
                              </span>
                            </div>
                            <button
                              type="button"
                              disabled={isBusy || aiInstalling}
                              onClick={async () => {
                                setDeletingModel(m.name);
                                setAiErr(null);
                                setAiMsg(null);
                                try {
                                  await deleteOllamaModel(aiSettings.ollamaBaseUrl, m.name);
                                  await refreshOllamaDetection(aiSettings.ollamaBaseUrl);
                                  setAiMsg(`Removed ${m.name} (${sizeGb} GB) from Ollama.`);
                                } catch (err) {
                                  setAiErr(
                                    err instanceof Error
                                      ? err.message
                                      : `Failed to delete ${m.name}`,
                                  );
                                } finally {
                                  setDeletingModel(null);
                                }
                              }}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#E2E6EC] px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50"
                            >
                              <Trash2 className="h-3 w-3" />
                              {isBusy ? 'Removing...' : 'Delete'}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <details className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3.5">
              <summary className="cursor-pointer text-xs font-medium text-[#0F172A]">
                Advanced &amp; Web Browser Connection Settings (usually automatic)
              </summary>
              <div className="mt-3 space-y-3">
                <div>
                  <label htmlFor="ai-url" className="block text-xs font-medium text-[#0F172A]">
                    Ollama URL (strictly localhost / 127.0.0.1 for privacy)
                  </label>
                  <input
                    id="ai-url"
                    type="url"
                    value={aiSettings.ollamaBaseUrl}
                    onChange={(e) =>
                      setAiSettings((prev) => ({ ...prev, ollamaBaseUrl: e.target.value }))
                    }
                    required
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-sm focus:border-[#0F5132] focus:outline-none"
                  />
                </div>
                <div className="text-xs text-[#475569]">
                  <p>
                    The Windows desktop app handles local Ollama access automatically. If you use{' '}
                    <strong>HealthLedger in a web browser</strong> (such as Vercel), set{' '}
                    <code className="rounded bg-[#EEF1F4] px-1">OLLAMA_ORIGINS</code> once before
                    launching Ollama:
                  </p>
                  <pre className="mt-1.5 overflow-x-auto rounded-lg border border-[#E2E6EC] bg-white p-2.5 font-mono text-[11px] text-[#0F172A]">
                    {`$env:OLLAMA_ORIGINS="${originUrl}"; ollama serve`}
                  </pre>
                </div>
              </div>
            </details>

            {aiErr && (
              <p className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2 text-sm text-[#B91C1C]">
                {aiErr}
              </p>
            )}
            {aiMsg && (
              <p className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-3.5 py-2 text-sm text-[#0F5132]">
                {aiMsg}
              </p>
            )}

                {aiProgress && (
                  <p className="rounded-lg border border-[#BAE6FD] bg-[#F0F9FF] px-3.5 py-2 text-xs font-mono text-[#0369A1]">
                    {aiProgress}
                  </p>
                )}

                <div className="flex flex-wrap gap-3">
                  <button
                    type="submit"
                    disabled={aiInstalling}
                    className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                  >
                    <Save className="h-4 w-4" />
                    Save AI settings
                  </button>
                  {hasDesktopBridge &&
                    (!ollamaInstalled || diskEstimate.modelsToPull.length > 0) && (
                      <button
                        type="button"
                        disabled={aiInstalling}
                        onClick={() => void handleInstallOllamaAndModels()}
                        className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#0F5132] bg-[#ECFDF5] px-4 py-2 text-sm font-medium text-[#0F5132] hover:bg-[#D1FAE5] disabled:opacity-50"
                      >
                        <Cpu className="h-4 w-4" />
                        {aiInstalling
                          ? 'Installing...'
                          : !ollamaInstalled
                            ? `Install Ollama & Download Models (~${diskEstimate.totalGb} GB)`
                            : `Download Missing Models (~${diskEstimate.totalGb} GB)`}
                      </button>
                    )}
                  <button
                    type="button"
                    disabled={aiTesting || aiInstalling}
                    onClick={() => void handleTestOllama()}
                    className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-4 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:opacity-50"
                  >
                    {aiTesting ? 'Checking localhost:11434...' : 'Check Connection'}
                  </button>
                </div>
              </form>
            </>
          )}
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6">
          <h2 className="text-lg font-semibold text-[#0F172A]">Change master passphrase</h2>
          <p className="mt-1 text-sm text-[#475569]">
            Re-wraps your Household DEK with a fresh Argon2id salt without touching encrypted rows
            or storage blobs.
          </p>
          <form onSubmit={handleRotatePassphrase} className="mt-4 space-y-4">
            <div>
              <label htmlFor="cur-pass" className="block text-sm font-medium text-[#0F172A]">
                Current passphrase
              </label>
              <input
                id="cur-pass"
                type="password"
                value={currentPass}
                onChange={(e) => setCurrentPass(e.target.value)}
                required
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="new-pass" className="block text-sm font-medium text-[#0F172A]">
                  New passphrase (16+ chars)
                </label>
                <input
                  id="new-pass"
                  type="password"
                  value={newPass}
                  onChange={(e) => setNewPass(e.target.value)}
                  required
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="conf-pass" className="block text-sm font-medium text-[#0F172A]">
                  Confirm new passphrase
                </label>
                <input
                  id="conf-pass"
                  type="password"
                  value={confirmPass}
                  onChange={(e) => setConfirmPass(e.target.value)}
                  required
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                />
              </div>
            </div>

            {passError && (
              <p className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2 text-sm text-[#B91C1C]">
                {passError}
              </p>
            )}
            {passMessage && (
              <p className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-3.5 py-2 text-sm text-[#0F5132]">
                {passMessage}
              </p>
            )}

            <button
              type="submit"
              disabled={passBusy}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" />
              {passBusy ? 'Re-wrapping DEK...' : 'Update master passphrase'}
            </button>
          </form>
        </section>

        {/* Danger Zone — Delete All Stored Data */}
        <section className="rounded-xl border border-[#FECACA] bg-white p-6 space-y-5">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#B91C1C]" />
            <div>
              <h2 className="text-lg font-semibold text-[#B91C1C]">
                Danger Zone — Delete All Stored Data
              </h2>
              <p className="mt-1 text-sm text-[#475569]">
                Permanently remove all stored records and encrypted files to start fresh or close
                out your vault. This cannot be undone (export a backup from{' '}
                <strong>Backup &amp; audit</strong> first if you want a local copy).
              </p>
            </div>
          </div>

          <div className="grid gap-3 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 text-xs text-[#475569] sm:grid-cols-3">
            <div>
              <p className="font-semibold text-[#0F172A]">Vercel (App Host)</p>
              <p className="mt-0.5">
                Stateless — stores <strong>zero</strong> health records, documents, or encryption
                keys.
              </p>
            </div>
            <div>
              <p className="font-semibold text-[#0F172A]">Supabase (Cloud Vault)</p>
              <p className="mt-0.5">
                Stores all encrypted database tables and private <code>phi-vault</code> document
                blobs.
              </p>
            </div>
            <div>
              <p className="font-semibold text-[#0F172A]">This Device</p>
              <p className="mt-0.5">
                Stores local theme/AI settings and any optional desktop trusted-device session.
              </p>
            </div>
          </div>

          <div className="max-w-md">
            <label htmlFor="purge-confirm" className="block text-sm font-medium text-[#0F172A]">
              Type <code className="rounded bg-[#FEF2F2] px-1.5 py-0.5 text-[#B91C1C]">DELETE EVERYTHING</code>{' '}
              to unlock permanent deletion
            </label>
            <input
              id="purge-confirm"
              type="text"
              value={purgeConfirmText}
              onChange={(e) => setPurgeConfirmText(e.target.value)}
              placeholder="DELETE EVERYTHING"
              autoComplete="off"
              className="mt-1.5 w-full rounded-lg border border-[#FECACA] px-3.5 py-2 text-sm focus:border-[#B91C1C] focus:outline-none"
            />
          </div>

          {purgeErr && (
            <p className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2 text-sm text-[#B91C1C]">
              {purgeErr}
            </p>
          )}
          {purgeMsg && (
            <p className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-3.5 py-2 text-sm text-[#0F5132]">
              {purgeMsg}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              disabled={purgeBusy !== null || purgeConfirmText.trim() !== 'DELETE EVERYTHING'}
              onClick={() => void handlePurgeVault('records')}
              className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2 text-sm font-medium text-[#B91C1C] hover:bg-[#FEE2E2] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Trash2 className="h-4 w-4" />
              {purgeBusy === 'records'
                ? 'Wiping Supabase records & files...'
                : 'Wipe all records & files (keep account)'}
            </button>

            <button
              type="button"
              disabled={purgeBusy !== null || purgeConfirmText.trim() !== 'DELETE EVERYTHING'}
              onClick={() => void handlePurgeVault('full')}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#B91C1C] px-4 py-2 text-sm font-medium text-white hover:bg-[#991B1B] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Trash2 className="h-4 w-4" />
              {purgeBusy === 'full'
                ? 'Nuking vault & signing out...'
                : 'Nuke everything (delete vault, keys, local data & sign out)'}
            </button>
          </div>
        </section>

        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">Sign out of Supabase Auth</h2>
            <p className="text-sm text-[#475569]">Clears auth cookies and locks the vault.</p>
          </div>
          <button
            type="button"
            onClick={() => void signOut()}
            className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2 text-sm font-medium text-[#B91C1C] hover:bg-[#FEE2E2]"
          >
            <LogOut className="h-4 w-4" />
            Sign out
          </button>
        </section>
      </div>
    </AppShell>
  );
}
