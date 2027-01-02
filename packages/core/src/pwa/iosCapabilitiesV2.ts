/**
 * iOS Home-Screen gate, iOS 17/18 WebAuthn PRF capability probe, and
 * companion snapshot Data-Age badge computation (`M5b` / `SPEC-v2.md` §3.3).
 */

export interface ParsedIosVersion {
  isIos: boolean;
  major: number | null;
  minor: number | null;
}

export interface HomeScreenGateResult {
  allowed: boolean;
  isStandalone: boolean;
  isLocalDevHost: boolean;
  reason:
    | 'standalone'
    | 'local_dev'
    | 'preview_bypass'
    | 'ios_install_required'
    | 'browser_install_recommended';
}

export interface CompanionCapabilityReportV2 {
  ios: ParsedIosVersion;
  canUseLockedOutbox: boolean;
  canUsePassphraseUnlock: boolean;
  canEnrollWebAuthnPrf: boolean;
  biometricReason: string;
}

export interface DataAgeBadgeV2 {
  label: string;
  ageMinutes: number | null;
  isStale: boolean;
}

export function parseIosVersionFromUserAgent(userAgent: string): ParsedIosVersion {
  const ua = userAgent || '';
  const match = ua.match(/(?:iPhone|iPad|iPod).*?OS\s+(\d+)[_.](\d+)/i);
  if (match) {
    return {
      isIos: true,
      major: Number.parseInt(match[1], 10),
      minor: Number.parseInt(match[2], 10),
    };
  }
  const versionMatch = ua.match(/Version\/(\d+)\.(\d+).*?(?:Mobile|Safari)/i);
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua)) {
    return {
      isIos: true,
      major: versionMatch ? Number.parseInt(versionMatch[1], 10) : null,
      minor: versionMatch ? Number.parseInt(versionMatch[2], 10) : null,
    };
  }
  return { isIos: false, major: null, minor: null };
}

export function evaluateHomeScreenGate(params: {
  userAgent: string;
  isStandaloneDisplayMode: boolean;
  navigatorStandalone?: boolean;
  hostname: string;
  allowPreviewBypass?: boolean;
}): HomeScreenGateResult {
  const isStandalone = Boolean(params.isStandaloneDisplayMode || params.navigatorStandalone);
  if (isStandalone) {
    return { allowed: true, isStandalone: true, isLocalDevHost: false, reason: 'standalone' };
  }
  const host = (params.hostname || '').trim().toLowerCase();
  const isLocalDevHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (isLocalDevHost) {
    return { allowed: true, isStandalone: false, isLocalDevHost: true, reason: 'local_dev' };
  }
  if (params.allowPreviewBypass) {
    return { allowed: true, isStandalone: false, isLocalDevHost: false, reason: 'preview_bypass' };
  }
  const ios = parseIosVersionFromUserAgent(params.userAgent);
  return {
    allowed: false,
    isStandalone: false,
    isLocalDevHost: false,
    reason: ios.isIos ? 'ios_install_required' : 'browser_install_recommended',
  };
}

export function probeCompanionCapabilitiesV2(params: {
  userAgent: string;
  hasWebCryptoX25519: boolean;
  hasPublicKeyCredential: boolean;
  platformAuthenticatorAvailable: boolean;
}): CompanionCapabilityReportV2 {
  const ios = parseIosVersionFromUserAgent(params.userAgent);

  if (ios.isIos && ios.major !== null && ios.major < 17) {
    return {
      ios,
      canUseLockedOutbox: false,
      canUsePassphraseUnlock: false,
      canEnrollWebAuthnPrf: false,
      biometricReason: 'iOS 17.0 or newer is required for X25519 capture and encrypted ledger access.',
    };
  }

  if (ios.isIos && ios.major === 17) {
    return {
      ios,
      canUseLockedOutbox: params.hasWebCryptoX25519,
      canUsePassphraseUnlock: true,
      canEnrollWebAuthnPrf: false,
      biometricReason:
        'iOS 17 supports locked camera capture and Master Passphrase unlock. Face ID PRF unlock requires iOS 18+.',
    };
  }

  if (!params.hasPublicKeyCredential || !params.platformAuthenticatorAvailable) {
    return {
      ios,
      canUseLockedOutbox: params.hasWebCryptoX25519,
      canUsePassphraseUnlock: true,
      canEnrollWebAuthnPrf: false,
      biometricReason:
        'No platform biometric authenticator with WebAuthn PRF detected. Use your Master Passphrase.',
    };
  }

  return {
    ios,
    canUseLockedOutbox: params.hasWebCryptoX25519,
    canUsePassphraseUnlock: true,
    canEnrollWebAuthnPrf: true,
    biometricReason: ios.isIos
      ? 'Face ID (WebAuthn PRF) is supported on this iOS 18+ device.'
      : 'Platform biometric unlock (WebAuthn PRF) is available on this device.',
  };
}

export function computeSnapshotDataAgeBadgeV2(
  lastSyncedAtIso: string | null,
  latestSeq: number,
  isOffline: boolean,
  nowMs = Date.now(),
): DataAgeBadgeV2 {
  if (!lastSyncedAtIso) {
    return { label: 'Not synced yet', ageMinutes: null, isStale: true };
  }
  const parsedMs = Date.parse(lastSyncedAtIso);
  if (!Number.isFinite(parsedMs)) {
    return { label: `Seq ${latestSeq}`, ageMinutes: null, isStale: isOffline };
  }
  const diffMin = Math.max(0, Math.floor((nowMs - parsedMs) / 60_000));
  const ageText =
    diffMin < 1
      ? 'just now'
      : diffMin < 60
        ? `${diffMin}m ago`
        : diffMin < 1440
          ? `${Math.floor(diffMin / 60)}h ago`
          : `${Math.floor(diffMin / 1440)}d ago`;
  const isStale = isOffline || diffMin >= 24 * 60;
  const prefix = isOffline ? 'Offline cache' : 'Synced';
  return {
    label: `${prefix} ${ageText} · Seq ${latestSeq}`,
    ageMinutes: diffMin,
    isStale,
  };
}
