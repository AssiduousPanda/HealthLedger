/**
 * Faithful in-memory simulation of `supabase-v2/migrations/0001_v2_sync.sql` (`PG1`-`PG7`).
 * Enforces single-household-per-project exclusive claiming, optimistic `update_keyring`,
 * 52-byte `HLV2` header & SHA-256 verification, idempotent retries, `HASH_OR_SEQ_CONFLICT`,
 * `anon` denial, and crash-safe UUID Storage folder RLS checks.
 */

import { base64ToBytes, bytesToHex, sha256Hex } from '../../crypto/bytes';
import type { KeyringJsonV6 } from '../../crypto/keyring';
import type {
  CloudHouseholdRowV2,
  CloudPendingInboxRowV2,
  CloudSyncTransportV2,
  CloudVaultCheckpointRowV2,
  CloudVaultCommandRowV2,
  PushVaultCommandInputV2,
  PushVaultCommandsResultV2,
} from '../../sync/syncTypesV2';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidToBytes16(uuid: string): Uint8Array {
  const hex = uuid.replaceAll('-', '').toLowerCase();
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class InMemorySupabaseV2Backend {
  readonly households = new Map<string, CloudHouseholdRowV2>();
  readonly members = new Set<string>(); // `${hhId}:${userId}`
  readonly commands = new Map<string, CloudVaultCommandRowV2[]>(); // hhId -> rows
  readonly checkpoints = new Map<string, Map<string, CloudVaultCheckpointRowV2>>(); // hhId -> chkId -> row
  readonly pendingInbox = new Map<string, CloudPendingInboxRowV2>(); // inboxId -> row
  readonly storage = new Map<string, Uint8Array<ArrayBuffer>>(); // bucket:path -> bytes

  private isMember(hhId: string, userId: string | null): boolean {
    if (!userId) return false;
    return this.members.has(`${hhId.toLowerCase()}:${userId}`);
  }

  private assertStorageAccess(userId: string | null, bucketId: string, storagePath: string): void {
    if (!userId) throw new Error('permission denied');
    if (bucketId !== 'phi-vault') {
      throw new Error('new row violates row-level security policy for table "objects"');
    }
    const firstFolder = storagePath.split('/')[0] ?? '';
    if (!UUID_RE.test(firstFolder)) {
      throw new Error('new row violates row-level security policy for table "objects"');
    }
    if (!this.isMember(firstFolder, userId)) {
      throw new Error('new row violates row-level security policy for table "objects"');
    }
  }

  createTransport(userId: string | null, bucketId = 'phi-vault'): CloudSyncTransportV2 {
    const assertAuth = () => {
      if (!userId) throw new Error('permission denied');
    };

    const assertMember = (hhId: string) => {
      assertAuth();
      if (!this.isMember(hhId, userId)) {
        throw new Error('ACCESS_DENIED');
      }
    };

    const listOwnCheckpoints = (hhId: string): CloudVaultCheckpointRowV2[] => {
      const map = this.checkpoints.get(hhId.toLowerCase());
      return map ? [...map.values()].sort((a, b) => b.seq - a.seq) : [];
    };

    return {
      getHousehold: async (householdId: string): Promise<CloudHouseholdRowV2 | null> => {
        assertAuth();
        const hh = householdId.toLowerCase();
        if (!this.isMember(hh, userId)) return null;
        const row = this.households.get(hh);
        return row ? { ...row, keyring: structuredClone(row.keyring) } : null;
      },

      bootstrapHousehold: async (params): Promise<void> => {
        assertAuth();
        const hh = params.householdId.toLowerCase();
        for (const existingId of this.households.keys()) {
          if (existingId !== hh) {
            throw new Error('PROJECT_ALREADY_CLAIMED');
          }
        }
        if (this.households.has(hh)) {
          if (!this.isMember(hh, userId)) {
            throw new Error('PROJECT_ALREADY_CLAIMED');
          }
          return;
        }
        this.households.set(hh, {
          id: hh,
          latestSeq: 0,
          latestCommandHash: params.genesisHash,
          keyringVersion: 1,
          keyring: structuredClone(params.keyring),
          inboxPubKeyX25519B64: params.inboxPubKeyX25519B64,
          updatedAt: new Date().toISOString(),
        });
        this.members.add(`${hh}:${userId}`);
        this.commands.set(hh, []);
        this.checkpoints.set(hh, new Map());
      },

      updateKeyring: async (params): Promise<void> => {
        const hh = params.householdId.toLowerCase();
        assertMember(hh);
        const row = this.households.get(hh);
        if (!row || row.keyringVersion !== params.expectedVersion) {
          throw new Error('KEYRING_VERSION_CONFLICT');
        }
        const nextKr = structuredClone(params.keyring) as KeyringJsonV6;
        row.keyring = nextKr;
        if (nextKr.inboxPubKeyX25519B64) {
          row.inboxPubKeyX25519B64 = nextKr.inboxPubKeyX25519B64;
        }
        row.keyringVersion = params.expectedVersion + 1;
        row.updatedAt = new Date().toISOString();
      },

      pushVaultCommands: async (params: {
        householdId: string;
        commands: PushVaultCommandInputV2[];
      }): Promise<PushVaultCommandsResultV2> => {
        const hh = params.householdId.toLowerCase();
        assertMember(hh);
        if (!Array.isArray(params.commands) || params.commands.length > 100) {
          throw new Error('INVALID_COMMAND_BATCH_SIZE');
        }
        const row = this.households.get(hh);
        if (!row) throw new Error('HOUSEHOLD_NOT_FOUND');

        const list = this.commands.get(hh) ?? [];
        const sorted = [...params.commands].sort((a, b) => a.seq - b.seq);
        const staged: CloudVaultCommandRowV2[] = [];
        let nextSeq = row.latestSeq;
        let lastHash = row.latestCommandHash;
        let accepted = 0;

        for (const cmd of sorted) {
          const raw = base64ToBytes(cmd.envelope_b64);
          if (raw.byteLength < 68 || raw.byteLength > 1_048_576) {
            throw new Error('INVALID_ENVELOPE_SIZE');
          }
          const magicOk =
            raw[0] === 0x48 &&
            raw[1] === 0x4c &&
            raw[2] === 0x56 &&
            raw[3] === 0x32 &&
            raw[4] === 2 &&
            raw[5] === 1;
          if (!magicOk) {
            throw new Error('INVALID_HLV2_HEADER');
          }
          const hdrHh = raw.subarray(8, 24);
          const hdrCmd = raw.subarray(24, 40);
          if (
            !bytesEqual(hdrHh, uuidToBytes16(hh)) ||
            !bytesEqual(hdrCmd, uuidToBytes16(cmd.command_id))
          ) {
            throw new Error('ENVELOPE_IDENTITY_MISMATCH');
          }
          const actualSha = await sha256Hex(raw);
          if (actualSha !== cmd.envelope_sha256.toLowerCase()) {
            throw new Error('ENVELOPE_HASH_MISMATCH');
          }

          const cmdId = cmd.command_id.toLowerCase();
          const existing =
            list.find((c) => c.commandId === cmdId) ?? staged.find((c) => c.commandId === cmdId);
          if (existing) {
            if (existing.envelopeSha256 !== actualSha || existing.seq !== cmd.seq) {
              throw new Error('COMMAND_ID_PAYLOAD_MISMATCH');
            }
          } else {
            if (cmd.seq !== nextSeq + 1 || cmd.prev_command_hash !== lastHash) {
              throw new Error(
                `HASH_OR_SEQ_CONFLICT:latest_seq=${nextSeq},latest_hash=${lastHash}`,
              );
            }
            staged.push({
              householdId: hh,
              seq: cmd.seq,
              commandId: cmdId,
              prevCommandHash: cmd.prev_command_hash,
              envelopeSha256: actualSha,
              envelopeB64: cmd.envelope_b64,
              createdAt: new Date().toISOString(),
            });
            nextSeq = cmd.seq;
            lastHash = actualSha;
            accepted += 1;
          }
        }

        list.push(...staged);
        this.commands.set(hh, list);
        row.latestSeq = nextSeq;
        row.latestCommandHash = lastHash;
        row.updatedAt = new Date().toISOString();

        return { latest_seq: nextSeq, latest_command_hash: lastHash, accepted };
      },

      listVaultCommands: async (params): Promise<CloudVaultCommandRowV2[]> => {
        const hh = params.householdId.toLowerCase();
        assertAuth();
        if (!this.isMember(hh, userId)) return [];
        const limit = params.limit ?? 500;
        return (this.commands.get(hh) ?? [])
          .filter((c) => c.seq > params.afterSeq)
          .sort((a, b) => a.seq - b.seq)
          .slice(0, limit);
      },

      listVaultCheckpoints: async (householdId: string): Promise<CloudVaultCheckpointRowV2[]> => {
        const hh = householdId.toLowerCase();
        assertAuth();
        if (!this.isMember(hh, userId)) return [];
        return listOwnCheckpoints(hh);
      },

      upsertVaultCheckpoint: async (row: CloudVaultCheckpointRowV2): Promise<void> => {
        const hh = row.householdId.toLowerCase();
        assertMember(hh);
        let map = this.checkpoints.get(hh);
        if (!map) {
          map = new Map();
          this.checkpoints.set(hh, map);
        }
        map.set(row.checkpointId.toLowerCase(), {
          ...row,
          householdId: hh,
          checkpointId: row.checkpointId.toLowerCase(),
        });
      },

      deleteVaultCheckpoint: async (householdId: string, checkpointId: string): Promise<void> => {
        const hh = householdId.toLowerCase();
        assertMember(hh);
        this.checkpoints.get(hh)?.delete(checkpointId.toLowerCase());
      },

      listPendingInbox: async (householdId: string, status = 'pending'): Promise<CloudPendingInboxRowV2[]> => {
        const hh = householdId.toLowerCase();
        assertAuth();
        if (!this.isMember(hh, userId)) return [];
        return [...this.pendingInbox.values()].filter(
          (i) => i.householdId === hh && i.status === status,
        );
      },

      insertPendingInbox: async (row): Promise<void> => {
        const hh = row.householdId.toLowerCase();
        assertMember(hh);
        this.pendingInbox.set(row.id.toLowerCase(), {
          ...row,
          id: row.id.toLowerCase(),
          householdId: hh,
          createdAt: new Date().toISOString(),
        });
      },

      updatePendingInboxStatus: async (householdId, inboxId, status): Promise<void> => {
        const hh = householdId.toLowerCase();
        assertMember(hh);
        const item = this.pendingInbox.get(inboxId.toLowerCase());
        if (item && item.householdId === hh) {
          item.status = status;
        }
      },

      uploadStorageObject: async (storagePath, bytes, opts): Promise<void> => {
        this.assertStorageAccess(userId, bucketId, storagePath);
        const key = `${bucketId}:${storagePath}`;
        if (!opts?.upsert && this.storage.has(key)) return;
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        this.storage.set(key, copy);
      },

      downloadStorageObject: async (storagePath): Promise<Uint8Array<ArrayBuffer> | null> => {
        this.assertStorageAccess(userId, bucketId, storagePath);
        const found = this.storage.get(`${bucketId}:${storagePath}`);
        if (!found) return null;
        const copy = new Uint8Array(new ArrayBuffer(found.byteLength));
        copy.set(found);
        return copy;
      },

      deleteStorageObjects: async (storagePaths): Promise<void> => {
        for (const p of storagePaths) {
          this.assertStorageAccess(userId, bucketId, p);
          this.storage.delete(`${bucketId}:${p}`);
        }
      },

      listStoragePaths: async (prefix: string): Promise<string[]> => {
        assertAuth();
        const clean = prefix.replace(/^\/+|\/+$/g, '');
        const firstFolder = clean.split('/')[0] ?? '';
        if (firstFolder && (!UUID_RE.test(firstFolder) || !this.isMember(firstFolder, userId))) {
          return [];
        }
        const out: string[] = [];
        for (const k of this.storage.keys()) {
          if (!k.startsWith(`${bucketId}:`)) continue;
          const rel = k.slice(bucketId.length + 1);
          if (!clean || rel.startsWith(clean)) out.push(rel);
        }
        return out.sort();
      },
    };
  }
}

export function buildMinimalInvalidHeaderEnvelope(hhId: string, cmdId: string): string {
  const bytes = new Uint8Array(68);
  bytes.set([0x48, 0x4c, 0x56, 0x32, 2, 2, 0, 0], 0); // wrong kind=2 instead of 1
  bytes.set(uuidToBytes16(hhId), 8);
  bytes.set(uuidToBytes16(cmdId), 24);
  return Buffer.from(bytes).toString('base64');
}

export function bytesToHexDigest(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}
