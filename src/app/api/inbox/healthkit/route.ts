import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { bytesToBase64, utf8ToBytes } from '@/lib/crypto/encoding';
import { hybridEncryptForInbox } from '@/lib/crypto/rsa';
import { checkRateLimit } from '@/lib/inbox/rateLimit';
import { getSupabaseConfig } from '@/lib/supabase/config';
import type { LongitudinalMetricPayload, MetricSource } from '@/types/database';

export const dynamic = 'force-dynamic';
export const MAX_HEALTHKIT_BODY_BYTES = 512 * 1024; // 512 KB

export interface HealthKitMetricInput extends LongitudinalMetricPayload {
  recorded_date: string;
  source: Extract<MetricSource, 'apple_health_vitals' | 'apple_health_workout'>;
  category: string;
}

const ALLOWED_HEALTHKIT_SOURCES = new Set([
  'apple_health_vitals',
  'apple_health_workout',
]);

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export function validateHealthKitPayload(raw: unknown): HealthKitMetricInput[] {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { metrics?: unknown }).metrics)) {
    throw new Error('Request JSON must contain a non-empty "metrics" array');
  }
  const list = (raw as { metrics: unknown[] }).metrics;
  if (list.length === 0 || list.length > 500) {
    throw new Error('"metrics" array must contain between 1 and 500 entries');
  }

  return list.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Metric at index ${idx} must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const recorded_date = String(obj.recorded_date ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(recorded_date)) {
      throw new Error(`Metric ${idx} has invalid recorded_date (expected YYYY-MM-DD)`);
    }
    const source = String(obj.source ?? 'apple_health_vitals');
    if (!ALLOWED_HEALTHKIT_SOURCES.has(source)) {
      throw new Error(`Metric ${idx} has invalid source "${source}"`);
    }
    const category = String(obj.category ?? 'vitals').trim();
    const metric_name = String(obj.metric_name ?? '').trim();
    const unit = String(obj.unit ?? '').trim();
    const metric_value = Number(obj.metric_value);
    if (!category || !metric_name || !unit || !Number.isFinite(metric_value)) {
      throw new Error(`Metric ${idx} requires category, metric_name, unit, and finite metric_value`);
    }
    const ref_low =
      obj.ref_low === null || obj.ref_low === undefined || obj.ref_low === ''
        ? null
        : Number(obj.ref_low);
    const ref_high =
      obj.ref_high === null || obj.ref_high === undefined || obj.ref_high === ''
        ? null
        : Number(obj.ref_high);

    return {
      recorded_date,
      source: source as HealthKitMetricInput['source'],
      category,
      metric_name,
      metric_value,
      unit,
      ref_low: ref_low !== null && Number.isFinite(ref_low) ? ref_low : null,
      ref_high: ref_high !== null && Number.isFinite(ref_high) ? ref_high : null,
    };
  });
}

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const ipLimit = checkRateLimit(`hk-ip:${ip}`, 60, 10 * 60 * 1000);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Too many requests' },
      { status: 429, headers: { 'Retry-After': String(ipLimit.retryAfterSeconds) } },
    );
  }

  const authHeader = request.headers.get('authorization');
  const bearerMatch = authHeader?.match(/^Bearer\s+(\S+)$/i);
  if (!bearerMatch) {
    return NextResponse.json({ ok: false, error: 'Missing Bearer inbox token' }, { status: 401 });
  }

  const token = bearerMatch[1].trim();
  if (!token.startsWith('hl_inbox_') || token.length < 24) {
    return NextResponse.json({ ok: false, error: 'Invalid inbox token format' }, { status: 401 });
  }

  const tokenHash = createHash('sha256').update(token).digest('hex');
  const tokenLimit = checkRateLimit(`hk-token:${tokenHash}`, 30, 10 * 60 * 1000);
  if (!tokenLimit.allowed) {
    return NextResponse.json(
      { ok: false, error: 'HealthKit token rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(tokenLimit.retryAfterSeconds) } },
    );
  }

  const declaredLen = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_HEALTHKIT_BODY_BYTES) {
    return NextResponse.json(
      { ok: false, error: 'HealthKit payload exceeds 512 KB limit' },
      { status: 413 },
    );
  }

  const rawText = await request.text();
  if (Buffer.byteLength(rawText, 'utf8') > MAX_HEALTHKIT_BODY_BYTES) {
    return NextResponse.json(
      { ok: false, error: 'HealthKit payload exceeds 512 KB limit' },
      { status: 413 },
    );
  }

  let metrics: HealthKitMetricInput[];
  try {
    metrics = validateHealthKitPayload(JSON.parse(rawText));
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Invalid HealthKit JSON' },
      { status: 400 },
    );
  }

  const config = getSupabaseConfig();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!config || !serviceRoleKey) {
    return NextResponse.json(
      { ok: false, error: 'Server HealthKit inbox configuration is incomplete' },
      { status: 500 },
    );
  }

  const admin = createClient(config.url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: profile, error: profErr } = await admin
    .from('user_security_profile')
    .select('user_id, default_household_id, inbox_api_token_hash')
    .eq('inbox_api_token_hash', tokenHash)
    .maybeSingle();

  if (
    profErr ||
    !profile ||
    !profile.inbox_api_token_hash ||
    !timingSafeHexEqual(profile.inbox_api_token_hash, tokenHash)
  ) {
    return NextResponse.json({ ok: false, error: 'Unauthorized inbox token' }, { status: 401 });
  }

  const { data: household, error: hhErr } = await admin
    .from('households')
    .select('id, inbox_public_key_jwk')
    .eq('id', profile.default_household_id)
    .single();

  if (hhErr || !household?.inbox_public_key_jwk) {
    return NextResponse.json(
      { ok: false, error: 'Household inbox public key not found' },
      { status: 500 },
    );
  }

  const inboxId = crypto.randomUUID();
  const payloadBytes = utf8ToBytes(JSON.stringify({ metrics }));
  const encrypted = await hybridEncryptForInbox(
    household.inbox_public_key_jwk as JsonWebKey,
    inboxId,
    payloadBytes,
    {
      originalFilename: `healthkit-${new Date().toISOString().slice(0, 10)}.json`,
      note: `${metrics.length} HealthKit metrics`,
      byteLength: payloadBytes.byteLength,
    },
  );

  const { error: insertErr } = await admin.from('pending_inbox').insert({
    id: inboxId,
    household_id: household.id,
    uploaded_by: profile.user_id,
    source: 'healthkit',
    mime_type: 'application/json',
    storage_path: null,
    payload_encrypted: bytesToBase64(encrypted.encryptedFileBytes),
    wrapped_aes_key: encrypted.wrappedAesKeyBase64,
    encryption_iv: encrypted.ivBase64,
    metadata_encrypted: encrypted.metadataEncrypted,
    status: 'pending',
  });

  if (insertErr) {
    return NextResponse.json(
      { ok: false, error: 'Failed to store HealthKit inbox capture' },
      { status: 502 },
    );
  }

  return NextResponse.json(
    { ok: true, id: inboxId, count: metrics.length },
    { status: 201 },
  );
}
