import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
]);

function isPrivateIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = match.slice(1).map((o) => Number(o));
  if (octets.some((o) => o < 0 || o > 255)) return true;

  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!bare.includes(':')) return false;
  if (bare === '::' || bare === '::1') return true;
  if (bare.startsWith('fc') || bare.startsWith('fd')) return true; // ULA fc00::/7
  if (bare.startsWith('fe8') || bare.startsWith('fe9') || bare.startsWith('fea') || bare.startsWith('feb')) {
    return true; // link-local fe80::/10
  }
  if (bare.includes('::ffff:')) {
    const v4Part = bare.split('::ffff:').pop() ?? '';
    if (isPrivateIpv4(v4Part)) return true;
  }
  return false;
}

export function validateSafeFhirUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid FHIR URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('FHIR endpoints must use https://');
  }

  if (parsed.username || parsed.password) {
    throw new Error('FHIR URLs must not contain embedded credentials');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    isPrivateIpv4(host) ||
    isBlockedIpv6(host)
  ) {
    throw new Error('FHIR URL host is blocked by SSRF policy');
  }

  return parsed;
}

/**
 * Resolves DNS for a validated FHIR URL and rejects any domain that resolves
 * to a loopback, RFC1918, CGNAT, link-local, or ULA IP address (mitigates DNS rebinding).
 */
export async function assertSafeFhirDns(parsed: URL): Promise<void> {
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateIpv4(host) || isBlockedIpv6(host)) {
      throw new Error('FHIR URL IP address is blocked by SSRF policy');
    }
    return;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host, { all: true });
  } catch {
    throw new Error('Could not resolve FHIR endpoint hostname');
  }

  if (!records || records.length === 0) {
    throw new Error('FHIR endpoint hostname resolved to no addresses');
  }

  for (const rec of records) {
    if (isPrivateIpv4(rec.address) || isBlockedIpv6(rec.address)) {
      throw new Error('FHIR endpoint resolved to a private or reserved IP address');
    }
  }
}
