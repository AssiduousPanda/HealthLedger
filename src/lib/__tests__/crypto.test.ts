import { describe, expect, it } from 'vitest';
import {
  aadForBlob,
  aadForColumn,
  aadForDekWrap,
  decryptBytes,
  decryptString,
  encryptBytes,
  encryptString,
  generateRandomDekBytes,
  importAesGcmKey,
  unwrapDekRaw,
  wrapDek,
} from '@/lib/crypto/aes';
import {
  DICEWARE_WORDS,
  evaluatePassphraseStrength,
  generateDicewarePassphrase,
} from '@/lib/crypto/diceware';
import { utf8ToBytes } from '@/lib/crypto/encoding';
import { computeDedupHmac, computeFileHmac, deriveHmacKey } from '@/lib/crypto/hmac';
import {
  DEFAULT_KDF_PARAMS,
  derivePassphraseKek,
  deriveRecoveryKek,
  generateRecoveryKey,
  generateSaltBase64,
  parseRecoveryKey,
} from '@/lib/crypto/kdf';
import { generateInboxKeypair } from '@/lib/crypto/rsa';

describe('AES-256-GCM Envelope Encryption & AAD Binding', () => {
  it('encrypts and decrypts strings with column AAD and rejects swapped row/column AAD', async () => {
    const rawDek = generateRandomDekBytes();
    const dek = await importAesGcmKey(rawDek, false);
    const rowId = '11111111-1111-1111-1111-111111111111';
    const aad = aadForColumn('clinical_encounters', 'provider_encrypted', rowId);

    const encrypted = await encryptString(dek, 'Swedish Medical Center', aad);
    const decrypted = await decryptString(dek, encrypted, aad);
    expect(decrypted).toBe('Swedish Medical Center');

    // Swapping row ID or column name must fail authentication tag check
    await expect(
      decryptString(
        dek,
        encrypted,
        aadForColumn('clinical_encounters', 'provider_encrypted', '22222222-2222-2222-2222-222222222222'),
      ),
    ).rejects.toThrow();

    await expect(
      decryptString(
        dek,
        encrypted,
        aadForColumn('clinical_encounters', 'patient_name_encrypted', rowId),
      ),
    ).rejects.toThrow();
  });

  it('encrypts and decrypts storage blobs with phi-vault:<doc_id> AAD', async () => {
    const rawDek = generateRandomDekBytes();
    const dek = await importAesGcmKey(rawDek, false);
    const docId = '33333333-3333-3333-3333-333333333333';
    const payload = utf8ToBytes('PDF-SAMPLE-BYTES-12345');

    const { encryptedBytes } = await encryptBytes(dek, payload, aadForBlob(docId));
    const decrypted = await decryptBytes(dek, encryptedBytes, aadForBlob(docId));
    expect(Buffer.from(decrypted).toString('utf8')).toBe('PDF-SAMPLE-BYTES-12345');

    await expect(
      decryptBytes(dek, encryptedBytes, aadForBlob('44444444-4444-4444-4444-444444444444')),
    ).rejects.toThrow();
  });
});

describe('Argon2id KDF, Recovery Key & Multi-KEK DEK Wrapping', () => {
  it('wraps and unwraps Household DEK using Argon2id passphrase and 256-bit recovery key', async () => {
    const rawDek = generateRandomDekBytes();
    const userId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const passphrase = generateDicewarePassphrase(6);
    const salt = generateSaltBase64(16);

    const passKek = await derivePassphraseKek(passphrase, salt, DEFAULT_KDF_PARAMS);
    const wrappedPass = await wrapDek(passKek, rawDek, aadForDekWrap('passphrase', userId));

    const recoveryKey = generateRecoveryKey();
    expect(parseRecoveryKey(recoveryKey)).toHaveLength(32);
    const recKek = await deriveRecoveryKek(recoveryKey);
    const wrappedRec = await wrapDek(recKek, rawDek, aadForDekWrap('recovery', userId));

    const unwrappedFromPass = await unwrapDekRaw(
      passKek,
      wrappedPass,
      aadForDekWrap('passphrase', userId),
    );
    const unwrappedFromRec = await unwrapDekRaw(
      recKek,
      wrappedRec,
      aadForDekWrap('recovery', userId),
    );

    expect(Buffer.from(unwrappedFromPass)).toEqual(Buffer.from(rawDek));
    expect(Buffer.from(unwrappedFromRec)).toEqual(Buffer.from(rawDek));

    const wrongKek = await derivePassphraseKek('wrong-passphrase-attempt', salt, DEFAULT_KDF_PARAMS);
    await expect(
      unwrapDekRaw(wrongKek, wrappedPass, aadForDekWrap('passphrase', userId)),
    ).rejects.toThrow();
  });
});

describe('Diceware, DEK-Keyed HMAC & Inbox RSA Keypair', () => {
  it('generates 6-word Diceware passphrases from unique wordlist and evaluates strength', () => {
    expect(new Set(DICEWARE_WORDS).size).toBe(DICEWARE_WORDS.length);
    const phrase = generateDicewarePassphrase(6);
    const words = phrase.split('-');
    expect(words).toHaveLength(6);
    expect(evaluatePassphraseStrength(phrase).valid).toBe(true);
    expect(evaluatePassphraseStrength('short').valid).toBe(false);
  });

  it('computes deterministic DEK-keyed HMACs isolated by DEK', async () => {
    const dek1 = generateRandomDekBytes();
    const dek2 = generateRandomDekBytes();
    const hmac1 = await deriveHmacKey(dek1);
    const hmac2 = await deriveHmacKey(dek2);

    const a = await computeDedupHmac(hmac1, ['2026-01-10', 'Swedish', 120.5]);
    const b = await computeDedupHmac(hmac1, ['2026-01-10', 'swedish', '120.5']);
    const c = await computeDedupHmac(hmac2, ['2026-01-10', 'Swedish', 120.5]);

    expect(a).toBe(b);
    expect(a).not.toBe(c);

    const fileHmac1 = await computeFileHmac(hmac1, utf8ToBytes('hello world'));
    const fileHmac2 = await computeFileHmac(hmac2, utf8ToBytes('hello world'));
    expect(fileHmac1).toHaveLength(64);
    expect(fileHmac1).not.toBe(fileHmac2);
  });

  it('generates an RSA-OAEP inbox keypair and encrypts its private key under Household DEK', async () => {
    const rawDek = generateRandomDekBytes();
    const dek = await importAesGcmKey(rawDek, false);
    const householdId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const pair = await generateInboxKeypair();

    expect(pair.publicKeyJwk.kty).toBe('RSA');
    const aad = aadForColumn('households', 'inbox_private_key_encrypted', householdId);
    const encPriv = await encryptString(dek, pair.privateKeyPkcs8Base64, aad);
    const decPriv = await decryptString(dek, encPriv, aad);
    expect(decPriv).toBe(pair.privateKeyPkcs8Base64);
  });

  it('encrypts and decrypts empty strings cleanly (28-byte AES-GCM payload)', async () => {
    const rawDek = generateRandomDekBytes();
    const dek = await importAesGcmKey(rawDek, false);
    const aad = aadForColumn('clinical_encounters', 'patient_name_encrypted', 'enc-empty');

    const cipher = await encryptString(dek, '', aad);
    expect(Buffer.from(cipher, 'base64')).toHaveLength(28);
    expect(await decryptString(dek, cipher, aad)).toBe('');
  });
});
