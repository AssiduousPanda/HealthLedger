import { describe, expect, it } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import vectors from '../crypto/vectors/hlv2-v2-vectors.json';
import {
  base64ToBytes,
  bytesToHex,
  canonicalizeJcs,
  compressZlib,
  decompressZlibBounded,
  deriveVaultSubkeys,
  hexToBytes,
  type Hlv2Kind,
  isLowOrderX25519PublicKey,
  openHlv2MailSlot,
  openHlv2Standard,
  paddedFrameLength,
  sealHlv2MailSlot,
  sealHlv2Standard,
  unlockVaultWithPassphrase,
  unlockVaultWithRecoveryKey,
  unframePlaintext,
  framePlaintext,
  type KeyringJsonV6,
} from '../index';

describe('HLV2 golden vectors & crypto invariants', () => {
  it('matches every mandatory §4.4 padding boundary vector and rejects out-of-bounds lengths', () => {
    for (const v of vectors.paddingVectors) {
      expect(paddedFrameLength(v.unpaddedBytes, v.kind as Hlv2Kind)).toBe(v.expectedPadded);
    }
    expect(() => paddedFrameLength(-1, 1)).toThrow(RangeError);
    expect(() => paddedFrameLength(67_108_865, 2)).toThrow(RangeError);
    expect(() => paddedFrameLength(1.5, 1)).toThrow(RangeError);
    expect(() => paddedFrameLength(Number.NaN, 1)).toThrow(RangeError);
  });

  it('rejects non-zero trailing padding bytes inside a framed plaintext', () => {
    const f = framePlaintext(new Uint8Array([1, 2, 3]), 1);
    f[f.byteLength - 1] = 0x01;
    expect(() => unframePlaintext(f, 1)).toThrow(/non-zero padding/);
  });

  it('produces RFC 1950 zlib streams matching node:zlib and aborts >50x compression bombs', async () => {
    const sample = new TextEncoder().encode('HealthLedger v2 RFC 1950 zlib check '.repeat(120));
    const webCompressed = await compressZlib(sample);
    expect(webCompressed[0]).toBe(0x78); // RFC 1950 CMF byte
    expect(new Uint8Array(inflateSync(webCompressed))).toEqual(sample);
    expect(await decompressZlibBounded(new Uint8Array(deflateSync(sample)))).toEqual(sample);

    // 2 MiB of zeros compresses to ~2 KiB (>1000x ratio) — must abort immediately!
    const bomb = new Uint8Array(deflateSync(new Uint8Array(2 * 1024 * 1024)));
    await expect(decompressZlibBounded(bomb)).rejects.toThrow(/50x|ratio/i);
  });

  it('matches canonical RFC 8785 JCS and HKDF-SHA256 4-subkey vectors', async () => {
    for (const v of vectors.jcsVectors) {
      expect(canonicalizeJcs(v.input)).toBe(v.expected);
    }
    const subkeys = await deriveVaultSubkeys(
      hexToBytes(vectors.hmkHex),
      hexToBytes(vectors.vaultHkdfSaltHex),
    );
    expect(bytesToHex(subkeys.kEnc)).toBe(vectors.expectedSubkeys.kEncHex);
    expect(bytesToHex(subkeys.kBlob)).toBe(vectors.expectedSubkeys.kBlobHex);
    expect(bytesToHex(subkeys.kHmac)).toBe(vectors.expectedSubkeys.kHmacHex);
    expect(bytesToHex(subkeys.kMetaMac)).toBe(vectors.expectedSubkeys.kMetaMacHex);
  });

  it('opens all 5 standard HLV2 golden envelopes (Kind 1, 2, 3, 5, 6) and rejects header/kind tampering', async () => {
    for (const v of vectors.standardEnvelopes) {
      const env = base64ToBytes(v.envelopeB64);
      const opened = await openHlv2Standard({
        key: hexToBytes(v.keyHex),
        envelope: env,
        expectedKind: v.kind as 1 | 2 | 3 | 5 | 6,
        expectedHouseholdId: vectors.householdId,
        expectedObjectId: v.objectId,
      });
      expect(bytesToHex(opened.plaintext)).toBe(v.plaintextHex);

      // Tampering a single header byte must fail GCM authentication
      const tampered = new Uint8Array(env);
      tampered[7] ^= 0x01;
      await expect(
        openHlv2Standard({ key: hexToBytes(v.keyHex), envelope: tampered }),
      ).rejects.toThrow();
    }

    // Fresh non-deterministic IV check across identical plaintext
    const k = hexToBytes(vectors.expectedSubkeys.kEncHex);
    const a = await sealHlv2Standard({
      key: k,
      kind: 1,
      householdId: vectors.householdId,
      objectId: vectors.standardEnvelopes[0].objectId,
      plaintext: new TextEncoder().encode('same'),
    });
    const b = await sealHlv2Standard({
      key: k,
      kind: 1,
      householdId: vectors.householdId,
      objectId: vectors.standardEnvelopes[0].objectId,
      plaintext: new TextEncoder().encode('same'),
    });
    expect(a.envelopeSha256).not.toBe(b.envelopeSha256);
  });

  it('opens Kind=4 X25519 mail-slot golden vector and rejects low-order curve points', async () => {
    const ms = vectors.mailSlotEnvelope;
    const opened = await openHlv2MailSlot({
      inboxPrivateKeyPkcs8: base64ToBytes(ms.inboxPrivKeyPkcs8B64),
      inboxPublicKeyRaw: base64ToBytes(ms.inboxPubKeyRawB64),
      envelope: base64ToBytes(ms.envelopeB64),
      expectedHouseholdId: vectors.householdId,
      expectedInboxId: ms.inboxId,
    });
    expect(bytesToHex(opened.plaintext)).toBe(ms.plaintextHex);

    expect(isLowOrderX25519PublicKey(new Uint8Array(32))).toBe(true);
    await expect(
      sealHlv2MailSlot({
        householdId: vectors.householdId,
        inboxId: ms.inboxId,
        inboxPublicKeyRaw: new Uint8Array(32),
        plaintext: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow(/low-order/i);
  });

  it('unlocks golden keyring via Recovery Key & Passphrase and rejects tampered inboxPubKey', async () => {
    const kr = vectors.keyring as KeyringJsonV6;
    const rec = await unlockVaultWithRecoveryKey(kr, vectors.recoveryKey);
    expect(bytesToHex(rec.hmk)).toBe(vectors.hmkHex);

    const pw = await unlockVaultWithPassphrase(kr, vectors.passphrase);
    expect(bytesToHex(pw.hmk)).toBe(vectors.hmkHex);

    const tampered: KeyringJsonV6 = {
      ...kr,
      inboxPubKeyX25519B64: btoa('x'.repeat(32)),
    };
    await expect(unlockVaultWithRecoveryKey(tampered, vectors.recoveryKey)).rejects.toThrow(
      /KEYRING_HMAC_INVALID/,
    );
  });
});
