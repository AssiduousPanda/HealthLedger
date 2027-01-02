/**
 * Payment Receipt (`L1`, `L2`, `L3`) writeSet builder for `M4` ingestion.
 * Handles 1:1 and subset-sum allocation matching, trigger-safe soft-delete upgrade
 * of `is_auto_copay = 1` placeholders, and check-in overpayment discrepancy notes.
 */

import type { RowMutation } from '../recovery/offlineVault';
import type { PaymentReceiptArtifactV2 } from './ingestTypesV2';
import { serializeCompactProvenanceJson } from './provenance';
import {
  type BuildIngestWriteSetInput,
  type BuildIngestWriteSetResult,
  findReceiptSubsetMatchesCents,
  loadActiveExpenses,
  loadAutoCopayPaymentsForExpense,
  makeIngestUuid,
} from './reconcilerMatchingV2';
import {
  appendDocLink,
  appendDocumentRow,
  appendImportBatch,
} from './reconcilerSecondaryWritersV2';

export function buildPaymentReceiptWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: PaymentReceiptArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const payId = `pay_${makeIngestUuid()}`;
  const ocrVer = artifact.ocrTokens.ocrEngineVersion;
  const expenses = loadActiveExpenses(input.db);
  const linkMatches = input.linkMatches !== false;

  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'receipt_ingest',
    description: `Imported payment receipt ${input.fileName}`,
    itemCount: 1,
    ocrEngineVersion: ocrVer,
    nowIso,
  });

  const match = linkMatches
    ? input.overrideExpenseIds && input.overrideExpenseIds.length > 0
      ? {
          expenseIds: input.overrideExpenseIds,
          allocatedCents:
            input.overrideExpenseIds.length === 1
              ? [artifact.totalPaidCents]
              : input.overrideExpenseIds.map((_, idx) =>
                  idx === 0 ? artifact.totalPaidCents : 0,
                ),
        }
      : findReceiptSubsetMatchesCents(expenses, {
          paymentDate: artifact.paymentDate,
          payee: artifact.payee,
          totalPaidCents: artifact.totalPaidCents,
        })
    : null;

  let upgradedAutoCopayCount = 0;
  const seenAutoPayIds = new Set<string>();
  const notesParts: string[] = [];
  if (artifact.notesSummary) notesParts.push(artifact.notesSummary);

  if (match) {
    for (const expId of match.expenseIds) {
      const autos = loadAutoCopayPaymentsForExpense(input.db, expId);
      for (const a of autos) {
        writeSet.push({
          op: 'update',
          table: 'payment_allocations',
          pk: { id: a.allocation_id },
          after: { deleted_at: nowIso },
        });
        if (!seenAutoPayIds.has(a.payment_id)) {
          seenAutoPayIds.add(a.payment_id);
          writeSet.push({
            op: 'update',
            table: 'payment_transactions',
            pk: { id: a.payment_id },
            after: { deleted_at: nowIso },
          });
          upgradedAutoCopayCount += 1;
        }
      }
    }
    if (match.expenseIds.length === 1) {
      const exp = expenses.find((e) => e.id === match.expenseIds[0]);
      if (exp && (exp.allowed_cents !== null || exp.canonical_claim_number)) {
        const excess = artifact.totalPaidCents - Number(exp.effective_obligation_cents);
        if (excess > 2) {
          notesParts.push(
            `Check-in / receipt overpayment discrepancy: Paid $${(artifact.totalPaidCents / 100).toFixed(2)} vs. final EOB responsibility $${(Number(exp.effective_obligation_cents) / 100).toFixed(2)} on ${exp.service_start_date} (${exp.payee_or_provider}) — +$${(excess / 100).toFixed(2)} potential provider credit/refund.`,
          );
        }
      }
    }
  }

  writeSet.push({
    op: 'insert',
    table: 'payment_transactions',
    pk: { id: payId },
    after: {
      id: payId,
      payment_date: artifact.paymentDate,
      payee: artifact.payee,
      total_paid_cents: artifact.totalPaidCents,
      payment_method: artifact.paymentMethod,
      card_last4: artifact.cardLast4,
      paid_directly_with_hsa: 0,
      receipt_serial: artifact.receiptSerial,
      is_auto_copay: 0,
      payment_status: 'paid',
      import_source: 'receipt_ingest',
      notes: notesParts.join(' · ') || null,
      provenance_json: serializeCompactProvenanceJson(artifact.provenance),
      import_batch_id: batchId,
      created_at: nowIso,
    },
  });

  if (match) {
    for (let i = 0; i < match.expenseIds.length; i++) {
      const amt = match.allocatedCents[i];
      if (amt <= 0) continue;
      const allocId = `alloc_${makeIngestUuid()}`;
      writeSet.push({
        op: 'insert',
        table: 'payment_allocations',
        pk: { id: allocId },
        after: {
          id: allocId,
          payment_id: payId,
          expense_id: match.expenseIds[i],
          allocation_type: 'payment',
          allocated_cents: amt,
          import_batch_id: batchId,
          created_at: nowIso,
        },
      });
    }
  }

  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: 'payment_proof',
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: artifact.totalPaidCents,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: ocrVer,
    pageCount: artifact.ocrTokens.pages.length || null,
    nowIso,
  });
  appendDocLink(writeSet, batchId, docId, 'payment', payId);
  if (match) {
    for (const expId of match.expenseIds) {
      appendDocLink(writeSet, batchId, docId, 'expense', expId);
    }
  }

  return {
    importBatchId: batchId,
    commandType: 'IngestPaymentReceipt',
    writeSet,
    summary: {
      insertedExpenses: 0,
      insertedRevisions: 0,
      insertedPayments: 1,
      upgradedAutoCopayCount,
      insertedPlans: 0,
      skippedDuplicates: 0,
      predictedGrade: match ? 'A' : 'B',
    },
  };
}
