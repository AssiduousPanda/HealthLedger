/**
 * Primary EOB (`L1`, `L2`) & Payment Receipt (`L1`, `L2`, `L3`) writeSet builders
 * and unified `buildIngestWriteSetV2` entrypoint (`M4`, §7).
 */

import {
  AUTO_COPAY_SERIAL_PREFIX,
  normalizeProviderName,
} from '../../../../src/lib/vault/visitMatcher';
import type { RowMutation } from '../recovery/offlineVault';
import type { EobArtifactV2 } from './ingestTypesV2';
import { serializeCompactProvenanceJson } from './provenance';
import {
  type BuildIngestWriteSetInput,
  type BuildIngestWriteSetResult,
  findMatchingExpenseForClaim,
  loadActiveExpenses,
  makeIngestUuid,
  resolvePersonId,
} from './reconcilerMatchingV2';
import { buildAppleHealthWriteSet, buildSpreadsheetWriteSet } from './reconcilerBatchWritersV2';
import { buildPaymentReceiptWriteSet } from './reconcilerReceiptWriterV2';
import {
  appendDocLink,
  appendDocumentRow,
  appendImportBatch,
  buildPlanDocWriteSet,
  buildPremiumOrDpcWriteSet,
  buildProviderStatementWriteSet,
} from './reconcilerSecondaryWritersV2';

export * from './reconcilerMatchingV2';

function buildEobWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: EobArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const ocrVer = artifact.ocrTokens.ocrEngineVersion;
  const expenses = loadActiveExpenses(input.db);
  const createdPersons = new Map<string, string>();

  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'eob_ingest',
    description: `Imported EOB ${input.fileName}`,
    itemCount: artifact.claims.length,
    ocrEngineVersion: ocrVer,
    nowIso,
  });

  const activeClaim = artifact.claims.find((c) => !c.isSuperseded) ?? artifact.claims[0];
  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: 'eob',
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: activeClaim ? activeClaim.patientResponsibilityCents : null,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: ocrVer,
    pageCount: artifact.ocrTokens.pages.length || null,
    nowIso,
  });

  let insertedExpenses = 0;
  let insertedRevisions = 0;
  let insertedPayments = 0;
  const linkedExpenseIds = new Set<string>();
  const claimIdToRevId = new Map<string, string>();

  for (const claim of artifact.claims) {
    const match = findMatchingExpenseForClaim(expenses, claim);
    const provenanceJson = serializeCompactProvenanceJson(claim.provenance);
    let expenseId: string;
    let nextRevNum = 0;
    let priorActiveRevId: string | null = null;

    if (match) {
      expenseId = match.row.id;
      const revStats = input.db.queryAll<{ id: string; revision_number: number }>(
        `SELECT id, revision_number FROM claim_revisions
         WHERE expense_id = ? AND payer_rank = 'primary' AND deleted_at IS NULL
         ORDER BY revision_number DESC`,
        [expenseId],
      );
      if (revStats.length > 0) {
        nextRevNum = revStats[0].revision_number + 1;
        priorActiveRevId = revStats[0].id;
      }
      if (match.incomingSupersedes && claim.claimId) {
        writeSet.push({
          op: 'update',
          table: 'expenses',
          pk: { id: expenseId },
          after: {
            canonical_claim_number: claim.claimId,
            billed_cents: claim.billedCents,
            allowed_cents: claim.allowedCents,
            insurance_paid_cents: claim.insurancePaidCents,
            deductible_cents: claim.deductibleCents,
            coinsurance_cents: claim.coinsuranceCents,
            copay_cents: claim.copayCents,
            base_obligation_cents: claim.patientResponsibilityCents,
            provenance_json: provenanceJson,
            updated_at: nowIso,
          },
        });
      }
    } else {
      expenseId = `exp_${makeIngestUuid()}`;
      const personId = resolvePersonId(input.db, claim.patientName, nowIso, writeSet, createdPersons);
      writeSet.push({
        op: 'insert',
        table: 'expenses',
        pk: { id: expenseId },
        after: {
          id: expenseId,
          person_id: personId,
          plan_year: Number(claim.serviceDate.slice(0, 4)),
          service_start_date: claim.serviceDate,
          service_end_date: claim.serviceDate,
          expense_incurred_date: claim.serviceDate,
          payee_or_provider: claim.provider,
          expense_kind: 'medical_claim',
          category: claim.category,
          is_preventive: claim.isPreventive ? 1 : 0,
          description: claim.serviceDescription,
          canonical_claim_number: claim.claimId || null,
          billed_cents: claim.billedCents,
          allowed_cents: claim.allowedCents,
          insurance_paid_cents: claim.insurancePaidCents,
          deductible_cents: claim.deductibleCents,
          coinsurance_cents: claim.coinsuranceCents,
          copay_cents: claim.copayCents,
          base_obligation_cents: claim.patientResponsibilityCents,
          hsa_eligibility: 'eligible',
          provenance_json: provenanceJson,
          import_batch_id: batchId,
          created_at: nowIso,
          updated_at: nowIso,
        },
      });
      insertedExpenses += 1;
      expenses.push({
        id: expenseId,
        person_id: personId,
        service_start_date: claim.serviceDate,
        payee_or_provider: claim.provider,
        canonical_claim_number: claim.claimId || null,
        allowed_cents: claim.allowedCents,
        base_obligation_cents: claim.patientResponsibilityCents,
        effective_obligation_cents: claim.patientResponsibilityCents,
        net_paid_cents: 0,
        has_auto_copay_payment: 0,
      });
    }

    const usedRevNums = writeSet.filter(
      (m) => m.table === 'claim_revisions' && m.op === 'insert' && m.after?.expense_id === expenseId,
    ).length;
    const revId = `rev_${makeIngestUuid()}`;
    const supersededById = match?.existingSupersedes && priorActiveRevId ? priorActiveRevId : null;

    writeSet.push({
      op: 'insert',
      table: 'claim_revisions',
      pk: { id: revId },
      after: {
        id: revId,
        expense_id: expenseId,
        payer_rank: 'primary',
        revision_number: nextRevNum + usedRevNums,
        raw_claim_id: claim.claimId || null,
        superseded_by_revision_id: supersededById,
        source_document_id: docId,
        billed_cents: claim.billedCents,
        allowed_cents: claim.allowedCents,
        insurance_paid_cents: claim.insurancePaidCents,
        deductible_cents: claim.deductibleCents,
        coinsurance_cents: claim.coinsuranceCents,
        copay_cents: claim.copayCents,
        patient_responsibility_cents: claim.patientResponsibilityCents,
        remark_codes_json: JSON.stringify(claim.remarks.slice(0, 12)),
        is_duplicate_submission: claim.isDuplicateSubmission ? 1 : 0,
        is_denied: claim.isDenied ? 1 : 0,
        recorded_at: nowIso,
        import_batch_id: batchId,
      },
    });
    insertedRevisions += 1;
    if (claim.claimId) claimIdToRevId.set(claim.claimId, revId);

    if (match?.incomingSupersedes && priorActiveRevId) {
      writeSet.push({
        op: 'update',
        table: 'claim_revisions',
        pk: { id: priorActiveRevId },
        after: { superseded_by_revision_id: revId },
      });
    }

    for (const li of claim.lineItems) {
      const liId = `cli_${makeIngestUuid()}`;
      writeSet.push({
        op: 'insert',
        table: 'claim_line_items',
        pk: { id: liId },
        after: {
          id: liId,
          claim_revision_id: revId,
          line_index: li.lineIndex,
          service_date: li.serviceDate,
          description: li.description,
          billed_cents: li.billedCents,
          discount_cents: li.discountCents,
          allowed_cents: li.allowedCents,
          not_covered_cents: li.notCoveredCents,
          deductible_cents: li.deductibleCents,
          coinsurance_cents: li.coinsuranceCents,
          copay_cents: li.copayCents,
          plan_paid_cents: li.planPaidCents,
          patient_resp_cents: li.patientRespCents,
          remark_code: li.remarkCode,
          bbox_provenance_json: li.bboxProvenanceJson,
        },
      });
    }

    if (!linkedExpenseIds.has(expenseId)) {
      appendDocLink(writeSet, batchId, docId, 'expense', expenseId);
      linkedExpenseIds.add(expenseId);
    }

    const isAutoCopayCandidate =
      !claim.isSuperseded &&
      !claim.isDuplicateSubmission &&
      claim.patientResponsibilityCents > 0 &&
      ((claim.copayCents ?? 0) > 0 || claim.category === 'rx') &&
      (!match || Number(match.row.net_paid_cents) === 0);

    if (isAutoCopayCandidate) {
      const autoAmountCents =
        claim.category === 'rx'
          ? claim.patientResponsibilityCents
          : Math.min(claim.copayCents ?? 0, claim.patientResponsibilityCents);
      if (autoAmountCents > 0) {
        const payId = `pay_${makeIngestUuid()}`;
        const allocId = `alloc_${makeIngestUuid()}`;
        const serialKey = claim.claimId || `${claim.serviceDate}:${normalizeProviderName(claim.provider)}`;
        writeSet.push(
          {
            op: 'insert',
            table: 'payment_transactions',
            pk: { id: payId },
            after: {
              id: payId,
              payment_date: claim.serviceDate,
              payee: claim.provider,
              total_paid_cents: autoAmountCents,
              payment_method:
                claim.category === 'rx'
                  ? 'Pharmacy counter payment (auto-banked)'
                  : 'Front-desk check-in copay (auto-banked)',
              paid_directly_with_hsa: 0,
              receipt_serial: `${AUTO_COPAY_SERIAL_PREFIX}${serialKey}`,
              is_auto_copay: 1,
              payment_status: 'paid',
              import_source: 'auto_copay',
              notes: 'Provisional auto-copay payment; soft-deleted & upgraded to Grade A when receipt arrives.',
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
              expense_id: expenseId,
              allocation_type: 'payment',
              allocated_cents: autoAmountCents,
              import_batch_id: batchId,
              created_at: nowIso,
            },
          },
        );
        insertedPayments += 1;
      }
    }
  }

  for (const claim of artifact.claims) {
    if (claim.isSuperseded && claim.supersededByClaimId) {
      const oldRevId = claimIdToRevId.get(claim.claimId);
      const newRevId = claimIdToRevId.get(claim.supersededByClaimId);
      if (oldRevId && newRevId) {
        writeSet.push({
          op: 'update',
          table: 'claim_revisions',
          pk: { id: oldRevId },
          after: { superseded_by_revision_id: newRevId },
        });
      }
    }
  }

  return {
    importBatchId: batchId,
    commandType: 'IngestEobDocument',
    writeSet,
    summary: {
      insertedExpenses,
      insertedRevisions,
      insertedPayments,
      upgradedAutoCopayCount: 0,
      insertedPlans: 0,
      skippedDuplicates: 0,
      predictedGrade: 'B',
    },
  };
}

export function buildIngestWriteSetV2(input: BuildIngestWriteSetInput): BuildIngestWriteSetResult {
  const batchId = input.batchId ?? `batch_${makeIngestUuid()}`;
  const nowIso = input.nowIso ?? new Date().toISOString();

  switch (input.artifact.kind) {
    case 'eob':
      return buildEobWriteSet(input, input.artifact, batchId, nowIso);
    case 'payment_receipt':
      return buildPaymentReceiptWriteSet(input, input.artifact, batchId, nowIso);
    case 'provider_statement':
      return buildProviderStatementWriteSet(input, input.artifact, batchId, nowIso);
    case 'premium_or_dpc':
      return buildPremiumOrDpcWriteSet(input, input.artifact, batchId, nowIso);
    case 'plan_document':
      return buildPlanDocWriteSet(input, input.artifact, batchId, nowIso);
    case 'spreadsheet':
      return buildSpreadsheetWriteSet(input, input.artifact, batchId, nowIso);
    case 'apple_health':
      return buildAppleHealthWriteSet(input, input.artifact, batchId, nowIso);
    case 'hsa_save_it_pdf': {
      const writeSet: RowMutation[] = [];
      const docId = `doc_${makeIngestUuid()}`;
      appendImportBatch(writeSet, {
        batchId,
        sourceType: 'hsa_save_it_pdf',
        description: `Archived HSA Save-It summary ${input.fileName}`,
        itemCount: 1,
        ocrEngineVersion: input.artifact.ocrTokens.ocrEngineVersion,
        nowIso,
      });
      appendDocumentRow(writeSet, {
        docId,
        batchId,
        sourceBlob: input.sourceBlob,
        ocrTokensBlob: input.ocrTokensBlob,
        docType: 'other',
        fileName: input.fileName,
        mimeType: input.mimeType,
        documentedAmountCents: input.artifact.saveItAmountCents,
        ocrStatus: input.artifact.ocrTokens.ocrEngine,
        ocrEngineVersion: input.artifact.ocrTokens.ocrEngineVersion,
        pageCount: input.artifact.ocrTokens.pages.length || null,
        nowIso,
      });
      return {
        importBatchId: batchId,
        commandType: 'ArchiveHsaSaveItSummary',
        writeSet,
        summary: {
          insertedExpenses: 0,
          insertedRevisions: 0,
          insertedPayments: 0,
          upgradedAutoCopayCount: 0,
          insertedPlans: 0,
          skippedDuplicates: 0,
          predictedGrade: 'ARCHIVE',
        },
      };
    }
  }
}
