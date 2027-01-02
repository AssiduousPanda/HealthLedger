/**
 * Extracted M3b Worker RPC handlers to keep `vaultWorkerRuntime.ts` compact.
 */

import { compensateImportBatch } from '../engine/batchRevert';
import type { VaultEngine } from '../engine/commandEngine';
import { listTailCommandSummaries, mergeDuplicatePersons } from '../engine/m3bCommands';
import { buildIrsAuditZipV2 } from '../export/irsAuditV2';
import type { VaultWorkerRequest, VaultWorkerResponse } from './vaultWorkerProtocol';

export type M3bWorkerOp =
  | 'list_tail_commands'
  | 'revert_import_batch'
  | 'merge_persons'
  | 'export_irs_audit_zip';

export async function handleM3bWorkerRequest(
  req: Extract<VaultWorkerRequest, { op: M3bWorkerOp }>,
  engine: VaultEngine,
  emitChanged: (changedTables: string[]) => void,
): Promise<VaultWorkerResponse> {
  switch (req.op) {
    case 'list_tail_commands': {
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'list_tail_commands',
        commands: listTailCommandSummaries(engine, req.limit ?? 25),
      };
    }

    case 'revert_import_batch': {
      const res = await compensateImportBatch(engine, req.batchId, {
        allowDistributionRevert: req.allowDistributionRevert,
      });
      emitChanged([
        'import_batches',
        'expenses',
        'care_episodes',
        'payment_transactions',
        'payment_allocations',
        'documents',
        'document_links',
        'claim_revisions',
        'hsa_distributions',
        'hsa_distribution_lines',
        'hsa_distribution_corrections',
      ]);
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'revert_import_batch',
        partCount: res.partCount,
        resumedFromPart: res.resumedFromPart,
        revertedAt: res.revertedAt,
      };
    }

    case 'merge_persons': {
      const res = await mergeDuplicatePersons(engine, {
        sourcePersonId: req.sourcePersonId,
        targetPersonId: req.targetPersonId,
      });
      emitChanged([
        'persons',
        'person_tax_relationships',
        'hsa_accounts',
        'care_episodes',
        'expenses',
        'longitudinal_metrics',
        'metric_monthly_rollups',
      ]);
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'merge_persons',
        rePointedCount: res.rePointedCount,
        mergedAliases: res.mergedAliases,
        seq: res.lastSeq,
      };
    }

    case 'export_irs_audit_zip': {
      const built = await buildIrsAuditZipV2(engine, {
        taxYear: req.taxYear,
        hsaAccountId: req.hsaAccountId,
        label: req.label,
      });
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'export_irs_audit_zip',
        zipBytes: built.zipBytes,
        filename: built.filename,
        expenseCount: built.expenseCount,
        distributionCount: built.distributionCount,
        documentCount: built.documentCount,
      };
    }
  }
}
