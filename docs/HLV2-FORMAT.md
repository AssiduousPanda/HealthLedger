# `HLV2` Binary Envelope & Vault Archive Format Specification (`v2.0`)

> **Status:** FROZEN (`M0` — corresponds to `SPEC-v2.md` Rev 9, `PRAGMA user_version = 207`)  
> **Purpose:** Self-contained archival specification allowing an independent implementation (TypeScript, Python, Rust, or Go) to decrypt, verify, and reconstruct a **HealthLedger Vault v2** archive 20+ years from now without any access to the original application source code or cloud services.  
> **Security Rule:** Zero secrets, passwords, tokens, or real patient PHI appear in this document.

---

## 1. Conventions & Primitives

| Concept | Standard / Encoding |
|---|---|
| Integer byte order | Unsigned big-endian (`uint16 BE`, `uint32 BE`) |
| UUID binary encoding | RFC 4122 16-byte raw network-order representation (hyphenless lowercase hex decoded) |
| Base64 encoding | Standard RFC 4648 base64 with `=` padding (no line breaks) |
| Hex encoding | Lowercase hex for digests (`envelope_sha256`, `file_hmac`, `prevKeyringHash`); uppercase `8x8` grouped hex for user Recovery Key |
| JSON canonicalization | RFC 8785 JCS (UTF-16 code-unit key sort, `-0` serialized as `"0"`, no insignificant whitespace, reject `NaN`/`Infinity`) |
| Symmetric AEAD | `AES-256-GCM` with 256-bit key, fresh 96-bit (12-byte) CSPRNG nonce, 128-bit (16-byte) appended authentication tag |
| Key derivation (subkeys & wraps) | `HKDF-SHA256` (RFC 5869) outputting 32 bytes |
| Password KDF | `Argon2id` (RFC 9106): `memoryKiB = 65536` (64 MiB), `iterations = 3`, `parallelism = 1`, `salt = 16 bytes`, `hashLength = 32 bytes` |
| Asymmetric mail-slot agreement | `X25519` (RFC 7748) with 32-byte raw keys |
| Compression | RFC 1950 `zlib` stream (header `0x78` + DEFLATE + Adler-32 trailer; **not** raw DEFLATE or gzip) |
| Integrity MAC | `HMAC-SHA256` (RFC 2104) |

---

## 2. Key Hierarchy (Single-Epoch `HMK`)

Each vault generates two 32-byte CSPRNG values at creation:
* **`HMK`** (Household Master Key, 32 bytes) — never written to disk in plaintext.
* **`vault_hkdf_salt`** (32 bytes) — stored in `manifest.json` and `keys/keyring.json`.

All four vault subkeys (32 bytes each) are derived via `HKDF-SHA256(IKM = HMK, salt = vault_hkdf_salt, info = UTF8(label), length = 32)`:

| Subkey | `info` Label | Purpose |
|---|---|---|
| `K_enc` | `"hl-v2:subkey:enc"` | `Kind = 1` commands, `Kind = 2` checkpoints, `Kind = 6` `desktop_secrets.enc` |
| `K_blob` | `"hl-v2:subkey:blob"` | `Kind = 3` padded document blobs |
| `K_hmac` | `"hl-v2:subkey:hmac"` | Invariant `file_hmac` and `dedup_hmac` digests |
| `K_meta_mac` | `"hl-v2:subkey:meta-mac"` | `HMAC-SHA256` over RFC 8785 JCS canonical `keyring.json`, `manifest.json`, `heads/*.json`, and `.hlvault2.zip` manifests |

### 2.1 Key-Wrapping Keys (`KEK`s for `Kind = 5`)

| Wrapper | Derivation |
|---|---|
| `passphraseWrap` | `KEK = Argon2id(password = UTF8(passphrase), salt = base64_decode(saltB64), m = memoryKiB, t = iterations, p = parallelism, hashLen = 32)` |
| `recoveryWrap` | User Recovery Key = 32 random bytes printed as 64 uppercase hex chars (`8x8` separated by `-`). Ignore non-hex characters during parsing. `KEK = HKDF-SHA256(IKM = recoveryKey32, salt = base64_decode(saltB64), info = UTF8("hl-v2:recovery-kek"), length = 32)` |
| `LocalDevicePrfRecord` *(device-local only, never synced)* | `KEK = HKDF-SHA256(IKM = prfOutput, salt = base64_decode(prfSaltB64), info = UTF8("hl-v2:prf-kek"), length = 32)` |

---

## 3. Binary Envelope Formats (`HLV2`, Version `0x02`)

### 3.1 Envelope Kinds

| `Kind` Byte | Name | Header Size | Key | Notes |
|---|---|---|---|---|
| `0x01` | `command` | 52 bytes | `K_enc` | Encrypted `VaultCommandPayloadV2` JSON |
| `0x02` | `checkpoint` | 52 bytes | `K_enc` | Encrypted SQLite snapshot bytes (typically `zlib`-compressed) |
| `0x03` | `blob` | 52 bytes | `K_blob` | Encrypted attachment (PDF, PNG, JPEG, XML, OCR JSON) |
| `0x04` | `mail_slot` | 84 bytes | `k_msg` (X25519) | Locked iPhone capture uploaded to `pending_inbox` |
| `0x05` | `key_wrap` | 52 bytes | `KEK` | Wraps 32-byte `HMK`; `object_id` matches `wrapId` |
| `0x06` | `desktop_secrets` | 52 bytes | `K_enc` | Encrypted JSON holding `inboxPrivKeyX25519B64` |

### 3.2 Standard 52-Byte Header (`Kind ∈ {1, 2, 3, 5, 6}`)

```
Offset   Size   Field           Value / Constraint
------   ----   -----           ------------------
0..3     4      magic           ASCII "HLV2" (0x48 0x4C 0x56 0x32)
4        1      version         0x02
5        1      kind            0x01, 0x02, 0x03, 0x05, or 0x06
6..7     2      flags           uint16 BE; bit 0 (0x0001) = RFC 1950 zlib compressed payload
                                Bits 1..15 MUST be 0 (reject unknown flags)
8..23    16     household_id    Raw RFC 4122 UUID bytes
24..39   16     object_id       Raw RFC 4122 UUID bytes (command_id, checkpoint_id, blob_id, wrapId, or secrets object_id)
40..51   12     iv              Fresh CSPRNG 96-bit AES-GCM nonce (NEVER reuse for a given key)
52..N-1  var    ciphertext+tag  AES-256-GCM(key, iv, plaintext_frame, AAD = header[0..51]) || 16B tag
```

* Minimum valid envelope length: `52 + 16 = 68` bytes.
* Maximum accepted command envelope length for Supabase `push_vault_commands`: `1,048,576` bytes (`1 MiB`).
* **`envelope_sha256`:** Lowercase hex `SHA-256(envelope[0..N-1])` (computed over header + ciphertext + tag).
* **Mandatory Nonce Rule:** Every encryption operation uses a **fresh CSPRNG 12-byte IV**, even when re-encrypting identical bytes or retrying an uncommitted command.

### 3.3 Mail-Slot 84-Byte Header (`Kind = 4`)

```
Offset   Size   Field           Value / Constraint
------   ----   -----           ------------------
0..51    52     base_header     Same layout as §3.2; kind = 0x04; object_id = sender-generated inbox_id
52..83   32     epk_x25519      Raw 32-byte ephemeral X25519 public key
84..N-1  var    ciphertext+tag  AES-256-GCM(k_msg, iv, plaintext_frame, AAD = header[0..83]) || 16B tag
```

* Minimum valid envelope length: `84 + 16 = 100` bytes.
* **Key Agreement & Validation:**
  1. Both sender and recipient **MUST** reject the 8 canonical low-order Curve25519 public key encodings (RFC 7748 §6.1, little-endian 32-byte values with high bit masked): `0`, `1`, `0xe0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800`, `0x5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157`, `p - 1` (`0xecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`), `p` (`0xedffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`), `p + 1` (`0xeeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f`), and the `2^255 - 19` + high-bit aliases (`0x80` bit set on byte 31).
  2. Compute `shared = X25519(priv, peer_pub)` (32 bytes). **MUST** reject all-zero `shared`.
  3. Derive message key:
     `k_msg = HKDF-SHA256(IKM = shared, salt = epk_x25519 || inbox_pub_x25519, info = UTF8("hl-v2:inbox-msg") || header[0..39], length = 32)`
* **Security Note:** Mail-slot sealing provides ephemeral sender key agreement, **not** forward secrecy against later compromise of `inbox_priv_x25519`, and **not** sender authentication (all inbox items require human review before import).

---

## 4. Plaintext Framing, Deterministic Padding & Decompression Guards

Before AES-GCM encryption (and after optional RFC 1950 `zlib` compression), the payload of byte length `U` is framed as:

```
[0..3]         uint32 BE: U (unpadded payload byte length)
[4..4+U-1]     payload bytes (compressed bytes if flags & 0x0001 != 0, otherwise raw bytes)
[4+U..P-1]     0x00 padding bytes, where P = paddedFrameLength(U, kind)
```

### 4.1 `paddedFrameLength(U, kind)`

```text
Input: integer U with 0 <= U <= 67,108,864 (64 MiB), kind ∈ {1, 2, 3, 4, 5, 6}
needed = 4 + U

If kind ∈ {1, 5, 6}:
  For bucket in [512, 2048, 8192, 32768, 65536]:
    if needed <= bucket: return bucket
  return ceil(needed / 65536) * 65536

If kind ∈ {2, 3, 4}:
  If needed <= 1,048,576:   return max(65536, ceil(needed / 65536) * 65536)
  If needed <= 8,388,608:   return ceil(needed / 262144) * 262144
  Else:                     return ceil(needed / 1048576) * 1048576
```

### 4.2 Decryptor Verification & Bounded `zlib` Decompression

1. Verify `AES-256-GCM` tag over full header AAD **before** touching plaintext or decompressing.
2. Verify `frame.length >= 4`, read `U = uint32 BE(frame[0..3])`.
3. Verify `0 <= U <= 67,108,864`, `frame.length === paddedFrameLength(U, kind)`, and `4 + U <= frame.length`.
4. Verify **every** byte in `frame[4 + U .. frame.length - 1]` is `0x00`.
5. Extract `body = frame[4 .. 4 + U - 1]`.
6. If `(flags & 0x0001) !== 0`:
   * Stream-decompress `body` as RFC 1950 `zlib`.
   * Abort immediately if total output exceeds `67,108,864` bytes (`64 MiB`).
   * Abort immediately if `totalOut > 1,048,576` (`1 MiB`) **and** `totalOut > max(body.length, 1) * 50` (50x compression ratio cap).

---

## 5. VaultDirectory & `.hlvault2.zip` Layout

```
VaultDirectory/ (or root of .hlvault2.zip)
├── manifest.json                                  # Signed with manifestHmacB64 (K_meta_mac)
├── keys/
│   ├── keyring.json                               # Signed with keyringHmacB64 (K_meta_mac)
│   └── desktop_secrets.enc                        # HLV2 Kind=6 (inboxPrivKeyX25519B64)
├── heads/
│   └── head-<deviceId>-<seq_10pad>-<uuid>.json    # Immutable; signed with headHmacB64
├── checkpoints/
│   └── chk-<seq_10pad>-<checkpointId>.enc         # HLV2 Kind=2 (SQLite DB bytes)
├── commands/
│   └── <deviceId>/
│       └── cmd-<seq_10pad>-<commandId>.enc        # HLV2 Kind=1 (VaultCommandPayloadV2 JSON)
└── blobs/
    └── <first2hex_of_blobId>/
        └── <blobId>.enc                           # HLV2 Kind=3 (attachment bytes)
```

### 5.1 `keys/keyring.json` (Format `HLV2-KEYRING`, Version `6`)

```json
{
  "format": "HLV2-KEYRING",
  "version": 6,
  "keyringVersion": 1,
  "prevKeyringHash": "GENESIS:<householdId>",
  "householdId": "<uuid-v4>",
  "vaultHkdfSaltB64": "<32 bytes base64>",
  "inboxPubKeyX25519B64": "<32 bytes base64>",
  "passphraseWrap": {
    "kdf": "argon2id",
    "wrapId": "<uuid-v4>",
    "memoryKiB": 65536,
    "iterations": 3,
    "parallelism": 1,
    "saltB64": "<16 bytes base64>",
    "envelopeB64": "<HLV2 Kind=5 wrapping 32B HMK>"
  },
  "recoveryWrap": {
    "kdf": "hkdf-sha256",
    "wrapId": "<uuid-v4>",
    "saltB64": "<32 bytes base64>",
    "info": "hl-v2:recovery-kek",
    "envelopeB64": "<HLV2 Kind=5 wrapping 32B HMK>"
  },
  "keyringHmacB64": "<HMAC-SHA256(K_meta_mac, JCS(object without keyringHmacB64))>"
}
```

### 5.2 `manifest.json` (Format `HLV2-MANIFEST`, Version `2`)

```json
{
  "format": "HLV2-MANIFEST",
  "version": 2,
  "householdId": "<uuid-v4>",
  "vaultHkdfSaltB64": "<32 bytes base64>",
  "schemaUserVersion": 207,
  "createdAt": "<ISO-8601 UTC>",
  "latestSeq": 3,
  "latestCommandHash": "<envelope_sha256 or CHECKPOINT_GENESIS:<sha256>>",
  "checkpointFile": "checkpoints/chk-0000000001-<checkpointId>.enc",
  "checkpointSeq": 1,
  "checkpointId": "<uuid-v4>",
  "checkpointSha256": "<sha256 hex of checkpoint .enc file>",
  "checkpointCommandHash": "<optional: latest command envelope_sha256 at checkpointSeq > 0; defaults to CHECKPOINT_GENESIS:<checkpointSha256>>",
  "commandFiles": [
    {
      "path": "commands/<deviceId>/cmd-0000000002-<commandId>.enc",
      "seq": 2,
      "commandId": "<uuid-v4>",
      "prevCommandHash": "<hash>",
      "envelopeSha256": "<sha256 hex>"
    }
  ],
  "blobs": [
    {
      "blobId": "<uuid-v4>",
      "path": "blobs/<2ch>/<blobId>.enc",
      "fileHmacHex": "<HMAC-SHA256(K_hmac, unencrypted blob bytes)>",
      "byteSize": 1234,
      "paddedByteSize": 65536
    }
  ],
  "manifestHmacB64": "<HMAC-SHA256(K_meta_mac, JCS(object without manifestHmacB64))>"
}
```

### 5.3 `heads/head-<deviceId>-<seq_10pad>-<uuid>.json`

```json
{
  "format": "HLV2-HEAD",
  "version": 2,
  "householdId": "<uuid-v4>",
  "deviceId": "<device-id>",
  "headId": "<uuid-v4>",
  "seq": 3,
  "commandHash": "<envelope_sha256>",
  "createdAt": "<ISO-8601 UTC>",
  "headHmacB64": "<HMAC-SHA256(K_meta_mac, JCS(object without headHmacB64))>"
}
```

### 5.4 `Kind = 1` Command Payload (`VaultCommandPayloadV2`)

```json
{
  "format": "HLV2-CMD",
  "version": 2,
  "householdId": "<uuid-v4>",
  "commandId": "<uuid-v4>",
  "deviceId": "<device-id>",
  "seq": 2,
  "prevCommandHash": "<prior envelope_sha256 or CHECKPOINT_GENESIS:<sha256>>",
  "commandType": "RecordPayment",
  "createdAt": "<ISO-8601 UTC>",
  "writeSet": [
    { "op": "insert", "table": "payment_transactions", "pk": { "id": "p1" }, "after": { "...": "..." } },
    { "op": "update", "table": "expenses", "pk": { "id": "e1" }, "before": { "...": "..." }, "after": { "...": "..." } },
    { "op": "delete", "table": "document_links", "pk": { "id": "dl1" }, "before": { "...": "..." } }
  ]
}
```

* Replay MUST apply `writeSet` entries strictly in array order inside one SQLite transaction per command, using parameterized SQL identifiers validated against the schema allowlist.
* `recovered_ledger.sqlite` MUST NOT contain `inboxPrivKeyX25519B64`, `HMK`, or derived vault subkeys.

---

## 6. Independent Verification Vectors

Canonical cross-language vectors live in `packages/core/src/crypto/vectors/hlv2-v2-vectors.json` and are verified identically by:
* TypeScript / Node: `packages/core/src/__tests__/hlv2Vectors.test.ts`
* Python 3.11+: `python tools/recover_vault.py --verify-vectors packages/core/src/crypto/vectors/hlv2-v2-vectors.json`
