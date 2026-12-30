/**
 * Self-contained v1 (v0.1.24) schema & M2 migration report types.
 * Zero imports from `src/` so `packages/core` stays isolated and portable.
 */

export type V1Numeric = number | string;

export interface V1HouseholdRow {
  id: string;
  name: string;
  inbox_public_key_jwk: JsonWebKey;
  inbox_private_key_encrypted: string;
  hsa_establishment_date: string | null;
  last_backup_at: string | null;
  created_at: string;
}

export interface V1HouseholdMemberRow {
  household_id: string;
  user_id: string;
  role: 'owner' | 'member';
  created_at: string;
}

export interface V1UserSecurityProfileRow {
  user_id: string;
  default_household_id: string;
  kdf_algorithm: string;
  kdf_salt: string;
  kdf_memory_kib: number;
  kdf_iterations: number;
  kdf_parallelism: number;
  wrapped_dek_passphrase: string;
  wrapped_dek_recovery: string | null;
  inbox_api_token_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface V1ClinicalEncounterRow {
  id: string;
  household_id: string;
  plan_year: number;
  service_date: string;
  patient_name_encrypted: string;
  relationship: 'self' | 'spouse' | 'dependent';
  provider_encrypted: string;
  provider_address_encrypted: string | null;
  category:
    | 'doctor_clinic'
    | 'specialist'
    | 'pt_rehab'
    | 'hospital'
    | 'lab_imaging'
    | 'rx'
    | 'dental_vision'
    | 'mental_health'
    | 'premium'
    | 'other';
  is_preventive: boolean;
  cpt_codes_encrypted: string | null;
  diagnosis_codes_encrypted: string | null;
  service_description_encrypted: string;
  visit_summary_encrypted: string | null;
  claim_id: string | null;
  fhir_encounter_id: string | null;
  payer_eob_fhir_id: string | null;
  clinical_portal_id: string | null;
  payer_portal_id: string | null;
  billed_amount: V1Numeric | null;
  allowed_amount: V1Numeric | null;
  insurance_paid: V1Numeric | null;
  deductible_applied: V1Numeric | null;
  coinsurance_applied: V1Numeric | null;
  copay_applied: V1Numeric | null;
  patient_responsibility: V1Numeric;
  hsa_eligible: boolean;
  reimbursed_elsewhere: V1Numeric;
  other_reimbursement_source: string | null;
  taken_as_itemized_deduction: boolean;
  lmn_required: 'yes' | 'no' | 'unknown';
  manual_status_override: 'scheduled' | 'disputed' | null;
  is_historical_backfill: boolean;
  include_in_plan_simulator: boolean;
  dedup_hash: string | null;
  created_at: string;
}

export interface V1EncounterSubstantiationRow {
  encounter_id: string;
  household_id: string;
  plan_year: number;
  service_date: string;
  patient_responsibility: V1Numeric;
  hsa_eligible: boolean;
  taken_as_itemized_deduction: boolean;
  net_paid: V1Numeric;
  paid_with_hsa_amount: V1Numeric;
  hsa_reimbursed_amount: V1Numeric;
  hsa_reimbursable_remaining: V1Numeric;
  has_itemized_receipt: boolean;
  has_eob: boolean;
  has_payment_proof: boolean;
  has_lmn: boolean;
  substantiation_grade: 'A' | 'B' | 'C';
  derived_encounter_status: 'scheduled' | 'disputed' | 'awaiting_eob' | 'paid_in_full' | 'balance_due';
}

export interface V1PaymentTransactionRow {
  id: string;
  household_id: string;
  payment_date: string;
  payee_encrypted: string;
  total_paid: V1Numeric;
  payment_method: string | null;
  paid_directly_with_hsa: boolean;
  receipt_serial: string | null;
  payment_status: 'paid' | 'pending' | 'refunded';
  refund_of_payment_id: string | null;
  import_source: string;
  legacy_row_reference: string | null;
  notes_encrypted: string | null;
  dedup_hash: string | null;
  created_at: string;
}

export interface V1PaymentAllocationRow {
  id: string;
  household_id: string;
  payment_id: string;
  encounter_id: string;
  allocation_type: 'payment' | 'refund';
  allocated_amount: V1Numeric;
  created_at: string;
}

export interface V1HsaDistributionRow {
  id: string;
  household_id: string;
  tax_year: number;
  distribution_date: string;
  total_amount: V1Numeric;
  custodian_name: string | null;
  confirmation_number: string | null;
  notes_encrypted: string | null;
  created_at: string;
}

export interface V1HsaDistributionLineRow {
  id: string;
  household_id: string;
  distribution_id: string;
  allocation_id: string;
  amount: V1Numeric;
  created_at: string;
}

export interface V1EncryptedDocumentRow {
  id: string;
  household_id: string;
  payment_id: string | null;
  encounter_id: string | null;
  doc_type: 'itemized_receipt' | 'eob' | 'payment_proof' | 'lmn' | 'avs_summary' | 'lab_report' | 'other';
  standardized_filename: string;
  original_filename_encrypted: string;
  file_hmac: string;
  storage_path: string;
  encryption_iv: string;
  created_at: string;
}

export interface V1PendingInboxRow {
  id: string;
  household_id: string;
  uploaded_by: string | null;
  source: 'ios_shortcut' | 'mobile_pwa' | 'healthkit' | 'desktop_drop';
  mime_type: string;
  storage_path: string | null;
  payload_encrypted: string | null;
  wrapped_aes_key: string;
  encryption_iv: string;
  metadata_encrypted: string | null;
  status: 'pending' | 'processed' | 'dismissed';
  created_at: string;
}

export interface V1InsurancePlanRow {
  id: string;
  household_id: string;
  plan_year: number;
  carrier_name: string;
  plan_name: string;
  plan_type: 'HDHP_HSA' | 'PPO' | 'EPO' | 'HMO';
  is_active_plan: boolean;
  monthly_premium: V1Numeric;
  estimated_monthly_aptc: V1Numeric;
  employer_hsa_seed: V1Numeric;
  annual_deductible_individual: V1Numeric;
  annual_deductible_family: V1Numeric | null;
  oop_max_individual: V1Numeric;
  oop_max_family: V1Numeric | null;
  coinsurance_rate: V1Numeric;
  copay_rules_json: Record<string, unknown>;
  sbc_storage_path: string | null;
  sbc_encryption_iv: string | null;
  benefit_booklet_storage_path: string | null;
  benefit_booklet_encryption_iv: string | null;
  created_at: string;
}

export interface V1ConnectedPortalRow {
  id: string;
  household_id: string;
  user_id: string;
  portal_type: 'ehr_clinical' | 'payer_eob';
  organization_name: string;
  fhir_base_url: string;
  client_id: string;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: string | null;
  last_sync_at: string | null;
  created_at: string;
}

export interface V1LongitudinalMetricRow {
  id: string;
  household_id: string;
  user_id: string;
  recorded_date: string;
  source: string;
  category: string;
  payload_encrypted: string;
  encounter_id: string | null;
  created_at: string;
}

export interface V1LocalAiInsightRow {
  id: string;
  household_id: string;
  user_id: string;
  generated_at: string;
  model_name: string;
  time_window_days: number;
  prompt_focus: string;
  insight_markdown_encrypted: string;
}

export interface V1BackupManifest {
  schemaVersion: number;
  app?: string;
  exportedAt: string;
  householdId: string;
  recordCounts: Record<string, number>;
  hashes: {
    databaseJsonSha256: string;
    blobsSha256: Record<string, string>;
  };
}

export interface V1VaultSnapshot {
  sourceMode: 'v1_backup_zip' | 'v1_live_supabase';
  household: V1HouseholdRow;
  household_members: V1HouseholdMemberRow[];
  user_security_profile: V1UserSecurityProfileRow;
  clinical_encounters: V1ClinicalEncounterRow[];
  payment_transactions: V1PaymentTransactionRow[];
  payment_allocations: V1PaymentAllocationRow[];
  hsa_distributions: V1HsaDistributionRow[];
  hsa_distribution_lines: V1HsaDistributionLineRow[];
  encrypted_documents: V1EncryptedDocumentRow[];
  insurance_plans: V1InsurancePlanRow[];
  connected_portals: V1ConnectedPortalRow[];
  longitudinal_metrics: V1LongitudinalMetricRow[];
  local_ai_insights: V1LocalAiInsightRow[];
  pending_inbox: V1PendingInboxRow[];
  live_substantiation_rows?: V1EncounterSubstantiationRow[];
  encryptedBlobsByStoragePath: Map<string, Uint8Array<ArrayBuffer>>;
  omittedTables: string[];
}

export type V1UnlockCredential =
  | { mode: 'passphrase'; passphrase: string }
  | { mode: 'recovery'; recoveryKey: string };

export interface ParityMetricCheck {
  name: string;
  v1Value: number;
  v2Value: number;
  diff: number;
}

export interface RawAccountingParityReport {
  passed: boolean;
  checks: ParityMetricCheck[];
  failedChecks: ParityMetricCheck[];
}

export type RuleUpgradeDeltaCode =
  | 'PROOF_AMOUNT_NULL_CAPS_AT_B'
  | 'SINGLE_AUTHORITATIVE_DOC_UPGRADED_TO_B'
  | 'AUTO_COPAY_GRADED_B_AUTO'
  | 'PRE_HSA_ESTABLISHMENT_DATE'
  | 'OVERPAID_CREDIT_DUE_STATUS'
  | 'PREMIUM_EXPENSE_KIND_NO_EOB_WAIT'
  | 'STANDALONE_REFUNDED_PAYMENT_VOIDED'
  | 'PENDING_PAYMENT_EXCLUDED_FROM_NET_PAID'
  | 'DIRECT_HSA_CARD_PRE_ESTABLISHMENT_OR_INELIGIBLE'
  | 'OVER_REIMBURSED_EXPENSE_ALERT'
  | 'UNLINKED_DISTRIBUTION_BALANCE'
  | 'MISSING_V1_HSA_ESTABLISHMENT_DATE_DEFAULTED'
  | 'LEGACY_ZIP_OMITTED_PHASE3_4_TABLES';

export interface ExpenseRuleDeltaEntry {
  expenseId: string;
  serviceDate: string;
  v1AvailableCents: number;
  v2AvailableCents: number;
  v1Grade: string;
  v2Grade: string;
  v1Status: string;
  v2Status: string;
  v2OverReimbursedCents: number;
  v2NonqualifiedCardCents: number;
  reasonCodes: RuleUpgradeDeltaCode[];
}

export interface UnlinkedDistributionDeltaEntry {
  distributionId: string;
  distributionDate: string;
  totalCents: number;
  netAllocatedLinesCents: number;
  unsubstantiatedDistributionCents: number;
}

export interface RuleUpgradeDeltaReport {
  householdNotices: RuleUpgradeDeltaCode[];
  codeCounts: Partial<Record<RuleUpgradeDeltaCode, number>>;
  expenseDeltas: ExpenseRuleDeltaEntry[];
  unexplainedExpenseDeltas: ExpenseRuleDeltaEntry[];
  unlinkedDistributions: UnlinkedDistributionDeltaEntry[];
  v2HouseholdSummary: {
    totalAvailableToReimburseCents: number;
    totalExpenseOverReimbursedCents: number;
    totalUnlinkedDistributionCents: number;
    totalNonqualifiedHsaCardSpendCents: number;
    totalActionableHsaAlertCents: number;
  };
}

export interface ResealedInboxItem {
  inboxId: string;
  source: V1PendingInboxRow['source'];
  mimeType: string;
  createdAt: string;
  envelope: Uint8Array<ArrayBuffer>;
  envelopeSha256: string;
  paddedByteSize: number;
}

export interface V1ToV2MigrationResult {
  sourceMode: V1VaultSnapshot['sourceMode'];
  v1HouseholdId: string;
  v2HouseholdId: string;
  recoveryKey: string;
  checkpointSeq: 0;
  checkpointId: string;
  checkpointFile: string;
  checkpointSha256: string;
  genesisCommandHash: string;
  createdPersons: Array<{
    id: string;
    displayName: string;
    relationship: 'self' | 'spouse' | 'dependent';
    aliasCount: number;
  }>;
  createdHsaAccounts: Array<{
    id: string;
    custodianName: string;
    effectiveEstablishedDate: string;
  }>;
  importBatchId: string;
  resealedPendingInboxItems: ResealedInboxItem[];
  parityReport: RawAccountingParityReport;
  deltaReport: RuleUpgradeDeltaReport;
}
