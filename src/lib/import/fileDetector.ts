export type UploadedFileKind = 'spreadsheet_csv' | 'spreadsheet_xlsx' | 'document' | 'unsupported';
export type SpreadsheetMode = 'claims' | 'legacy' | 'hsa_save_it';
export type DocumentIntent =
  | 'plan_document'
  | 'eob_claims'
  | 'payment_receipt'
  | 'provider_statement'
  | 'provider_ledger'
  | 'premium_statement';

const DOCUMENT_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.heic',
  '.txt',
]);

export function classifyUploadedFile(fileName: string, mimeType = ''): UploadedFileKind {
  const lowerName = fileName.trim().toLowerCase();
  const dotIdx = lowerName.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : '';
  const mime = mimeType.split(';')[0].trim().toLowerCase();

  if (ext === '.csv' || ext === '.tsv' || mime === 'text/csv' || mime === 'application/csv') {
    return 'spreadsheet_csv';
  }

  if (
    ext === '.xlsx' ||
    ext === '.xls' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel'
  ) {
    return 'spreadsheet_xlsx';
  }

  if (
    DOCUMENT_EXTENSIONS.has(ext) ||
    mime === 'application/pdf' ||
    mime.startsWith('image/') ||
    mime === 'text/plain'
  ) {
    return 'document';
  }

  return 'unsupported';
}

const SAVE_IT_HEADER_HINTS = [
  'amount available',
  'unreimbursed',
  'save it',
  'save-it',
  'reimbursable balance',
  'reimbursable amount',
  'available to reimburse',
];

const CLAIMS_HEADER_HINTS = [
  'claim',
  'allowed',
  'billed',
  'plan paid',
  'insurance paid',
  'your responsibility',
  'member responsibility',
  'patient share',
  'deductible',
  'coinsurance',
  'copay',
  'eob',
];

const LEGACY_PAYMENT_HINTS = ['payment date', 'amount paid', 'paid with hsa', 'hsa distribution'];

export function detectSpreadsheetMode(
  headers: readonly string[],
  fileName = '',
): SpreadsheetMode {
  const normalized = headers.map((h) => h.trim().toLowerCase());
  const cleanFileName = fileName.trim().toLowerCase();

  const hasSaveItHeader = normalized.some((col) =>
    SAVE_IT_HEADER_HINTS.some((hint) => col.includes(hint)),
  );
  const hasSaveItFilename = /\bsave[\s_-]*it\b/.test(cleanFileName);

  if (
    hasSaveItHeader ||
    (hasSaveItFilename && normalized.some((c) => c.includes('amount') || c.includes('vendor')))
  ) {
    return 'hsa_save_it';
  }

  let claimScore = 0;
  let legacyScore = 0;

  for (const col of normalized) {
    if (CLAIMS_HEADER_HINTS.some((hint) => col.includes(hint))) {
      claimScore++;
    }
    if (LEGACY_PAYMENT_HINTS.some((hint) => col.includes(hint))) {
      legacyScore++;
    }
  }

  if (legacyScore > 0 && claimScore <= 1) {
    return 'legacy';
  }

  if (claimScore >= 1) {
    return 'claims';
  }

  return 'legacy';
}

const PLAN_DOC_FILENAME_HINT =
  /\b(sbc|summary[\s_-]*of[\s_-]*benefits|benefit[\s_-]*booklet|benefits|policy|cascade|bronze|silver|gold|platinum|premium[\s_-]*(?:statement|notice)|rate[\s_-]*(?:notice|statement)|plan[\s_-]*summary|plan[\s_-]*design)\b/i;

const NON_PLAN_DOC_FILENAME_HINT =
  /\b(eob|explanation[\s_-]*of[\s_-]*benefits|receipt|invoice|claim|claims|copay|bill)\b/i;

const STRONG_PLAN_TITLE_SIGNALS: ReadonlyArray<RegExp> = [
  /summary\s+of\s+benefits\s+and\s+coverage/i,
  /what\s+is\s+the\s+overall\s+deductible/i,
  /\bbenefit\s+booklet\s+for\b/i,
  /\bschedule\s+of\s+benefits\b/i,
  /\btable\s+of\s+contents\b[\s\S]{0,600}\bcovered\s+services\b/i,
  /\bquick\s+care\s+guide\b/i,
  /\b20\d{2}\s+medical\s+benefits\b/i,
  /\b\d{5}[A-Z]{2}\d{7}\s*\(\d{2}-20\d{2}\)/,
  /\bWW\d{4}[A-Z]{4,}\b/,
];

const PLAN_DOC_TEXT_SIGNALS: ReadonlyArray<RegExp> = [
  /summary\s+of\s+benefits\s+and\s+coverage/i,
  /what\s+is\s+the\s+overall\s+deductible/i,
  /out-of-pocket\s*[\s-]+(?:limit|max(?:imum)?)/i,
  /(?:gross\s+|total\s+)?monthly\s+premium/i,
  /\bbenefit\s+booklet\b/i,
  /\bschedule\s+of\s+benefits\b/i,
  /\btable\s+of\s+contents\b/i,
  /\b(?:plan\s+year|coverage\s+period)\b/i,
  /\bprimary\s+care\s+(?:visit|office|provider)\b/i,
  /\bspecialist\s+(?:visit|office|copay)\b/i,
  /\bgeneric\s+drugs?\b/i,
];

function hasActualEobHeader(headerSlice: string): boolean {
  const hasEobHeading = /\bexplanation\s+of\s+benefits\b/i.test(headerSlice);
  const hasClaimHeader =
    /\b(?:claim\s*(?:#|id|number|summary\s+for|cycle)|this\s+is\s+not\s+a\s+bill|care\s+details|amount\s+we\s+paid|for\s+service\s+provided\s+by)\b/i.test(
      headerSlice,
    );
  return hasEobHeading && hasClaimHeader;
}

export function isLikelyPlanDocument(fileName: string, textSample = ''): boolean {
  const cleanName = fileName.replace(/[_\-.]+/g, ' ').trim();
  const hasNonPlanFilename = NON_PLAN_DOC_FILENAME_HINT.test(cleanName);
  if (hasNonPlanFilename) {
    return false;
  }

  const trimmed = textSample.trim();
  if (trimmed.length > 0) {
    // An actual EOB claim summary on Page 1 ("This is not a bill" + "Claim #" / "Claim Summary for") is NEVER a plan document,
    // even if Page 3 boilerplate says "See your Benefit Booklet for..."
    if (hasActualEobHeader(trimmed.slice(0, 2500))) {
      return false;
    }

    const topWindow = trimmed.slice(0, 6000);
    const hasStrongTitle = STRONG_PLAN_TITLE_SIGNALS.some((re) => re.test(topWindow));
    if (hasStrongTitle) {
      return true;
    }

    let matches = 0;
    for (const pattern of PLAN_DOC_TEXT_SIGNALS) {
      if (pattern.test(trimmed)) {
        matches++;
      }
    }
    if (matches >= 2 && !/\bexplanation\s+of\s+benefits\b/i.test(trimmed.slice(0, 1200))) {
      return true;
    }
  }

  if (PLAN_DOC_FILENAME_HINT.test(cleanName)) {
    return true;
  }

  return false;
}

export function isPlanSbcDocument(fileName: string, textSample = ''): boolean {
  if (/\bsbc\b|summary[\s_-]*of[\s_-]*benefits/i.test(fileName)) return true;
  return /summary\s+of\s+benefits\s+and\s+coverage/i.test(textSample.slice(0, 3000));
}

/**
 * Stage 2 — 5-Way Document Intent Router.
 * Classifies extracted PDF/OCR text + filename BEFORE field parsing into:
 *   1. plan_document
 *   2. premium_statement
 *   3. payment_receipt
 *   4. provider_statement
 *   5. eob_claims
 */
export function classifyDocumentIntent(fileName: string, rawText: string): DocumentIntent {
  const text = rawText.replace(/\r/g, '');
  const cleanName = fileName.replace(/[_\-.]+/g, ' ').trim();

  if (isLikelyPlanDocument(fileName, text)) {
    return 'plan_document';
  }

  // Premium notices / premium payment confirmations (including direct payments to an insurance carrier)
  const paidToCarrierDirectly =
    /\b(?:you\s+sent\s+a\s+payment\s+of\s+\$[\d,.]+\s+to|making\s+a\s+payment\s+to|payment\s+made\s+to\s*:?)\s*(?:premera\s+blue\s+cross|regence\s+blueshield|kaiser\s+permanente|unitedhealthcare|aetna|cigna|molina\s+healthcare|ambetter|lifewise)\b/i.test(
      text,
    ) ||
    /\b(?:premera\s+blue\s+cross|regence\s+blueshield|kaiser\s+permanente)\s+payment\s+receipt\b/i.test(
      text,
    );

  const hasCarrierPremiumSignal =
    paidToCarrierDirectly ||
    /\b(?:monthly\s+premium|premium\s+(?:payment|billing|amount|invoice|due|statement)|initial\s+premium|binder\s+payment|coverage\s+effective\s+date|subscriber\s+premium|health\s+plan\s+premium)\b/i.test(
      text,
    ) ||
    (/\b(?:premera|regence|kaiser|ambetter|molina|lifewise|unitedhealthcare|aetna|cigna)\b/i.test(
      `${cleanName} ${text.slice(0, 1500)}`,
    ) &&
      /\bpremium\b/i.test(`${cleanName} ${text.slice(0, 1500)}`) &&
      !/\b(?:explanation\s+of\s+benefits|this\s+is\s+not\s+a\s+bill|claim\s+summary\s+for)\b/i.test(
        text.slice(0, 2000),
      ));

  if (hasCarrierPremiumSignal) {
    return 'premium_statement';
  }

  // Strong EOB signals on Page 1 take precedence over generic words like "payment" inside EOB prose
  // (exclude provider statement footnotes like "(A) See Explanation of Benefits (EOB) From Your Insurer")
  const topHeader = text.slice(0, 2500);
  const isEob =
    /\b(?:this\s+is\s+not\s+a\s+bill|claim\s+summary\s+for|Financial\s+totals\s*\(\s*\d+\s+claims?\s*\)|Claim\s*\(\s*1\s+of\s+\d+\s*\))\b/i.test(
      topHeader,
    ) ||
    (/(?<!see\s+)\bexplanation\s+of\s+benefits\b/i.test(topHeader) &&
      /\b(?:claim\s*(?:#|id|number|cycle)|amount\s+we\s+paid|care\s+details)\b/i.test(topHeader)) ||
    /\beob\b/i.test(cleanName);

  if (isEob) {
    return 'eob_claims';
  }

  // Provider account / payment ledgers (multi-visit summary with billed/adjustment/patient paid/balance columns)
  const hasLedgerHeading =
    /\b(?:account\s+ledger|payment\s+ledger|patient\s+ledger|financial\s+ledger|billing\s+ledger)\b/i.test(
      text,
    ) ||
    /^\s*ledger\s*$/im.test(text) ||
    /\bledger\b/i.test(`${cleanName}\n${text.slice(0, 1500)}`);
  const hasLedgerColumns =
    /\bbilled\b/i.test(text) &&
    /\b(?:patient\s+paid|patient\s+balance)\b/i.test(text) &&
    /\b(?:adjustment|insurance\s+paid)\b/i.test(text);

  if (hasLedgerHeading && hasLedgerColumns) {
    return 'provider_ledger';
  }

  // Provider statements / itemized hospital, clinic, or dental bills (check before generic "payment" words)
  const isProviderStatement =
    /\b(?:statement\s+of\s+hospital\s+services|patient\s+balance\s+due|minimum\s+amount\s+due|account\s+aging|balance\s+due\s+now|invoice\s*#\s*:\s*\d+|patient\s+statement|itemized\s+statement)\b/i.test(
      text,
    );

  if (isProviderStatement) {
    return 'provider_statement';
  }

  // Payment receipts (portal confirmations, credit card POS slips, clinic copay receipts, enterprise receipts)
  const isPaymentReceipt =
    /\b(?:payment\s+complete|payment\s+summary|enterprise\s+payment\s+receipt|payment\s+receipt|payment\s+confirmation|transaction\s+approved(?:\s+on)?|thank\s+you\s+for\s+your\s+(?:payment\s+of|order)|has\s+received\s+your\s+payment|paytype\s*:\s*credit\s+card|amt\s*to\s+visit|transaction\s+amount\s+\$[\d,]+|payment\s+total\s+\$[\d,]+)\b/i.test(
      text,
    ) ||
    (/\breceipt\b/i.test(text.slice(0, 500)) &&
      /\b(?:patient\s+copy|visa|mastercard|amex|discover|auth(?:orization)?\s*code|ref(?:erence)?\s*#|transaction\s*(?:#|id))\b/i.test(
        text,
      ));

  if (isPaymentReceipt) {
    return 'payment_receipt';
  }

  return 'eob_claims';
}
