'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { User } from '@supabase/supabase-js';
import {
  aadForDekWrap,
  importAesGcmKey,
  unwrapDekRaw,
  wrapDek,
} from '@/lib/crypto/aes';
import { base64ToBytes, bytesToBase64 } from '@/lib/crypto/encoding';
import { deriveHmacKey } from '@/lib/crypto/hmac';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  deriveRecoveryKek,
  generateSaltBase64,
} from '@/lib/crypto/kdf';
import {
  aadForPrfDekWrap,
  beginPrfPasskeyCreation,
  derivePrfKek,
  getPrfAssertion,
} from '@/lib/crypto/webauthnPrf';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  type PassphraseCadenceStatus,
  type VaultLockPolicy,
  clearLastPassphraseUnlockAt,
  evaluatePassphraseCadence,
  getDefaultLockPolicy,
  loadLastPassphraseUnlockAt,
  loadLockPolicy,
  recordPassphraseUnlock,
  saveLockPolicy,
} from '@/lib/vault/lockPolicy';
import type {
  HouseholdRow,
  UserSecurityProfileRow,
  UserVaultPasskeyRow,
} from '@/types/database';

export type VaultStatus =
  | 'unconfigured'
  | 'loading'
  | 'unauthenticated'
  | 'needs_onboarding'
  | 'locked'
  | 'unlocked';

interface DesktopVaultBridgeApi {
  saveTrustedSession: (payload: {
    userId: string;
    householdId: string;
    dekBase64: string;
    lastPassphraseUnlockAt: number;
  }) => Promise<{ ok: boolean; error?: string; lastPassphraseUnlockAt?: number }>;
  getTrustedMeta: () => Promise<{
    hasSession: boolean;
    userId: string | null;
    householdId: string | null;
    lastPassphraseUnlockAt: number | null;
  }>;
  unlockTrustedSession: (payload: {
    userId: string;
    householdId: string;
    requireHello?: boolean;
    promptMessage?: string;
  }) => Promise<{
    ok: boolean;
    dekBase64?: string;
    lastPassphraseUnlockAt?: number | null;
    error?: string;
  }>;
  clearTrustedSession: () => Promise<{ ok: boolean; error?: string }>;
  getWindowsHelloStatus: () => Promise<{ available: boolean; status: string }>;
  onOsLocked: (cb: (payload: { reason: string }) => void) => () => void;
}

function getDesktopVaultApi(): DesktopVaultBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window as Window & {
      __HEALTHLEDGER_DESKTOP__?: { vaultApi?: DesktopVaultBridgeApi };
    }
  ).__HEALTHLEDGER_DESKTOP__?.vaultApi;
}

export interface PendingPasskeyEnrollment {
  credentialId: string;
  prfSaltB64: string;
  deviceName: string;
}

export type EnrollPasskeyResult =
  | { status: 'enrolled' }
  | { status: 'needs_confirmation'; pending: PendingPasskeyEnrollment };

interface VaultContextValue {
  status: VaultStatus;
  user: User | null;
  profile: UserSecurityProfileRow | null;
  household: HouseholdRow | null;
  passkeys: UserVaultPasskeyRow[];
  dek: CryptoKey | null;
  hmacKey: CryptoKey | null;
  autoLockMinutes: number;
  setAutoLockMinutes: (minutes: number) => void;
  lockPolicy: VaultLockPolicy;
  updateLockPolicy: (patch: Partial<VaultLockPolicy>) => void;
  isDesktopApp: boolean;
  desktopTrustedReady: boolean;
  windowsHelloAvailable: boolean;
  passphraseCadenceStatus: PassphraseCadenceStatus;
  refreshAccountState: () => Promise<void>;
  unlockWithPassphrase: (passphrase: string) => Promise<void>;
  unlockWithRecoveryKey: (recoveryKey: string) => Promise<void>;
  unlockWithPasskey: (passkeyId?: string) => Promise<void>;
  unlockWithWindowsHello: () => Promise<void>;
  forgetTrustedDevice: () => Promise<void>;
  enrollPasskey: (passphrase: string, deviceName: string) => Promise<EnrollPasskeyResult>;
  completePasskeyEnrollment: (
    pending: PendingPasskeyEnrollment,
    passphrase: string,
  ) => Promise<void>;
  removePasskey: (passkeyId: string) => Promise<void>;
  unlockWithRawDek: (rawDek: Uint8Array, userProfile: UserSecurityProfileRow, hh: HouseholdRow) => Promise<void>;
  rotatePassphrase: (currentPassphrase: string, newPassphrase: string) => Promise<void>;
  lockVault: () => void;
  signOut: () => Promise<void>;
}

const VaultContext = createContext<VaultContextValue | null>(null);

export const STORAGE_KEY_LAST_PASSKEY = 'hl_last_passkey_cred_id';

export function VaultProvider({
  children,
  supabaseConfigured,
}: {
  children: React.ReactNode;
  supabaseConfigured: boolean;
}) {
  const [status, setStatus] = useState<VaultStatus>(
    supabaseConfigured ? 'loading' : 'unconfigured',
  );
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserSecurityProfileRow | null>(null);
  const [household, setHousehold] = useState<HouseholdRow | null>(null);
  const [passkeys, setPasskeys] = useState<UserVaultPasskeyRow[]>([]);
  const [dek, setDek] = useState<CryptoKey | null>(null);
  const [hmacKey, setHmacKey] = useState<CryptoKey | null>(null);
  const [isDesktopApp, setIsDesktopApp] = useState(false);
  const [lockPolicy, setLockPolicy] = useState<VaultLockPolicy>(() =>
    getDefaultLockPolicy(false),
  );
  const [desktopTrustedReady, setDesktopTrustedReady] = useState(false);
  const [windowsHelloAvailable, setWindowsHelloAvailable] = useState(false);
  const [lastPassphraseUnlockAt, setLastPassphraseUnlockAt] = useState<number | null>(null);
  const [cadenceClockMs, setCadenceClockMs] = useState(0);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manuallyLockedRef = useRef(false);
  const lockPolicyRef = useRef(lockPolicy);
  useEffect(() => {
    lockPolicyRef.current = lockPolicy;
  }, [lockPolicy]);

  const lockVault = useCallback(() => {
    manuallyLockedRef.current = true;
    setDek(null);
    setHmacKey(null);
    setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const vaultApi = getDesktopVaultApi();
    const isDesk = Boolean(vaultApi);

    const id = setTimeout(() => {
      setIsDesktopApp(isDesk);
      const loadedPolicy = loadLockPolicy(isDesk);
      setLockPolicy(loadedPolicy);
      setLastPassphraseUnlockAt(loadLastPassphraseUnlockAt());
      setCadenceClockMs(Date.now());
    }, 0);

    const clockInterval = setInterval(() => {
      setCadenceClockMs(Date.now());
    }, 60_000);

    let unsubscribeOs: (() => void) | undefined;
    if (vaultApi) {
      unsubscribeOs = vaultApi.onOsLocked(() => {
        if (lockPolicyRef.current.lockOnOsSleepOrLock) {
          setDek(null);
          setHmacKey(null);
          setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
        }
      });
    }

    return () => {
      clearTimeout(id);
      clearInterval(clockInterval);
      unsubscribeOs?.();
    };
  }, []);

  const updateLockPolicy = useCallback((patch: Partial<VaultLockPolicy>) => {
    setLockPolicy((prev) => {
      const saved = saveLockPolicy({ ...prev, ...patch });
      if (patch.trustedDeviceEnabled === false) {
        const vaultApi = getDesktopVaultApi();
        if (vaultApi) {
          void vaultApi.clearTrustedSession();
        }
        setDesktopTrustedReady(false);
      }
      return saved;
    });
  }, []);

  const setAutoLockMinutes = useCallback(
    (minutes: number) => {
      updateLockPolicy({ autoLockMinutes: minutes });
    },
    [updateLockPolicy],
  );

  const passphraseCadenceStatus = useMemo(
    () =>
      evaluatePassphraseCadence(
        lastPassphraseUnlockAt,
        lockPolicy.passphraseCadenceDays,
        cadenceClockMs || undefined,
      ),
    [cadenceClockMs, lastPassphraseUnlockAt, lockPolicy.passphraseCadenceDays],
  );

  const resetInactivityTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (status === 'unlocked' && lockPolicy.autoLockMinutes > 0) {
      timerRef.current = setTimeout(() => {
        setDek(null);
        setHmacKey(null);
        setStatus((prev) => (prev === 'unlocked' ? 'locked' : prev));
      }, lockPolicy.autoLockMinutes * 60 * 1000);
    }
  }, [lockPolicy.autoLockMinutes, status]);

  useEffect(() => {
    if (status !== 'unlocked' || lockPolicy.autoLockMinutes <= 0) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }

    resetInactivityTimer();
    const events: Array<keyof WindowEventMap> = [
      'pointerdown',
      'keydown',
      'scroll',
      'touchstart',
    ];
    const handler = () => resetInactivityTimer();
    for (const evt of events) {
      window.addEventListener(evt, handler, { passive: true });
    }
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      for (const evt of events) {
        window.removeEventListener(evt, handler);
      }
    };
  }, [lockPolicy.autoLockMinutes, resetInactivityTimer, status]);

  const unlockWithRawDek = useCallback(
    async (
      rawDek: Uint8Array,
      userProfile: UserSecurityProfileRow,
      hh: HouseholdRow,
    ) => {
      const [importedDek, derivedHmac] = await Promise.all([
        importAesGcmKey(rawDek, false),
        deriveHmacKey(rawDek),
      ]);
      rawDek.fill(0);
      manuallyLockedRef.current = false;
      setProfile(userProfile);
      setHousehold(hh);
      setDek(importedDek);
      setHmacKey(derivedHmac);
      setStatus('unlocked');
    },
    [],
  );

  const persistTrustedIfEnabled = useCallback(
    async (rawDek: Uint8Array, userId: string, householdId: string, unlockAtMs: number) => {
      const vaultApi = getDesktopVaultApi();
      if (!vaultApi || !lockPolicyRef.current.trustedDeviceEnabled) return;
      try {
        const res = await vaultApi.saveTrustedSession({
          userId,
          householdId,
          dekBase64: bytesToBase64(rawDek),
          lastPassphraseUnlockAt: unlockAtMs,
        });
        if (res.ok) {
          setDesktopTrustedReady(true);
        }
      } catch {
        // Non-fatal: vault still unlocks in memory
      }
    },
    [],
  );

  const refreshAccountState = useCallback(async () => {
    if (!supabaseConfigured) {
      setStatus('unconfigured');
      return;
    }

    const supabase = getSupabaseBrowserClient();
    const {
      data: { user: authUser },
    } = await supabase.auth.getUser();

    if (!authUser) {
      setUser(null);
      setProfile(null);
      setHousehold(null);
      setPasskeys([]);
      setDek(null);
      setHmacKey(null);
      setDesktopTrustedReady(false);
      setStatus('unauthenticated');
      return;
    }

    setUser(authUser);

    const { data: secProfile, error: secErr } = await supabase
      .from('user_security_profile')
      .select('*')
      .eq('user_id', authUser.id)
      .maybeSingle();

    if (secErr) {
      throw new Error(secErr.message);
    }

    if (!secProfile) {
      setProfile(null);
      setHousehold(null);
      setPasskeys([]);
      setStatus('needs_onboarding');
      return;
    }

    const typedProfile = secProfile as UserSecurityProfileRow;
    setProfile(typedProfile);

    const [hhRes, passkeysRes] = await Promise.all([
      supabase
        .from('households')
        .select('*')
        .eq('id', typedProfile.default_household_id)
        .single(),
      supabase
        .from('user_vault_passkeys')
        .select('*')
        .eq('user_id', authUser.id)
        .order('last_used_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false }),
    ]);

    if (hhRes.error || !hhRes.data) {
      throw new Error(hhRes.error?.message ?? 'Household record not accessible');
    }

    const hhData = hhRes.data as HouseholdRow;
    setHousehold(hhData);
    setPasskeys((passkeysRes.data ?? []) as UserVaultPasskeyRow[]);

    if (dek) {
      setStatus('unlocked');
      return;
    }

    const vaultApi = getDesktopVaultApi();
    const currentPolicy = loadLockPolicy(Boolean(vaultApi));
    let trustedForAccount = false;
    let effectiveLastPassAt = loadLastPassphraseUnlockAt();

    if (vaultApi) {
      try {
        const [meta, hello] = await Promise.all([
          vaultApi.getTrustedMeta(),
          vaultApi.getWindowsHelloStatus(),
        ]);
        setWindowsHelloAvailable(Boolean(hello.available));
        trustedForAccount = Boolean(
          meta.hasSession &&
            meta.userId === typedProfile.user_id &&
            meta.householdId === hhData.id &&
            currentPolicy.trustedDeviceEnabled,
        );
        setDesktopTrustedReady(trustedForAccount);

        if (
          trustedForAccount &&
          meta.lastPassphraseUnlockAt &&
          (!effectiveLastPassAt || meta.lastPassphraseUnlockAt > effectiveLastPassAt)
        ) {
          effectiveLastPassAt = meta.lastPassphraseUnlockAt;
          recordPassphraseUnlock(meta.lastPassphraseUnlockAt);
        }
      } catch {
        setDesktopTrustedReady(false);
      }
    } else {
      setDesktopTrustedReady(false);
    }

    if (effectiveLastPassAt !== null) {
      setLastPassphraseUnlockAt(effectiveLastPassAt);
    }
    const nowMs = Date.now();
    setCadenceClockMs(nowMs);

    const cadence = evaluatePassphraseCadence(
      effectiveLastPassAt,
      currentPolicy.passphraseCadenceDays,
      nowMs,
    );

    if (
      vaultApi &&
      trustedForAccount &&
      !cadence.passphraseRequired &&
      !manuallyLockedRef.current &&
      !currentPolicy.requireWindowsHelloOnUnlock
    ) {
      try {
        const unlocked = await vaultApi.unlockTrustedSession({
          userId: typedProfile.user_id,
          householdId: hhData.id,
          requireHello: false,
        });
        if (unlocked.ok && unlocked.dekBase64) {
          const rawDek = base64ToBytes(unlocked.dekBase64);
          await unlockWithRawDek(rawDek, typedProfile, hhData);
          return;
        }
      } catch {
        // Fall back to locked prompt
      }
    }

    setStatus('locked');
  }, [dek, supabaseConfigured, unlockWithRawDek]);

  useEffect(() => {
    if (!supabaseConfigured) return;

    queueMicrotask(() => {
      void refreshAccountState();
    });
    const supabase = getSupabaseBrowserClient();
    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session?.user) {
        setUser(null);
        setProfile(null);
        setHousehold(null);
        setPasskeys([]);
        setDek(null);
        setHmacKey(null);
        setDesktopTrustedReady(false);
        setStatus('unauthenticated');
      } else {
        void refreshAccountState();
      }
    });

    return () => {
      listener.subscription.unsubscribe();
    };
  }, [refreshAccountState, supabaseConfigured]);

  const unlockWithPassphrase = useCallback(
    async (passphrase: string) => {
      if (!profile || !household) {
        throw new Error('Security profile is not loaded');
      }
      const kek = await derivePassphraseKek(passphrase, profile.kdf_salt, {
        algorithm: profile.kdf_algorithm,
        memoryKiB: profile.kdf_memory_kib,
        iterations: profile.kdf_iterations,
        parallelism: profile.kdf_parallelism,
      });
      const rawDek = await unwrapDekRaw(
        kek,
        profile.wrapped_dek_passphrase,
        aadForDekWrap('passphrase', profile.user_id),
      );
      const now = recordPassphraseUnlock();
      setLastPassphraseUnlockAt(now);
      setCadenceClockMs(now);
      await persistTrustedIfEnabled(rawDek, profile.user_id, household.id, now);
      await unlockWithRawDek(rawDek, profile, household);
    },
    [household, persistTrustedIfEnabled, profile, unlockWithRawDek],
  );

  const unlockWithRecoveryKey = useCallback(
    async (recoveryKey: string) => {
      if (!profile || !household) {
        throw new Error('Security profile is not loaded');
      }
      if (!profile.wrapped_dek_recovery) {
        throw new Error('No recovery-wrapped DEK found for this profile');
      }
      const kek = await deriveRecoveryKek(recoveryKey);
      const rawDek = await unwrapDekRaw(
        kek,
        profile.wrapped_dek_recovery,
        aadForDekWrap('recovery', profile.user_id),
      );
      const now = recordPassphraseUnlock();
      setLastPassphraseUnlockAt(now);
      setCadenceClockMs(now);
      await persistTrustedIfEnabled(rawDek, profile.user_id, household.id, now);
      await unlockWithRawDek(rawDek, profile, household);
    },
    [household, persistTrustedIfEnabled, profile, unlockWithRawDek],
  );

  const unlockWithWindowsHello = useCallback(async () => {
    if (!profile || !household) {
      throw new Error('Security profile is not loaded');
    }
    const vaultApi = getDesktopVaultApi();
    if (!vaultApi) {
      throw new Error('Windows Hello trusted session unlock is only available in the desktop app.');
    }

    const cadence = evaluatePassphraseCadence(
      loadLastPassphraseUnlockAt() ?? lastPassphraseUnlockAt,
      lockPolicyRef.current.passphraseCadenceDays,
      Date.now(),
    );
    if (cadence.passphraseRequired) {
      throw new Error(
        lockPolicyRef.current.passphraseCadenceDays > 0
          ? `Periodic ${lockPolicyRef.current.passphraseCadenceDays}-day master passphrase check is due — please enter your Master Passphrase once to refresh Windows Hello.`
          : 'Master passphrase is required on every unlock per your security policy.',
      );
    }

    const res = await vaultApi.unlockTrustedSession({
      userId: profile.user_id,
      householdId: household.id,
      requireHello: windowsHelloAvailable,
      promptMessage: `Unlock ${household.name || 'HealthLedger Vault'}`,
    });

    if (!res.ok || !res.dekBase64) {
      throw new Error(res.error || 'Could not unlock trusted device session');
    }

    const rawDek = base64ToBytes(res.dekBase64);
    await unlockWithRawDek(rawDek, profile, household);
  }, [household, lastPassphraseUnlockAt, profile, unlockWithRawDek, windowsHelloAvailable]);

  const forgetTrustedDevice = useCallback(async () => {
    const vaultApi = getDesktopVaultApi();
    if (vaultApi) {
      await vaultApi.clearTrustedSession();
    }
    clearLastPassphraseUnlockAt();
    setLastPassphraseUnlockAt(null);
    setDesktopTrustedReady(false);
  }, []);

  const unlockWithPasskey = useCallback(
    async (passkeyId?: string) => {
      if (!profile || !household) {
        throw new Error('Security profile is not loaded');
      }
      if (passkeys.length === 0) {
        throw new Error('No passkeys are enrolled for this account');
      }

      const cadence = evaluatePassphraseCadence(
        loadLastPassphraseUnlockAt() ?? lastPassphraseUnlockAt,
        lockPolicyRef.current.passphraseCadenceDays,
        Date.now(),
      );
      if (lockPolicyRef.current.passphraseCadenceDays > 0 && cadence.passphraseRequired) {
        throw new Error(
          `Periodic ${lockPolicyRef.current.passphraseCadenceDays}-day master passphrase check is due — please enter your Master Passphrase once to refresh Passkey unlock.`,
        );
      }

      const savedCredId =
        typeof window !== 'undefined'
          ? window.localStorage.getItem(STORAGE_KEY_LAST_PASSKEY)
          : null;
      const target =
        (passkeyId ? passkeys.find((p) => p.id === passkeyId) : undefined) ??
        (savedCredId ? passkeys.find((p) => p.credential_id === savedCredId) : undefined) ??
        passkeys[0];

      if (!target) {
        throw new Error('Selected passkey not found');
      }

      const prfSaltBytes = base64ToBytes(target.prf_salt);
      const prfOutput = await getPrfAssertion({
        credentialId: target.credential_id,
        rpId: window.location.hostname,
        prfSaltBytes,
      });

      const prfKek = await derivePrfKek(prfOutput, prfSaltBytes);
      const rawDek = await unwrapDekRaw(
        prfKek,
        target.wrapped_dek_prf,
        aadForPrfDekWrap(profile.user_id, target.credential_id),
      );

      if (typeof window !== 'undefined') {
        window.localStorage.setItem(STORAGE_KEY_LAST_PASSKEY, target.credential_id);
      }

      const supabase = getSupabaseBrowserClient();
      void supabase
        .from('user_vault_passkeys')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', target.id)
        .eq('user_id', profile.user_id);

      await unlockWithRawDek(rawDek, profile, household);
    },
    [household, lastPassphraseUnlockAt, passkeys, profile, unlockWithRawDek],
  );

  const finalizePrfEnrollmentWithPassphrase = useCallback(
    async (args: {
      passphrase: string;
      deviceName: string;
      credentialId: string;
      prfSaltB64: string;
      prfSaltBytes: Uint8Array;
      prfOutput: Uint8Array;
    }) => {
      if (!profile || !user) {
        throw new Error('Security profile is not loaded');
      }
      const kek = await derivePassphraseKek(args.passphrase, profile.kdf_salt, {
        algorithm: profile.kdf_algorithm,
        memoryKiB: profile.kdf_memory_kib,
        iterations: profile.kdf_iterations,
        parallelism: profile.kdf_parallelism,
      });
      const rawDek = await unwrapDekRaw(
        kek,
        profile.wrapped_dek_passphrase,
        aadForDekWrap('passphrase', profile.user_id),
      );

      try {
        const prfKek = await derivePrfKek(args.prfOutput, args.prfSaltBytes);
        const wrappedDekPrf = await wrapDek(
          prfKek,
          rawDek,
          aadForPrfDekWrap(user.id, args.credentialId),
        );

        const nowIso = new Date().toISOString();
        const supabase = getSupabaseBrowserClient();
        const { error } = await supabase.from('user_vault_passkeys').insert({
          id: crypto.randomUUID(),
          user_id: user.id,
          credential_id: args.credentialId,
          device_name: args.deviceName.trim() || 'My Device',
          prf_salt: args.prfSaltB64,
          wrapped_dek_prf: wrappedDekPrf,
          last_used_at: nowIso,
        });

        if (error) {
          throw new Error(error.message);
        }

        // Enrollment just verified the Master Passphrase, so record the cadence timestamp
        // so Face ID / Passkey unlock is immediately available on the next lock (critical for iOS PWA).
        const nowMs = Date.now();
        recordPassphraseUnlock(nowMs);
        setLastPassphraseUnlockAt(nowMs);

        if (typeof window !== 'undefined') {
          window.localStorage.setItem(STORAGE_KEY_LAST_PASSKEY, args.credentialId);
        }
        await refreshAccountState();
      } finally {
        rawDek.fill(0);
      }
    },
    [profile, refreshAccountState, user],
  );

  const enrollPasskey = useCallback(
    async (passphrase: string, deviceName: string): Promise<EnrollPasskeyResult> => {
      if (!profile || !user) {
        throw new Error('Security profile is not loaded');
      }
      if (!passphrase.trim()) {
        throw new Error('Enter your Master Passphrase first.');
      }

      // Call WebAuthn create() immediately (0ms after user tap) BEFORE running Argon2id,
      // so iOS Safari / Home Screen PWA never expires the user gesture token.
      const prfSaltB64 = generateSaltBase64(32);
      const prfSaltBytes = base64ToBytes(prfSaltB64);

      const firstStep = await beginPrfPasskeyCreation({
        userId: user.id,
        userEmail: user.email ?? user.id,
        rpId: window.location.hostname,
        prfSaltBytes,
      });

      if (firstStep.status === 'needs_assertion') {
        return {
          status: 'needs_confirmation',
          pending: {
            credentialId: firstStep.credentialId,
            prfSaltB64,
            deviceName,
          },
        };
      }

      await finalizePrfEnrollmentWithPassphrase({
        passphrase,
        deviceName,
        credentialId: firstStep.credentialId,
        prfSaltB64,
        prfSaltBytes,
        prfOutput: firstStep.prfOutput,
      });
      return { status: 'enrolled' };
    },
    [finalizePrfEnrollmentWithPassphrase, profile, user],
  );

  const completePasskeyEnrollment = useCallback(
    async (pending: PendingPasskeyEnrollment, passphrase: string): Promise<void> => {
      if (!profile || !user) {
        throw new Error('Security profile is not loaded');
      }
      const prfSaltBytes = base64ToBytes(pending.prfSaltB64);
      // Call WebAuthn get() immediately (0ms after Step 2 tap) for a fresh iOS gesture.
      const prfOutput = await getPrfAssertion({
        credentialId: pending.credentialId,
        rpId: window.location.hostname,
        prfSaltBytes,
      });

      await finalizePrfEnrollmentWithPassphrase({
        passphrase,
        deviceName: pending.deviceName,
        credentialId: pending.credentialId,
        prfSaltB64: pending.prfSaltB64,
        prfSaltBytes,
        prfOutput,
      });
    },
    [finalizePrfEnrollmentWithPassphrase, profile, user],
  );

  const removePasskey = useCallback(
    async (passkeyId: string) => {
      if (!user) return;
      const target = passkeys.find((p) => p.id === passkeyId);
      const supabase = getSupabaseBrowserClient();
      const { error } = await supabase
        .from('user_vault_passkeys')
        .delete()
        .eq('id', passkeyId)
        .eq('user_id', user.id);

      if (error) {
        throw new Error(error.message);
      }

      if (
        target &&
        typeof window !== 'undefined' &&
        window.localStorage.getItem(STORAGE_KEY_LAST_PASSKEY) === target.credential_id
      ) {
        window.localStorage.removeItem(STORAGE_KEY_LAST_PASSKEY);
      }

      await refreshAccountState();
    },
    [passkeys, refreshAccountState, user],
  );

  const rotatePassphrase = useCallback(
    async (currentPassphrase: string, newPassphrase: string) => {
      if (!profile) {
        throw new Error('Security profile is not loaded');
      }
      const currentKek = await derivePassphraseKek(currentPassphrase, profile.kdf_salt, {
        algorithm: profile.kdf_algorithm,
        memoryKiB: profile.kdf_memory_kib,
        iterations: profile.kdf_iterations,
        parallelism: profile.kdf_parallelism,
      });
      const rawDek = await unwrapDekRaw(
        currentKek,
        profile.wrapped_dek_passphrase,
        aadForDekWrap('passphrase', profile.user_id),
      );

      try {
        const newSalt = generateSaltBase64(16);
        const newKek = await derivePassphraseKek(
          newPassphrase,
          newSalt,
          DEFAULT_KDF_PARAMS,
        );
        const newWrapped = await wrapDek(
          newKek,
          rawDek,
          aadForDekWrap('passphrase', profile.user_id),
        );

        const supabase = getSupabaseBrowserClient();
        const { error } = await supabase
          .from('user_security_profile')
          .update({
            kdf_algorithm: DEFAULT_KDF_PARAMS.algorithm,
            kdf_salt: newSalt,
            kdf_memory_kib: DEFAULT_KDF_PARAMS.memoryKiB,
            kdf_iterations: DEFAULT_KDF_PARAMS.iterations,
            kdf_parallelism: DEFAULT_KDF_PARAMS.parallelism,
            wrapped_dek_passphrase: newWrapped,
            updated_at: new Date().toISOString(),
          })
          .eq('user_id', profile.user_id);

        if (error) throw new Error(error.message);
        await refreshAccountState();
      } finally {
        rawDek.fill(0);
      }
    },
    [profile, refreshAccountState],
  );

  const signOut = useCallback(async () => {
    if (!supabaseConfigured) return;
    const supabase = getSupabaseBrowserClient();
    await supabase.auth.signOut();
    const vaultApi = getDesktopVaultApi();
    if (vaultApi) {
      await vaultApi.clearTrustedSession();
    }
    clearLastPassphraseUnlockAt();
    setLastPassphraseUnlockAt(null);
    setDesktopTrustedReady(false);
    setDek(null);
    setHmacKey(null);
    setUser(null);
    setProfile(null);
    setHousehold(null);
    setPasskeys([]);
    setStatus('unauthenticated');
  }, [supabaseConfigured]);

  const value = useMemo<VaultContextValue>(
    () => ({
      status,
      user,
      profile,
      household,
      passkeys,
      dek,
      hmacKey,
      autoLockMinutes: lockPolicy.autoLockMinutes,
      setAutoLockMinutes,
      lockPolicy,
      updateLockPolicy,
      isDesktopApp,
      desktopTrustedReady,
      windowsHelloAvailable,
      passphraseCadenceStatus,
      refreshAccountState,
      unlockWithPassphrase,
      unlockWithRecoveryKey,
      unlockWithPasskey,
      unlockWithWindowsHello,
      forgetTrustedDevice,
      enrollPasskey,
      completePasskeyEnrollment,
      removePasskey,
      unlockWithRawDek,
      rotatePassphrase,
      lockVault,
      signOut,
    }),
    [
      dek,
      desktopTrustedReady,
      completePasskeyEnrollment,
      enrollPasskey,
      forgetTrustedDevice,
      hmacKey,
      household,
      isDesktopApp,
      lockPolicy,
      lockVault,
      passkeys,
      passphraseCadenceStatus,
      profile,
      refreshAccountState,
      removePasskey,
      rotatePassphrase,
      setAutoLockMinutes,
      signOut,
      status,
      unlockWithPasskey,
      unlockWithPassphrase,
      unlockWithRawDek,
      unlockWithRecoveryKey,
      unlockWithWindowsHello,
      updateLockPolicy,
      user,
      windowsHelloAvailable,
    ],
  );

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>;
}

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext);
  if (!ctx) {
    throw new Error('useVault must be used within a VaultProvider');
  }
  return ctx;
}
