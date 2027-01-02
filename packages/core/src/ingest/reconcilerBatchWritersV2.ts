/**
 * Batch spreadsheet (`E7` Save-It / legacy / claims) and Apple Health XML
 * writeSet builders for `M4` ingestion.
 */

import { providerSimilarityScore } from '../../../../src/lib/vault/visitMatcher';
import type { RowMutation } from '../recovery/offlineVault';
import type { AppleHealthArtifactV2, SpreadsheetArtifactV2 } from './ingestTypesV2';
import {
  type BuildIngestWriteSetInput,
  type BuildIngestWriteSetResult,
  loadActiveExpenses,
  makeIngestUuid,
  resolvePersonId,
} from './reconcilerMatchingV2';
import { appendDocumentRow, appendImportBatch } from './reconcilerSecondaryWritersV2';

export function buildSpreadsheetWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: SpreadsheetArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const expenses = loadActiveExpenses(input.db);
  const existingPayments = input.db.queryAll<{
    payment_date: string;
    payee: string;
    total_paid_cents: number;
    receipt_serial: string | null;
  }>(
    `SELECT payment_date, payee, total_paid_cents, receipt_serial FROM payment_transactions
     WHERE deleted_at IS NULL AND total_paid_cents > 0`,
  );
  const createdPersons = new Map<string, string>();
  let insertedExpenses = 0;
  let insertedPayments = 0;
  let skippedDuplicates = 0;

  appendImportBatch(writeSet, {
    batchId,
    sourceType: `spreadsheet_${artifact.mode}`,
    description: `Imported ${artifact.mode} spreadsheet ${input.fileName}`,
    itemCount: artifact.rows.length,
    ocrEngineVersion: artifact.ocrTokens.ocrEngineVersion,
    nowIso,
  });

  const skipSet = new Set<number>();
  if (artifact.mode === 'hsa_save_it') {
    for (let i = 0; i < artifact.rows.length; i++) {
      const r = artifact.rows[i];
      if (
        r.claimId &&
        expenses.some((e) => (e.canonical_claim_number ?? '').toLowerCase() === r.claimId!.toLowerCase())
      ) {
        skipSet.add(i);
        continue;
      }
      if (
        expenses.some(
          (e) =>
            e.service_start_date === r.serviceDate &&
            Math.abs(Number(e.base_obligation_cents) - r.patientResponsibilityCents) <= 1 &&
            providerSimilarityScore(e.payee_or_provider, r.provider) >= 0.3,
        )
      ) {
        skipSet.add(i);
      }
    }
    const nonSaveIt = existingPayments.filter((p) => !(p.receipt_serial ?? '').startsWith('SAVEIT:'));
    for (const pay of nonSaveIt) {
      const idxs: number[] = [];
      for (let i = 0; i < artifact.rows.length; i++) {
        if (skipSet.has(i)) continue;
        const r = artifact.rows[i];
        if (r.serviceDate > pay.payment_date) continue;
        if (providerSimilarityScore(r.provider, pay.payee) >= 0.3) idxs.push(i);
      }
      if (idxs.length === 0 || idxs.length > 18) continue;
      const solve = (limit: number): number[] | null => {
        const dfs = (start: number, chosen: number[], sum: number): number[] | null => {
          if (chosen.length === limit) return Math.abs(sum - pay.total_paid_cents) <= 1 ? chosen : null;
          if (sum > pay.total_paid_cents + 1) return null;
          for (let k = start; k < idxs.length; k++) {
            const hit = dfs(k + 1, [...chosen, idxs[k]], sum + artifact.rows[idxs[k]].patientResponsibilityCents);
            if (hit) return hit;
          }
          return null;
        };
        return dfs(0, [], 0);
      };
      for (let sz = 1; sz <= Math.min(5, idxs.length); sz++) {
        const hit = solve(sz);
        if (hit) {
          for (const gIdx of hit) skipSet.add(gIdx);
          break;
        }
      }
    }
  }

  for (let i = 0; i < artifact.rows.length; i++) {
    if (skipSet.has(i)) {
      skippedDuplicates += 1;
      continue;
    }
    const r = artifact.rows[i];
    const expId = `exp_${makeIngestUuid()}`;
    const personId = resolvePersonId(input.db, r.patientName, nowIso, writeSet, createdPersons);
    writeSet.push({
      op: 'insert',
      table: 'expenses',
      pk: { id: expId },
      after: {
        id: expId,
        person_id: personId,
        plan_year: Number(r.serviceDate.slice(0, 4)),
        service_start_date: r.serviceDate,
        service_end_date: r.serviceDate,
        expense_incurred_date: r.serviceDate,
        payee_or_provider: r.provider,
        expense_kind: r.category === 'premium' ? 'premium_standard_ineligible' : 'medical_claim',
        category: r.category,
        is_preventive: r.isPreventive ? 1 : 0,
        description: r.serviceDescription,
        canonical_claim_number: r.claimId,
        billed_cents: r.billedCents,
        allowed_cents: r.allowedCents,
        insurance_paid_cents: r.insurancePaidCents,
        deductible_cents: r.deductibleCents,
        coinsurance_cents: r.coinsuranceCents,
        copay_cents: r.copayCents,
        base_obligation_cents: r.patientResponsibilityCents,
        hsa_eligibility: r.hsaEligibility,
        is_historical_backfill: r.isHistoricalBackfill ? 1 : 0,
        include_in_plan_simulator: r.includeInPlanSimulator ? 1 : 0,
        import_batch_id: batchId,
        created_at: nowIso,
        updated_at: nowIso,
      },
    });
    insertedExpenses += 1;

    if (r.payment && r.payment.totalPaidCents > 0) {
      const payId = `pay_${makeIngestUuid()}`;
      const allocId = `alloc_${makeIngestUuid()}`;
      writeSet.push(
        {
          op: 'insert',
          table: 'payment_transactions',
          pk: { id: payId },
          after: {
            id: payId,
            payment_date: r.payment.paymentDate,
            payee: r.provider,
            total_paid_cents: r.payment.totalPaidCents,
            payment_method: r.payment.paymentMethod,
            paid_directly_with_hsa: r.payment.paidDirectlyWithHsa ? 1 : 0,
            receipt_serial: r.payment.receiptSerial,
            payment_status: 'paid',
            import_source: artifact.mode,
            notes: r.payment.notes || null,
            import_batch_id: batchId,
            created_at: nowIso,
          },
        },
        {
          op: 'insert',
          table: 'payment_allocations',
          pk: { id: allocId },
          after: {
            id: allocId,
            payment_id: payId,
            expense_id: expId,
            allocation_type: 'payment',
            allocated_cents: r.payment.totalPaidCents,
            import_batch_id: batchId,
            created_at: nowIso,
          },
        },
      );
      insertedPayments += 1;
    }
  }

  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: 'other',
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: null,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: artifact.ocrTokens.ocrEngineVersion,
    pageCount: null,
    nowIso,
  });

  return {
    importBatchId: batchId,
    commandType: `IngestSpreadsheet_${artifact.mode}`,
    writeSet,
    summary: {
      insertedExpenses,
      insertedRevisions: 0,
      insertedPayments,
      upgradedAutoCopayCount: 0,
      insertedPlans: 0,
      skippedDuplicates,
      predictedGrade: 'BATCH',
    },
  };
}

export function buildAppleHealthWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: AppleHealthArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const personId = resolvePersonId(input.db, 'Self', nowIso, writeSet, new Map());
  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'apple_health_xml',
    description: `Imported Apple Health (${artifact.metrics.length} daily rollups)`,
    itemCount: artifact.metrics.length,
    ocrEngineVersion: artifact.ocrTokens.ocrEngineVersion,
    nowIso,
  });

  for (const m of artifact.metrics) {
    const id = `lm_${makeIngestUuid()}`;
    writeSet.push({
      op: 'insert',
      table: 'longitudinal_metrics',
      pk: { id },
      after: {
        id,
        person_id: personId,
        recorded_date: m.recordedDate,
        source: m.source,
        category: m.category,
        metric_name: m.metricName,
        metric_value: m.metricValue,
        unit: m.unit,
        created_at: nowIso,
      },
    });
  }

  return {
    importBatchId: batchId,
    commandType: 'IngestAppleHealthMetrics',
    writeSet,
    summary: {
      insertedExpenses: 0,
      insertedRevisions: 0,
      insertedPayments: 0,
      upgradedAutoCopayCount: 0,
      insertedPlans: 0,
      skippedDuplicates: 0,
      predictedGrade: 'HEALTH',
    },
  };
}
