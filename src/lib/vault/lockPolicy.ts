export interface VaultLockPolicy {
  /** 0 = stay unlocked while PC is unlocked (no idle timer); otherwise idle timeout in minutes. */
  autoLockMinutes: number;
  trustedDeviceEnabled: boolean;
  /** Days between required Master Passphrase re-verifications (0 = every unlock). */
  passphraseCadenceDays: number;
  requireWindowsHelloOnUnlock: boolean;
  lockOnOsSleepOrLock: boolean;
}

export interface PassphraseCadenceStatus {
  passphraseRequired: boolean;
  daysRemaining: number;
  nextDueAt: number | null;
}

export const AUTO_LOCK_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: 'Stay unlocked while PC is unlocked (Recommended)' },
  { value: 15, label: '15 minutes (strict / shared device)' },
  { value: 30, label: '30 minutes of inactivity' },
  { value: 60, label: '1 hour of inactivity' },
  { value: 240, label: '4 hours of inactivity' },
  { value: 480, label: '8 hours of inactivity' },
];

export const PASSPHRASE_CADENCE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 7, label: 'Every 7 days (Recommended, like 1Password)' },
  { value: 14, label: 'Every 14 days' },
  { value: 30, label: 'Every 30 days' },
  { value: 0, label: 'Every unlock (always require passphrase)' },
];

const STORAGE_KEY_LOCK_POLICY = 'hl_vault_lock_policy_v1';
const STORAGE_KEY_LEGACY_AUTOLOCK = 'hl_autolock_minutes';
const STORAGE_KEY_LAST_PASSPHRASE_AT = 'hl_last_passphrase_unlock_at';
const MS_PER_DAY = 86_400_000;

export function getDefaultLockPolicy(isDesktop: boolean): VaultLockPolicy {
  if (isDesktop) {
    return {
      autoLockMinutes: 0,
      trustedDeviceEnabled: true,
      passphraseCadenceDays: 7,
      requireWindowsHelloOnUnlock: true,
      lockOnOsSleepOrLock: true,
    };
  }
  return {
    autoLockMinutes: 60,
    trustedDeviceEnabled: false,
    passphraseCadenceDays: 7,
    requireWindowsHelloOnUnlock: false,
    lockOnOsSleepOrLock: true,
  };
}

function clampAutoLockMinutes(val: unknown, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded <= 0) return 0;
  return Math.min(1440, rounded);
}

function clampCadenceDays(val: unknown, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded <= 0) return 0;
  return Math.min(90, rounded);
}

export function loadLockPolicy(isDesktop: boolean): VaultLockPolicy {
  const defaults = getDefaultLockPolicy(isDesktop);
  if (typeof window === 'undefined') return defaults;

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_LOCK_POLICY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<VaultLockPolicy>;
      return {
        autoLockMinutes: clampAutoLockMinutes(parsed.autoLockMinutes, defaults.autoLockMinutes),
        trustedDeviceEnabled:
          typeof parsed.trustedDeviceEnabled === 'boolean'
            ? parsed.trustedDeviceEnabled
            : defaults.trustedDeviceEnabled,
        passphraseCadenceDays: clampCadenceDays(
          parsed.passphraseCadenceDays,
          defaults.passphraseCadenceDays,
        ),
        requireWindowsHelloOnUnlock:
          typeof parsed.requireWindowsHelloOnUnlock === 'boolean'
            ? parsed.requireWindowsHelloOnUnlock
            : defaults.requireWindowsHelloOnUnlock,
        lockOnOsSleepOrLock:
          typeof parsed.lockOnOsSleepOrLock === 'boolean'
            ? parsed.lockOnOsSleepOrLock
            : defaults.lockOnOsSleepOrLock,
      };
    }

    // Legacy timer preference: migrate on web; keep recommended 0 on desktop unless user explicitly edits
    const legacy = window.localStorage.getItem(STORAGE_KEY_LEGACY_AUTOLOCK);
    if (legacy && !isDesktop) {
      const parsedLegacy = Number(legacy);
      if (Number.isFinite(parsedLegacy)) {
        return {
          ...defaults,
          autoLockMinutes: clampAutoLockMinutes(parsedLegacy, defaults.autoLockMinutes),
        };
      }
    }
  } catch {
    // Ignore storage read errors and fall back to defaults
  }

  return defaults;
}

export function saveLockPolicy(policy: VaultLockPolicy): VaultLockPolicy {
  const sanitized: VaultLockPolicy = {
    autoLockMinutes: clampAutoLockMinutes(policy.autoLockMinutes, 0),
    trustedDeviceEnabled: Boolean(policy.trustedDeviceEnabled),
    passphraseCadenceDays: clampCadenceDays(policy.passphraseCadenceDays, 7),
    requireWindowsHelloOnUnlock: Boolean(policy.requireWindowsHelloOnUnlock),
    lockOnOsSleepOrLock: Boolean(policy.lockOnOsSleepOrLock),
  };

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(STORAGE_KEY_LOCK_POLICY, JSON.stringify(sanitized));
    window.localStorage.setItem(STORAGE_KEY_LEGACY_AUTOLOCK, String(sanitized.autoLockMinutes));
  }
  return sanitized;
}

export function recordPassphraseUnlock(nowMs = Date.now()): number {
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(STORAGE_KEY_LAST_PASSPHRASE_AT, String(nowMs));
  }
  return nowMs;
}

export function loadLastPassphraseUnlockAt(): number | null {
  if (typeof window === 'undefined') return null;
  const raw = window.localStorage.getItem(STORAGE_KEY_LAST_PASSPHRASE_AT);
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function clearLastPassphraseUnlockAt(): void {
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem(STORAGE_KEY_LAST_PASSPHRASE_AT);
  }
}

export function evaluatePassphraseCadence(
  lastPassphraseUnlockAt: number | null,
  cadenceDays: number,
  nowMs = Date.now(),
): PassphraseCadenceStatus {
  if (cadenceDays <= 0 || !lastPassphraseUnlockAt || !Number.isFinite(lastPassphraseUnlockAt)) {
    return {
      passphraseRequired: true,
      daysRemaining: 0,
      nextDueAt: null,
    };
  }

  const nextDueAt = lastPassphraseUnlockAt + cadenceDays * MS_PER_DAY;
  const remainingMs = nextDueAt - nowMs;
  if (remainingMs <= 0) {
    return {
      passphraseRequired: true,
      daysRemaining: 0,
      nextDueAt,
    };
  }

  const daysRemaining = Math.max(1, Math.ceil(remainingMs / MS_PER_DAY));
  return {
    passphraseRequired: false,
    daysRemaining,
    nextDueAt,
  };
}
