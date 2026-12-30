import { describe, expect, it } from 'vitest';
import {
  bootstrapHouseholdLedger,
  compensateImportBatch,
  inspectBatchRevertConflicts,
  MemoryExternalTrustStore,
  MemoryVaultStorageAdapter,
  type RowMutation,
  VaultEngine,
} from '../index';
import { NodeSqliteDriver } from '../node';

const T = '2026-04-01T00:00:00Z';
const FAST_ARGON2 = { memoryKiB: 8192, iterations: 1, parallelism: 1 };

async function makeEngine() {
  const storage = new MemoryVaultStorageAdapter();
  const trustStore = new MemoryExternalTrustStore();
  const { engine } = await VaultEngine.createNew({
    storage, trustStore, sqliteFactory: (b) => new NodeSqliteDriver(b),
    deviceId: 'win-1', householdName: 'Batch Test', passphrase: 'pw', argon2: FAST_ARGON2, createdAt: T,
  });
  await bootstrapHouseholdLedger(engine, {
    personId: 'per1', displayName: 'Alice', hsaAccountId: 'hsa1',
    custodianName: 'Fidelity', hsaOpenedDate: '2025-01-01', createdAt: T,
  });
  return engine;
}

describe('M1 Multi-Part CompensateImportBatch & Complex Topological Shapes', () => {
  it('reverts a 1,550-row chunked import across multiple parts and resumes cleanly after mid-revert crash', async () => {
    const engine = await makeEngine();
    const batchId = 'b_large';
    const writeSet: RowMutation[] = [
      {
        op: 'insert', table: 'import_batches', pk: { id: batchId },
        after: { id: batchId, source_type: 'csv', description: '1550 rows', item_count: 1550, created_at: T },
      },
    ];
    for (let i = 0; i < 1550; i++) {
      const id = `e_bulk_${i}`;
      writeSet.push({
        op: 'insert', table: 'expenses', pk: { id },
        after: {
          id, person_id: 'per1', plan_year: 2026,
          service_start_date: '2026-03-01', service_end_date: '2026-03-01', expense_incurred_date: '2026-03-01',
          payee_or_provider: `Clinic ${i % 10}`, expense_kind: 'medical_claim', category: 'doctor_clinic',
          description: `Bulk row ${i}`, allowed_cents: 1000, base_obligation_cents: 1000,
          hsa_eligibility: 'eligible', import_batch_id: batchId, created_at: T, updated_at: T,
        },
      });
    }

    const importCmds = await engine.commitChunkedWriteSet({
      commandType: 'ImportBatchChunk',
      batchId,
      writeSet,
    });
    expect(importCmds.length).toBe(16); // 1551 mutations / 100 per chunk

    // Crash after committing part 7 of 16
    await expect(
      compensateImportBatch(engine, batchId, {
        nowIso: '2026-04-02T00:00:00Z',
        onAfterPartCommitted: (partIndex) => {
          if (partIndex === 7) throw new Error('CRASH_AFTER_PART_7');
        },
      }),
    ).rejects.toThrow('CRASH_AFTER_PART_7');

    // Batch MUST NOT be marked reverted yet!
    const midBatch = engine.db.queryOne<{ reverted_at: string | null }>(
      `SELECT reverted_at FROM import_batches WHERE id = ?`, [batchId],
    );
    expect(midBatch?.reverted_at).toBeNull();
    const midRemaining = engine.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM expenses WHERE import_batch_id = ? AND deleted_at IS NULL`, [batchId],
    );
    expect(midRemaining?.cnt).toBe(850); // 1550 - 700 = 850 remaining

    // Resume from part 8 to final completion!
    const resumed = await compensateImportBatch(engine, batchId, { nowIso: '2026-04-02T00:01:00Z' });
    expect(resumed.resumedFromPart).toBe(8);
    expect(resumed.partCount).toBe(16);

    const endBatch = engine.db.queryOne<{ reverted_at: string | null }>(
      `SELECT reverted_at FROM import_batches WHERE id = ?`, [batchId],
    );
    expect(endBatch?.reverted_at).not.toBeNull();
    const endRemaining = engine.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM expenses WHERE import_batch_id = ? AND deleted_at IS NULL`, [batchId],
    );
    expect(endRemaining?.cnt).toBe(0);
    engine.close();
  }, 20_000);

  it('reverts itemized, refund, HSA-card-correction, and reallocation+replacement batch shapes through command engine', async () => {
    const engine = await makeEngine();
    const b1 = 'b_complex';
    await engine.commitCommand({
      commandType: 'SeedComplexBatch',
      writeSet: [
        { op: 'insert', table: 'import_batches', pk: { id: b1 }, after: { id: b1, source_type: 'pdf', description: 'all 4 shapes', created_at: T } },
        // Itemized expense + eligible item
        { op: 'insert', table: 'expenses', pk: { id: 'e1' }, after: { id: 'e1', person_id: 'per1', plan_year: 2026, service_start_date: '2026-03-01', service_end_date: '2026-03-01', expense_incurred_date: '2026-03-01', payee_or_provider: 'C1', expense_kind: 'medical_claim', category: 'doctor_clinic', description: 'itemized', allowed_cents: 10000, base_obligation_cents: 10000, hsa_eligibility: 'eligible', import_batch_id: b1, created_at: T, updated_at: T } },
        { op: 'insert', table: 'expense_items', pk: { id: 'it1' }, after: { id: 'it1', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 10000, hsa_eligibility: 'eligible', import_batch_id: b1 } },
        // Ineligible expense paid with HSA card + card correction
        { op: 'insert', table: 'expenses', pk: { id: 'e2' }, after: { id: 'e2', person_id: 'per1', plan_year: 2026, service_start_date: '2026-03-01', service_end_date: '2026-03-01', expense_incurred_date: '2026-03-01', payee_or_provider: 'C2', expense_kind: 'otc_item', category: 'other', description: 'inelig', allowed_cents: 10000, base_obligation_cents: 10000, hsa_eligibility: 'ineligible', import_batch_id: b1, created_at: T, updated_at: T } },
        { op: 'insert', table: 'payment_transactions', pk: { id: 'p1' }, after: { id: 'p1', payment_date: '2026-03-02', payee: 'C1', total_paid_cents: 10000, import_source: 'm', import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'payment_allocations', pk: { id: 'a1' }, after: { id: 'a1', payment_id: 'p1', expense_id: 'e1', expense_item_id: 'it1', allocation_type: 'payment', allocated_cents: 10000, import_batch_id: b1, created_at: T } },
        // Refund child payment
        { op: 'insert', table: 'payment_transactions', pk: { id: 'r1' }, after: { id: 'r1', payment_date: '2026-03-05', payee: 'C1', total_paid_cents: -2000, refund_of_payment_id: 'p1', import_source: 'm', import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'payment_allocations', pk: { id: 'ar1' }, after: { id: 'ar1', payment_id: 'r1', expense_id: 'e1', allocation_type: 'refund', allocated_cents: -2000, import_batch_id: b1, created_at: T } },
        // HSA card swipe + card correction
        { op: 'insert', table: 'payment_transactions', pk: { id: 'pc' }, after: { id: 'pc', payment_date: '2026-03-02', payee: 'C2', total_paid_cents: 10000, paid_directly_with_hsa: 1, hsa_account_id: 'hsa1', import_source: 'm', import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'payment_allocations', pk: { id: 'ac' }, after: { id: 'ac', payment_id: 'pc', expense_id: 'e2', allocation_type: 'payment', allocated_cents: 10000, import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'hsa_distribution_corrections', pk: { id: 'cc1' }, after: { id: 'cc1', hsa_card_payment_id: 'pc', expense_id: 'e2', correction_type: 'nonqualified_taxable', amount_cents: 10000, correction_date: '2026-04-01', custodian_status: 'pending', import_batch_id: b1, created_at: T } },
        // Reallocation + replacement line onto d1
        { op: 'insert', table: 'hsa_distributions', pk: { id: 'd1' }, after: { id: 'd1', hsa_account_id: 'hsa1', tax_year: 2026, distribution_date: '2026-04-01', total_cents: 10000, import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'hsa_distribution_lines', pk: { id: 'l1' }, after: { id: 'l1', distribution_id: 'd1', expense_id: 'e1', expense_item_id: 'it1', allocation_id: 'a1', amount_cents: 10000, import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'hsa_distribution_corrections', pk: { id: 'c_rel' }, after: { id: 'c_rel', distribution_id: 'd1', correction_type: 'reallocate_out', amount_cents: 10000, correction_date: '2026-04-02', custodian_status: 'pending', import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'hsa_correction_allocations', pk: { id: 'ca1' }, after: { id: 'ca1', correction_id: 'c_rel', distribution_line_id: 'l1', amount_cents: 10000, import_batch_id: b1, created_at: T } },
        { op: 'insert', table: 'hsa_distribution_lines', pk: { id: 'l2' }, after: { id: 'l2', distribution_id: 'd1', expense_id: 'e2', allocation_id: 'ac', amount_cents: 10000, import_batch_id: b1, created_at: T } },
      ],
    });

    // Default refuses reverting a batch that contains a custodian HSA distribution
    expect(inspectBatchRevertConflicts(engine.db, b1).length).toBeGreaterThan(0);
    await expect(compensateImportBatch(engine, b1)).rejects.toThrow(/BATCH_REVERT_CONFLICT/);

    // Explicit allowDistributionRevert runs the full 16-step topological revert cleanly!
    const res = await compensateImportBatch(engine, b1, { allowDistributionRevert: true, maxMutationsPerPart: 4 });
    expect(res.partCount).toBeGreaterThan(1);
    const activeExp = engine.db.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM expenses WHERE deleted_at IS NULL`);
    expect(activeExp?.cnt).toBe(0);
    engine.close();
  });

  it('refuses reverting a payment batch when a later batch holds an active card correction', async () => {
    const engine = await makeEngine();
    await engine.commitCommand({
      commandType: 'SeedCrossBatch',
      writeSet: [
        { op: 'insert', table: 'import_batches', pk: { id: 'b2' }, after: { id: 'b2', source_type: 'csv', description: 'pay', created_at: T } },
        { op: 'insert', table: 'import_batches', pk: { id: 'b3' }, after: { id: 'b3', source_type: 'manual', description: 'corr', created_at: T } },
        { op: 'insert', table: 'expenses', pk: { id: 'e3' }, after: { id: 'e3', person_id: 'per1', plan_year: 2026, service_start_date: '2026-03-01', service_end_date: '2026-03-01', expense_incurred_date: '2026-03-01', payee_or_provider: 'P', expense_kind: 'otc_item', category: 'other', description: 'x', allowed_cents: 5000, base_obligation_cents: 5000, hsa_eligibility: 'ineligible', import_batch_id: 'b2', created_at: T, updated_at: T } },
        { op: 'insert', table: 'payment_transactions', pk: { id: 'pc2' }, after: { id: 'pc2', payment_date: '2026-03-02', payee: 'P', total_paid_cents: 5000, paid_directly_with_hsa: 1, hsa_account_id: 'hsa1', import_source: 'm', import_batch_id: 'b2', created_at: T } },
        { op: 'insert', table: 'payment_allocations', pk: { id: 'ac2' }, after: { id: 'ac2', payment_id: 'pc2', expense_id: 'e3', allocation_type: 'payment', allocated_cents: 5000, import_batch_id: 'b2', created_at: T } },
        { op: 'insert', table: 'hsa_distribution_corrections', pk: { id: 'cc2' }, after: { id: 'cc2', hsa_card_payment_id: 'pc2', expense_id: 'e3', correction_type: 'nonqualified_taxable', amount_cents: 5000, correction_date: '2026-04-01', custodian_status: 'pending', import_batch_id: 'b3', created_at: T } },
      ],
    });
    await expect(compensateImportBatch(engine, 'b2')).rejects.toThrow(/BATCH_REVERT_CONFLICT/);
    engine.close();
  });
});
