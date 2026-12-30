/**
 * Dependency-safe, multi-part, crash-resumable CompensateImportBatch (`M1`, §6.2 & R6_2).
 *
 * Exact topological revert order:
 *   document_links -> documents -> unreferenced/replacement hsa_distribution_lines ->
 *   hsa_correction_allocations -> hsa_distribution_corrections -> remaining hsa_distribution_lines ->
 *   hsa_distributions -> payment_allocations -> refund payment_transactions ->
 *   parent payment_transactions -> claim_revisions (restoring superseded_by_revision_id) ->
 *   expense_reimbursements -> obligation_adjustments -> expense_items -> expenses -> care_episodes.
 *
 * Only the final part (partIndex === partCount) sets import_batches.reverted_at.
 */

import type { RowMutation } from '../recovery/offlineVault';
import {
  HLV2_MAX_CHUNK_MUTATIONS,
  HLV2_MAX_COMMAND_UNPADDED_BYTES,
  splitMutationsIntoChunks,
  type VaultEngine,
} from './commandEngine';
import type { SqliteDriver } from './sqliteDriver';

export interface BatchRevertConflict {
  reason: string;
  table: string;
  id: string;
}

export interface CompensateBatchOptions {
  allowDistributionRevert?: boolean;
  maxMutationsPerPart?: number;
  nowIso?: string;
  /** Fault-injection hook invoked after each committed part. */
  onAfterPartCommitted?: (partIndex: number, partCount: number) => void;
}

export function inspectBatchRevertConflicts(
  db: SqliteDriver,
  batchId: string,
  options?: { allowDistributionRevert?: boolean },
): BatchRevertConflict[] {
  const conflicts: BatchRevertConflict[] = [];

  if (!options?.allowDistributionRevert) {
    const dists = db.queryAll<{ id: string }>(
      `SELECT id FROM hsa_distributions WHERE import_batch_id = ? AND deleted_at IS NULL`,
      [batchId],
    );
    for (const d of dists) {
      conflicts.push({
        reason: 'Batch contains a custodian HSA distribution (record a correction instead)',
        table: 'hsa_distributions',
        id: d.id,
      });
    }
  }

  // Later un-reverted card corrections targeting a payment created in this batch
  const cardCorrs = db.queryAll<{ id: string }>(
    `SELECT c.id FROM hsa_distribution_corrections c
     JOIN payment_transactions p ON p.id = c.hsa_card_payment_id
     WHERE p.import_batch_id = ? AND p.deleted_at IS NULL
       AND c.deleted_at IS NULL AND (c.import_batch_id IS NULL OR c.import_batch_id <> ?)`,
    [batchId, batchId],
  );
  for (const c of cardCorrs) {
    conflicts.push({
      reason: 'Active HSA card correction from another batch references a payment in this batch',
      table: 'hsa_distribution_corrections',
      id: c.id,
    });
  }

  // Later un-reverted distribution lines referencing an allocation or expense in this batch
  const extLines = db.queryAll<{ id: string }>(
    `SELECT l.id FROM hsa_distribution_lines l
     LEFT JOIN expenses e ON e.id = l.expense_id
     LEFT JOIN payment_allocations pa ON pa.id = l.allocation_id
     WHERE l.deleted_at IS NULL AND (l.import_batch_id IS NULL OR l.import_batch_id <> ?)
       AND ((e.import_batch_id = ? AND e.deleted_at IS NULL) OR (pa.import_batch_id = ? AND pa.deleted_at IS NULL))`,
    [batchId, batchId, batchId],
  );
  for (const l of extLines) {
    conflicts.push({
      reason: 'Active HSA distribution line from another batch depends on an expense/allocation in this batch',
      table: 'hsa_distribution_lines',
      id: l.id,
    });
  }

  // Later un-reverted refunds referencing a parent payment in this batch
  const extRefunds = db.queryAll<{ id: string }>(
    `SELECT r.id FROM payment_transactions r
     JOIN payment_transactions p ON p.id = r.refund_of_payment_id
     WHERE p.import_batch_id = ? AND p.deleted_at IS NULL
       AND r.deleted_at IS NULL AND (r.import_batch_id IS NULL OR r.import_batch_id <> ?)`,
    [batchId, batchId],
  );
  for (const r of extRefunds) {
    conflicts.push({
      reason: 'Active refund from another batch references a payment in this batch',
      table: 'payment_transactions',
      id: r.id,
    });
  }

  return conflicts;
}

function buildTopologicalSoftDeleteMutations(
  db: SqliteDriver,
  batchId: string,
  nowIso: string,
): RowMutation[] {
  const muts: RowMutation[] = [];
  const softDeleteRows = (table: string, sql: string, params: string[]) => {
    const rows = db.queryAll<{ id: string }>(sql, params);
    for (const r of rows) {
      muts.push({ op: 'update', table, pk: { id: r.id }, after: { deleted_at: nowIso } });
    }
  };

  softDeleteRows('document_links', `SELECT id FROM document_links WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('documents', `SELECT id FROM documents WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);

  // 1) Unreferenced / replacement distribution lines first (frees reallocate_out capacity!)
  softDeleteRows(
    'hsa_distribution_lines',
    `SELECT l.id FROM hsa_distribution_lines l
     WHERE l.import_batch_id = ? AND l.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM hsa_correction_allocations a
         JOIN hsa_distribution_corrections c ON c.id = a.correction_id
         WHERE a.distribution_line_id = l.id AND a.deleted_at IS NULL AND c.deleted_at IS NULL
       )
     ORDER BY l.id`,
    [batchId],
  );

  // 2) Correction allocations & corrections next
  softDeleteRows('hsa_correction_allocations', `SELECT id FROM hsa_correction_allocations WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('hsa_distribution_corrections', `SELECT id FROM hsa_distribution_corrections WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);

  // 3) Remaining distribution lines (those referenced by this batch's now-reverted corrections) & distributions
  softDeleteRows('hsa_distribution_lines', `SELECT id FROM hsa_distribution_lines WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('hsa_distributions', `SELECT id FROM hsa_distributions WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);

  // 4) Payment allocations -> refund child payments -> parent payments
  softDeleteRows('payment_allocations', `SELECT id FROM payment_allocations WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows(
    'payment_transactions',
    `SELECT id FROM payment_transactions WHERE import_batch_id = ? AND deleted_at IS NULL AND refund_of_payment_id IS NOT NULL ORDER BY id`,
    [batchId],
  );
  softDeleteRows(
    'payment_transactions',
    `SELECT id FROM payment_transactions WHERE import_batch_id = ? AND deleted_at IS NULL AND refund_of_payment_id IS NULL ORDER BY id`,
    [batchId],
  );

  // 5) Clear superseded_by_revision_id on surviving prior-batch revisions pointing to this batch's revisions
  const priorSuperseded = db.queryAll<{ id: string }>(
    `SELECT p.id FROM claim_revisions p
     JOIN claim_revisions n ON n.id = p.superseded_by_revision_id
     WHERE n.import_batch_id = ? AND (p.import_batch_id IS NULL OR p.import_batch_id <> ?)
       AND p.deleted_at IS NULL ORDER BY p.id`,
    [batchId, batchId],
  );
  for (const r of priorSuperseded) {
    muts.push({
      op: 'update',
      table: 'claim_revisions',
      pk: { id: r.id },
      after: { superseded_by_revision_id: null },
    });
  }

  softDeleteRows('claim_revisions', `SELECT id FROM claim_revisions WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('expense_reimbursements', `SELECT id FROM expense_reimbursements WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('obligation_adjustments', `SELECT id FROM obligation_adjustments WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('expense_items', `SELECT id FROM expense_items WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('expenses', `SELECT id FROM expenses WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);
  softDeleteRows('care_episodes', `SELECT id FROM care_episodes WHERE import_batch_id = ? AND deleted_at IS NULL ORDER BY id`, [batchId]);

  return muts;
}

export async function compensateImportBatch(
  engine: VaultEngine,
  batchId: string,
  options: CompensateBatchOptions = {},
): Promise<{ partCount: number; resumedFromPart: number; revertedAt: string }> {
  const batchRow = engine.db.queryOne<{ id: string; reverted_at: string | null }>(
    `SELECT id, reverted_at FROM import_batches WHERE id = ?`,
    [batchId],
  );
  if (!batchRow) throw new Error(`Import batch not found: ${batchId}`);
  if (batchRow.reverted_at) {
    return { partCount: 0, resumedFromPart: 0, revertedAt: batchRow.reverted_at };
  }

  // Check for previously committed partial CompensateImportBatch chunks
  const priorParts = engine.commandLog
    .filter(
      (c) =>
        c.payload.commandType === 'CompensateImportBatch' &&
        c.payload.batchMeta?.targetBatchId === batchId,
    )
    .sort((a, b) => (a.payload.batchMeta?.partIndex ?? 0) - (b.payload.batchMeta?.partIndex ?? 0));

  const maxCommittedPart =
    priorParts.length > 0 ? (priorParts[priorParts.length - 1].payload.batchMeta?.partIndex ?? 0) : 0;

  if (maxCommittedPart === 0) {
    const conflicts = inspectBatchRevertConflicts(engine.db, batchId, {
      allowDistributionRevert: options.allowDistributionRevert,
    });
    if (conflicts.length > 0) {
      throw new Error(
        `BATCH_REVERT_CONFLICT: ${conflicts.length} conflict(s) block reverting batch ${batchId}: ${conflicts[0].reason}`,
      );
    }
  }

  const nowIso = options.nowIso ?? new Date().toISOString();
  const remainingMutations = buildTopologicalSoftDeleteMutations(engine.db, batchId, nowIso);
  const maxPerPart = Math.min(
    options.maxMutationsPerPart ?? HLV2_MAX_CHUNK_MUTATIONS,
    HLV2_MAX_CHUNK_MUTATIONS,
  );
  const remainingChunks = splitMutationsIntoChunks(
    remainingMutations,
    maxPerPart,
    HLV2_MAX_COMMAND_UNPADDED_BYTES,
  );

  const partCount = maxCommittedPart + remainingChunks.length;
  for (let i = 0; i < remainingChunks.length; i++) {
    const partIndex = maxCommittedPart + i + 1;
    const isFinalPart = i === remainingChunks.length - 1;
    const commandId = crypto.randomUUID().toLowerCase();
    const writeSet: RowMutation[] = [...remainingChunks[i]];
    if (isFinalPart) {
      writeSet.push({
        op: 'update',
        table: 'import_batches',
        pk: { id: batchId },
        after: { reverted_at: nowIso, reverted_by_command_id: commandId },
      });
    }
    await engine.commitCommand({
      commandId,
      commandType: 'CompensateImportBatch',
      createdAt: nowIso,
      batchMeta: { targetBatchId: batchId, partIndex, partCount },
      domainSummary: { targetBatchId: batchId, partIndex, partCount, final: isFinalPart },
      writeSet,
    });
    options.onAfterPartCommitted?.(partIndex, partCount);
  }

  return { partCount, resumedFromPart: maxCommittedPart + 1, revertedAt: nowIso };
}
