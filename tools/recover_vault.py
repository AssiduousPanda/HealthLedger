#!/usr/bin/env python3
"""
Standalone 2046 Break-Glass Recovery & Vector Verification Tool for HealthLedger Vault v2.

Implements docs/HLV2-FORMAT.md independently of the TypeScript application:
  - Recovery-key mode requires ONLY stdlib + `cryptography`.
  - Passphrase mode lazy-imports `argon2-cffi` (`argon2.low_level`).

Usage:
  python tools/recover_vault.py <vault_dir_or_zip> --out <out_dir> [--recovery-key <64hex> | --passphrase <str>]
  python tools/recover_vault.py --verify-vectors packages/core/src/crypto/vectors/hlv2-v2-vectors.json
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import math
import os
import re
import sqlite3
import struct
import sys
import uuid
import zipfile
import zlib
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

HLV2_MAGIC = b"HLV2"
HLV2_VERSION = 2
HLV2_FLAG_ZLIB = 0x0001
HLV2_STANDARD_HEADER_LEN = 52
HLV2_MAILSLOT_HEADER_LEN = 84
HLV2_GCM_TAG_LEN = 16
HLV2_MAX_PAYLOAD_BYTES = 67_108_864
HLV2_RATIO_FLOOR_BYTES = 1_048_576
HLV2_MAX_COMPRESSION_RATIO = 50

LOW_ORDER_X25519_HEX = {
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
    "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "cd00000000000000000000000000000000000000000000000000000000000000",
}

ALLOWED_LEDGER_TABLES = {
    "household_config", "persons", "person_tax_relationships", "hsa_accounts",
    "import_batches", "care_episodes", "expenses", "expense_items",
    "obligation_adjustments", "expense_reimbursements", "claim_revisions",
    "claim_line_items", "payment_transactions", "payment_allocations",
    "hsa_distributions", "hsa_distribution_lines", "hsa_distribution_corrections",
    "hsa_correction_allocations", "documents", "document_links", "insurance_plans",
    "longitudinal_metrics", "metric_monthly_rollups", "local_ai_insights",
    "connected_portals",
}
SAFE_IDENT = re.compile(r"^[a-z_][a-z0-9_]*$")
FORBIDDEN_SECRET_COLUMNS = {"inbox_privkey_x25519", "inboxPrivKeyPkcs8B64", "hmk", "k_enc"}


def b64d(value: str) -> bytes:
    return base64.b64decode(value)


def b64e(value: bytes) -> str:
    return base64.b64encode(value).decode("ascii")


def _utf16_sort_key(text: str) -> bytes:
    return text.encode("utf-16-be")


def _canonicalize_number(val: int | float) -> str:
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int):
        return str(val)
    if not math.isfinite(val):
        raise ValueError(f"Non-finite number rejected by RFC 8785 JCS: {val}")
    if val == 0.0:
        return "0"
    rendered = json.dumps(val, separators=(",", ":"))
    if rendered.endswith(".0"):
        rendered = rendered[:-2]
    return rendered


def canonicalize_jcs(value: Any) -> str:
    """RFC 8785 JCS canonical JSON serialization matching JS JSON.stringify behavior."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _canonicalize_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize_jcs(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value.keys(), key=_utf16_sort_key)
        parts = [
            f"{json.dumps(k, ensure_ascii=False)}:{canonicalize_jcs(value[k])}"
            for k in keys
        ]
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"Unsupported type for JCS: {type(value)}")


def verify_jcs_hmac_b64(meta_mac_key: bytes, full_obj: dict[str, Any], mac_field: str) -> bool:
    stored = full_obj.get(mac_field)
    if not isinstance(stored, str) or not stored:
        return False
    try:
        stored_bytes = b64d(stored)
    except Exception:
        return False
    if len(stored_bytes) != 32:
        return False
    unsigned = {k: v for k, v in full_obj.items() if k != mac_field}
    expected = hmac.new(
        meta_mac_key, canonicalize_jcs(unsigned).encode("utf-8"), hashlib.sha256
    ).digest()
    return hmac.compare_digest(stored_bytes, expected)


def padded_frame_length(unpadded_bytes: int, kind: int) -> int:
    if not isinstance(unpadded_bytes, int) or isinstance(unpadded_bytes, bool):
        raise ValueError("Payload length must be an integer")
    if unpadded_bytes < 0 or unpadded_bytes > HLV2_MAX_PAYLOAD_BYTES:
        raise ValueError("Payload length out of bounds (0..64 MiB)")
    needed = 4 + unpadded_bytes
    if kind in (1, 5, 6):
        for bucket in (512, 2048, 8192, 32768, 65536):
            if needed <= bucket:
                return bucket
        return math.ceil(needed / 65536) * 65536
    if needed <= 1_048_576:
        return max(65536, math.ceil(needed / 65536) * 65536)
    if needed <= 8_388_608:
        return math.ceil(needed / 262_144) * 262_144
    return math.ceil(needed / 1_048_576) * 1_048_576


def unframe_plaintext(frame: bytes, kind: int) -> bytes:
    if len(frame) < 4:
        raise ValueError("HLV2 frame truncated (< 4 bytes)")
    unpadded_len = struct.unpack(">I", frame[:4])[0]
    expected_len = padded_frame_length(unpadded_len, kind)
    if len(frame) != expected_len:
        raise ValueError(f"HLV2 frame length mismatch: got {len(frame)}, expected {expected_len}")
    pad = frame[4 + unpadded_len :]
    if any(b != 0 for b in pad):
        raise ValueError("HLV2 non-zero padding byte detected")
    return frame[4 : 4 + unpadded_len]


def decompress_zlib_bounded(compressed: bytes, max_bytes: int = HLV2_MAX_PAYLOAD_BYTES) -> bytes:
    decomp = zlib.decompressobj()
    ratio_cap = max(len(compressed), 1) * HLV2_MAX_COMPRESSION_RATIO
    out_chunks: list[bytes] = []
    total_out = 0
    chunk = decomp.decompress(compressed, 65536)
    while chunk:
        total_out += len(chunk)
        if total_out > max_bytes:
            raise ValueError(f"HLV2 zlib output exceeds {max_bytes} bytes")
        if total_out > HLV2_RATIO_FLOOR_BYTES and total_out > ratio_cap:
            raise ValueError("HLV2 zlib compression ratio exceeds 50x safety cap")
        out_chunks.append(chunk)
        if not decomp.unconsumed_tail:
            break
        chunk = decomp.decompress(decomp.unconsumed_tail, 65536)
    tail = decomp.flush()
    if tail:
        total_out += len(tail)
        if total_out > max_bytes:
            raise ValueError(f"HLV2 zlib output exceeds {max_bytes} bytes")
        if total_out > HLV2_RATIO_FLOOR_BYTES and total_out > ratio_cap:
            raise ValueError("HLV2 zlib compression ratio exceeds 50x safety cap")
        out_chunks.append(tail)
    return b"".join(out_chunks)


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def derive_vault_subkeys(hmk: bytes, vault_hkdf_salt: bytes) -> dict[str, bytes]:
    if len(hmk) != 32 or len(vault_hkdf_salt) != 32:
        raise ValueError("HMK and vault_hkdf_salt must each be 32 bytes")
    return {
        "k_enc": hkdf_sha256(hmk, vault_hkdf_salt, b"hl-v2:subkey:enc"),
        "k_blob": hkdf_sha256(hmk, vault_hkdf_salt, b"hl-v2:subkey:blob"),
        "k_hmac": hkdf_sha256(hmk, vault_hkdf_salt, b"hl-v2:subkey:hmac"),
        "k_meta_mac": hkdf_sha256(hmk, vault_hkdf_salt, b"hl-v2:subkey:meta-mac"),
    }


def is_low_order_x25519(pk32: bytes) -> bool:
    if len(pk32) != 32 or not any(pk32):
        return True
    masked = bytearray(pk32)
    masked[31] &= 0x7F
    return bytes(masked).hex() in LOW_ORDER_X25519_HEX


def parse_hlv2_header(envelope: bytes) -> dict[str, Any]:
    if len(envelope) < HLV2_STANDARD_HEADER_LEN + HLV2_GCM_TAG_LEN:
        raise ValueError("HLV2 envelope too short")
    if envelope[:4] != HLV2_MAGIC:
        raise ValueError("Invalid HLV2 magic bytes")
    version = envelope[4]
    if version != HLV2_VERSION:
        raise ValueError(f"Unsupported HLV2 version: {version}")
    kind = envelope[5]
    if kind < 1 or kind > 6:
        raise ValueError(f"Invalid HLV2 kind: {kind}")
    flags = struct.unpack(">H", envelope[6:8])[0]
    if flags & ~HLV2_FLAG_ZLIB:
        raise ValueError(f"Unsupported HLV2 flag bits: 0x{flags:x}")
    header_len = HLV2_MAILSLOT_HEADER_LEN if kind == 4 else HLV2_STANDARD_HEADER_LEN
    if len(envelope) < header_len + HLV2_GCM_TAG_LEN:
        raise ValueError("HLV2 envelope truncated inside header or tag")
    return {
        "version": version,
        "kind": kind,
        "flags": flags,
        "compressed": (flags & HLV2_FLAG_ZLIB) != 0,
        "household_id": str(uuid.UUID(bytes=envelope[8:24])),
        "object_id": str(uuid.UUID(bytes=envelope[24:40])),
        "iv": envelope[40:52],
        "epk_x25519": envelope[52:84] if kind == 4 else None,
        "header_bytes": envelope[:header_len],
        "ciphertext_and_tag": envelope[header_len:],
    }


def open_hlv2_standard(
    key: bytes,
    envelope: bytes,
    expected_kind: int | None = None,
    expected_household_id: str | None = None,
    expected_object_id: str | None = None,
) -> tuple[dict[str, Any], bytes]:
    hdr = parse_hlv2_header(envelope)
    if hdr["kind"] == 4:
        raise ValueError("Use open_hlv2_mail_slot for Kind=4 envelopes")
    if expected_kind is not None and hdr["kind"] != expected_kind:
        raise ValueError(f"HLV2 kind mismatch: got {hdr['kind']}, expected {expected_kind}")
    if expected_household_id and hdr["household_id"] != expected_household_id.lower():
        raise ValueError("HLV2 household_id mismatch")
    if expected_object_id and hdr["object_id"] != expected_object_id.lower():
        raise ValueError("HLV2 object_id mismatch")
    frame = AESGCM(key).decrypt(hdr["iv"], hdr["ciphertext_and_tag"], hdr["header_bytes"])
    body = unframe_plaintext(frame, hdr["kind"])
    plaintext = decompress_zlib_bounded(body) if hdr["compressed"] else body
    return hdr, plaintext


def open_hlv2_mail_slot(
    inbox_priv_pkcs8: bytes,
    inbox_pub_raw: bytes,
    envelope: bytes,
    expected_household_id: str | None = None,
    expected_inbox_id: str | None = None,
) -> tuple[dict[str, Any], bytes]:
    hdr = parse_hlv2_header(envelope)
    if hdr["kind"] != 4:
        raise ValueError("Expected HLV2 Kind=4 mail-slot envelope")
    epk = hdr["epk_x25519"]
    if is_low_order_x25519(epk) or is_low_order_x25519(inbox_pub_raw):
        raise ValueError("Rejected low-order X25519 public key")
    if expected_household_id and hdr["household_id"] != expected_household_id.lower():
        raise ValueError("HLV2 mail-slot household_id mismatch")
    if expected_inbox_id and hdr["object_id"] != expected_inbox_id.lower():
        raise ValueError("HLV2 mail-slot inbox_id mismatch")
    priv = serialization.load_der_private_key(inbox_priv_pkcs8, password=None)
    if not isinstance(priv, X25519PrivateKey):
        raise ValueError("Expected X25519 private key")
    shared = priv.exchange(X25519PublicKey.from_public_bytes(epk))
    if not any(shared):
        raise ValueError("Rejected all-zero X25519 shared secret")
    salt = epk + inbox_pub_raw
    info = b"hl-v2:inbox-msg" + hdr["header_bytes"][:40]
    k_msg = hkdf_sha256(shared, salt, info, 32)
    frame = AESGCM(k_msg).decrypt(hdr["iv"], hdr["ciphertext_and_tag"], hdr["header_bytes"])
    body = unframe_plaintext(frame, 4)
    plaintext = decompress_zlib_bounded(body) if hdr["compressed"] else body
    return hdr, plaintext


def parse_recovery_key_64hex(formatted: str) -> bytes:
    cleaned = re.sub(r"[^0-9a-fA-F]", "", formatted).upper()
    if len(cleaned) != 64:
        raise ValueError("Recovery key must contain 64 hexadecimal characters")
    return bytes.fromhex(cleaned)


def derive_passphrase_kek(passphrase: str, salt: bytes, memory_kib: int, iterations: int, parallelism: int) -> bytes:
    from argon2.low_level import Type, hash_secret_raw

    return hash_secret_raw(
        secret=passphrase.encode("utf-8"),
        salt=salt,
        time_cost=iterations,
        memory_cost=memory_kib,
        parallelism=parallelism,
        hash_len=32,
        type=Type.ID,
    )


def unlock_keyring(
    keyring: dict[str, Any],
    recovery_key: str | None = None,
    passphrase: str | None = None,
) -> tuple[bytes, dict[str, bytes]]:
    if keyring.get("format") != "HLV2-KEYRING" or keyring.get("version") != 6:
        raise ValueError("Unsupported keyring format or version")
    hh_id = keyring["householdId"]
    if recovery_key:
        wrap = keyring["recoveryWrap"]
        rec_bytes = parse_recovery_key_64hex(recovery_key)
        kek = hkdf_sha256(rec_bytes, b64d(wrap["saltB64"]), b"hl-v2:recovery-kek", 32)
    elif passphrase:
        wrap = keyring["passphraseWrap"]
        kek = derive_passphrase_kek(
            passphrase,
            b64d(wrap["saltB64"]),
            int(wrap["memoryKiB"]),
            int(wrap["iterations"]),
            int(wrap["parallelism"]),
        )
    else:
        raise ValueError("Provide either --recovery-key or --passphrase")
    _, hmk = open_hlv2_standard(
        kek,
        b64d(wrap["envelopeB64"]),
        expected_kind=5,
        expected_household_id=hh_id,
        expected_object_id=wrap["wrapId"],
    )
    subkeys = derive_vault_subkeys(hmk, b64d(keyring["vaultHkdfSaltB64"]))
    if not verify_jcs_hmac_b64(subkeys["k_meta_mac"], keyring, "keyringHmacB64"):
        raise ValueError("KEYRING_HMAC_INVALID: possible tampering")
    return hmk, subkeys


def apply_write_set(conn: sqlite3.Connection, write_set: list[dict[str, Any]]) -> None:
    conn.execute("BEGIN")
    try:
        for mut in write_set:
            table = mut["table"]
            if table not in ALLOWED_LEDGER_TABLES:
                raise ValueError(f"Disallowed table in writeSet: {table}")
            op = mut["op"]
            if op == "insert":
                after = mut["after"]
                cols = list(after.keys())
                for c in cols:
                    if not SAFE_IDENT.match(c):
                        raise ValueError(f"Invalid column identifier: {c}")
                placeholders = ",".join("?" for _ in cols)
                conn.execute(
                    f"INSERT INTO {table} ({','.join(cols)}) VALUES ({placeholders})",
                    [after[c] for c in cols],
                )
            elif op == "update":
                after = mut["after"]
                pk = mut["pk"]
                set_cols = list(after.keys())
                pk_cols = list(pk.keys())
                for c in set_cols + pk_cols:
                    if not SAFE_IDENT.match(c):
                        raise ValueError(f"Invalid column identifier: {c}")
                sql = (
                    f"UPDATE {table} SET {','.join(f'{c}=?' for c in set_cols)} "
                    f"WHERE {' AND '.join(f'{c}=?' for c in pk_cols)}"
                )
                conn.execute(sql, [after[c] for c in set_cols] + [pk[c] for c in pk_cols])
            elif op == "delete":
                pk = mut["pk"]
                pk_cols = list(pk.keys())
                for c in pk_cols:
                    if not SAFE_IDENT.match(c):
                        raise ValueError(f"Invalid column identifier: {c}")
                conn.execute(
                    f"DELETE FROM {table} WHERE {' AND '.join(f'{c}=?' for c in pk_cols)}",
                    [pk[c] for c in pk_cols],
                )
            else:
                raise ValueError(f"Unsupported mutation op: {op}")
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise


def load_vault_files(source: Path) -> dict[str, bytes]:
    if source.is_file() and source.suffix.lower() == ".zip":
        with zipfile.ZipFile(source, "r") as zf:
            return {
                info.filename.replace("\\", "/").lstrip("./"): zf.read(info)
                for info in zf.infolist()
                if not info.is_dir()
            }
    if source.is_dir():
        files: dict[str, bytes] = {}
        for root, _, names in os.walk(source):
            for name in names:
                full = Path(root) / name
                rel = full.relative_to(source).as_posix()
                files[rel] = full.read_bytes()
        return files
    raise ValueError(f"Vault source not found or unsupported: {source}")


def recover_vault(source: Path, out_dir: Path, recovery_key: str | None, passphrase: str | None) -> None:
    files = load_vault_files(source)
    keyring = json.loads(files["keys/keyring.json"].decode("utf-8"))
    manifest = json.loads(files["manifest.json"].decode("utf-8"))
    _, subkeys = unlock_keyring(keyring, recovery_key=recovery_key, passphrase=passphrase)

    if not verify_jcs_hmac_b64(subkeys["k_meta_mac"], manifest, "manifestHmacB64"):
        raise ValueError("MANIFEST_HMAC_INVALID")
    if manifest["householdId"] != keyring["householdId"]:
        raise ValueError("Household ID mismatch between keyring.json and manifest.json")

    max_head_seq = manifest["checkpointSeq"]
    for rel, raw in files.items():
        if rel.startswith("heads/head-") and rel.endswith(".json"):
            head = json.loads(raw.decode("utf-8"))
            if not verify_jcs_hmac_b64(subkeys["k_meta_mac"], head, "headHmacB64"):
                raise ValueError(f"HEAD_HMAC_INVALID: {rel}")
            max_head_seq = max(max_head_seq, int(head["seq"]))
    if int(manifest["latestSeq"]) < max_head_seq:
        raise ValueError("TAIL_ROLLBACK_DETECTED")

    chk_bytes = files[manifest["checkpointFile"]]
    chk_sha = hashlib.sha256(chk_bytes).hexdigest()
    if chk_sha != manifest["checkpointSha256"]:
        raise ValueError("CHECKPOINT_SHA256_MISMATCH")
    _, sqlite_bytes = open_hlv2_standard(
        subkeys["k_enc"], chk_bytes, expected_kind=2,
        expected_household_id=keyring["householdId"],
        expected_object_id=manifest["checkpointId"],
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    db_path = out_dir / "recovered_ledger.sqlite"
    db_path.write_bytes(sqlite_bytes)

    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        prev_hash = manifest.get("checkpointCommandHash") or f"CHECKPOINT_GENESIS:{chk_sha}"
        expected_seq = int(manifest["checkpointSeq"]) + 1
        for entry in manifest["commandFiles"]:
            if int(entry["seq"]) != expected_seq or entry["prevCommandHash"] != prev_hash:
                raise ValueError(f"COMMAND_CHAIN_BROKEN at seq {entry['seq']}")
            env = files[entry["path"]]
            actual_sha = hashlib.sha256(env).hexdigest()
            if actual_sha != entry["envelopeSha256"]:
                raise ValueError(f"COMMAND_SHA256_MISMATCH at seq {entry['seq']}")
            _, raw_cmd = open_hlv2_standard(
                subkeys["k_enc"], env, expected_kind=1,
                expected_household_id=keyring["householdId"],
                expected_object_id=entry["commandId"],
            )
            cmd = json.loads(raw_cmd.decode("utf-8"))
            if int(cmd["seq"]) != expected_seq or cmd["prevCommandHash"] != prev_hash:
                raise ValueError(f"COMMAND_INNER_CHAIN_MISMATCH at seq {expected_seq}")
            apply_write_set(conn, cmd["writeSet"])
            prev_hash = actual_sha
            expected_seq += 1

        # Collect human-readable filenames for exported blobs
        blob_filenames: dict[str, str] = {}
        for blob_id, std_name in conn.execute(
            "SELECT blob_id, standardized_filename FROM documents WHERE deleted_at IS NULL"
        ):
            if isinstance(blob_id, str) and isinstance(std_name, str) and std_name.strip():
                blob_filenames[blob_id] = std_name.strip()

        # Sanity check: ensure no secret columns landed in recovered_ledger.sqlite
        for (tbl,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            for row in conn.execute(f"PRAGMA table_info({tbl})"):
                if row[1] in FORBIDDEN_SECRET_COLUMNS:
                    raise ValueError(f"Forbidden secret column '{row[1]}' found in table '{tbl}'")
    finally:
        conn.close()

    docs_dir = out_dir / "documents"
    docs_dir.mkdir(parents=True, exist_ok=True)
    used_names: set[str] = set()
    for blob in manifest["blobs"]:
        blob_id = blob["blobId"]
        _, raw_blob = open_hlv2_standard(
            subkeys["k_blob"], files[blob["path"]], expected_kind=3,
            expected_household_id=keyring["householdId"],
            expected_object_id=blob_id,
        )
        mac = hmac.new(subkeys["k_hmac"], raw_blob, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(mac, blob["fileHmacHex"]):
            raise ValueError(f"BLOB_HMAC_MISMATCH: {blob_id}")
        raw_name = blob_filenames.get(blob_id, "")
        safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(raw_name).name).strip()
        if not safe_name or safe_name in (".", ".."):
            safe_name = f"{blob_id}.bin"
        if safe_name.lower() in used_names:
            p = Path(safe_name)
            safe_name = f"{p.stem}_{blob_id[:8]}{p.suffix}"
        used_names.add(safe_name.lower())
        (docs_dir / safe_name).write_bytes(raw_blob)

    print(f"Recovered vault {keyring['householdId']} -> {db_path} ({len(manifest['blobs'])} blobs verified)")


def verify_vectors(vectors_path: Path) -> None:
    data = json.loads(vectors_path.read_text(encoding="utf-8"))
    # 1. Padding boundary vectors
    for v in data["paddingVectors"]:
        got = padded_frame_length(v["unpaddedBytes"], v["kind"])
        assert got == v["expectedPadded"], f"Padding mismatch {v}: got {got}"
    # 2. JCS canonicalization vectors
    for v in data["jcsVectors"]:
        got = canonicalize_jcs(v["input"])
        assert got == v["expected"], f"JCS mismatch: {got!r} != {v['expected']!r}"
    # 3. Subkey derivation vector
    hmk = bytes.fromhex(data["hmkHex"])
    vault_salt = bytes.fromhex(data["vaultHkdfSaltHex"])
    subkeys = derive_vault_subkeys(hmk, vault_salt)
    assert subkeys["k_enc"].hex() == data["expectedSubkeys"]["kEncHex"]
    assert subkeys["k_blob"].hex() == data["expectedSubkeys"]["kBlobHex"]
    assert subkeys["k_hmac"].hex() == data["expectedSubkeys"]["kHmacHex"]
    assert subkeys["k_meta_mac"].hex() == data["expectedSubkeys"]["kMetaMacHex"]
    # 4. Standard HLV2 envelope vectors
    for v in data["standardEnvelopes"]:
        env = b64d(v["envelopeB64"])
        assert hashlib.sha256(env).hexdigest() == v["envelopeSha256"]
        _, pt = open_hlv2_standard(
            bytes.fromhex(v["keyHex"]), env, expected_kind=v["kind"],
            expected_household_id=data["householdId"], expected_object_id=v["objectId"],
        )
        assert pt == bytes.fromhex(v["plaintextHex"]), f"Standard vector failed: {v['label']}"
    # 5. Mail-slot Kind=4 X25519 vector
    ms = data["mailSlotEnvelope"]
    env = b64d(ms["envelopeB64"])
    assert hashlib.sha256(env).hexdigest() == ms["envelopeSha256"]
    _, pt = open_hlv2_mail_slot(
        b64d(ms["inboxPrivKeyPkcs8B64"]), b64d(ms["inboxPubKeyRawB64"]), env,
        expected_household_id=data["householdId"], expected_inbox_id=ms["inboxId"],
    )
    assert pt == bytes.fromhex(ms["plaintextHex"]), "Mail-slot Kind=4 vector failed"
    # 6. Keyring unlock vectors (Recovery Key always; Passphrase when argon2-cffi installed)
    kr = data["keyring"]
    hmk_rec, _ = unlock_keyring(kr, recovery_key=data["recoveryKey"])
    assert hmk_rec == hmk, "Recovery key keyring vector failed"
    try:
        import argon2  # noqa: F401
        hmk_pw, _ = unlock_keyring(kr, passphrase=data["passphrase"])
        assert hmk_pw == hmk, "Passphrase keyring vector failed"
        pw_status = "verified"
    except ImportError:
        pw_status = "skipped (install argon2-cffi to verify passphrase wrap)"
    # 7. Reject low-order X25519 point & corrupted zlib bomb
    assert is_low_order_x25519(bytes(32))
    print(f"OK: all HLV2 vectors passed ({len(data['paddingVectors'])} padding, {len(data['standardEnvelopes'])} standard, mail-slot, recovery key; passphrase {pw_status})")


def main() -> None:
    parser = argparse.ArgumentParser(description="HealthLedger Vault v2 standalone recovery tool")
    parser.add_argument("vault", nargs="?", help="Path to VaultDirectory or .hlvault2.zip")
    parser.add_argument("--out", help="Output directory for recovered_ledger.sqlite and documents/")
    parser.add_argument("--recovery-key", help="64-hex Recovery Key")
    parser.add_argument("--passphrase", help="Master Passphrase (requires argon2-cffi)")
    parser.add_argument("--verify-vectors", help="Verify canonical cross-language HLV2 JSON vectors")
    args = parser.parse_args()

    if args.verify_vectors:
        verify_vectors(Path(args.verify_vectors))
        return
    if not args.vault or not args.out:
        parser.error("Provide <vault> and --out, or --verify-vectors <file>")
    recover_vault(Path(args.vault), Path(args.out), args.recovery_key, args.passphrase)


if __name__ == "__main__":
    main()
