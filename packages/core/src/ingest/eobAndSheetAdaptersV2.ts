/**
 * Single/multi-claim EOB (`E1`–`E4`) and CSV/XLSX spreadsheet (`E7`) adapters for `v2` (`M4`).
 */

import {
  isDeterministicEobComplete,
  parseEobOrBillText,
  parseMultiClaimDocument,
} from '../../../../src/lib/ai/eobParser';
import {
  sanitizeEobBreakdownForAutoCommit,
  validateEobArithmetic,
} from '../../../../src/lib/ai/eobValidation';
import {
  autoDetectClaimsColumnMapping,
  mapClaimsCsvRows,
} from '../../../../src/lib/import/claimsCsv';
import { detectSpreadsheetMode } from '../../../../src/lib/import/fileDetector';
import {
  autoDetectLegacyColumnMapping,
  mapLegacyRows,
} from '../../../../src/lib/import/legacyExcel';
import {
  type AnalyzeDocumentInputV2,
  buildOcrTokensDoc,
  buildProvenance,
  type EobArtifactV2,
  type EobClaimDraftV2,
  type ParsedLineItemV2,
  type SpreadsheetArtifactV2,
  toCents,
  toReqCents,
} from './ingestTypesV2';
import {
  HLV2_PARSER_VERSION,
  matchFieldSourceSpans,
  type OcrPageTokensV2,
  serializeCompactProvenanceJson,
} from './provenance';

function mapLineItemsV2(
  items: ReturnType<typeof parseEobOrBillText>['lineItems'],
  pages: readonly OcrPageTokensV2[],
  ocrEngine: string,
  ocrEngineVersion: string,
): ParsedLineItemV2[] {
  return items.map((li, idx) => {
    const billedCents = toCents(li.billed);
    const allowedCents = toCents(li.allowed);
    const planPaidCents = toCents(li.planPayment);
    const patientRespCents = toCents(li.patientResponsibility);
    const lineSpans = matchFieldSourceSpans(pages, {
      serviceDate: li.serviceDate || undefined,
      description: li.description || undefined,
      billedCents,
      allowedCents,
      planPaidCents,
      patientRespCents,
    });
    const bboxProvenanceJson =
      Object.keys(lineSpans).length > 0
        ? serializeCompactProvenanceJson({
            version: 2,
            parserVersion: HLV2_PARSER_VERSION,
            ocrEngine,
            ocrEngineVersion,
            fieldSpans: lineSpans,
          })
        : null;
    return {
      lineIndex: idx,
      serviceDate: li.serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(li.serviceDate) ? li.serviceDate : null,
      description: (li.description || 'Medical service').slice(0, 240),
      billedCents,
      discountCents: toCents(li.discount),
      allowedCents,
      notCoveredCents: toCents(li.notCovered),
      deductibleCents: toCents(li.deductible),
      coinsuranceCents: toCents(li.coinsurance),
      copayCents: toCents(li.copay),
      planPaidCents,
      patientRespCents,
      remarkCode: li.remarkCode || null,
      bboxProvenanceJson,
    };
  });
}

function detectDeniedOrDuplicateFlags(
  remarks: readonly string[],
  isDupOrDeniedFlag: boolean,
): { isDuplicateSubmission: boolean; isDenied: boolean } {
  const joined = remarks.join(' ');
  const isDup =
    /\bLDD\b|\bduplicate\s+(?:of\s+a\s+previously\s+submitted\s+)?claim\b/i.test(joined);
  const isDenied =
    !isDup &&
    (isDupOrDeniedFlag || /\b(?:denied|not\s+covered|non-?covered|benefit\s+exhausted)\b/i.test(joined));
  return { isDuplicateSubmission: isDup, isDenied };
}

export function buildEobArtifact(input: AnalyzeDocumentInputV2, fallbackDate: string): EobArtifactV2 {
  const pages = input.pages ?? [];
  const ocrEngine = input.ocrEngine ?? 'pdf_text';
  const ocrEngineVersion = input.ocrEngineVersion ?? 'pdfjs-dist';
  const ocrTokens = buildOcrTokensDoc(pages, ocrEngine, ocrEngineVersion);

  const multi = parseMultiClaimDocument(input.text);
  if (multi.isMultiClaim && multi.claims.length > 0) {
    const claims: EobClaimDraftV2[] = multi.claims.map((entry) => {
      const sanitized = sanitizeEobBreakdownForAutoCommit({
        billed_amount: entry.draft.billed_amount,
        allowed_amount: entry.draft.allowed_amount,
        insurance_paid: entry.draft.insurance_paid,
        deductible_applied: entry.draft.deductible_applied,
        coinsurance_applied: entry.draft.coinsurance_applied,
        copay_applied: entry.draft.copay_applied,
        patient_responsibility: entry.draft.patient_responsibility,
      });
      const val = validateEobArithmetic(sanitized);
      const billedCents = toCents(sanitized.billed_amount);
      const allowedCents = toCents(sanitized.allowed_amount);
      const insurancePaidCents = toCents(sanitized.insurance_paid);
      const patientResponsibilityCents = Math.max(0, toReqCents(sanitized.patient_responsibility));
      const serviceDate = /^\d{4}-\d{2}-\d{2}$/.test(entry.draft.service_date)
        ? entry.draft.service_date
        : fallbackDate;
      const provider = entry.draft.provider || 'Unknown Provider';
      return {
        index: entry.index,
        claimId: entry.claimId,
        originalClaimId: entry.originalClaimId ?? null,
        reprocessedClaimId: null,
        isSuperseded: entry.isSuperseded,
        supersededByClaimId: entry.supersededByClaimId ?? null,
        serviceDate,
        patientName: entry.draft.patient_name || multi.patientName || 'Self',
        provider,
        category: entry.draft.category,
        isPreventive: Boolean(entry.draft.is_preventive),
        isDuplicateSubmission: false,
        isDenied: false,
        serviceDescription: entry.draft.service_description || `${provider} claim`,
        visitSummary: entry.draft.visit_summary || '',
        billedCents,
        allowedCents,
        insurancePaidCents,
        deductibleCents: toCents(sanitized.deductible_applied),
        coinsuranceCents: toCents(sanitized.coinsurance_applied),
        copayCents: toCents(sanitized.copay_applied),
        patientResponsibilityCents,
        remarks: [],
        lineItems: mapLineItemsV2(entry.lineItems, pages, ocrEngine, ocrEngineVersion),
        deterministicComplete: true,
        autoCommitClean: val.valid,
        validationIssues: val.issues.map((i) => i.message),
        provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
          provider,
          serviceDate,
          claimId: entry.claimId,
          billedCents,
          allowedCents,
          insurancePaidCents,
          patientResponsibilityCents,
        }),
      };
    });

    const ct = multi.controlTotals;
    return {
      kind: 'eob',
      format: multi.format ?? 'regence_annual_summary',
      claims,
      controlTotals: ct
        ? {
            claimCount: ct.claimCount,
            billedCents: toCents(ct.billedAmount),
            allowedCents: toCents(ct.allowedAmount),
            insurancePaidCents: toCents(ct.insurancePaid),
            patientResponsibilityCents: toCents(ct.patientResponsibility),
            activeResponsibilitySumCents: toReqCents(ct.activeResponsibilitySum),
            reconcilesWithActiveClaims: ct.reconcilesWithActiveClaims,
          }
        : null,
      ocrTokens,
    };
  }

  const det = parseEobOrBillText(input.text);
  const patientResp = det.patient_responsibility ?? 0;
  const sanitized = sanitizeEobBreakdownForAutoCommit({
    billed_amount: det.billed_amount ?? null,
    allowed_amount: det.allowed_amount ?? null,
    insurance_paid: det.insurance_paid ?? null,
    deductible_applied: det.deductible_applied ?? null,
    coinsurance_applied: det.coinsurance_applied ?? null,
    copay_applied: det.copay_applied ?? null,
    patient_responsibility: patientResp,
  });
  const val = validateEobArithmetic(sanitized);
  const flags = detectDeniedOrDuplicateFlags(det.remarks, Boolean(det.is_duplicate_or_denied));
  const billedCents = toCents(sanitized.billed_amount);
  const allowedCents = toCents(sanitized.allowed_amount);
  const insurancePaidCents = toCents(sanitized.insurance_paid);
  const patientResponsibilityCents = Math.max(0, toReqCents(sanitized.patient_responsibility));
  const serviceDate =
    det.service_date && /^\d{4}-\d{2}-\d{2}$/.test(det.service_date)
      ? det.service_date
      : fallbackDate;
  const provider = det.provider || 'Unknown Provider';
  const claimId = det.claim_id || '';

  return {
    kind: 'eob',
    format: 'single',
    claims: [
      {
        index: 0,
        claimId,
        originalClaimId: det.original_claim_id ?? null,
        reprocessedClaimId: det.reprocessed_claim_id ?? null,
        isSuperseded: false,
        supersededByClaimId: null,
        serviceDate,
        patientName: det.patient_name || 'Self',
        provider,
        category: det.category ?? 'doctor_clinic',
        isPreventive: Boolean(det.is_preventive),
        isDuplicateSubmission: flags.isDuplicateSubmission,
        isDenied: flags.isDenied,
        serviceDescription: det.service_description || `${provider} claim`,
        visitSummary: det.visit_summary || '',
        billedCents,
        allowedCents,
        insurancePaidCents,
        deductibleCents: toCents(sanitized.deductible_applied),
        coinsuranceCents: toCents(sanitized.coinsurance_applied),
        copayCents: toCents(sanitized.copay_applied),
        patientResponsibilityCents,
        remarks: det.remarks,
        lineItems: mapLineItemsV2(det.lineItems, pages, ocrEngine, ocrEngineVersion),
        deterministicComplete: isDeterministicEobComplete(det),
        autoCommitClean: val.valid && Boolean(det.provider) && Boolean(det.service_date),
        validationIssues: val.issues.map((i) => i.message),
        provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
          provider,
          serviceDate,
          claimId,
          billedCents,
          allowedCents,
          insurancePaidCents,
          patientResponsibilityCents,
        }),
      },
    ],
    controlTotals: null,
    ocrTokens,
  };
}

export function buildSpreadsheetArtifact(
  fileName: string,
  headers: string[],
  rows: Array<Record<string, string>>,
  ocrEngine: string,
  ocrEngineVersion: string,
): SpreadsheetArtifactV2 {
  const mode = detectSpreadsheetMode(headers, fileName);
  const ocrTokens = buildOcrTokensDoc([], ocrEngine, ocrEngineVersion);

  if (mode === 'claims') {
    const mapping = autoDetectClaimsColumnMapping(headers);
    const parsed = mapClaimsCsvRows(rows, mapping);
    return {
      kind: 'spreadsheet',
      mode,
      fileName,
      headers,
      rows: parsed.map((p) => ({
        rowReference: `row-${p.rowNumber}`,
        serviceDate: p.encounter.service_date,
        patientName: p.encounter.patient_name || 'Self',
        provider: p.encounter.provider,
        category: p.encounter.category,
        isPreventive: Boolean(p.encounter.is_preventive),
        serviceDescription: p.encounter.service_description,
        claimId: p.encounter.claim_id ?? null,
        billedCents: toCents(p.encounter.billed_amount),
        allowedCents: toCents(p.encounter.allowed_amount),
        insurancePaidCents: toCents(p.encounter.insurance_paid),
        deductibleCents: toCents(p.encounter.deductible_applied),
        coinsuranceCents: toCents(p.encounter.coinsurance_applied),
        copayCents: toCents(p.encounter.copay_applied),
        patientResponsibilityCents: Math.max(0, toReqCents(p.encounter.patient_responsibility)),
        hsaEligibility: p.encounter.category === 'premium' ? 'ineligible' : 'eligible',
        isHistoricalBackfill: false,
        includeInPlanSimulator: true,
        payment: null,
      })),
      ocrTokens,
    };
  }

  const isSaveIt = mode === 'hsa_save_it';
  const legacyMap = autoDetectLegacyColumnMapping(headers);
  const mapped = mapLegacyRows(rows, legacyMap, { isSaveItMode: isSaveIt });
  return {
    kind: 'spreadsheet',
    mode,
    fileName,
    headers,
    rows: mapped.map((m) => ({
      rowReference: m.rowReference,
      serviceDate: m.encounter.service_date,
      patientName: m.encounter.patient_name || 'Self',
      provider: m.encounter.provider,
      category: m.encounter.category,
      isPreventive: Boolean(m.encounter.is_preventive),
      serviceDescription: m.encounter.service_description,
      claimId: m.encounter.claim_id ?? null,
      billedCents: null,
      allowedCents: null,
      insurancePaidCents: null,
      deductibleCents: null,
      coinsuranceCents: null,
      copayCents: null,
      patientResponsibilityCents: Math.max(0, toReqCents(m.encounter.patient_responsibility)),
      hsaEligibility: m.encounter.category === 'premium' ? 'ineligible' : 'eligible',
      isHistoricalBackfill: true,
      includeInPlanSimulator: false,
      payment: m.payment
        ? {
            paymentDate: m.payment.payment_date,
            totalPaidCents: toReqCents(m.payment.total_paid),
            paymentMethod: m.payment.payment_method ?? null,
            paidDirectlyWithHsa: Boolean(m.payment.paid_directly_with_hsa),
            receiptSerial: m.payment.receipt_serial ?? null,
            notes: m.payment.notes ?? '',
          }
        : null,
    })),
    ocrTokens,
  };
}
