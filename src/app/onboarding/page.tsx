'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Printer, RefreshCw, Shield } from 'lucide-react';
import {
  aadForColumn,
  aadForDekWrap,
  encryptString,
  generateRandomDekBytes,
  importAesGcmKey,
  wrapDek,
} from '@/lib/crypto/aes';
import {
  evaluatePassphraseStrength,
  generateDicewarePassphrase,
} from '@/lib/crypto/diceware';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  deriveRecoveryKek,
  generateRecoveryKey,
  generateSaltBase64,
} from '@/lib/crypto/kdf';
import { generateInboxKeypair } from '@/lib/crypto/rsa';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { useVault } from '@/components/vault/VaultProvider';
import type { HouseholdRow, UserSecurityProfileRow } from '@/types/database';

export default function OnboardingPage() {
  const router = useRouter();
  const { status, user, unlockWithRawDek } = useVault();

  const [householdName, setHouseholdName] = useState('My Household');
  const [hsaEstablishmentDate, setHsaEstablishmentDate] = useState('');
  const [passphrase, setPassphrase] = useState(() => generateDicewarePassphrase(6));
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [recoveryKey] = useState(() => generateRecoveryKey());
  const [savedRecoveryAck, setSavedRecoveryAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.replace('/login');
    } else if (status === 'locked' || status === 'unlocked') {
      router.replace('/');
    }
  }, [router, status]);

  const strength = evaluatePassphraseStrength(passphrase);

  async function handleInitialize(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (!user) {
      setError('You must be signed in before initializing your household vault.');
      return;
    }
    if (!strength.valid) {
      setError(strength.reason ?? 'Please choose a stronger master passphrase.');
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setError('Passphrase confirmation does not match.');
      return;
    }
    if (!savedRecoveryAck) {
      setError('Please confirm that you have printed or saved your Recovery Key.');
      return;
    }

    setBusy(true);
    const rawDek = generateRandomDekBytes();

    try {
      const householdId = crypto.randomUUID();
      const salt = generateSaltBase64(16);

      const [passphraseKek, recoveryKek, dekKey, inboxPair] = await Promise.all([
        derivePassphraseKek(passphrase, salt, DEFAULT_KDF_PARAMS),
        deriveRecoveryKek(recoveryKey),
        importAesGcmKey(rawDek, false),
        generateInboxKeypair(),
      ]);

      const [wrappedPassphrase, wrappedRecovery, privateKeyEncrypted] = await Promise.all([
        wrapDek(passphraseKek, rawDek, aadForDekWrap('passphrase', user.id)),
        wrapDek(recoveryKek, rawDek, aadForDekWrap('recovery', user.id)),
        encryptString(
          dekKey,
          inboxPair.privateKeyPkcs8Base64,
          aadForColumn('households', 'inbox_private_key_encrypted', householdId),
        ),
      ]);

      const supabase = getSupabaseBrowserClient();
      const { error: rpcErr } = await supabase.rpc('create_household_with_profile', {
        p_household_id: householdId,
        p_household_name: householdName.trim() || 'My Household',
        p_inbox_public_key_jwk: inboxPair.publicKeyJwk,
        p_inbox_private_key_encrypted: privateKeyEncrypted,
        p_hsa_establishment_date: hsaEstablishmentDate || null,
        p_kdf_salt: salt,
        p_kdf_memory_kib: DEFAULT_KDF_PARAMS.memoryKiB,
        p_kdf_iterations: DEFAULT_KDF_PARAMS.iterations,
        p_kdf_parallelism: DEFAULT_KDF_PARAMS.parallelism,
        p_wrapped_dek_passphrase: wrappedPassphrase,
        p_wrapped_dek_recovery: wrappedRecovery,
      });

      if (rpcErr) {
        throw new Error(rpcErr.message);
      }

      const [secRes, hhRes] = await Promise.all([
        supabase
          .from('user_security_profile')
          .select('*')
          .eq('user_id', user.id)
          .single(),
        supabase.from('households').select('*').eq('id', householdId).single(),
      ]);

      if (secRes.error || !secRes.data || hhRes.error || !hhRes.data) {
        throw new Error('Vault created, but failed to load profile.');
      }

      await unlockWithRawDek(
        rawDek,
        secRes.data as UserSecurityProfileRow,
        hhRes.data as HouseholdRow,
      );
      router.replace('/');
    } catch (err) {
      rawDek.fill(0);
      setError(err instanceof Error ? err.message : 'Vault initialization failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-dvh bg-[#F7F8F9] px-4 py-10">
      <div className="mx-auto max-w-2xl space-y-6">
        <div className="no-print flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#0F5132] text-white">
            <Shield className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">Initialize your encrypted vault</h1>
            <p className="text-sm text-[#475569]">
              Generate your Household Data Encryption Key, master passphrase, and recovery key.
            </p>
          </div>
        </div>

        <form onSubmit={handleInitialize} className="space-y-6">
          <section className="no-print rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
            <h2 className="text-lg font-semibold text-[#0F172A]">Household profile</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label htmlFor="hh-name" className="block text-sm font-medium text-[#0F172A]">
                  Household name
                </label>
                <input
                  id="hh-name"
                  type="text"
                  value={householdName}
                  onChange={(e) => setHouseholdName(e.target.value)}
                  required
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="hsa-date" className="block text-sm font-medium text-[#0F172A]">
                  HSA establishment date
                </label>
                <input
                  id="hsa-date"
                  type="date"
                  value={hsaEstablishmentDate}
                  onChange={(e) => setHsaEstablishmentDate(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm tabular-nums focus:border-[#0F5132] focus:outline-none"
                />
                <p className="mt-1 text-xs text-[#475569]">
                  IRS Pub 969: expenses incurred before this date are not HSA reimbursable.
                </p>
              </div>
            </div>
          </section>

          <section className="no-print rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-[#0F172A]">Master passphrase (Argon2id)</h2>
              <button
                type="button"
                onClick={() => {
                  const next = generateDicewarePassphrase(6);
                  setPassphrase(next);
                  setConfirmPassphrase(next);
                }}
                className="hl-transition inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] bg-[#EEF1F4] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#E2E6EC]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Generate 6-word Diceware
              </button>
            </div>

            <div>
              <label htmlFor="master-pass" className="block text-sm font-medium text-[#0F172A]">
                Master passphrase
              </label>
              <input
                id="master-pass"
                type="text"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoComplete="off"
                required
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm font-medium text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
              />
              <p
                className={`mt-1.5 text-xs font-medium ${
                  strength.score === 'strong'
                    ? 'text-[#0F5132]'
                    : strength.score === 'fair'
                      ? 'text-[#B45309]'
                      : 'text-[#B91C1C]'
                }`}
              >
                {strength.label}
                {strength.reason ? ` — ${strength.reason}` : ''}
              </p>
            </div>

            <div>
              <label htmlFor="confirm-pass" className="block text-sm font-medium text-[#0F172A]">
                Confirm master passphrase
              </label>
              <input
                id="confirm-pass"
                type="password"
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
                autoComplete="off"
                required
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3.5 py-2 text-sm focus:border-[#0F5132] focus:outline-none"
              />
            </div>
          </section>

          <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-[#0F172A]">Printable recovery key</h2>
              <button
                type="button"
                onClick={() => window.print()}
                className="no-print hl-transition inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
              >
                <Printer className="h-3.5 w-3.5" />
                Print recovery sheet
              </button>
            </div>

            <p className="text-sm text-[#475569]">
              This 256-bit recovery key is shown once and never stored in plaintext. Store it in a
              fireproof safe or password manager to recover your vault if you forget your master
              passphrase.
            </p>

            <div className="rounded-lg border border-[#E2E6EC] bg-[#EEF1F4] p-4 font-mono text-sm font-semibold tracking-wide text-[#0F172A] break-all select-all">
              {recoveryKey}
            </div>

            <label className="no-print flex items-start gap-2.5 text-sm text-[#0F172A]">
              <input
                type="checkbox"
                checked={savedRecoveryAck}
                onChange={(e) => setSavedRecoveryAck(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-[#E2E6EC] accent-[#0F5132]"
              />
              <span>I have printed or securely stored this 256-bit recovery key.</span>
            </label>
          </section>

          {error && (
            <div className="no-print rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="no-print hl-transition flex w-full items-center justify-center gap-2 rounded-lg bg-[#0F5132] px-5 py-3 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
          >
            <Check className="h-4 w-4" />
            {busy ? 'Generating keys & creating household...' : 'Create encrypted household vault'}
          </button>
        </form>
      </div>
    </div>
  );
}
