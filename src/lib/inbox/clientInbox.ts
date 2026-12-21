import type { SupabaseClient } from '@supabase/supabase-js';
import { aadForColumn, decryptString } from '@/lib/crypto/aes';
import { hybridDecryptFromInbox, hybridEncryptForInbox } from '@/lib/crypto/rsa';
import type {
  DecryptedInboxItem,
  HouseholdRow,
  InboxSource,
  InboxStatus,
  PendingInboxRow,
} from '@/types/database';

const INBOX_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/inbox\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.enc$/i;

export async function uploadDirectToPendingInbox(
  supabase: SupabaseClient,
  household: Pick<HouseholdRow, 'id' | 'inbox_public_key_jwk'>,
  userId: string,
  file: File,
  options: { source: InboxSource; note?: string },
): Promise<string> {
  const inboxId = crypto.randomUUID();
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const mimeType = file.type || 'application/octet-stream';

  const encrypted = await hybridEncryptForInbox(
    household.inbox_public_key_jwk,
    inboxId,
    fileBytes,
    {
      originalFilename: file.name,
      note: options.note?.trim() || undefined,
      byteLength: fileBytes.byteLength,
    },
  );

  const storagePath = `${household.id}/inbox/${inboxId}.enc`;
  const { data: signedData, error: signErr } = await supabase.storage
    .from('phi-vault')
    .createSignedUploadUrl(storagePath);

  if (signErr || !signedData) {
    throw new Error(signErr?.message ?? 'Failed to create signed inbox upload URL');
  }

  const blob = new Blob([encrypted.encryptedFileBytes], { type: 'application/octet-stream' });
  const { error: uploadErr } = await supabase.storage
    .from('phi-vault')
    .uploadToSignedUrl(storagePath, signedData.token, blob, {
      contentType: 'application/octet-stream',
    });

  if (uploadErr) {
    throw new Error(uploadErr.message);
  }

  const { error: insertErr } = await supabase.from('pending_inbox').insert({
    id: inboxId,
    household_id: household.id,
    uploaded_by: userId,
    source: options.source,
    mime_type: mimeType,
    storage_path: storagePath,
    payload_encrypted: null,
    wrapped_aes_key: encrypted.wrappedAesKeyBase64,
    encryption_iv: encrypted.ivBase64,
    metadata_encrypted: encrypted.metadataEncrypted,
    status: 'pending',
  });

  if (insertErr) {
    await supabase.storage.from('phi-vault').remove([storagePath]);
    throw new Error(insertErr.message);
  }

  return inboxId;
}

export async function listDecryptedPendingInbox(
  supabase: SupabaseClient,
  household: Pick<HouseholdRow, 'id' | 'inbox_private_key_encrypted'>,
  dek: CryptoKey,
): Promise<DecryptedInboxItem[]> {
  const { data, error } = await supabase
    .from('pending_inbox')
    .select('*')
    .eq('household_id', household.id)
    .eq('status', 'pending')
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as PendingInboxRow[];
  if (rows.length === 0) return [];

  const privateKeyPkcs8Base64 = await decryptString(
    dek,
    household.inbox_private_key_encrypted,
    aadForColumn('households', 'inbox_private_key_encrypted', household.id),
  );

  return Promise.all(
    rows.map(async (row) => {
      if (!row.storage_path || !INBOX_PATH_REGEX.test(row.storage_path)) {
        throw new Error(`Invalid inbox storage_path for item ${row.id}`);
      }

      const { data: signed, error: signErr } = await supabase.storage
        .from('phi-vault')
        .createSignedUrl(row.storage_path, 120);
      if (signErr || !signed) {
        throw new Error(signErr?.message ?? 'Failed to sign inbox item download');
      }

      const resp = await fetch(signed.signedUrl);
      if (!resp.ok) {
        throw new Error(`Failed to fetch encrypted inbox item (${resp.status})`);
      }

      const encryptedBytes = new Uint8Array(await resp.arrayBuffer());
      const { fileBytes, metadata } = await hybridDecryptFromInbox(
        privateKeyPkcs8Base64,
        row.id,
        row.wrapped_aes_key,
        encryptedBytes,
        row.metadata_encrypted,
      );

      return {
        id: row.id,
        household_id: row.household_id,
        source: row.source,
        mime_type: row.mime_type,
        storage_path: row.storage_path,
        status: row.status,
        created_at: row.created_at,
        metadata,
        fileBytes,
      };
    }),
  );
}

export async function finalizePendingInboxItem(
  supabase: SupabaseClient,
  householdId: string,
  item: Pick<DecryptedInboxItem, 'id' | 'storage_path'>,
  status: Extract<InboxStatus, 'processed' | 'dismissed'>,
): Promise<void> {
  const { error } = await supabase
    .from('pending_inbox')
    .update({ status })
    .eq('id', item.id)
    .eq('household_id', householdId);

  if (error) throw new Error(error.message);

  if (item.storage_path && INBOX_PATH_REGEX.test(item.storage_path)) {
    await supabase.storage.from('phi-vault').remove([item.storage_path]);
  }
}
