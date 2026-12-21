export type HouseholdRole = 'owner' | 'member';
export type RelationshipType = 'self' | 'spouse' | 'dependent';
export type EncounterCategory =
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
export type LmnRequired = 'yes' | 'no' | 'unknown';
export type ManualStatusOverride = 'scheduled' | 'disputed' | null;
export type PaymentStatus = 'paid' | 'pending' | 'refunded';
export type ImportSource =
  | 'manual'
  | 'inbox_ai'
  | 'legacy_excel'
  | 'regence_csv'
  | 'bulk_pdf'
  | 'fhir_sync';
export type AllocationType = 'payment' | 'refund';
export type DocumentType =
  | 'itemized_receipt'
  | 'eob'
  | 'payment_proof'
  | 'lmn'
  | 'avs_summary'
  | 'lab_report'
  | 'other';
export type SubstantiationGrade = 'A' | 'B' | 'C';
export type DerivedEncounterStatus =
  | 'scheduled'
  | 'disputed'
  | 'awaiting_eob'
  | 'paid_in_full'
  | 'balance_due';

export interface HouseholdRow {
  id: string;
  name: string;
  inbox_public_key_jwk: JsonWebKey;
  inbox_private_key_encrypted: string;
  hsa_establishment_date: string | null;
  last_backup_at: string | null;
  created_at: string;
}

export interface HouseholdMemberRow {
  household_id: string;
  user_id: string;
  role: HouseholdRole;
  created_at: string;
}

export interface UserSecurityProfileRow {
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

export interface UserVaultPasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  device_name: string;
  prf_salt: string;
  wrapped_dek_prf: string;
  last_used_at: string | null;
  created_at: string;
}

export interface ClinicalEncounterRow {
  id: string;
  household_id: string;
  plan_year: number;
  service_date: string;
  patient_name_encrypted: string;
  relationship: RelationshipType;
  provider_encrypted: string;
  provider_address_encrypted: string | null;
  category: EncounterCategory;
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
  billed_amount: number | null;
  allowed_amount: number | null;
  insurance_paid: number | null;
  deductible_applied: number | null;
  coinsurance_applied: number | null;
  copay_applied: number | null;
  patient_responsibility: number;
  hsa_eligible: boolean;
  reimbursed_elsewhere: number;
  other_reimbursement_source: string | null;
  taken_as_itemized_deduction: boolean;
  lmn_required: LmnRequired;
  manual_status_override: ManualStatusOverride;
  is_historical_backfill: boolean;
  include_in_plan_simulator: boolean;
  dedup_hash: string | null;
  created_at: string;
}

export interface EncounterSubstantiationRow {
  encounter_id: string;
  household_id: string;
  plan_year: number;
  service_date: string;
  patient_responsibility: number;
  hsa_eligible: boolean;
  taken_as_itemized_deduction: boolean;
  net_paid: number;
  paid_with_hsa_amount: number;
  hsa_reimbursed_amount: number;
  hsa_reimbursable_remaining: number;
  has_itemized_receipt: boolean;
  has_eob: boolean;
  has_payment_proof: boolean;
  has_lmn: boolean;
  substantiation_grade: SubstantiationGrade;
  derived_encounter_status: DerivedEncounterStatus;
}

export interface PaymentTransactionRow {
  id: string;
  household_id: string;
  payment_date: string;
  payee_encrypted: string;
  total_paid: number;
  payment_method: string | null;
  paid_directly_with_hsa: boolean;
  receipt_serial: string | null;
  payment_status: PaymentStatus;
  refund_of_payment_id: string | null;
  import_source: ImportSource;
  legacy_row_reference: string | null;
  notes_encrypted: string | null;
  dedup_hash: string | null;
  created_at: string;
}

export interface PaymentAllocationRow {
  id: string;
  household_id: string;
  payment_id: string;
  encounter_id: string;
  allocation_type: AllocationType;
  allocated_amount: number;
  created_at: string;
}

export interface HsaDistributionRow {
  id: string;
  household_id: string;
  tax_year: number;
  distribution_date: string;
  total_amount: number;
  custodian_name: string | null;
  confirmation_number: string | null;
  notes_encrypted: string | null;
  created_at: string;
}

export interface HsaDistributionLineRow {
  id: string;
  household_id: string;
  distribution_id: string;
  allocation_id: string;
  amount: number;
  created_at: string;
}

export interface EncryptedDocumentRow {
  id: string;
  household_id: string;
  payment_id: string | null;
  encounter_id: string | null;
  doc_type: DocumentType;
  standardized_filename: string;
  original_filename_encrypted: string;
  file_hmac: string;
  storage_path: string;
  encryption_iv: string;
  created_at: string;
}

// Decrypted UI Domain Models
export interface ClinicalEncounter {
  id: string;
  household_id: string;
  plan_year: number;
  service_date: string;
  patient_name: string;
  relationship: RelationshipType;
  provider: string;
  provider_address: string;
  category: EncounterCategory;
  is_preventive: boolean;
  cpt_codes: string;
  diagnosis_codes: string;
  service_description: string;
  visit_summary: string;
  claim_id: string | null;
  fhir_encounter_id?: string | null;
  payer_eob_fhir_id?: string | null;
  clinical_portal_id?: string | null;
  payer_portal_id?: string | null;
  billed_amount: number | null;
  allowed_amount: number | null;
  insurance_paid: number | null;
  deductible_applied: number | null;
  coinsurance_applied: number | null;
  copay_applied: number | null;
  patient_responsibility: number;
  hsa_eligible: boolean;
  reimbursed_elsewhere: number;
  other_reimbursement_source: string | null;
  taken_as_itemized_deduction: boolean;
  lmn_required: LmnRequired;
  manual_status_override: ManualStatusOverride;
  is_historical_backfill: boolean;
  include_in_plan_simulator: boolean;
  created_at: string;
  substantiation: EncounterSubstantiationRow;
}

export interface PaymentTransaction {
  id: string;
  household_id: string;
  payment_date: string;
  payee: string;
  total_paid: number;
  payment_method: string | null;
  paid_directly_with_hsa: boolean;
  receipt_serial: string | null;
  payment_status: PaymentStatus;
  refund_of_payment_id: string | null;
  import_source: ImportSource;
  legacy_row_reference: string | null;
  notes: string;
  created_at: string;
}

export interface HsaDistribution {
  id: string;
  household_id: string;
  tax_year: number;
  distribution_date: string;
  total_amount: number;
  custodian_name: string | null;
  confirmation_number: string | null;
  notes: string;
  created_at: string;
}

export interface EncryptedDocument {
  id: string;
  household_id: string;
  payment_id: string | null;
  encounter_id: string | null;
  doc_type: DocumentType;
  standardized_filename: string;
  original_filename: string;
  file_hmac: string;
  storage_path: string;
  encryption_iv: string;
  created_at: string;
}

export interface BackupDatabaseDump {
  household: HouseholdRow;
  household_members: HouseholdMemberRow[];
  user_security_profile: UserSecurityProfileRow;
  clinical_encounters: ClinicalEncounterRow[];
  payment_transactions: PaymentTransactionRow[];
  payment_allocations: PaymentAllocationRow[];
  hsa_distributions: HsaDistributionRow[];
  hsa_distribution_lines: HsaDistributionLineRow[];
  encrypted_documents: EncryptedDocumentRow[];
}

export interface BackupManifest {
  schemaVersion: 1;
  app: 'HealthLedger Vault';
  exportedAt: string;
  householdId: string;
  recordCounts: {
    clinical_encounters: number;
    payment_transactions: number;
    payment_allocations: number;
    hsa_distributions: number;
    hsa_distribution_lines: number;
    encrypted_documents: number;
    blobs: number;
  };
  hashes: {
    databaseJsonSha256: string;
    blobsSha256: Record<string, string>;
  };
}

export type InboxSource = 'ios_shortcut' | 'mobile_pwa' | 'healthkit' | 'desktop_drop';
export type InboxStatus = 'pending' | 'processed' | 'dismissed';

export interface PendingInboxRow {
  id: string;
  household_id: string;
  uploaded_by: string | null;
  source: InboxSource;
  mime_type: string;
  storage_path: string | null;
  payload_encrypted: string | null;
  wrapped_aes_key: string;
  encryption_iv: string;
  metadata_encrypted: string | null;
  status: InboxStatus;
  created_at: string;
}

export interface InboxItemMetadata {
  originalFilename: string;
  note?: string;
  byteLength: number;
}

export interface DecryptedInboxItem {
  id: string;
  household_id: string;
  source: InboxSource;
  mime_type: string;
  storage_path: string | null;
  status: InboxStatus;
  created_at: string;
  metadata: InboxItemMetadata;
  fileBytes: Uint8Array<ArrayBuffer>;
}

export type PlanType = 'HDHP_HSA' | 'PPO' | 'EPO' | 'HMO';

export interface PlanBenefitDetails {
  network_name?: string;
  network_notes?: string;
  primary_care_summary?: string;
  specialist_summary?: string;
  generic_drugs_summary?: string;
  document_notes?: string;
  document_id?: string;
  document_filename?: string;
  sbc_document_id?: string;
  sbc_document_filename?: string;
  booklet_document_id?: string;
  booklet_document_filename?: string;
}

export type CopayRulesMap = Partial<Record<EncounterCategory, number>> & {
  benefit_details?: PlanBenefitDetails;
};

export interface InsurancePlanRow {
  id: string;
  household_id: string;
  plan_year: number;
  carrier_name: string;
  plan_name: string;
  plan_type: PlanType;
  is_active_plan: boolean;
  monthly_premium: number;
  estimated_monthly_aptc: number;
  employer_hsa_seed: number;
  annual_deductible_individual: number;
  annual_deductible_family: number | null;
  oop_max_individual: number;
  oop_max_family: number | null;
  coinsurance_rate: number;
  copay_rules_json: CopayRulesMap;
  sbc_storage_path: string | null;
  sbc_encryption_iv: string | null;
  benefit_booklet_storage_path: string | null;
  benefit_booklet_encryption_iv: string | null;
  created_at: string;
}

export type MetricSource =
  | 'epic_fhir_lab'
  | 'lab_pdf'
  | 'apple_health_vitals'
  | 'apple_health_workout'
  | 'manual';

export interface LongitudinalMetricPayload {
  metric_name: string;
  metric_value: number;
  unit: string;
  ref_low?: number | null;
  ref_high?: number | null;
}

export interface LongitudinalMetricRow {
  id: string;
  household_id: string;
  user_id: string;
  recorded_date: string;
  source: MetricSource;
  category: string;
  payload_encrypted: string;
  encounter_id: string | null;
  created_at: string;
}

export interface LongitudinalMetric extends LongitudinalMetricPayload {
  id: string;
  household_id: string;
  user_id: string;
  recorded_date: string;
  source: MetricSource;
  category: string;
  encounter_id: string | null;
  created_at: string;
}

export interface LocalAiInsightRow {
  id: string;
  household_id: string;
  user_id: string;
  generated_at: string;
  model_name: string;
  time_window_days: number;
  prompt_focus: string;
  insight_markdown_encrypted: string;
}

export interface LocalAiInsight {
  id: string;
  household_id: string;
  user_id: string;
  generated_at: string;
  model_name: string;
  time_window_days: number;
  prompt_focus: string;
  insight_markdown: string;
}

export type PortalType = 'ehr_clinical' | 'payer_eob';

export interface ConnectedPortalRow {
  id: string;
  household_id: string;
  user_id: string;
  portal_type: PortalType;
  organization_name: string;
  fhir_base_url: string;
  client_id: string;
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: string | null;
  last_sync_at: string | null;
  created_at: string;
}

export interface ConnectedPortal {
  id: string;
  household_id: string;
  user_id: string;
  portal_type: PortalType;
  organization_name: string;
  fhir_base_url: string;
  client_id: string;
  access_token: string;
  refresh_token: string;
  fhir_patient_id?: string | null;
  token_expires_at: string | null;
  last_sync_at: string | null;
  created_at: string;
}
