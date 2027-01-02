/**
 * `@supabase/supabase-js` implementation of `CloudSyncTransportV2` (`M5a`).
 * Uses `persistSession: false` so auth tokens never leak into browser localStorage;
 * callers supply runtime `{ syncUrl, publishableKey }` with zero hardcoded URLs or keys.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { KeyringJsonV6 } from '../crypto/keyring';
import {
  type CloudHouseholdRowV2,
  type CloudPendingInboxRowV2,
  type CloudSyncTransportV2,
  type CloudVaultCheckpointRowV2,
  type CloudVaultCommandRowV2,
  PHI_VAULT_BUCKET,
  type PushVaultCommandInputV2,
  type PushVaultCommandsResultV2,
  validateSyncUrlV2,
} from './syncTypesV2';

export interface CreateSupabaseTransportParams {
  syncUrl: string;
  publishableKey: string;
  auth:
    | { mode: 'password'; email: string; password: string }
    | { mode: 'session'; accessToken: string; refreshToken?: string };
}

export interface SupabaseTransportSession {
  transport: CloudSyncTransportV2;
  accessToken: string;
  refreshToken: string;
  userId: string;
}

function throwIfError(error: { message: string } | null, context: string): void {
  if (error) {
    throw new Error(`${context}: ${error.message}`);
  }
}

export function wrapSupabaseClientAsTransport(client: SupabaseClient): CloudSyncTransportV2 {
  const listRecursive = async (prefix: string): Promise<string[]> => {
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
    const results: string[] = [];
    const pageLimit = 1000;
    let offset = 0;

    while (true) {
      const { data, error } = await client.storage.from(PHI_VAULT_BUCKET).list(cleanPrefix, {
        limit: pageLimit,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (error) {
        // Missing prefix returns empty list in some environments
        if (/not found/i.test(error.message)) return results;
        throw new Error(`storage.list(${cleanPrefix}): ${error.message}`);
      }
      const entries = data ?? [];
      for (const entry of entries) {
        const full = cleanPrefix ? `${cleanPrefix}/${entry.name}` : entry.name;
        if (entry.id === null) {
          // Folder entry in Supabase Storage list response
          const nested = await listRecursive(full);
          results.push(...nested);
        } else {
          results.push(full);
        }
      }
      if (entries.length < pageLimit) break;
      offset += entries.length;
    }
    return results;
  };

  return {
    async getHousehold(householdId: string): Promise<CloudHouseholdRowV2 | null> {
      const { data, error } = await client
        .from('households')
        .select('id, latest_seq, latest_command_hash, keyring_version, keyring_json, inbox_pubkey_x25519, updated_at')
        .eq('id', householdId.toLowerCase())
        .maybeSingle();
      throwIfError(error, 'households.select');
      if (!data) return null;
      return {
        id: String(data.id).toLowerCase(),
        latestSeq: Number(data.latest_seq),
        latestCommandHash: String(data.latest_command_hash),
        keyringVersion: Number(data.keyring_version),
        keyring: data.keyring_json as KeyringJsonV6,
        inboxPubKeyX25519B64: String(data.inbox_pubkey_x25519),
        updatedAt: data.updated_at ? String(data.updated_at) : undefined,
      };
    },

    async bootstrapHousehold(params): Promise<void> {
      const { error } = await client.rpc('bootstrap_household', {
        p_id: params.householdId.toLowerCase(),
        p_genesis: params.genesisHash,
        p_keyring: params.keyring,
        p_inbox_pk: params.inboxPubKeyX25519B64,
      });
      throwIfError(error, 'rpc.bootstrap_household');
    },

    async updateKeyring(params): Promise<void> {
      const { error } = await client.rpc('update_keyring', {
        p_id: params.householdId.toLowerCase(),
        p_expected: params.expectedVersion,
        p_keyring: params.keyring,
      });
      throwIfError(error, 'rpc.update_keyring');
    },

    async pushVaultCommands(params: {
      householdId: string;
      commands: PushVaultCommandInputV2[];
    }): Promise<PushVaultCommandsResultV2> {
      const { data, error } = await client.rpc('push_vault_commands', {
        p_household_id: params.householdId.toLowerCase(),
        p_commands: params.commands,
      });
      throwIfError(error, 'rpc.push_vault_commands');
      const res = data as Record<string, unknown>;
      return {
        latest_seq: Number(res.latest_seq),
        latest_command_hash: String(res.latest_command_hash),
        accepted: Number(res.accepted),
      };
    },

    async listVaultCommands(params): Promise<CloudVaultCommandRowV2[]> {
      const limit = params.limit ?? 500;
      const { data, error } = await client
        .from('vault_commands')
        .select('household_id, seq, command_id, prev_command_hash, envelope_sha256, envelope_b64, created_at')
        .eq('household_id', params.householdId.toLowerCase())
        .gt('seq', params.afterSeq)
        .order('seq', { ascending: true })
        .limit(limit);
      throwIfError(error, 'vault_commands.select');
      return (data ?? []).map((row) => ({
        householdId: String(row.household_id).toLowerCase(),
        seq: Number(row.seq),
        commandId: String(row.command_id).toLowerCase(),
        prevCommandHash: String(row.prev_command_hash),
        envelopeSha256: String(row.envelope_sha256),
        envelopeB64: String(row.envelope_b64),
        createdAt: row.created_at ? String(row.created_at) : undefined,
      }));
    },

    async listVaultCheckpoints(householdId: string): Promise<CloudVaultCheckpointRowV2[]> {
      const { data, error } = await client
        .from('vault_checkpoints')
        .select('household_id, checkpoint_id, seq, command_chain_hash, storage_path, sha256_hex, byte_size, created_at')
        .eq('household_id', householdId.toLowerCase())
        .order('seq', { ascending: false });
      throwIfError(error, 'vault_checkpoints.select');
      return (data ?? []).map((row) => ({
        householdId: String(row.household_id).toLowerCase(),
        checkpointId: String(row.checkpoint_id).toLowerCase(),
        seq: Number(row.seq),
        commandChainHash: String(row.command_chain_hash),
        storagePath: String(row.storage_path),
        sha256Hex: String(row.sha256_hex),
        byteSize: Number(row.byte_size),
        createdAt: row.created_at ? String(row.created_at) : undefined,
      }));
    },

    async upsertVaultCheckpoint(row: CloudVaultCheckpointRowV2): Promise<void> {
      const { error } = await client.from('vault_checkpoints').upsert(
        {
          household_id: row.householdId.toLowerCase(),
          checkpoint_id: row.checkpointId.toLowerCase(),
          seq: row.seq,
          command_chain_hash: row.commandChainHash,
          storage_path: row.storagePath,
          sha256_hex: row.sha256Hex,
          byte_size: row.byteSize,
        },
        { onConflict: 'household_id,checkpoint_id' },
      );
      throwIfError(error, 'vault_checkpoints.upsert');
    },

    async deleteVaultCheckpoint(householdId: string, checkpointId: string): Promise<void> {
      const { error } = await client
        .from('vault_checkpoints')
        .delete()
        .eq('household_id', householdId.toLowerCase())
        .eq('checkpoint_id', checkpointId.toLowerCase());
      throwIfError(error, 'vault_checkpoints.delete');
    },

    async listPendingInbox(householdId: string, status = 'pending'): Promise<CloudPendingInboxRowV2[]> {
      const { data, error } = await client
        .from('pending_inbox')
        .select('id, household_id, storage_path, padded_byte_size, status, created_at')
        .eq('household_id', householdId.toLowerCase())
        .eq('status', status)
        .order('created_at', { ascending: true });
      throwIfError(error, 'pending_inbox.select');
      return (data ?? []).map((row) => ({
        id: String(row.id).toLowerCase(),
        householdId: String(row.household_id).toLowerCase(),
        storagePath: String(row.storage_path),
        paddedByteSize: Number(row.padded_byte_size),
        status: row.status as 'pending' | 'processed' | 'dismissed',
        createdAt: String(row.created_at),
      }));
    },

    async insertPendingInbox(row): Promise<void> {
      const { error } = await client.from('pending_inbox').insert({
        id: row.id.toLowerCase(),
        household_id: row.householdId.toLowerCase(),
        storage_path: row.storagePath,
        padded_byte_size: row.paddedByteSize,
        status: row.status,
      });
      throwIfError(error, 'pending_inbox.insert');
    },

    async updatePendingInboxStatus(householdId, inboxId, status): Promise<void> {
      const { error } = await client
        .from('pending_inbox')
        .update({ status })
        .eq('household_id', householdId.toLowerCase())
        .eq('id', inboxId.toLowerCase());
      throwIfError(error, 'pending_inbox.update');
    },

    async uploadStorageObject(storagePath, bytes, opts): Promise<void> {
      const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
      copy.set(bytes);
      const { error } = await client.storage.from(PHI_VAULT_BUCKET).upload(storagePath, copy, {
        upsert: opts?.upsert ?? false,
        contentType: opts?.contentType ?? 'application/octet-stream',
      });
      if (error && !opts?.upsert && /already exists|duplicate/i.test(error.message)) {
        return;
      }
      throwIfError(error, `storage.upload(${storagePath})`);
    },

    async downloadStorageObject(storagePath): Promise<Uint8Array<ArrayBuffer> | null> {
      const { data, error } = await client.storage.from(PHI_VAULT_BUCKET).download(storagePath);
      if (error) {
        if (/not found|404/i.test(error.message)) return null;
        throw new Error(`storage.download(${storagePath}): ${error.message}`);
      }
      if (!data) return null;
      const buf = await data.arrayBuffer();
      return new Uint8Array(buf);
    },

    async deleteStorageObjects(storagePaths): Promise<void> {
      if (storagePaths.length === 0) return;
      const { error } = await client.storage.from(PHI_VAULT_BUCKET).remove(storagePaths);
      throwIfError(error, 'storage.remove');
    },

    listStoragePaths: listRecursive,
  };
}

export async function createSupabaseJsSyncTransportV2(
  params: CreateSupabaseTransportParams,
): Promise<SupabaseTransportSession> {
  const syncUrl = validateSyncUrlV2(params.syncUrl);
  const publishableKey = params.publishableKey.trim();
  if (!publishableKey) throw new Error('PUBLISHABLE_KEY_REQUIRED');

  const client = createClient(syncUrl, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  if (params.auth.mode === 'password') {
    const { data, error } = await client.auth.signInWithPassword({
      email: params.auth.email.trim(),
      password: params.auth.password,
    });
    if (error || !data.session || !data.user) {
      throw new Error(`SUPABASE_SIGN_IN_FAILED: ${error?.message ?? 'no session returned'}`);
    }
    return {
      transport: wrapSupabaseClientAsTransport(client),
      accessToken: data.session.access_token,
      refreshToken: data.session.refresh_token,
      userId: data.user.id,
    };
  }

  const { data, error } = await client.auth.setSession({
    access_token: params.auth.accessToken,
    refresh_token: params.auth.refreshToken ?? '',
  });
  if (error || !data.session || !data.user) {
    throw new Error(`SUPABASE_SESSION_INVALID: ${error?.message ?? 'no active session'}`);
  }
  return {
    transport: wrapSupabaseClientAsTransport(client),
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token,
    userId: data.user.id,
  };
}
