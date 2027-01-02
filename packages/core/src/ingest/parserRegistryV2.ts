/**
 * Modular deterministic-first document parser registry for HealthLedger Vault v2 (`M4`, §7).
 * Routes Apple Health XML, spreadsheets, Save-It PDFs, Plan SBC/Booklets, `L4` premiums/DPC,
 * payment receipts, multi-patient provider statements, and single/multi-claim EOBs.
 */

import {
  parseHsaSaveItSummaryText,
  parsePaymentReceiptText,
  parsePremiumStatementText,
  parseProviderStatementText,
} from '../../../../src/lib/ai/eobParser';
import { parseAppleHealthXmlText } from '../../../../src/lib/health/appleHealthExport';
import { inferCategoryFromText } from '../../../../src/lib/import/claimsCsv';
import { parseCsv } from '../../../../src/lib/import/csv';
import {
  classifyDocumentIntent,
  classifyUploadedFile,
  isPlanSbcDocument,
} from '../../../../src/lib/import/fileDetector';
import { parsePlanDocumentsText } from '../../../../src/lib/simulator/planDocParser';
import { buildEobArtifact, buildSpreadsheetArtifact } from './eobAndSheetAdaptersV2';
import {
  type AnalyzeDocumentInputV2,
  buildOcrTokensDoc,
  buildProvenance,
  type IngestParsedArtifactV2,
  toCents,
  todayDate,
  toReqCents,
} from './ingestTypesV2';
import { classifyExpenseKindForPremiumOrDpc } from './premiumAndKindV2';
import { HLV2_PARSER_VERSION } from './provenance';

export * from './ingestTypesV2';

export function analyzeIngestDocumentV2(input: AnalyzeDocumentInputV2): IngestParsedArtifactV2 {
  const fallbackDate = todayDate(input.todayIso);
  const pages = input.pages ?? [];
  const ocrEngine = input.ocrEngine ?? 'pdf_text';
  const ocrEngineVersion = input.ocrEngineVersion ?? 'deterministic';
  const ocrTokens = buildOcrTokensDoc(pages, ocrEngine, ocrEngineVersion);

  const lowerName = input.fileName.toLowerCase();
  if (lowerName.endsWith('.xml') || input.mimeType === 'application/xml' || input.mimeType === 'text/xml') {
    const parsed = parseAppleHealthXmlText(input.text);
    return {
      kind: 'apple_health',
      fileName: input.fileName,
      metrics: parsed.metrics.map((m) => ({
        recordedDate: m.recorded_date,
        source: m.source,
        category: m.category,
        metricName: m.metric_name,
        metricValue: m.metric_value,
        unit: m.unit,
        sampleCount: m.sample_count,
      })),
      totalRawSamplesMatched: parsed.totalRawSamplesMatched,
      dateRange: parsed.dateRange,
      ocrTokens,
    };
  }

  if (input.spreadsheetRows) {
    return buildSpreadsheetArtifact(
      input.fileName,
      input.spreadsheetRows.headers,
      input.spreadsheetRows.rows,
      'spreadsheet_parser',
      HLV2_PARSER_VERSION,
    );
  }
  const fileKind = classifyUploadedFile(input.fileName, input.mimeType);
  if (fileKind === 'spreadsheet_csv') {
    const parsedCsv = parseCsv(input.text);
    return buildSpreadsheetArtifact(
      input.fileName,
      parsedCsv.headers,
      parsedCsv.rows,
      'csv_parser',
      HLV2_PARSER_VERSION,
    );
  }

  const saveIt = parseHsaSaveItSummaryText(input.text);
  if (saveIt.isHsaSaveItSummary) {
    const saveItAmountCents = toCents(saveIt.saveItAmount);
    return {
      kind: 'hsa_save_it_pdf',
      custodianName: saveIt.custodianName ?? null,
      saveItAmountCents,
      availableToWithdrawCents: toCents(saveIt.availableToWithdraw),
      hsaBalanceCents: toCents(saveIt.hsaBalance),
      claimIds: saveIt.claimIds,
      hasZeroWithdrawals: saveIt.hasZeroWithdrawals,
      provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
        provider: saveIt.custodianName,
        patientResponsibilityCents: saveItAmountCents,
      }),
      ocrTokens,
    };
  }

  const intent = classifyDocumentIntent(input.fileName, input.text);
  const dpcProbe = classifyExpenseKindForPremiumOrDpc(input.text, input.fileName);

  if (intent === 'plan_document') {
    const plan = parsePlanDocumentsText(input.text, [input.fileName]);
    const docRole = isPlanSbcDocument(input.fileName, input.text) ? 'sbc' : 'benefit_booklet';
    const dedIndCents = Math.max(0, toReqCents(plan.annual_deductible_individual));
    const oopIndCents = Math.max(0, toReqCents(plan.oop_max_individual));
    const coinsuranceBps = Math.max(
      0,
      Math.min(10_000, Math.round((plan.coinsurance_rate ?? 0) * 10_000)),
    );
    return {
      kind: 'plan_document',
      docRole,
      planYear: plan.plan_year ?? Number(fallbackDate.slice(0, 4)),
      carrierName: plan.carrier_name || 'Unknown Carrier',
      planName: plan.plan_name || input.fileName.replace(/\.pdf$/i, ''),
      planType: plan.plan_type ?? 'PPO',
      deductibleIndCents: dedIndCents,
      deductibleFamCents: toCents(plan.annual_deductible_family),
      oopMaxIndCents: oopIndCents,
      oopMaxFamCents: toCents(plan.oop_max_family),
      coinsuranceBps,
      copayRulesJson: JSON.stringify(plan.copay_rules_json ?? {}),
      missingFields: plan.missingFields,
      provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
        provider: plan.carrier_name,
        deductibleCents: dedIndCents,
        oopMaxCents: oopIndCents,
      }),
      ocrTokens,
    };
  }

  if (
    intent === 'premium_statement' ||
    (dpcProbe.expenseKind === 'dpc_membership' && intent !== 'eob_claims')
  ) {
    const prem = parsePremiumStatementText(input.text, input.fileName);
    const paymentDate =
      prem.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(prem.paymentDate)
        ? prem.paymentDate
        : fallbackDate;
    const fallbackAmt = (() => {
      const m = /\$\s*([\d,]+\.\d{2})/.exec(input.text);
      return m ? Number(m[1].replace(/,/g, '')) : 0;
    })();
    const amountCents = Math.max(0, toReqCents(prem.amount ?? fallbackAmt));
    const carrierOrProvider =
      prem.carrierName ||
      (dpcProbe.expenseKind === 'dpc_membership'
        ? 'Direct Primary Care Practice'
        : 'Health Plan Carrier');
    return {
      kind: 'premium_or_dpc',
      paymentDate,
      carrierOrProvider,
      amountCents,
      planYear: prem.planYear ?? Number(paymentDate.slice(0, 4)),
      expenseKind: dpcProbe.expenseKind,
      category: dpcProbe.category,
      hsaEligibility: dpcProbe.hsaEligibility,
      eligibilityReason: dpcProbe.reason,
      paymentMethod: prem.paymentMethodSummary ?? null,
      serialNumber: prem.serialNumber ?? null,
      ambiguousCoverageYear: prem.ambiguousCoverageYear,
      candidatePlanYears: prem.candidatePlanYears ?? [],
      reviewReason: prem.reviewReason ?? null,
      notesSummary: prem.notesSummary || dpcProbe.reason,
      provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
        provider: carrierOrProvider,
        serviceDate: paymentDate,
        patientResponsibilityCents: amountCents,
      }),
      ocrTokens,
    };
  }

  if (intent === 'payment_receipt') {
    const rec = parsePaymentReceiptText(input.text, input.fileName);
    const paymentDate =
      rec.paymentDate && /^\d{4}-\d{2}-\d{2}$/.test(rec.paymentDate)
        ? rec.paymentDate
        : rec.filenameServiceDateHint && /^\d{4}-\d{2}-\d{2}$/.test(rec.filenameServiceDateHint)
          ? rec.filenameServiceDateHint
          : fallbackDate;
    const totalPaidCents = Math.max(0, toReqCents(rec.totalAmount));
    const payee = rec.payee || 'Unknown Payee';
    return {
      kind: 'payment_receipt',
      paymentDate,
      filenameServiceDateHint: rec.filenameServiceDateHint ?? null,
      payee,
      payerName: rec.payerName ?? null,
      cardLast4: rec.cardLast4 ?? null,
      paymentMethod: rec.paymentMethodSummary ?? null,
      totalPaidCents,
      receiptSerial: rec.transactionNumber || rec.recordNumber || rec.traceNumber || null,
      isCheckInCopay: Boolean(rec.isCheckInCopay),
      allocations: rec.allocations.map((a) => ({
        serviceDate: a.serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(a.serviceDate) ? a.serviceDate : null,
        provider: a.provider ?? null,
        description: a.description,
        amountCents: Math.max(0, toReqCents(a.amount)),
      })),
      notesSummary: rec.notesSummary,
      provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
        provider: payee,
        serviceDate: paymentDate,
        patientResponsibilityCents: totalPaidCents,
      }),
      ocrTokens,
    };
  }

  if (intent === 'provider_statement') {
    const stmt = parseProviderStatementText(input.text, { fileName: input.fileName });
    const serviceDate =
      stmt.serviceDate && /^\d{4}-\d{2}-\d{2}$/.test(stmt.serviceDate)
        ? stmt.serviceDate
        : stmt.statementDate && /^\d{4}-\d{2}-\d{2}$/.test(stmt.statementDate)
          ? stmt.statementDate
          : fallbackDate;
    const provider = stmt.provider || 'Medical Provider';
    const trackedResponsibilityCents = Math.max(
      0,
      toReqCents(stmt.trackedPatientResponsibility ?? stmt.totalCharges ?? stmt.balanceDue ?? 0),
    );
    return {
      kind: 'provider_statement',
      statementDate: stmt.statementDate ?? null,
      serviceDate,
      provider,
      patientName: stmt.patientName || 'Self',
      category: stmt.category ?? inferCategoryFromText(`${provider} ${stmt.serviceDescription}`),
      totalChargesCents: toCents(stmt.totalCharges),
      trackedResponsibilityCents,
      completedPaymentCents: toCents(stmt.completedPaymentAmount),
      paymentSerial: stmt.paymentSerial ?? null,
      paymentMethod: stmt.paymentMethod ?? null,
      isMultiPatient: stmt.isMultiPatient,
      patientShares: stmt.patientShares.map((s) => ({
        patientName: s.patientName,
        amountCents: Math.max(0, toReqCents(s.amount)),
        included: s.included,
        descriptions: s.descriptions,
      })),
      serviceDescription: stmt.serviceDescription || `${provider} statement`,
      visitSummary: stmt.visitSummary || '',
      requiresReview: stmt.requiresReview,
      reviewReason: stmt.reviewReason ?? null,
      provenance: buildProvenance(pages, ocrEngine, ocrEngineVersion, {
        provider,
        serviceDate,
        patientResponsibilityCents: trackedResponsibilityCents,
      }),
      ocrTokens,
    };
  }

  return buildEobArtifact(input, fallbackDate);
}
