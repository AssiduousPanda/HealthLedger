/**
 * Strict zero-float string decimal parsing for v1 -> v2 exact integer cents and bps.
 */

import type { V1Numeric } from './v1Types';

const DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;

export function parseScaledDecimalStrict(
  raw: V1Numeric,
  scaleDigits: number,
  fieldName = 'decimal',
): number {
  if (!Number.isInteger(scaleDigits) || scaleDigits < 0 || scaleDigits > 8) {
    throw new RangeError(`Invalid scaleDigits for ${fieldName}: ${scaleDigits}`);
  }

  let text: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new Error(`INVALID_DECIMAL_FORMAT: ${fieldName} is not finite`);
    }
    text = raw.toString();
  } else if (typeof raw === 'string') {
    text = raw.trim();
  } else {
    throw new Error(`INVALID_DECIMAL_FORMAT: ${fieldName} must be string or number`);
  }

  if (!text) {
    throw new Error(`INVALID_DECIMAL_FORMAT: ${fieldName} is empty`);
  }
  if (text.includes('e') || text.includes('E')) {
    throw new Error(`INVALID_DECIMAL_FORMAT: scientific notation unsupported for ${fieldName}: ${text}`);
  }

  const match = DECIMAL_RE.exec(text);
  if (!match) {
    throw new Error(`INVALID_DECIMAL_FORMAT: ${fieldName}="${text}"`);
  }

  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2];
  const rawFrac = match[3] ?? '';

  if (rawFrac.length > scaleDigits) {
    const trailing = rawFrac.slice(scaleDigits);
    if (!/^0+$/.test(trailing)) {
      throw new Error(
        `NON_EXACT_DECIMAL_PRECISION: ${fieldName}="${text}" exceeds ${scaleDigits} decimal places`,
      );
    }
  }

  const fracPadded = rawFrac.slice(0, scaleDigits).padEnd(scaleDigits, '0');
  const multiplier = 10n ** BigInt(scaleDigits);
  const scaled = sign * (BigInt(whole) * multiplier + (fracPadded ? BigInt(fracPadded) : 0n));

  const asNumber = Number(scaled);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error(`DECIMAL_OUT_OF_SAFE_RANGE: ${fieldName}="${text}"`);
  }
  return asNumber === 0 ? 0 : asNumber;
}

export function parseDollarsToCentsStrict(raw: V1Numeric, fieldName = 'amount'): number {
  return parseScaledDecimalStrict(raw, 2, fieldName);
}

export function parseNullableDollarsToCentsStrict(
  raw: V1Numeric | null | undefined,
  fieldName = 'amount',
): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return parseDollarsToCentsStrict(raw, fieldName);
}

export function parseRateToBpsStrict(raw: V1Numeric, fieldName = 'coinsurance_rate'): number {
  const bps = parseScaledDecimalStrict(raw, 4, fieldName);
  if (bps < 0 || bps > 10_000) {
    throw new Error(`RATE_BPS_OUT_OF_RANGE: ${fieldName}=${String(raw)} -> ${bps} bps`);
  }
  return bps;
}
