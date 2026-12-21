import type { SupabaseClient } from '@supabase/supabase-js';

export const HOUSEHOLD_DATA_TABLES = [
  'hsa_distribution_lines',
  'hsa_distributions',
  'payment_allocations',
  'encrypted_documents',
  'pending_inbox',
  'payment_transactions',
  'clinical_encounters',
  'insurance_plans',
  'connected_portals',
  'longitudinal_metrics',
  'local_ai_insights',
] as const;

export interface PurgeVaultOptions {
  /** When true, also deletes passkeys, user_security_profile, and the household row itself. */
  deleteHouseholdAndVault?: boolean;
  userId?: string;
}

export interface PurgeVaultResult {
  deletedStorageObjects: number;
  clearedTables: string[];
  deletedHousehold: boolean;
}

async function listAllStoragePathsInFolder(
  supabase: SupabaseClient,
  bucket: string,
  folderPath: string,
): Promise<string[]> {
  const paths: string[] = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(folderPath, {
      limit,
      offset,
      sortBy: { column: 'name', order: 'asc' },
    });
    if (error) {
      throw new Error(`Failed to list ${bucket}/${folderPath}: ${error.message}`);
    }
    const items = data ?? [];
    if (items.length === 0) break;

    for (const item of items) {
      if (!item.name) continue;
      const fullPath = `${folderPath}/${item.name}`;
      // Supabase returns id === null for nested virtual folders
      if (item.id === null) {
        const nested = await listAllStoragePathsInFolder(supabase, bucket, fullPath);
        paths.push(...nested);
      } else {
        paths.push(fullPath);
      }
    }

    if (items.length < limit) break;
    offset += limit;
  }

  return paths;
}

/**
 * Permanently deletes all stored household data and encrypted blobs in Supabase.
 * Respects foreign-key dependency order and household RLS policies.
 */
export async function purgeAllHouseholdData(
  supabase: SupabaseClient,
  householdId: string,
  options: PurgeVaultOptions = {},
): Promise<PurgeVaultResult> {
  if (!householdId) {
    throw new Error('Missing householdId for data purge.');
  }

  // 1. Delete all encrypted document blobs in private `phi-vault` storage
  const storagePaths = await listAllStoragePathsInFolder(supabase, 'phi-vault', householdId);
  let deletedStorageObjects = 0;
  for (let i = 0; i < storagePaths.length; i += 100) {
    const batch = storagePaths.slice(i, i + 100);
    const { error: rmErr } = await supabase.storage.from('phi-vault').remove(batch);
    if (rmErr) {
      throw new Error(`Failed to remove encrypted storage objects: ${rmErr.message}`);
    }
    deletedStorageObjects += batch.length;
  }

  // 2. Delete all rows across household data tables in FK-safe order
  const clearedTables: string[] = [];
  for (const table of HOUSEHOLD_DATA_TABLES) {
    const { error } = await supabase.from(table).delete().eq('household_id', householdId);
    if (error) {
      throw new Error(`Failed to clear table ${table}: ${error.message}`);
    }
    clearedTables.push(table);
  }

  // 3. Optionally nuke passkeys, security profile, and the household itself
  let deletedHousehold = false;
  if (options.deleteHouseholdAndVault) {
    if (options.userId) {
      const { error: pkErr } = await supabase
        .from('user_vault_passkeys')
        .delete()
        .eq('user_id', options.userId);
      if (pkErr) {
        throw new Error(`Failed to delete passkeys: ${pkErr.message}`);
      }
      clearedTables.push('user_vault_passkeys');

      const { error: profErr } = await supabase
        .from('user_security_profile')
        .delete()
        .eq('user_id', options.userId);
      if (profErr) {
        throw new Error(`Failed to delete security profile: ${profErr.message}`);
      }
      clearedTables.push('user_security_profile');
    }

    const { error: hhErr } = await supabase.from('households').delete().eq('id', householdId);
    if (hhErr) {
      throw new Error(`Failed to delete household: ${hhErr.message}`);
    }
    clearedTables.push('households');
    deletedHousehold = true;
  }

  return {
    deletedStorageObjects,
    clearedTables,
    deletedHousehold,
  };
}

/**
 * Clears all HealthLedger Vault client-side preferences and session state from this browser.
 */
export function clearLocalDeviceStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    const localKeys = Object.keys(window.localStorage);
    for (const key of localKeys) {
      if (key.startsWith('hl_') || key.startsWith('healthledger')) {
        window.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage access errors
  }
  try {
    const sessionKeys = Object.keys(window.sessionStorage);
    for (const key of sessionKeys) {
      if (key.startsWith('hl_') || key.startsWith('healthledger')) {
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage access errors
  }
}
