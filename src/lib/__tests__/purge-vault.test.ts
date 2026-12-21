import { describe, expect, it } from 'vitest';
import { HOUSEHOLD_DATA_TABLES, purgeAllHouseholdData } from '@/lib/vault/purgeVault';

function createMockSupabase(storageItems: Record<string, Array<{ name: string; id: string | null }>>) {
  const deletedTables: Array<{ table: string; col: string; val: string }> = [];
  const removedPaths: string[] = [];

  const mock = {
    storage: {
      from: () => ({
        list: async (folder: string) => ({
          data: storageItems[folder] ?? [],
          error: null,
        }),
        remove: async (paths: string[]) => {
          removedPaths.push(...paths);
          return { data: paths, error: null };
        },
      }),
    },
    from: (table: string) => ({
      delete: () => ({
        eq: async (col: string, val: string) => {
          deletedTables.push({ table, col, val });
          return { error: null };
        },
      }),
    }),
  };

  return {
    supabase: mock as unknown as Parameters<typeof purgeAllHouseholdData>[0],
    deletedTables,
    removedPaths,
  };
}

describe('purgeAllHouseholdData (Danger Zone)', () => {
  it('deletes all phi-vault blobs (including nested folders) and clears all household data tables while keeping account', async () => {
    const { supabase, deletedTables, removedPaths } = createMockSupabase({
      'hh-1': [
        { name: 'doc1.enc', id: 'obj-1' },
        { name: 'plans', id: null },
      ],
      'hh-1/plans': [{ name: 'sbc.enc', id: 'obj-2' }],
    });

    const result = await purgeAllHouseholdData(supabase, 'hh-1', {
      deleteHouseholdAndVault: false,
    });

    expect(removedPaths).toEqual(['hh-1/doc1.enc', 'hh-1/plans/sbc.enc']);
    expect(result.deletedStorageObjects).toBe(2);
    expect(result.deletedHousehold).toBe(false);
    expect(result.clearedTables).toEqual([...HOUSEHOLD_DATA_TABLES]);
    expect(deletedTables.map((d) => d.table)).toEqual([...HOUSEHOLD_DATA_TABLES]);
    expect(deletedTables.every((d) => d.col === 'household_id' && d.val === 'hh-1')).toBe(true);
  });

  it('also removes passkeys, security profile, and household row when deleteHouseholdAndVault is true', async () => {
    const { supabase, deletedTables } = createMockSupabase({});

    const result = await purgeAllHouseholdData(supabase, 'hh-2', {
      deleteHouseholdAndVault: true,
      userId: 'user-9',
    });

    expect(result.deletedHousehold).toBe(true);
    expect(result.clearedTables).toContain('user_vault_passkeys');
    expect(result.clearedTables).toContain('user_security_profile');
    expect(result.clearedTables).toContain('households');

    const lastThree = deletedTables.slice(-3);
    expect(lastThree).toEqual([
      { table: 'user_vault_passkeys', col: 'user_id', val: 'user-9' },
      { table: 'user_security_profile', col: 'user_id', val: 'user-9' },
      { table: 'households', col: 'id', val: 'hh-2' },
    ]);
  });
});
