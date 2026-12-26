'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Clock, Fingerprint, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { PrfUnsupportedError, isWebAuthnAvailable } from '@/lib/crypto/webauthnPrf';
import { STORAGE_KEY_LAST_PASSKEY, useVault } from './VaultProvider';

export function VaultUnlockView() {
  const {
    household,
    user,
    passkeys,
    isDesktopApp,
    desktopTrustedReady,
    windowsHelloAvailable,
    lockPolicy,
    passphraseCadenceStatus,
    unlockWithPassphrase,
    unlockWithRecoveryKey,
    unlockWithPasskey,
    unlockWithWindowsHello,
    signOut,
  } = useVault();
  const [mode, setMode] = useState<'passphrase' | 'recovery'>('passphrase');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [helloBusy, setHelloBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [webAuthnReady, setWebAuthnReady] = useState(false);
  const [selectedPasskeyId, setSelectedPasskeyId] = useState<string>('');
  const secretInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      setWebAuthnReady(isWebAuthnAvailable());
      if (passkeys.length > 0) {
        const lastCredId = window.localStorage.getItem(STORAGE_KEY_LAST_PASSKEY);
        const match = lastCredId
          ? passkeys.find((p) => p.credential_id === lastCredId)
          : undefined;
        setSelectedPasskeyId((match ?? passkeys[0]).id);
      }
    }, 0);
    return () => clearTimeout(id);
  }, [passkeys]);

  async function handleWindowsHelloUnlock() {
    setError(null);
    setHelloBusy(true);
    try {
      await unlockWithWindowsHello();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Windows Hello unlock did not complete. Enter your Master Passphrase below.',
      );
      setMode('passphrase');
      setTimeout(() => secretInputRef.current?.focus(), 0);
    } finally {
      setHelloBusy(false);
    }
  }

  async function handlePasskeyUnlock() {
    setError(null);
    setPasskeyBusy(true);
    try {
      await unlockWithPasskey(selectedPasskeyId || undefined);
    } catch (err) {
      if (err instanceof PrfUnsupportedError) {
        setError(`${err.message} Falling back to Master Passphrase.`);
      } else {
        setError(
          err instanceof Error
            ? `${err.message} You can unlock with your Master Passphrase below.`
            : 'Passkey unlock failed. Use your Master Passphrase below.',
        );
      }
      setMode('passphrase');
      setTimeout(() => secretInputRef.current?.focus(), 0);
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === 'passphrase') {
        await unlockWithPassphrase(secret);
      } else {
        await unlockWithRecoveryKey(secret);
      }
      setSecret('');
    } catch {
      setError(
        mode === 'passphrase'
          ? 'Passphrase did not unwrap your Household DEK. Check spelling and try again.'
          : 'Recovery key did not match this household vault.',
      );
    } finally {
      setBusy(false);
    }
  }

  const cadenceBannerVisible =
    passphraseCadenceStatus.passphraseRequired &&
    lockPolicy.passphraseCadenceDays > 0 &&
    (desktopTrustedReady || passkeys.length > 0);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[#F7F8F9] px-4 py-10">
      <div className="w-full max-w-md rounded-xl border border-[#E2E6EC] bg-white p-7">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#ECFDF5] text-[#0F5132]">
            <Lock className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-[#0F172A]">
              Unlock {household?.name ?? 'HealthLedger Vault'}
            </h1>
            <p className="text-sm text-[#475569]">{user?.email}</p>
          </div>
        </div>

        <p className="mt-4 text-sm leading-relaxed text-[#475569]">
          {isDesktopApp
            ? 'Your Household DEK stays in memory while unlocked and is protected by Windows DPAPI between sessions.'
            : 'Your Household Data Encryption Key stays in browser memory only. Unlock with an enrolled Passkey / Face ID, your master passphrase, or your 64-character recovery key.'}
        </p>

        {cadenceBannerVisible && (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E]">
            <Clock className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              <strong>{lockPolicy.passphraseCadenceDays}-day security check:</strong> Enter your
              Master Passphrase once to re-verify and refresh Windows Hello / quick unlock for the
              next {lockPolicy.passphraseCadenceDays} days.
            </span>
          </div>
        )}

        {desktopTrustedReady && !passphraseCadenceStatus.passphraseRequired && (
          <div className="mt-5 space-y-2 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-3.5">
            <button
              type="button"
              onClick={() => void handleWindowsHelloUnlock()}
              disabled={helloBusy || passkeyBusy || busy}
              className="hl-transition flex w-full items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Fingerprint className="h-4 w-4" />
              {helloBusy
                ? 'Verifying with Windows Hello...'
                : windowsHelloAvailable
                  ? 'Unlock with Windows Hello'
                  : 'Quick unlock trusted PC'}
            </button>
            <p className="text-center text-[11px] text-[#0F5132]">
              Trusted PC session active · Master passphrase check due in{' '}
              {passphraseCadenceStatus.daysRemaining} day
              {passphraseCadenceStatus.daysRemaining === 1 ? '' : 's'}
            </p>
          </div>
        )}

        {!isDesktopApp &&
          webAuthnReady &&
          passkeys.length > 0 &&
          !(lockPolicy.passphraseCadenceDays > 0 && passphraseCadenceStatus.passphraseRequired) && (
          <div className="mt-4 space-y-2.5 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-3.5">
            {passkeys.length > 1 && (
              <select
                value={selectedPasskeyId}
                onChange={(e) => setSelectedPasskeyId(e.target.value)}
                aria-label="Select enrolled passkey device"
                className="w-full rounded-md border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
              >
                {passkeys.map((pk) => (
                  <option key={pk.id} value={pk.id}>
                    {pk.device_name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => void handlePasskeyUnlock()}
              disabled={passkeyBusy || helloBusy || busy}
              className="hl-transition flex w-full items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Fingerprint className="h-4 w-4" />
              {passkeyBusy ? 'Waiting for Face ID / Passkey...' : 'Unlock with Face ID / Passkey'}
            </button>
          </div>
        )}

        {webAuthnReady && passkeys.length === 0 && !isDesktopApp && (
          <p className="mt-4 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-3.5 py-2.5 text-xs text-[#475569]">
            Want Face ID / Touch ID unlock on this device? Unlock once with your master passphrase,
            then enroll in <strong>Settings → Passkey / Face ID</strong>.
          </p>
        )}

        <div className="mt-5 grid grid-cols-2 rounded-lg bg-[#EEF1F4] p-1 text-sm">
          <button
            type="button"
            onClick={() => {
              setMode('passphrase');
              setSecret('');
              setError(null);
            }}
            className={`hl-transition rounded-md px-3 py-1.5 font-medium ${
              mode === 'passphrase'
                ? 'bg-white text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Master passphrase
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('recovery');
              setSecret('');
              setError(null);
            }}
            className={`hl-transition rounded-md px-3 py-1.5 font-medium ${
              mode === 'recovery'
                ? 'bg-white text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Recovery key
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="vault-secret"
              className="block text-sm font-medium text-[#0F172A]"
            >
              {mode === 'passphrase' ? 'Master passphrase' : 'Printable recovery key'}
            </label>
            <input
              ref={secretInputRef}
              id="vault-secret"
              type={mode === 'passphrase' ? 'password' : 'text'}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={
                mode === 'passphrase'
                  ? 'word-word-word-word-word-word'
                  : 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX'
              }
              autoComplete="off"
              required
              className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2.5 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F5132] focus:outline-none"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-sm text-[#B91C1C]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy || !secret.trim()}
            className="hl-transition flex w-full items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {mode === 'passphrase' ? (
              <ShieldCheck className="h-4 w-4" />
            ) : (
              <KeyRound className="h-4 w-4" />
            )}
            {busy ? 'Deriving Argon2id key...' : 'Unlock vault'}
          </button>
        </form>

        <div className="mt-5 flex items-center justify-between border-t border-[#E2E6EC] pt-4 text-sm">
          <span className="text-[#475569]">Argon2id + AES-256-GCM</span>
          <button
            type="button"
            onClick={() => void signOut()}
            className="font-medium text-[#475569] hover:text-[#0F172A]"
          >
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
