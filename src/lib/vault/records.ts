import type { SupabaseClient } from '@supabase/supabase-js';
import {
  aadForBlob,
  aadForColumn,
  decryptBytes,
  decryptNullableString,
  decryptString,
  encryptBytes,
  encryptNullableString,
  encryptString,
} from '@/lib/crypto/aes';
import { computeDedupHmac, computeFileHmac } from '@/lib/crypto/hmac';
import type {
  AllocationType,
  ClinicalEncounter,
  ClinicalEncounterRow,
  DocumentType,
  EncounterCategory,
  EncounterSubstantiationRow,
  EncryptedDocument,
  EncryptedDocumentRow,
  HsaDistribution,
  HsaDistributionLineRow,
  HsaDistributionRow,
  ImportSource,
  LmnRequired,
  ManualStatusOverride,
  PaymentAllocationRow,
  PaymentStatus,
  PaymentTransaction,
  PaymentTransactionRow,
  RelationshipType,
} from '@/types/database';

export interface VaultCryptoContext {
  householdId: string;
  dek: CryptoKey;
  hmacKey: CryptoKey;
}

const VAULT_PAGE_SIZE = 1000;

async function fetchAllPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const results: T[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await fetchPage(offset, offset + VAULT_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    if (rows.length === 0) break;
    results.push(...rows);
    if (rows.length < VAULT_PAGE_SIZE) break;
    offset += rows.length;
  }

  return results;
}

export interface UpsertEncounterInput {
  id?: string;
  plan_year: number;
  service_date: string;
  patient_name: string;
  relationship: RelationshipType;
  provider: string;
  provider_address?: string;
  category: EncounterCategory;
  is_preventive: boolean;
  cpt_codes?: string;
  diagnosis_codes?: string;
  service_description: string;
  visit_summary?: string;
  claim_id?: string | null;
  fhir_encounter_id?: string | null;
  payer_eob_fhir_id?: string | null;
  clinical_portal_id?: string | null;
  payer_portal_id?: string | null;
  billed_amount?: number | null;
  allowed_amount?: number | null;
  insurance_paid?: number | null;
  deductible_applied?: number | null;
  coinsurance_applied?: number | null;
  copay_applied?: number | null;
  patient_responsibility: number;
  hsa_eligible: boolean;
  reimbursed_elsewhere?: number;
  other_reimbursement_source?: string | null;
  taken_as_itemized_deduction: boolean;
  lmn_required: LmnRequired;
  manual_status_override?: ManualStatusOverride;
  is_historical_backfill?: boolean;
  include_in_plan_simulator?: boolean;
}

export async function decryptEncounterRow(
  row: ClinicalEncounterRow,
  sub: EncounterSubstantiationRow,
  dek: CryptoKey,
): Promise<ClinicalEncounter> {
  const [
    patient_name,
    provider,
    provider_address,
    cpt_codes,
    diagnosis_codes,
    service_description,
    visit_summary,
  ] = await Promise.all([
    decryptString(dek, row.patient_name_encrypted, aadForColumn('clinical_encounters', 'patient_name_encrypted', row.id)),
    decryptString(dek, row.provider_encrypted, aadForColumn('clinical_encounters', 'provider_encrypted', row.id)),
    decryptNullableString(dek, row.provider_address_encrypted, aadForColumn('clinical_encounters', 'provider_address_encrypted', row.id)),
    decryptNullableString(dek, row.cpt_codes_encrypted, aadForColumn('clinical_encounters', 'cpt_codes_encrypted', row.id)),
    decryptNullableString(dek, row.diagnosis_codes_encrypted, aadForColumn('clinical_encounters', 'diagnosis_codes_encrypted', row.id)),
    decryptString(dek, row.service_description_encrypted, aadForColumn('clinical_encounters', 'service_description_encrypted', row.id)),
    decryptNullableString(dek, row.visit_summary_encrypted, aadForColumn('clinical_encounters', 'visit_summary_encrypted', row.id)),
  ]);

  return {
    id: row.id,
    household_id: row.household_id,
    plan_year: row.plan_year,
    service_date: row.service_date,
    patient_name,
    relationship: row.relationship,
    provider,
    provider_address,
    category: row.category,
    is_preventive: row.is_preventive,
    cpt_codes,
    diagnosis_codes,
    service_description,
    visit_summary,
    claim_id: row.claim_id,
    fhir_encounter_id: row.fhir_encounter_id,
    payer_eob_fhir_id: row.payer_eob_fhir_id,
    clinical_portal_id: row.clinical_portal_id,
    payer_portal_id: row.payer_portal_id,
    billed_amount: row.billed_amount,
    allowed_amount: row.allowed_amount,
    insurance_paid: row.insurance_paid,
    deductible_applied: row.deductible_applied,
    coinsurance_applied: row.coinsurance_applied,
    copay_applied: row.copay_applied,
    patient_responsibility: Number(row.patient_responsibility),
    hsa_eligible: row.hsa_eligible,
    reimbursed_elsewhere: Number(row.reimbursed_elsewhere),
    other_reimbursement_source: row.other_reimbursement_source,
    taken_as_itemized_deduction: row.taken_as_itemized_deduction,
    lmn_required: row.lmn_required,
    manual_status_override: row.manual_status_override,
    is_historical_backfill: row.is_historical_backfill,
    include_in_plan_simulator: row.include_in_plan_simulator,
    created_at: row.created_at,
    substantiation: {
      ...sub,
      patient_responsibility: Number(sub.patient_responsibility),
      net_paid: Number(sub.net_paid),
      paid_with_hsa_amount: Number(sub.paid_with_hsa_amount),
      hsa_reimbursed_amount: Number(sub.hsa_reimbursed_amount),
      hsa_reimbursable_remaining: Number(sub.hsa_reimbursable_remaining),
    },
  };
}

export async function listDecryptedEncounters(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
): Promise<ClinicalEncounter[]> {
  const [rows, subRows] = await Promise.all([
    fetchAllPages<ClinicalEncounterRow>((from, to) =>
      supabase
        .from('clinical_encounters')
        .select('*')
        .eq('household_id', ctx.householdId)
        .order('service_date', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<EncounterSubstantiationRow>((from, to) =>
      supabase
        .from('v_encounter_substantiation')
        .select('*')
        .eq('household_id', ctx.householdId)
        .order('encounter_id', { ascending: true })
        .range(from, to),
    ),
  ]);

  const subMap = new Map<string, EncounterSubstantiationRow>();
  for (const s of subRows) {
    subMap.set(s.encounter_id, s);
  }

  return Promise.all(
    rows.map((row) => {
      const sub: EncounterSubstantiationRow = subMap.get(row.id) ?? {
        encounter_id: row.id,
        household_id: row.household_id,
        plan_year: row.plan_year,
        service_date: row.service_date,
        patient_responsibility: Number(row.patient_responsibility),
        hsa_eligible: row.hsa_eligible,
        taken_as_itemized_deduction: row.taken_as_itemized_deduction,
        net_paid: 0,
        paid_with_hsa_amount: 0,
        hsa_reimbursed_amount: 0,
        hsa_reimbursable_remaining: 0,
        has_itemized_receipt: false,
        has_eob: false,
        has_payment_proof: false,
        has_lmn: false,
        substantiation_grade:
          row.is_historical_backfill && row.lmn_required !== 'yes' ? 'B' : 'C',
        derived_encounter_status: 'balance_due',
      };
      return decryptEncounterRow(row, sub, ctx.dek);
    }),
  );
}

export async function upsertEncryptedEncounter(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  input: UpsertEncounterInput,
): Promise<string> {
  const id = input.id ?? crypto.randomUUID();

  const claimIdTrimmed = input.claim_id?.trim() || null;

  const [
    patient_name_encrypted,
    provider_encrypted,
    provider_address_encrypted,
    cpt_codes_encrypted,
    diagnosis_codes_encrypted,
    service_description_encrypted,
    visit_summary_encrypted,
    dedup_hash,
  ] = await Promise.all([
    encryptString(ctx.dek, input.patient_name.trim(), aadForColumn('clinical_encounters', 'patient_name_encrypted', id)),
    encryptString(ctx.dek, input.provider.trim(), aadForColumn('clinical_encounters', 'provider_encrypted', id)),
    encryptNullableString(ctx.dek, input.provider_address?.trim(), aadForColumn('clinical_encounters', 'provider_address_encrypted', id)),
    encryptNullableString(ctx.dek, input.cpt_codes?.trim(), aadForColumn('clinical_encounters', 'cpt_codes_encrypted', id)),
    encryptNullableString(ctx.dek, input.diagnosis_codes?.trim(), aadForColumn('clinical_encounters', 'diagnosis_codes_encrypted', id)),
    encryptString(ctx.dek, input.service_description.trim(), aadForColumn('clinical_encounters', 'service_description_encrypted', id)),
    encryptNullableString(ctx.dek, input.visit_summary?.trim(), aadForColumn('clinical_encounters', 'visit_summary_encrypted', id)),
    claimIdTrimmed
      ? computeDedupHmac(ctx.hmacKey, [
          'encounter',
          input.service_date,
          input.provider,
          input.patient_name,
          input.patient_responsibility.toFixed(2),
          claimIdTrimmed,
        ])
      : Promise.resolve(null),
  ]);

  const payload = {
    id,
    household_id: ctx.householdId,
    plan_year: input.plan_year,
    service_date: input.service_date,
    patient_name_encrypted,
    relationship: input.relationship,
    provider_encrypted,
    provider_address_encrypted,
    category: input.category,
    is_preventive: input.is_preventive,
    cpt_codes_encrypted,
    diagnosis_codes_encrypted,
    service_description_encrypted,
    visit_summary_encrypted,
    claim_id: input.claim_id?.trim() || null,
    fhir_encounter_id: input.fhir_encounter_id?.trim() || null,
    payer_eob_fhir_id: input.payer_eob_fhir_id?.trim() || null,
    clinical_portal_id: input.clinical_portal_id || null,
    payer_portal_id: input.payer_portal_id || null,
    billed_amount: input.billed_amount ?? null,
    allowed_amount: input.allowed_amount ?? null,
    insurance_paid: input.insurance_paid ?? null,
    deductible_applied: input.deductible_applied ?? null,
    coinsurance_applied: input.coinsurance_applied ?? null,
    copay_applied: input.copay_applied ?? null,
    patient_responsibility: input.patient_responsibility,
    hsa_eligible: input.hsa_eligible,
    reimbursed_elsewhere: input.reimbursed_elsewhere ?? 0,
    other_reimbursement_source: input.other_reimbursement_source?.trim() || null,
    taken_as_itemized_deduction: input.taken_as_itemized_deduction,
    lmn_required: input.lmn_required,
    manual_status_override: input.manual_status_override ?? null,
    is_historical_backfill: input.is_historical_backfill ?? false,
    include_in_plan_simulator: input.include_in_plan_simulator ?? true,
    dedup_hash,
  };

  const { error } = input.id
    ? await supabase
        .from('clinical_encounters')
        .update(payload)
        .eq('id', id)
        .eq('household_id', ctx.householdId)
    : await supabase.from('clinical_encounters').insert(payload);

  if (error) throw new Error(error.message);
  return id;
}

export async function deleteEncounter(
  supabase: SupabaseClient,
  householdId: string,
  encounterId: string,
): Promise<void> {
  const { error } = await supabase
    .from('clinical_encounters')
    .delete()
    .eq('id', encounterId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

/**
 * Re-encrypts and updates `patient_name_encrypted` for a batch of encounters
 * so duplicate member name variants (e.g. "NATHANIEL STOTT", "Nathan Stott", "Self")
 * are reconciled into a single canonical name across the entire vault.
 */
export async function mergeEncounterPatientNames(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  encounterIds: readonly string[],
  canonicalName: string,
): Promise<number> {
  const trimmed = canonicalName.trim();
  if (!trimmed) {
    throw new Error('Canonical member name cannot be empty');
  }
  if (encounterIds.length === 0) return 0;

  let updated = 0;
  for (const id of encounterIds) {
    const patient_name_encrypted = await encryptString(
      ctx.dek,
      trimmed,
      aadForColumn('clinical_encounters', 'patient_name_encrypted', id),
    );
    const { error } = await supabase
      .from('clinical_encounters')
      .update({ patient_name_encrypted })
      .eq('id', id)
      .eq('household_id', ctx.householdId);
    if (error) throw new Error(error.message);
    updated += 1;
  }
  return updated;
}

// ============================================================
// Payments & Allocations
// ============================================================

export interface UpsertPaymentInput {
  id?: string;
  payment_date: string;
  payee: string;
  total_paid: number;
  payment_method?: string | null;
  paid_directly_with_hsa: boolean;
  receipt_serial?: string | null;
  payment_status: PaymentStatus;
  refund_of_payment_id?: string | null;
  import_source?: ImportSource;
  legacy_row_reference?: string | null;
  notes?: string;
}

export async function listDecryptedPayments(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
): Promise<PaymentTransaction[]> {
  const rows = await fetchAllPages<PaymentTransactionRow>((from, to) =>
    supabase
      .from('payment_transactions')
      .select('*')
      .eq('household_id', ctx.householdId)
      .order('payment_date', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  );

  return Promise.all(
    rows.map(async (row) => {
      const [payee, notes] = await Promise.all([
        decryptString(ctx.dek, row.payee_encrypted, aadForColumn('payment_transactions', 'payee_encrypted', row.id)),
        decryptNullableString(ctx.dek, row.notes_encrypted, aadForColumn('payment_transactions', 'notes_encrypted', row.id)),
      ]);
      return {
        id: row.id,
        household_id: row.household_id,
        payment_date: row.payment_date,
        payee,
        total_paid: Number(row.total_paid),
        payment_method: row.payment_method,
        paid_directly_with_hsa: row.paid_directly_with_hsa,
        receipt_serial: row.receipt_serial,
        payment_status: row.payment_status,
        refund_of_payment_id: row.refund_of_payment_id,
        import_source: row.import_source,
        legacy_row_reference: row.legacy_row_reference,
        notes,
        created_at: row.created_at,
      };
    }),
  );
}

export async function upsertEncryptedPayment(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  input: UpsertPaymentInput,
): Promise<string> {
  const id = input.id ?? crypto.randomUUID();
  const receiptSerialTrimmed = input.receipt_serial?.trim() || null;
  const [payee_encrypted, notes_encrypted, dedup_hash] = await Promise.all([
    encryptString(ctx.dek, input.payee.trim(), aadForColumn('payment_transactions', 'payee_encrypted', id)),
    encryptNullableString(ctx.dek, input.notes?.trim(), aadForColumn('payment_transactions', 'notes_encrypted', id)),
    receiptSerialTrimmed
      ? computeDedupHmac(ctx.hmacKey, [
          'payment',
          input.payment_date,
          input.payee,
          input.total_paid.toFixed(2),
          receiptSerialTrimmed,
        ])
      : Promise.resolve(null),
  ]);

  const payload = {
    id,
    household_id: ctx.householdId,
    payment_date: input.payment_date,
    payee_encrypted,
    total_paid: input.total_paid,
    payment_method: input.payment_method?.trim() || null,
    paid_directly_with_hsa: input.paid_directly_with_hsa,
    receipt_serial: input.receipt_serial?.trim() || null,
    payment_status: input.payment_status,
    refund_of_payment_id: input.refund_of_payment_id || null,
    import_source: input.import_source ?? 'manual',
    legacy_row_reference: input.legacy_row_reference?.trim() || null,
    notes_encrypted,
    dedup_hash,
  };

  const { error } = input.id
    ? await supabase
        .from('payment_transactions')
        .update(payload)
        .eq('id', id)
        .eq('household_id', ctx.householdId)
    : await supabase.from('payment_transactions').insert(payload);

  if (error) throw new Error(error.message);
  return id;
}

export async function deletePayment(
  supabase: SupabaseClient,
  householdId: string,
  paymentId: string,
): Promise<void> {
  const { error } = await supabase
    .from('payment_transactions')
    .delete()
    .eq('id', paymentId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

export async function listPaymentAllocations(
  supabase: SupabaseClient,
  householdId: string,
): Promise<PaymentAllocationRow[]> {
  const rows = await fetchAllPages<PaymentAllocationRow>((from, to) =>
    supabase
      .from('payment_allocations')
      .select('*')
      .eq('household_id', householdId)
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows.map((a) => ({
    ...a,
    allocated_amount: Number(a.allocated_amount),
  }));
}

export async function createPaymentAllocation(
  supabase: SupabaseClient,
  householdId: string,
  input: {
    payment_id: string;
    encounter_id: string;
    allocation_type: AllocationType;
    allocated_amount: number;
  },
): Promise<void> {
  const id = crypto.randomUUID();
  const { error } = await supabase.from('payment_allocations').insert({
    id,
    household_id: householdId,
    payment_id: input.payment_id,
    encounter_id: input.encounter_id,
    allocation_type: input.allocation_type,
    allocated_amount: input.allocated_amount,
  });
  if (error) throw new Error(error.message);
}

export async function deletePaymentAllocation(
  supabase: SupabaseClient,
  householdId: string,
  allocationId: string,
): Promise<void> {
  const { error } = await supabase
    .from('payment_allocations')
    .delete()
    .eq('id', allocationId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

/**
 * Standing-Rule Settlement Action ("Mark Paid — No Receipt Saved"):
 * Settles an encounter's remaining unpaid patient responsibility via an out-of-pocket
 * payment transaction + allocation on `service_date` so EOB-substantiated visits (Grade B)
 * enter the HSA reimbursable bank without requiring a separate card receipt.
 */
export async function markEncounterPaidStandingRule(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  encounter: Pick<
    ClinicalEncounter,
    'id' | 'service_date' | 'provider' | 'patient_responsibility' | 'claim_id' | 'substantiation'
  >,
): Promise<{ paymentId: string; settledAmount: number }> {
  const remaining =
    Math.round(
      (encounter.patient_responsibility - encounter.substantiation.net_paid) * 100,
    ) / 100;
  if (remaining <= 0.01) {
    throw new Error('This encounter already has no remaining unpaid balance.');
  }

  const serialKey = encounter.claim_id?.trim() || encounter.id;
  const paymentId = await upsertEncryptedPayment(supabase, ctx, {
    payment_date: encounter.service_date,
    payee: encounter.provider,
    total_paid: remaining,
    payment_method: 'Out-of-pocket (Standing Rule — No Receipt)',
    paid_directly_with_hsa: false,
    receipt_serial: `STANDING-PAID:${serialKey}`,
    payment_status: 'paid',
    import_source: 'manual',
    notes: `Marked paid out-of-pocket under standing rule (no separate receipt saved); substantiated by EOB/statement${
      encounter.claim_id ? ` (Claim #${encounter.claim_id})` : ''
    }.`,
  });

  await createPaymentAllocation(supabase, ctx.householdId, {
    payment_id: paymentId,
    encounter_id: encounter.id,
    allocation_type: 'payment',
    allocated_amount: remaining,
  });

  return { paymentId, settledAmount: remaining };
}

// ============================================================
// HSA Distributions & Distribution Lines
// ============================================================

export async function listDecryptedDistributions(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
): Promise<HsaDistribution[]> {
  const { data, error } = await supabase
    .from('hsa_distributions')
    .select('*')
    .eq('household_id', ctx.householdId)
    .order('distribution_date', { ascending: false });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as HsaDistributionRow[];

  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      household_id: row.household_id,
      tax_year: row.tax_year,
      distribution_date: row.distribution_date,
      total_amount: Number(row.total_amount),
      custodian_name: row.custodian_name,
      confirmation_number: row.confirmation_number,
      notes: await decryptNullableString(
        ctx.dek,
        row.notes_encrypted,
        aadForColumn('hsa_distributions', 'notes_encrypted', row.id),
      ),
      created_at: row.created_at,
    })),
  );
}

export async function createHsaDistribution(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  input: {
    tax_year: number;
    distribution_date: string;
    total_amount: number;
    custodian_name?: string | null;
    confirmation_number?: string | null;
    notes?: string;
  },
): Promise<string> {
  const id = crypto.randomUUID();
  const notes_encrypted = await encryptNullableString(
    ctx.dek,
    input.notes?.trim(),
    aadForColumn('hsa_distributions', 'notes_encrypted', id),
  );

  const { error } = await supabase.from('hsa_distributions').insert({
    id,
    household_id: ctx.householdId,
    tax_year: input.tax_year,
    distribution_date: input.distribution_date,
    total_amount: input.total_amount,
    custodian_name: input.custodian_name?.trim() || null,
    confirmation_number: input.confirmation_number?.trim() || null,
    notes_encrypted,
  });

  if (error) throw new Error(error.message);
  return id;
}

export async function deleteHsaDistribution(
  supabase: SupabaseClient,
  householdId: string,
  distributionId: string,
): Promise<void> {
  const { error } = await supabase
    .from('hsa_distributions')
    .delete()
    .eq('id', distributionId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

export async function listHsaDistributionLines(
  supabase: SupabaseClient,
  householdId: string,
): Promise<HsaDistributionLineRow[]> {
  const { data, error } = await supabase
    .from('hsa_distribution_lines')
    .select('*')
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
  return ((data ?? []) as HsaDistributionLineRow[]).map((l) => ({
    ...l,
    amount: Number(l.amount),
  }));
}

export async function createHsaDistributionLine(
  supabase: SupabaseClient,
  householdId: string,
  input: {
    distribution_id: string;
    allocation_id: string;
    amount: number;
  },
): Promise<void> {
  const id = crypto.randomUUID();
  const { error } = await supabase.from('hsa_distribution_lines').insert({
    id,
    household_id: householdId,
    distribution_id: input.distribution_id,
    allocation_id: input.allocation_id,
    amount: input.amount,
  });
  if (error) throw new Error(error.message);
}

export async function deleteHsaDistributionLine(
  supabase: SupabaseClient,
  householdId: string,
  lineId: string,
): Promise<void> {
  const { error } = await supabase
    .from('hsa_distribution_lines')
    .delete()
    .eq('id', lineId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

// ============================================================
// Encrypted Documents (Direct Signed Upload + Client Decrypt)
// ============================================================

export function buildStandardizedFilename(
  docType: DocumentType,
  datePrefix: string,
  originalName: string,
  documentId: string,
): string {
  const extMatch = originalName.toLowerCase().match(/\.(pdf|png|jpg|jpeg|webp|heic|txt|csv)$/);
  const ext = extMatch ? extMatch[1] : 'bin';
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(datePrefix)
    ? datePrefix
    : new Date().toISOString().slice(0, 10);
  return `${safeDate}_${docType}_${documentId.slice(0, 8)}.${ext}`;
}

export async function listDecryptedDocuments(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
): Promise<EncryptedDocument[]> {
  const rows = await fetchAllPages<EncryptedDocumentRow>((from, to) =>
    supabase
      .from('encrypted_documents')
      .select('*')
      .eq('household_id', ctx.householdId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  );

  return Promise.all(
    rows.map(async (row) => ({
      id: row.id,
      household_id: row.household_id,
      payment_id: row.payment_id,
      encounter_id: row.encounter_id,
      doc_type: row.doc_type,
      standardized_filename: row.standardized_filename,
      original_filename: await decryptString(
        ctx.dek,
        row.original_filename_encrypted,
        aadForColumn('encrypted_documents', 'original_filename_encrypted', row.id),
      ),
      file_hmac: row.file_hmac,
      storage_path: row.storage_path,
      encryption_iv: row.encryption_iv,
      created_at: row.created_at,
    })),
  );
}

export async function uploadEncryptedDocument(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  input: {
    file: File;
    doc_type: DocumentType;
    date_prefix: string;
    encounter_id?: string | null;
    payment_id?: string | null;
  },
): Promise<{
  documentId: string;
  duplicateWarning: boolean;
  storagePath: string;
  ivBase64: string;
}> {
  const documentId = crypto.randomUUID();
  const rawBuffer = new Uint8Array(await input.file.arrayBuffer());
  const fileHmac = await computeFileHmac(ctx.hmacKey, rawBuffer);

  const { data: existingDup } = await supabase
    .from('encrypted_documents')
    .select('id')
    .eq('household_id', ctx.householdId)
    .eq('file_hmac', fileHmac)
    .limit(1);

  const { encryptedBytes, ivBase64 } = await encryptBytes(
    ctx.dek,
    rawBuffer,
    aadForBlob(documentId),
  );

  const storagePath = `${ctx.householdId}/${documentId}.enc`;
  const { data: signedData, error: signedErr } = await supabase.storage
    .from('phi-vault')
    .createSignedUploadUrl(storagePath);

  if (signedErr || !signedData) {
    throw new Error(signedErr?.message ?? 'Failed to create signed upload URL');
  }

  const encryptedBlob = new Blob([encryptedBytes], { type: 'application/octet-stream' });
  const { error: uploadErr } = await supabase.storage
    .from('phi-vault')
    .uploadToSignedUrl(storagePath, signedData.token, encryptedBlob, {
      contentType: 'application/octet-stream',
    });

  if (uploadErr) {
    throw new Error(uploadErr.message);
  }

  const original_filename_encrypted = await encryptString(
    ctx.dek,
    input.file.name,
    aadForColumn('encrypted_documents', 'original_filename_encrypted', documentId),
  );

  const standardized_filename = buildStandardizedFilename(
    input.doc_type,
    input.date_prefix,
    input.file.name,
    documentId,
  );

  const { error: insertErr } = await supabase.from('encrypted_documents').insert({
    id: documentId,
    household_id: ctx.householdId,
    payment_id: input.payment_id || null,
    encounter_id: input.encounter_id || null,
    doc_type: input.doc_type,
    standardized_filename,
    original_filename_encrypted,
    file_hmac: fileHmac,
    storage_path: storagePath,
    encryption_iv: ivBase64,
  });

  if (insertErr) {
    // Clean up orphaned storage blob on metadata insert failure
    await supabase.storage.from('phi-vault').remove([storagePath]);
    throw new Error(insertErr.message);
  }

  return {
    documentId,
    duplicateWarning: (existingDup?.length ?? 0) > 0,
    storagePath,
    ivBase64,
  };
}

const STORAGE_PATH_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.enc$/i;

export async function downloadAndDecryptDocument(
  supabase: SupabaseClient,
  dek: CryptoKey,
  doc: Pick<EncryptedDocumentRow, 'id' | 'storage_path' | 'standardized_filename'>,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string }> {
  if (!STORAGE_PATH_REGEX.test(doc.storage_path)) {
    throw new Error('Invalid encrypted document storage path');
  }
  const { data: signed, error: signErr } = await supabase.storage
    .from('phi-vault')
    .createSignedUrl(doc.storage_path, 120);

  if (signErr || !signed) {
    throw new Error(signErr?.message ?? 'Failed to create signed download URL');
  }

  const response = await fetch(signed.signedUrl);
  if (!response.ok) {
    throw new Error(`Storage download failed (${response.status})`);
  }

  const encryptedBytes = new Uint8Array(await response.arrayBuffer());
  const bytes = await decryptBytes(dek, encryptedBytes, aadForBlob(doc.id));

  const lower = doc.standardized_filename.toLowerCase();
  let mimeType = 'application/octet-stream';
  if (lower.endsWith('.pdf')) mimeType = 'application/pdf';
  else if (lower.endsWith('.png')) mimeType = 'image/png';
  else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) mimeType = 'image/jpeg';
  else if (lower.endsWith('.webp')) mimeType = 'image/webp';
  else if (lower.endsWith('.txt')) mimeType = 'text/plain';
  else if (lower.endsWith('.csv')) mimeType = 'text/csv';

  return { bytes, mimeType };
}

export async function updateEncryptedDocumentType(
  supabase: SupabaseClient,
  householdId: string,
  doc: Pick<EncryptedDocument, 'id' | 'original_filename' | 'standardized_filename'>,
  newDocType: DocumentType,
): Promise<{ doc_type: DocumentType; standardized_filename: string }> {
  const dateMatch = /^(\d{4}-\d{2}-\d{2})_/.exec(doc.standardized_filename);
  const datePrefix = dateMatch ? dateMatch[1] : new Date().toISOString().slice(0, 10);
  const standardized_filename = buildStandardizedFilename(
    newDocType,
    datePrefix,
    doc.original_filename || doc.standardized_filename,
    doc.id,
  );

  const { error } = await supabase
    .from('encrypted_documents')
    .update({ doc_type: newDocType, standardized_filename })
    .eq('id', doc.id)
    .eq('household_id', householdId);

  if (error) throw new Error(error.message);
  return { doc_type: newDocType, standardized_filename };
}

export async function updateEncryptedDocumentEncounterLink(
  supabase: SupabaseClient,
  householdId: string,
  documentId: string,
  encounterId: string | null,
): Promise<void> {
  const { error } = await supabase
    .from('encrypted_documents')
    .update({ encounter_id: encounterId })
    .eq('id', documentId)
    .eq('household_id', householdId);

  if (error) throw new Error(error.message);
}

export async function updateEncryptedDocumentPaymentLink(
  supabase: SupabaseClient,
  householdId: string,
  documentId: string,
  paymentId: string | null,
): Promise<void> {
  const { error } = await supabase
    .from('encrypted_documents')
    .update({ payment_id: paymentId })
    .eq('id', documentId)
    .eq('household_id', householdId);

  if (error) throw new Error(error.message);
}

export async function deleteEncryptedDocument(
  supabase: SupabaseClient,
  householdId: string,
  doc: Pick<EncryptedDocument, 'id' | 'storage_path'>,
): Promise<void> {
  const { error: dbErr } = await supabase
    .from('encrypted_documents')
    .delete()
    .eq('id', doc.id)
    .eq('household_id', householdId);
  if (dbErr) throw new Error(dbErr.message);

  await supabase.storage.from('phi-vault').remove([doc.storage_path]);
}
