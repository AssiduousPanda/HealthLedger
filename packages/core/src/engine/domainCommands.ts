/**
 * Thin Vertical Slice domain commands for M1 (`EOB -> Payment -> Proof -> HSA Draw -> Undo`).
 */

import type { DiscoveredCommandRecord, VaultEngine } from './commandEngine';

export interface SubstantiationSummaryRow {
  expense_id: string;
  effective_obligation_cents: number;
  net_paid_cents: number;
  net_hsa_reimbursed_cents: number;
  available_to_reimburse_cents: number;
  over_reimbursed_cents: number;
  nonqualified_hsa_card_spend_cents: number;
  substantiation_grade: string;
  derived_expense_status: string;
}

export async function bootstrapHouseholdLedger(
  engine: VaultEngine,
  params: {
    personId: string;
    displayName: string;
    hsaAccountId: string;
    custodianName: string;
    hsaOpenedDate: string;
    createdAt?: string;
  },
): Promise<DiscoveredCommandRecord> {
  const now = params.createdAt ?? new Date().toISOString();
  return engine.commitCommand({
    commandType: 'BootstrapHouseholdLedger',
    createdAt: now,
    domainSummary: { displayName: params.displayName, custodianName: params.custodianName },
    writeSet: [
      {
        op: 'insert',
        table: 'persons',
        pk: { id: params.personId },
        after: {
          id: params.personId,
          display_name: params.displayName,
          relationship: 'self',
          tax_qualification_state: 'qualified',
          created_at: now,
        },
      },
      {
        op: 'insert',
        table: 'hsa_accounts',
        pk: { id: params.hsaAccountId },
        after: {
          id: params.hsaAccountId,
          owner_person_id: params.personId,
          custodian_name: params.custodianName,
          opened_date: params.hsaOpenedDate,
          effective_established_date: params.hsaOpenedDate,
          created_at: now,
        },
      },
    ],
  });
}

export async function ingestEobExpense(
  engine: VaultEngine,
  params: {
    expenseId: string;
    personId: string;
    provider: string;
    description: string;
    serviceDate: string;
    planYear: number;
    billedCents: number;
    allowedCents: number;
    patientRespCents: number;
    eobBlobBytes?: Uint8Array;
    eobFilename?: string;
    eobBlobId?: string;
    eobDocumentId?: string;
    createdAt?: string;
  },
): Promise<DiscoveredCommandRecord> {
  const now = params.createdAt ?? new Date().toISOString();
  const revId = `rev0_${params.expenseId}`;
  const writeSet: Parameters<VaultEngine['commitCommand']>[0]['writeSet'] = [
    {
      op: 'insert',
      table: 'expenses',
      pk: { id: params.expenseId },
      after: {
        id: params.expenseId,
        person_id: params.personId,
        plan_year: params.planYear,
        service_start_date: params.serviceDate,
        service_end_date: params.serviceDate,
        expense_incurred_date: params.serviceDate,
        payee_or_provider: params.provider,
        expense_kind: 'medical_claim',
        category: 'doctor_clinic',
        description: params.description,
        billed_cents: params.billedCents,
        allowed_cents: params.allowedCents,
        base_obligation_cents: params.patientRespCents,
        hsa_eligibility: 'eligible',
        created_at: now,
        updated_at: now,
      },
    },
    {
      op: 'insert',
      table: 'claim_revisions',
      pk: { id: revId },
      after: {
        id: revId,
        expense_id: params.expenseId,
        payer_rank: 'primary',
        revision_number: 0,
        billed_cents: params.billedCents,
        allowed_cents: params.allowedCents,
        insurance_paid_cents: Math.max(0, params.allowedCents - params.patientRespCents),
        patient_responsibility_cents: params.patientRespCents,
        recorded_at: now,
      },
    },
  ];

  if (params.eobBlobBytes) {
    const blob = await engine.writeBlob(params.eobBlobBytes, params.eobBlobId);
    const docId = params.eobDocumentId ?? `doc_${blob.blobId}`;
    const fname = params.eobFilename ?? `${params.serviceDate}-eob.pdf`;
    writeSet.push(
      {
        op: 'insert',
        table: 'documents',
        pk: { id: docId },
        after: {
          id: docId,
          blob_id: blob.blobId,
          file_hmac: blob.fileHmacHex,
          doc_type: 'eob',
          standardized_filename: fname,
          original_filename: fname,
          mime_type: 'application/pdf',
          byte_size: blob.byteSize,
          padded_byte_size: blob.paddedByteSize,
          created_at: now,
        },
      },
      {
        op: 'insert',
        table: 'document_links',
        pk: { id: `dl_${docId}_${params.expenseId}` },
        after: {
          id: `dl_${docId}_${params.expenseId}`,
          document_id: docId,
          target_type: 'expense',
          target_id: params.expenseId,
        },
      },
    );
  }

  return engine.commitCommand({
    commandType: 'IngestEobExpense',
    createdAt: now,
    domainSummary: { expenseId: params.expenseId, provider: params.provider, patientRespCents: params.patientRespCents },
    writeSet,
  });
}

export async function recordPayment(
  engine: VaultEngine,
  params: {
    paymentId: string;
    allocationId?: string;
    expenseId: string;
    payee: string;
    paymentDate: string;
    amountCents: number;
    paidDirectlyWithHsa?: boolean;
    hsaAccountId?: string;
    createdAt?: string;
  },
): Promise<DiscoveredCommandRecord> {
  const now = params.createdAt ?? new Date().toISOString();
  const allocId = params.allocationId ?? `alloc_${params.paymentId}_${params.expenseId}`;
  return engine.commitCommand({
    commandType: 'RecordPayment',
    createdAt: now,
    domainSummary: { paymentId: params.paymentId, expenseId: params.expenseId, amountCents: params.amountCents },
    writeSet: [
      {
        op: 'insert',
        table: 'payment_transactions',
        pk: { id: params.paymentId },
        after: {
          id: params.paymentId,
          payment_date: params.paymentDate,
          payee: params.payee,
          total_paid_cents: params.amountCents,
          paid_directly_with_hsa: params.paidDirectlyWithHsa ? 1 : 0,
          hsa_account_id: params.hsaAccountId ?? null,
          import_source: 'manual',
          created_at: now,
        },
      },
      {
        op: 'insert',
        table: 'payment_allocations',
        pk: { id: allocId },
        after: {
          id: allocId,
          payment_id: params.paymentId,
          expense_id: params.expenseId,
          allocation_type: params.amountCents >= 0 ? 'payment' : 'refund',
          allocated_cents: params.amountCents,
          created_at: now,
        },
      },
    ],
  });
}

export async function attachDocumentProof(
  engine: VaultEngine,
  params: {
    documentId: string;
    blobId?: string;
    targetType: 'expense' | 'payment';
    targetId: string;
    docType: 'itemized_receipt' | 'eob' | 'payment_proof' | 'lmn';
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
    documentedAmountCents?: number;
    createdAt?: string;
  },
): Promise<DiscoveredCommandRecord> {
  const now = params.createdAt ?? new Date().toISOString();
  const blob = await engine.writeBlob(params.bytes, params.blobId);
  return engine.commitCommand({
    commandType: 'AttachDocumentProof',
    createdAt: now,
    domainSummary: { documentId: params.documentId, docType: params.docType, targetId: params.targetId },
    writeSet: [
      {
        op: 'insert',
        table: 'documents',
        pk: { id: params.documentId },
        after: {
          id: params.documentId,
          blob_id: blob.blobId,
          file_hmac: blob.fileHmacHex,
          doc_type: params.docType,
          standardized_filename: params.filename,
          original_filename: params.filename,
          mime_type: params.mimeType,
          documented_amount_cents: params.documentedAmountCents ?? null,
          byte_size: blob.byteSize,
          padded_byte_size: blob.paddedByteSize,
          created_at: now,
        },
      },
      {
        op: 'insert',
        table: 'document_links',
        pk: { id: `dl_${params.documentId}_${params.targetId}` },
        after: {
          id: `dl_${params.documentId}_${params.targetId}`,
          document_id: params.documentId,
          target_type: params.targetType,
          target_id: params.targetId,
        },
      },
    ],
  });
}

export async function recordHsaDraw(
  engine: VaultEngine,
  params: {
    distributionId: string;
    lineId?: string;
    hsaAccountId: string;
    taxYear: number;
    distributionDate: string;
    expenseId: string;
    allocationId?: string;
    amountCents: number;
    createdAt?: string;
  },
): Promise<DiscoveredCommandRecord> {
  const now = params.createdAt ?? new Date().toISOString();
  const lineId = params.lineId ?? `line_${params.distributionId}_${params.expenseId}`;
  return engine.commitCommand({
    commandType: 'RecordHsaDraw',
    createdAt: now,
    domainSummary: { distributionId: params.distributionId, expenseId: params.expenseId, amountCents: params.amountCents },
    writeSet: [
      {
        op: 'insert',
        table: 'hsa_distributions',
        pk: { id: params.distributionId },
        after: {
          id: params.distributionId,
          hsa_account_id: params.hsaAccountId,
          tax_year: params.taxYear,
          distribution_date: params.distributionDate,
          total_cents: params.amountCents,
          created_at: now,
        },
      },
      {
        op: 'insert',
        table: 'hsa_distribution_lines',
        pk: { id: lineId },
        after: {
          id: lineId,
          distribution_id: params.distributionId,
          expense_id: params.expenseId,
          allocation_id: params.allocationId ?? null,
          amount_cents: params.amountCents,
          created_at: now,
        },
      },
    ],
  });
}

export function getLedgerSubstantiationView(engine: VaultEngine): SubstantiationSummaryRow[] {
  return engine.db.queryAll<SubstantiationSummaryRow & Record<string, string | number | null>>(
    `SELECT expense_id, effective_obligation_cents, net_paid_cents, net_hsa_reimbursed_cents,
            available_to_reimburse_cents, over_reimbursed_cents, nonqualified_hsa_card_spend_cents,
            substantiation_grade, derived_expense_status
     FROM v_expense_substantiation
     ORDER BY expense_incurred_date DESC, expense_id ASC`,
  );
}
