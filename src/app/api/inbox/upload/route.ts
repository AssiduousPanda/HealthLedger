import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { hybridEncryptForInbox } from '@/lib/crypto/rsa';
import { checkRateLimit } from '@/lib/inbox/rateLimit';
import { getSupabaseConfig } from '@/lib/supabase/config';
import type { InboxSource } from '@/types/database';

export const dynamic = 'force-dynamic';
export const MAX_INBOX_UPLOAD_BYTES = 4 * 1024 * 1024; // 4 MB hard cap per SPEC.md

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'text/plain',
  'text/csv',
]);

function normalizeMimeType(raw: string | null | undefined): string {
  const base = (raw ?? '').split(';')[0].trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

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

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const ipLimit = checkRateLimit(`inbox-ip:${ip}`, 60, 10 * 60 * 1000);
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
  const tokenLimit = checkRateLimit(`inbox-token:${tokenHash}`, 20, 10 * 60 * 1000);
  if (!tokenLimit.allowed) {
    return NextResponse.json(
      { ok: false, error: 'Inbox token rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(tokenLimit.retryAfterSeconds) } },
    );
  }

  const declaredLen = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > MAX_INBOX_UPLOAD_BYTES + 65536) {
    return NextResponse.json(
      { ok: false, error: 'Payload exceeds 4 MB limit; use the Mobile PWA for larger files.' },
      { status: 413 },
    );
  }

  const contentType = request.headers.get('content-type') ?? '';
  let fileBytes: Uint8Array;
  let mimeType: string;
  let originalFilename = 'shortcut-capture';
  let note: string | undefined;
  let source: InboxSource = 'ios_shortcut';

  try {
    if (contentType.toLowerCase().includes('multipart/form-data')) {
      const form = await request.formData();
      const uploaded = form.get('file');
      if (!(uploaded instanceof File)) {
        return NextResponse.json({ ok: false, error: 'Missing file form field' }, { status: 400 });
      }
      if (uploaded.size > MAX_INBOX_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: 'File exceeds 4 MB limit; use the Mobile PWA for larger files.' },
          { status: 413 },
        );
      }
      fileBytes = new Uint8Array(await uploaded.arrayBuffer());
      mimeType = normalizeMimeType(uploaded.type);
      originalFilename = uploaded.name || originalFilename;
      const formNote = form.get('note');
      if (typeof formNote === 'string' && formNote.trim()) {
        note = formNote.trim().slice(0, 500);
      }
      const formSource = form.get('source');
      if (formSource === 'ios_shortcut' || formSource === 'mobile_pwa') {
        source = formSource;
      }
    } else {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength === 0) {
        return NextResponse.json({ ok: false, error: 'Empty upload body' }, { status: 400 });
      }
      if (buf.byteLength > MAX_INBOX_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: 'File exceeds 4 MB limit; use the Mobile PWA for larger files.' },
          { status: 413 },
        );
      }
      fileBytes = buf;
      mimeType = normalizeMimeType(contentType);
      originalFilename = request.headers.get('x-filename')?.trim() || originalFilename;
      const headerNote = request.headers.get('x-note')?.trim();
      if (headerNote) note = headerNote.slice(0, 500);
    }
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid upload payload' }, { status: 400 });
  }

  if (fileBytes.byteLength > MAX_INBOX_UPLOAD_BYTES) {
    return NextResponse.json(
      { ok: false, error: 'File exceeds 4 MB limit; use the Mobile PWA for larger files.' },
      { status: 413 },
    );
  }

  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return NextResponse.json(
      { ok: false, error: `Unsupported MIME type: ${mimeType || 'unknown'}` },
      { status: 415 },
    );
  }

  const config = getSupabaseConfig();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!config || !serviceRoleKey) {
    return NextResponse.json(
      { ok: false, error: 'Server inbox upload configuration is incomplete' },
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
  const encrypted = await hybridEncryptForInbox(
    household.inbox_public_key_jwk as JsonWebKey,
    inboxId,
    fileBytes,
    {
      originalFilename,
      note,
      byteLength: fileBytes.byteLength,
    },
  );

  const storagePath = `${household.id}/inbox/${inboxId}.enc`;
  const { error: uploadErr } = await admin.storage
    .from('phi-vault')
    .upload(
      storagePath,
      new Blob([encrypted.encryptedFileBytes], { type: 'application/octet-stream' }),
      { contentType: 'application/octet-stream', upsert: false },
    );

  if (uploadErr) {
    return NextResponse.json(
      { ok: false, error: 'Failed to store encrypted inbox payload' },
      { status: 502 },
    );
  }

  const { error: insertErr } = await admin.from('pending_inbox').insert({
    id: inboxId,
    household_id: household.id,
    uploaded_by: profile.user_id,
    source,
    mime_type: mimeType,
    storage_path: storagePath,
    payload_encrypted: null,
    wrapped_aes_key: encrypted.wrappedAesKeyBase64,
    encryption_iv: encrypted.ivBase64,
    metadata_encrypted: encrypted.metadataEncrypted,
    status: 'pending',
  });

  if (insertErr) {
    await admin.storage.from('phi-vault').remove([storagePath]);
    return NextResponse.json(
      { ok: false, error: 'Failed to record pending inbox item' },
      { status: 502 },
    );
  }

  return NextResponse.json({ ok: true, id: inboxId }, { status: 201 });
}
