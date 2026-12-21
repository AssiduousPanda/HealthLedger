import {
  decryptBytes,
  decryptString,
  encryptBytes,
  encryptString,
  generateRandomDekBytes,
  importAesGcmKey,
} from './aes';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToBase64Url,
  sha256Hex,
  toBufferSource,
  utf8ToBytes,
} from './encoding';
import type { InboxItemMetadata } from '@/types/database';

export interface GeneratedInboxKeypair {
  publicKeyJwk: JsonWebKey;
  privateKeyPkcs8Base64: string;
}

export async function generateInboxKeypair(): Promise<GeneratedInboxKeypair> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['encrypt', 'decrypt'],
  );

  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateKeyBuffer = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
  const privateKeyPkcs8Base64 = bytesToBase64(new Uint8Array(privateKeyBuffer));

  return {
    publicKeyJwk,
    privateKeyPkcs8Base64,
  };
}

export function aadForInboxBlob(inboxId: string): string {
  return `pending-inbox:${inboxId}`;
}

export function aadForInboxMetadata(inboxId: string): string {
  return `pending-inbox-meta:${inboxId}`;
}

export interface HybridEncryptedInboxPayload {
  encryptedFileBytes: Uint8Array<ArrayBuffer>;
  wrappedAesKeyBase64: string;
  ivBase64: string;
  metadataEncrypted: string;
}

export async function hybridEncryptForInbox(
  publicKeyJwk: JsonWebKey,
  inboxId: string,
  fileBytes: Uint8Array,
  metadata: InboxItemMetadata,
): Promise<HybridEncryptedInboxPayload> {
  const rawAesKey = generateRandomDekBytes();
  try {
    const aesKey = await importAesGcmKey(rawAesKey, false);
    const rsaPublicKey = await crypto.subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    );

    const [{ encryptedBytes, ivBase64 }, metadataEncrypted, wrappedKeyBuf] = await Promise.all([
      encryptBytes(aesKey, fileBytes, aadForInboxBlob(inboxId)),
      encryptString(aesKey, JSON.stringify(metadata), aadForInboxMetadata(inboxId)),
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaPublicKey, toBufferSource(rawAesKey)),
    ]);

    return {
      encryptedFileBytes: encryptedBytes,
      wrappedAesKeyBase64: bytesToBase64(new Uint8Array(wrappedKeyBuf)),
      ivBase64,
      metadataEncrypted,
    };
  } finally {
    rawAesKey.fill(0);
  }
}

export async function hybridDecryptFromInbox(
  privateKeyPkcs8Base64: string,
  inboxId: string,
  wrappedAesKeyBase64: string,
  encryptedFileBytes: Uint8Array,
  metadataEncrypted: string | null,
): Promise<{
  fileBytes: Uint8Array<ArrayBuffer>;
  metadata: InboxItemMetadata;
}> {
  const rsaPrivateKey = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(privateKeyPkcs8Base64),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt'],
  );

  const unwrappedBuffer = await crypto.subtle.decrypt(
    { name: 'RSA-OAEP' },
    rsaPrivateKey,
    base64ToBytes(wrappedAesKeyBase64),
  );
  const rawAesKey = new Uint8Array(unwrappedBuffer);

  try {
    const aesKey = await importAesGcmKey(rawAesKey, false);
    const fileBytes = await decryptBytes(aesKey, encryptedFileBytes, aadForInboxBlob(inboxId));

    let metadata: InboxItemMetadata = {
      originalFilename: `inbox-${inboxId.slice(0, 8)}`,
      byteLength: fileBytes.byteLength,
    };
    if (metadataEncrypted) {
      const jsonStr = await decryptString(aesKey, metadataEncrypted, aadForInboxMetadata(inboxId));
      metadata = JSON.parse(jsonStr) as InboxItemMetadata;
    }

    return { fileBytes, metadata };
  } finally {
    rawAesKey.fill(0);
  }
}

export async function generateInboxApiToken(): Promise<{ token: string; tokenHash: string }> {
  const randomBytes = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(randomBytes);
  const token = `hl_inbox_${bytesToBase64Url(randomBytes)}`;
  const tokenHash = await sha256Hex(utf8ToBytes(token));
  return { token, tokenHash };
}

export async function hashInboxApiToken(token: string): Promise<string> {
  return sha256Hex(utf8ToBytes(token.trim()));
}
