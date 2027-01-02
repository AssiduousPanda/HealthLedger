/**
 * WriteSet builders for provider statements, `L4` premiums/DPC, and Plan SBC/Booklets (`E7`) (`M4`).
 */

import type { RowMutation } from '../recovery/offlineVault';
import type {
  PlanDocumentArtifactV2,
  PremiumOrDpcArtifactV2,
  ProviderStatementArtifactV2,
} from './ingestTypesV2';
import { HLV2_PARSER_VERSION, serializeCompactProvenanceJson } from './provenance';
import {
  type BuildIngestWriteSetInput,
  type BuildIngestWriteSetResult,
  findMatchingPlan,
  makeIngestUuid,
  resolvePersonId,
  type StagedBlobRef,
} from './reconcilerMatchingV2';

export function appendDocumentRow(
  writeSet: RowMutation[],
  params: {
    docId: string;
    batchId: string;
    sourceBlob: StagedBlobRef;
    ocrTokensBlob?: StagedBlobRef | null;
    docType:
      | 'itemized_receipt'
      | 'eob'
      | 'payment_proof'
      | 'lmn'
      | 'avs_summary'
      | 'lab_report'
      | 'sbc'
      | 'benefit_booklet'
      | 'premium_notice'
      | 'other';
    fileName: string;
    mimeType: string;
    documentedAmountCents: number | null;
    ocrStatus: string;
    ocrEngineVersion: string;
    pageCount: number | null;
    nowIso: string;
  },
): void {
  writeSet.push({
    op: 'insert',
    table: 'documents',
    pk: { id: params.docId },
    after: {
      id: params.docId,
      blob_id: params.sourceBlob.blobId,
      file_hmac: params.sourceBlob.fileHmacHex,
      doc_type: params.docType,
      standardized_filename: params.fileName,
      original_filename: params.fileName,
      mime_type: params.mimeType,
      documented_amount_cents: params.documentedAmountCents,
      page_count: params.pageCount,
      byte_size: params.sourceBlob.byteSize,
      padded_byte_size: params.sourceBlob.paddedByteSize,
      ocr_status: params.ocrStatus,
      ocr_engine_version: params.ocrEngineVersion,
      ocr_tokens_blob_id: params.ocrTokensBlob?.blobId ?? null,
      import_batch_id: params.batchId,
      created_at: params.nowIso,
    },
  });
}

export function appendDocLink(
  writeSet: RowMutation[],
  batchId: string,
  docId: string,
  targetType: 'expense' | 'payment' | 'plan',
  targetId: string,
): void {
  const linkId = `dl_${makeIngestUuid()}`;
  writeSet.push({
    op: 'insert',
    table: 'document_links',
    pk: { id: linkId },
    after: {
      id: linkId,
      document_id: docId,
      target_type: targetType,
      target_id: targetId,
      import_batch_id: batchId,
    },
  });
}

export function appendImportBatch(
  writeSet: RowMutation[],
  params: {
    batchId: string;
    sourceType: string;
    description: string;
    itemCount: number;
    ocrEngineVersion: string;
    nowIso: string;
  },
): void {
  writeSet.push({
    op: 'insert',
    table: 'import_batches',
    pk: { id: params.batchId },
    after: {
      id: params.batchId,
      source_type: params.sourceType,
      description: params.description.slice(0, 180),
      item_count: params.itemCount,
      parser_version: HLV2_PARSER_VERSION,
      ocr_engine_version: params.ocrEngineVersion,
      created_at: params.nowIso,
    },
  });
}

export function buildProviderStatementWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: ProviderStatementArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const expId = `exp_${makeIngestUuid()}`;
  const ocrVer = artifact.ocrTokens.ocrEngineVersion;
  const personId = resolvePersonId(input.db, artifact.patientName, nowIso, writeSet, new Map());

  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'statement_ingest',
    description: `Imported provider statement ${input.fileName}`,
    itemCount: 1,
    ocrEngineVersion: ocrVer,
    nowIso,
  });

  writeSet.push({
    op: 'insert',
    table: 'expenses',
    pk: { id: expId },
    after: {
      id: expId,
      person_id: personId,
      plan_year: Number(artifact.serviceDate.slice(0, 4)),
      service_start_date: artifact.serviceDate,
      service_end_date: artifact.serviceDate,
      expense_incurred_date: artifact.serviceDate,
      payee_or_provider: artifact.provider,
      expense_kind: artifact.category === 'dental_vision' ? 'dental_vision_direct' : 'medical_claim',
      category: artifact.category,
      description: artifact.serviceDescription,
      billed_cents: artifact.totalChargesCents,
      base_obligation_cents: artifact.trackedResponsibilityCents,
      hsa_eligibility: 'eligible',
      provenance_json: serializeCompactProvenanceJson(artifact.provenance),
      import_batch_id: batchId,
      created_at: nowIso,
      updated_at: nowIso,
    },
  });

  let insertedPayments = 0;
  if (artifact.completedPaymentCents && artifact.completedPaymentCents > 0) {
    const payId = `pay_${makeIngestUuid()}`;
    const allocId = `alloc_${makeIngestUuid()}`;
    writeSet.push(
      {
        op: 'insert',
        table: 'payment_transactions',
        pk: { id: payId },
        after: {
          id: payId,
          payment_date: artifact.statementDate ?? artifact.serviceDate,
          payee: artifact.provider,
          total_paid_cents: artifact.completedPaymentCents,
          payment_method: artifact.paymentMethod,
          receipt_serial: artifact.paymentSerial,
          paid_directly_with_hsa: 0,
          payment_status: 'paid',
          import_source: 'statement_ingest',
          notes: artifact.visitSummary || null,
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
          allocated_cents: artifact.completedPaymentCents,
          import_batch_id: batchId,
          created_at: nowIso,
        },
      },
    );
    insertedPayments = 1;
  }

  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: 'itemized_receipt',
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: artifact.trackedResponsibilityCents,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: ocrVer,
    pageCount: artifact.ocrTokens.pages.length || null,
    nowIso,
  });
  appendDocLink(writeSet, batchId, docId, 'expense', expId);

  return {
    importBatchId: batchId,
    commandType: 'IngestProviderStatement',
    writeSet,
    summary: {
      insertedExpenses: 1,
      insertedRevisions: 0,
      insertedPayments,
      upgradedAutoCopayCount: 0,
      insertedPlans: 0,
      skippedDuplicates: 0,
      predictedGrade: 'B',
    },
  };
}

export function buildPremiumOrDpcWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: PremiumOrDpcArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const expId = `exp_${makeIngestUuid()}`;
  const ocrVer = artifact.ocrTokens.ocrEngineVersion;
  const personId = resolvePersonId(input.db, 'Self', nowIso, writeSet, new Map());

  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'premium_ingest',
    description: `Imported ${artifact.expenseKind} ${input.fileName}`,
    itemCount: 1,
    ocrEngineVersion: ocrVer,
    nowIso,
  });

  writeSet.push({
    op: 'insert',
    table: 'expenses',
    pk: { id: expId },
    after: {
      id: expId,
      person_id: personId,
      plan_year: artifact.planYear,
      service_start_date: artifact.paymentDate,
      service_end_date: artifact.paymentDate,
      expense_incurred_date: artifact.paymentDate,
      payee_or_provider: artifact.carrierOrProvider,
      expense_kind: artifact.expenseKind,
      category: artifact.category,
      description: artifact.notesSummary || `${artifact.carrierOrProvider} (${artifact.expenseKind})`,
      base_obligation_cents: artifact.amountCents,
      hsa_eligibility: artifact.hsaEligibility,
      include_in_plan_simulator: artifact.category === 'premium' ? 1 : 0,
      provenance_json: serializeCompactProvenanceJson(artifact.provenance),
      import_batch_id: batchId,
      created_at: nowIso,
      updated_at: nowIso,
    },
  });

  let insertedPayments = 0;
  if (artifact.amountCents > 0) {
    const payId = `pay_${makeIngestUuid()}`;
    const allocId = `alloc_${makeIngestUuid()}`;
    writeSet.push(
      {
        op: 'insert',
        table: 'payment_transactions',
        pk: { id: payId },
        after: {
          id: payId,
          payment_date: artifact.paymentDate,
          payee: artifact.carrierOrProvider,
          total_paid_cents: artifact.amountCents,
          payment_method: artifact.paymentMethod,
          receipt_serial: artifact.serialNumber,
          paid_directly_with_hsa: 0,
          payment_status: 'paid',
          import_source: 'premium_ingest',
          notes: artifact.eligibilityReason,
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
          allocated_cents: artifact.amountCents,
          import_batch_id: batchId,
          created_at: nowIso,
        },
      },
    );
    insertedPayments = 1;
  }

  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: artifact.category === 'premium' ? 'premium_notice' : 'payment_proof',
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: artifact.amountCents,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: ocrVer,
    pageCount: artifact.ocrTokens.pages.length || null,
    nowIso,
  });
  appendDocLink(writeSet, batchId, docId, 'expense', expId);

  return {
    importBatchId: batchId,
    commandType: 'IngestPremiumOrDpc',
    writeSet,
    summary: {
      insertedExpenses: 1,
      insertedRevisions: 0,
      insertedPayments,
      upgradedAutoCopayCount: 0,
      insertedPlans: 0,
      skippedDuplicates: 0,
      predictedGrade: artifact.hsaEligibility === 'eligible' ? 'A' : 'INELIGIBLE',
    },
  };
}

export function buildPlanDocWriteSet(
  input: BuildIngestWriteSetInput,
  artifact: PlanDocumentArtifactV2,
  batchId: string,
  nowIso: string,
): BuildIngestWriteSetResult {
  const writeSet: RowMutation[] = [];
  const docId = `doc_${makeIngestUuid()}`;
  const existingPlanId = findMatchingPlan(input.db, artifact.planYear, artifact.carrierName, artifact.planName);
  const planId = existingPlanId ?? `plan_${makeIngestUuid()}`;

  appendImportBatch(writeSet, {
    batchId,
    sourceType: 'plan_doc_ingest',
    description: `Imported ${artifact.docRole.toUpperCase()} ${input.fileName}`,
    itemCount: 1,
    ocrEngineVersion: artifact.ocrTokens.ocrEngineVersion,
    nowIso,
  });

  if (existingPlanId) {
    writeSet.push({
      op: 'update',
      table: 'insurance_plans',
      pk: { id: existingPlanId },
      after: {
        annual_deductible_ind_cents: artifact.deductibleIndCents,
        annual_deductible_fam_cents: artifact.deductibleFamCents,
        oop_max_ind_cents: artifact.oopMaxIndCents,
        oop_max_fam_cents: artifact.oopMaxFamCents,
        coinsurance_bps: artifact.coinsuranceBps,
        copay_rules_json: artifact.copayRulesJson,
      },
    });
  } else {
    writeSet.push({
      op: 'insert',
      table: 'insurance_plans',
      pk: { id: planId },
      after: {
        id: planId,
        plan_year: artifact.planYear,
        carrier_name: artifact.carrierName,
        plan_name: artifact.planName,
        plan_type: artifact.planType,
        is_active_plan: 0,
        active_months_mask: 4095,
        monthly_premium_cents: 0,
        estimated_monthly_aptc_cents: 0,
        employer_hsa_seed_cents: 0,
        annual_deductible_ind_cents: artifact.deductibleIndCents,
        annual_deductible_fam_cents: artifact.deductibleFamCents,
        oop_max_ind_cents: artifact.oopMaxIndCents,
        oop_max_fam_cents: artifact.oopMaxFamCents,
        coinsurance_bps: artifact.coinsuranceBps,
        copay_rules_json: artifact.copayRulesJson,
        created_at: nowIso,
      },
    });
  }

  appendDocumentRow(writeSet, {
    docId,
    batchId,
    sourceBlob: input.sourceBlob,
    ocrTokensBlob: input.ocrTokensBlob,
    docType: artifact.docRole,
    fileName: input.fileName,
    mimeType: input.mimeType,
    documentedAmountCents: null,
    ocrStatus: artifact.ocrTokens.ocrEngine,
    ocrEngineVersion: artifact.ocrTokens.ocrEngineVersion,
    pageCount: artifact.ocrTokens.pages.length || null,
    nowIso,
  });
  appendDocLink(writeSet, batchId, docId, 'plan', planId);

  return {
    importBatchId: batchId,
    commandType: 'IngestPlanDocument',
    writeSet,
    summary: {
      insertedExpenses: 0,
      insertedRevisions: 0,
      insertedPayments: 0,
      upgradedAutoCopayCount: 0,
      insertedPlans: existingPlanId ? 0 : 1,
      skippedDuplicates: 0,
      predictedGrade: 'PLAN',
    },
  };
}
