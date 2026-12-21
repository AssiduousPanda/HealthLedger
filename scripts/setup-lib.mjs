import { randomBytes } from 'node:crypto';

export const REQUIRED_ENV_KEYS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'CRON_SECRET',
];

export const OPTIONAL_ENV_KEYS = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
];

const PLACEHOLDER_FRAGMENTS = [
  'your-project-ref',
  'your-key-here',
  'your-service-role-key-here',
  'replace-with-',
];

/**
 * Checks whether an env value is blank or still holds a template placeholder.
 * @param {string | undefined | null} value
 * @returns {boolean}
 */
export function isPlaceholderOrEmpty(value) {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_FRAGMENTS.some((fragment) => lower.includes(fragment));
}

/**
 * Parses dotenv-formatted text into a Map of KEY -> VALUE.
 * Ignores blank lines and # comments, and strips matching surrounding quotes.
 * @param {string} content
 * @returns {Map<string, string>}
 */
export function parseEnvFile(content) {
  const result = new Map();
  if (!content) return result;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = trimmed.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result.set(key, val);
  }

  return result;
}

/**
 * Formats an env value safely for .env files without leaking or breaking on whitespace.
 * @param {string} value
 * @returns {string}
 */
function formatEnvValue(value) {
  const clean = String(value).replace(/\r?\n/g, '').trim();
  if (/[\s#]/.test(clean)) {
    return `"${clean.replace(/"/g, '\\"')}"`;
  }
  return clean;
}

/**
 * Idempotently updates or appends keys in an env file string, preserving comments and unrelated keys.
 * @param {string} existingContent
 * @param {Record<string, string | undefined>} updates
 * @returns {string}
 */
export function upsertEnvContent(existingContent, updates) {
  const normalizedUpdates = new Map();
  for (const [key, val] of Object.entries(updates)) {
    if (val !== undefined) {
      normalizedUpdates.set(key, String(val));
    }
  }

  const lineEnding = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  const handledKeys = new Set();

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) return line;
    const key = trimmed.slice(0, eqIndex).trim();
    if (!normalizedUpdates.has(key)) return line;
    handledKeys.add(key);
    return `${key}=${formatEnvValue(normalizedUpdates.get(key))}`;
  });

  for (const [key, val] of normalizedUpdates.entries()) {
    if (!handledKeys.has(key)) {
      updatedLines.push(`${key}=${formatEnvValue(val)}`);
    }
  }

  const joined = updatedLines.join(lineEnding);
  return joined.endsWith(lineEnding) ? joined : `${joined}${lineEnding}`;
}

/**
 * Generates a 256-bit URL-safe random secret (43 chars, exceeds the 16-char CRON_SECRET minimum).
 * @returns {string}
 */
export function generateCronSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * Validates required and optional env keys by key name only. Never includes secret values in output.
 * @param {Map<string, string>} envMap
 * @returns {{
 *   ok: boolean;
 *   present: string[];
 *   missing: string[];
 *   optionalPresent: string[];
 *   optionalMissing: string[];
 *   warnings: string[];
 * }}
 */
export function validateEnvMap(envMap) {
  const present = [];
  const missing = [];
  const optionalPresent = [];
  const optionalMissing = [];
  const warnings = [];

  const url = envMap.get('NEXT_PUBLIC_SUPABASE_URL')?.trim() ?? '';
  if (isPlaceholderOrEmpty(url)) {
    missing.push('NEXT_PUBLIC_SUPABASE_URL');
  } else if (!/^https?:\/\/.+/i.test(url)) {
    missing.push('NEXT_PUBLIC_SUPABASE_URL');
    warnings.push('NEXT_PUBLIC_SUPABASE_URL must start with https:// or http://.');
  } else {
    present.push('NEXT_PUBLIC_SUPABASE_URL');
  }

  const publishable = envMap.get('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY')?.trim() ?? '';
  const anon = envMap.get('NEXT_PUBLIC_SUPABASE_ANON_KEY')?.trim() ?? '';
  if (!isPlaceholderOrEmpty(publishable)) {
    present.push('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
  } else if (!isPlaceholderOrEmpty(anon)) {
    present.push('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
    warnings.push('Using legacy NEXT_PUBLIC_SUPABASE_ANON_KEY fallback; publishable key recommended.');
  } else {
    missing.push('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
  }

  const cron = envMap.get('CRON_SECRET')?.trim() ?? '';
  if (isPlaceholderOrEmpty(cron)) {
    missing.push('CRON_SECRET');
  } else if (cron.length < 16) {
    missing.push('CRON_SECRET');
    warnings.push('CRON_SECRET must be at least 16 characters long.');
  } else {
    present.push('CRON_SECRET');
  }

  const serviceRole = envMap.get('SUPABASE_SERVICE_ROLE_KEY')?.trim() ?? '';
  if (!isPlaceholderOrEmpty(serviceRole)) {
    optionalPresent.push('SUPABASE_SERVICE_ROLE_KEY');
  } else {
    optionalMissing.push('SUPABASE_SERVICE_ROLE_KEY');
    warnings.push(
      'SUPABASE_SERVICE_ROLE_KEY is unset (optional: required only for iOS Shortcut /api/inbox/upload and /api/inbox/healthkit).',
    );
  }

  if (!isPlaceholderOrEmpty(anon)) {
    optionalPresent.push('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  } else {
    optionalMissing.push('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  }

  return {
    ok: missing.length === 0,
    present,
    missing,
    optionalPresent,
    optionalMissing,
    warnings,
  };
}
