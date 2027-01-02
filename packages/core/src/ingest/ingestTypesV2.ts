/**
 * Shared types & cent conversion helpers for the `v2` parser registry (`M4`, §7).
 */

import type { SpreadsheetMode } from '../../../../src/lib/import/fileDetector';
import {
  type ExpenseProvenanceV2,
  HLV2_PARSER_VERSION,
  matchFieldSourceSpans,
  type OcrDocumentTokensV2,
  type OcrPageTokensV2,
} from './provenance';
import type { PremiumOrDpcExpenseKind } from './premiumAndKindV2';

export type ExpenseCategoryV2 =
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

export interface ParsedLineItemV2 {
  lineIndex: number;
  serviceDate: string | null;
  description: string;
  billedCents: number | null;
  discountCents: number | null;
  allowedCents: number | null;
  notCoveredCents: number | null;
  deductibleCents: number | null;
  coinsuranceCents: number | null;
  copayCents: number | null;
  planPaidCents: number | null;
  patientRespCents: number | null;
  remarkCode: string | null;
  bboxProvenanceJson: string | null;
}

export interface EobClaimDraftV2 {
  index: number;
  claimId: string;
  originalClaimId: string | null;
  reprocessedClaimId: string | null;
  isSuperseded: boolean;
  supersededByClaimId: string | null;
  serviceDate: string;
  patientName: string;
  provider: string;
  category: ExpenseCategoryV2;
  isPreventive: boolean;
  isDuplicateSubmission: boolean;
  isDenied: boolean;
  serviceDescription: string;
  visitSummary: string;
  billedCents: number | null;
  allowedCents: number | null;
  insurancePaidCents: number | null;
  deductibleCents: number | null;
  coinsuranceCents: number | null;
  copayCents: number | null;
  patientResponsibilityCents: number;
  remarks: string[];
  lineItems: ParsedLineItemV2[];
  deterministicComplete: boolean;
  autoCommitClean: boolean;
  validationIssues: string[];
  provenance: ExpenseProvenanceV2;
}

export interface EobArtifactV2 {
  kind: 'eob';
  format: 'single' | 'regence_annual_summary' | 'regence_multi_eob';
  claims: EobClaimDraftV2[];
  controlTotals: {
    claimCount?: number;
    billedCents: number | null;
    allowedCents: number | null;
    insurancePaidCents: number | null;
    patientResponsibilityCents: number | null;
    activeResponsibilitySumCents: number;
    reconcilesWithActiveClaims: boolean;
  } | null;
  ocrTokens: OcrDocumentTokensV2;
}

export interface PaymentReceiptArtifactV2 {
  kind: 'payment_receipt';
  paymentDate: string;
  filenameServiceDateHint: string | null;
  payee: string;
  payerName: string | null;
  cardLast4: string | null;
  paymentMethod: string | null;
  totalPaidCents: number;
  receiptSerial: string | null;
  isCheckInCopay: boolean;
  allocations: Array<{
    serviceDate: string | null;
    provider: string | null;
    description: string;
    amountCents: number;
  }>;
  notesSummary: string;
  provenance: ExpenseProvenanceV2;
  ocrTokens: OcrDocumentTokensV2;
}

export interface ProviderStatementArtifactV2 {
  kind: 'provider_statement';
  statementDate: string | null;
  serviceDate: string;
  provider: string;
  patientName: string;
  category: ExpenseCategoryV2;
  totalChargesCents: number | null;
  trackedResponsibilityCents: number;
  completedPaymentCents: number | null;
  paymentSerial: string | null;
  paymentMethod: string | null;
  isMultiPatient: boolean;
  patientShares: Array<{
    patientName: string;
    amountCents: number;
    included: boolean;
    descriptions: string[];
  }>;
  serviceDescription: string;
  visitSummary: string;
  requiresReview: boolean;
  reviewReason: string | null;
  provenance: ExpenseProvenanceV2;
  ocrTokens: OcrDocumentTokensV2;
}

export interface PremiumOrDpcArtifactV2 {
  kind: 'premium_or_dpc';
  paymentDate: string;
  carrierOrProvider: string;
  amountCents: number;
  planYear: number;
  expenseKind: PremiumOrDpcExpenseKind;
  category: 'premium' | 'doctor_clinic';
  hsaEligibility: 'eligible' | 'ineligible';
  eligibilityReason: string;
  paymentMethod: string | null;
  serialNumber: string | null;
  ambiguousCoverageYear: boolean;
  candidatePlanYears: number[];
  reviewReason: string | null;
  notesSummary: string;
  provenance: ExpenseProvenanceV2;
  ocrTokens: OcrDocumentTokensV2;
}

export interface PlanDocumentArtifactV2 {
  kind: 'plan_document';
  docRole: 'sbc' | 'benefit_booklet';
  planYear: number;
  carrierName: string;
  planName: string;
  planType: 'HDHP_HSA' | 'PPO' | 'EPO' | 'HMO';
  deductibleIndCents: number;
  deductibleFamCents: number | null;
  oopMaxIndCents: number;
  oopMaxFamCents: number | null;
  coinsuranceBps: number;
  copayRulesJson: string;
  missingFields: string[];
  provenance: ExpenseProvenanceV2;
  ocrTokens: OcrDocumentTokensV2;
}

export interface HsaSaveItPdfArtifactV2 {
  kind: 'hsa_save_it_pdf';
  custodianName: string | null;
  saveItAmountCents: number | null;
  availableToWithdrawCents: number | null;
  hsaBalanceCents: number | null;
  claimIds: string[];
  hasZeroWithdrawals: boolean;
  provenance: ExpenseProvenanceV2;
  ocrTokens: OcrDocumentTokensV2;
}

export interface SpreadsheetRowDraftV2 {
  rowReference: string;
  serviceDate: string;
  patientName: string;
  provider: string;
  category: ExpenseCategoryV2;
  isPreventive: boolean;
  serviceDescription: string;
  claimId: string | null;
  billedCents: number | null;
  allowedCents: number | null;
  insurancePaidCents: number | null;
  deductibleCents: number | null;
  coinsuranceCents: number | null;
  copayCents: number | null;
  patientResponsibilityCents: number;
  hsaEligibility: 'eligible' | 'ineligible';
  isHistoricalBackfill: boolean;
  includeInPlanSimulator: boolean;
  payment: {
    paymentDate: string;
    totalPaidCents: number;
    paymentMethod: string | null;
    paidDirectlyWithHsa: boolean;
    receiptSerial: string | null;
    notes: string;
  } | null;
}

export interface SpreadsheetArtifactV2 {
  kind: 'spreadsheet';
  mode: SpreadsheetMode;
  fileName: string;
  headers: string[];
  rows: SpreadsheetRowDraftV2[];
  ocrTokens: OcrDocumentTokensV2;
}

export interface AppleHealthArtifactV2 {
  kind: 'apple_health';
  fileName: string;
  metrics: Array<{
    recordedDate: string;
    source: string;
    category: string;
    metricName: string;
    metricValue: number;
    unit: string;
    sampleCount: number;
  }>;
  totalRawSamplesMatched: number;
  dateRange: { min: string; max: string } | null;
  ocrTokens: OcrDocumentTokensV2;
}

export type IngestParsedArtifactV2 =
  | EobArtifactV2
  | PaymentReceiptArtifactV2
  | ProviderStatementArtifactV2
  | PremiumOrDpcArtifactV2
  | PlanDocumentArtifactV2
  | HsaSaveItPdfArtifactV2
  | SpreadsheetArtifactV2
  | AppleHealthArtifactV2;

export interface AnalyzeDocumentInputV2 {
  fileName: string;
  mimeType: string;
  text: string;
  pages?: OcrPageTokensV2[];
  ocrEngine?: string;
  ocrEngineVersion?: string;
  spreadsheetRows?: { headers: string[]; rows: Array<Record<string, string>> };
  todayIso?: string;
}

export function toCents(val: number | null | undefined): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  return Math.round(val * 100);
}

export function toReqCents(val: number | null | undefined): number {
  return toCents(val) ?? 0;
}

export function todayDate(override?: string): string {
  return override && /^\d{4}-\d{2}-\d{2}$/.test(override)
    ? override
    : new Date().toISOString().slice(0, 10);
}

export function buildProvenance(
  pages: readonly OcrPageTokensV2[],
  ocrEngine: string,
  ocrEngineVersion: string,
  fields: Record<string, string | number | null | undefined>,
): ExpenseProvenanceV2 {
  return {
    version: 2,
    parserVersion: HLV2_PARSER_VERSION,
    ocrEngine,
    ocrEngineVersion,
    fieldSpans: matchFieldSourceSpans(pages, fields),
  };
}

export function buildOcrTokensDoc(
  pages: OcrPageTokensV2[],
  ocrEngine: string,
  ocrEngineVersion: string,
): OcrDocumentTokensV2 {
  return {
    version: 2,
    parserVersion: HLV2_PARSER_VERSION,
    ocrEngine,
    ocrEngineVersion,
    pages,
  };
}
