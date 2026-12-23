import type { DocumentType, EncounterCategory } from '@/types/database';
import type { ExtractedEncounterDraft } from './ollama';

export interface ParsedLineItem {
  serviceDate: string;
  description: string;
  billed: number | null;
  discount: number | null;
  allowed: number | null;
  notCovered: number | null;
  deductible: number | null;
  coinsurance: number | null;
  copay: number | null;
  planPayment: number | null;
  patientResponsibility?: number | null;
  remarkCode?: string;
}

export interface DeterministicEobResult {
  doc_type?: DocumentType;
  claim_id?: string;
  original_claim_id?: string;
  reprocessed_claim_id?: string;
  service_date?: string;
  patient_name?: string;
  provider?: string;
  category?: EncounterCategory;
  is_preventive?: boolean;
  is_duplicate_or_denied?: boolean;
  service_description?: string;
  visit_summary?: string;
  cpt_codes?: string;
  diagnosis_codes?: string;
  billed_amount?: number | null;
  network_discount?: number | null;
  allowed_amount?: number | null;
  insurance_paid?: number | null;
  deductible_applied?: number | null;
  coinsurance_applied?: number | null;
  copay_applied?: number | null;
  patient_responsibility?: number | null;
  lineItems: ParsedLineItem[];
  remarks: string[];
  confidentFields: string[];
}

export interface ParsedClaimEntry {
  index: number;
  claimId: string;
  claimKind: 'medical' | 'rx';
  isSuperseded: boolean;
  supersededByClaimId?: string;
  originalClaimId?: string;
  draft: ExtractedEncounterDraft;
  lineItems: ParsedLineItem[];
}

export interface MultiClaimControlTotals {
  claimCount?: number;
  billedAmount: number | null;
  allowedAmount: number | null;
  insurancePaid: number | null;
  patientResponsibility: number | null;
  deductibleApplied: number | null;
  activeResponsibilitySum: number;
  reconcilesWithActiveClaims: boolean;
}

export interface MultiClaimParseResult {
  isMultiClaim: boolean;
  format?: 'regence_annual_summary' | 'regence_multi_eob';
  patientName?: string;
  controlTotals?: MultiClaimControlTotals;
  claims: ParsedClaimEntry[];
}

export interface PaymentReceiptAllocation {
  serviceDate?: string;
  provider?: string;
  description: string;
  amount: number;
}

export interface ParsedPaymentReceipt {
  isPaymentReceipt: boolean;
  paymentDate?: string;
  filenameServiceDateHint?: string;
  payee?: string;
  payerName?: string;
  cardBrand?: string;
  cardLast4?: string;
  paymentMethodSummary?: string;
  totalAmount: number | null;
  traceNumber?: string;
  recordNumber?: string;
  transactionNumber?: string;
  isCheckInCopay?: boolean;
  allocations: PaymentReceiptAllocation[];
  notesSummary: string;
}

export interface StatementPatientShare {
  patientName: string;
  amount: number;
  included: boolean;
  descriptions: string[];
}

export interface ParsedProviderStatement {
  isProviderStatement: boolean;
  statementDate?: string;
  serviceDate?: string;
  provider?: string;
  patientName?: string;
  category?: EncounterCategory;
  totalCharges: number | null;
  insurancePaymentsAndAdjustments: number | null;
  patientPaymentsRecorded: number | null;
  balanceDue: number | null;
  trackedPatientResponsibility: number | null;
  completedPaymentAmount: number | null;
  paymentSerial?: string;
  paymentMethod?: string;
  isMultiPatient: boolean;
  patientShares: StatementPatientShare[];
  serviceDescription: string;
  visitSummary: string;
  requiresReview: boolean;
  reviewReason?: string;
}

export interface ParsedPremiumStatement {
  isPremiumStatement: boolean;
  paymentDate?: string;
  carrierName?: string;
  amount: number | null;
  planYear?: number;
  paymentMethodSummary?: string;
  serialNumber?: string;
  ambiguousCoverageYear: boolean;
  candidatePlanYears?: number[];
  reviewReason?: string;
  notesSummary: string;
}

export interface ParsedHsaSaveItSummary {
  isHsaSaveItSummary: boolean;
  custodianName?: string;
  saveItAmount: number | null;
  availableToWithdraw: number | null;
  hsaBalance: number | null;
  claimIds: string[];
  hasZeroWithdrawals: boolean;
}

export interface ProviderLedgerPaymentEntry {
  paymentDate: string;
  payerName?: string;
  amount: number;
}

export interface ProviderLedgerVisitEntry {
  serviceDate: string;
  description: string;
  billed: number | null;
  insurancePaid: number | null;
  patientPaid: number;
  adjustment: number | null;
  patientBalance: number | null;
  payments: ProviderLedgerPaymentEntry[];
}

export interface ProviderLedgerControlTotals {
  billed: number | null;
  insurancePaid: number | null;
  patientPaid: number | null;
  adjustment: number | null;
  patientBalance: number | null;
  reconcilesWithVisits: boolean;
}

export interface ParsedProviderLedger {
  isProviderLedger: boolean;
  provider?: string;
  clinic?: string;
  caregiver?: string;
  patientName?: string;
  caseName?: string;
  diagnosisCodes?: string;
  primaryPayer?: string;
  category?: EncounterCategory;
  visits: ProviderLedgerVisitEntry[];
  controlTotals?: ProviderLedgerControlTotals;
  notesSummary: string;
}

function parseMoneyStr(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[$,\s]/g, '');
  const val = Number(cleaned);
  return Number.isFinite(val) ? Math.round(val * 100) / 100 : null;
}

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `$${n.toFixed(2)}`;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  january: '01',
  feb: '02',
  february: '02',
  mar: '03',
  march: '03',
  apr: '04',
  april: '04',
  may: '05',
  jun: '06',
  june: '06',
  jul: '07',
  july: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  oct: '10',
  october: '10',
  nov: '11',
  november: '11',
  dec: '12',
  december: '12',
};

export function normalizeDateToIso(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(trimmed);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

  const usMatch = /^(\d{1,2})[\/_-](\d{1,2})[\/_-](\d{2,4})\b/.exec(trimmed);
  if (usMatch) {
    const mm = Number(usMatch[1]);
    const dd = Number(usMatch[2]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const yrRaw = usMatch[3];
      const yyyy =
        yrRaw.length === 2
          ? `${Number(yrRaw) >= 80 ? '19' : '20'}${yrRaw}`
          : yrRaw;
      return `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
  }

  // "April 16, 2025" or "Nov 20, 2026 at 4:24 PM"
  const namedMatch = /^([A-Za-z]+)\.?\s+(\d{1,2}),?\s*(\d{4})\b/.exec(trimmed);
  if (namedMatch) {
    const monthNum = MONTH_MAP[namedMatch[1].toLowerCase()];
    if (monthNum) {
      const dd = namedMatch[2].padStart(2, '0');
      return `${namedMatch[3]}-${monthNum}-${dd}`;
    }
  }

  // "29-Jul-2023 10:45:53 PDT"
  const dayMonYear = /^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s](\d{4})\b/.exec(trimmed);
  if (dayMonYear) {
    const monthNum = MONTH_MAP[dayMonYear[2].toLowerCase()];
    if (monthNum) {
      const dd = dayMonYear[1].padStart(2, '0');
      return `${dayMonYear[3]}-${monthNum}-${dd}`;
    }
  }

  return undefined;
}

export function extractDateHintFromFilename(fileName: string): string | undefined {
  const iso = /\b(20[12]\d)[_-](\d{1,2})[_-](\d{1,2})\b/.exec(fileName);
  if (iso) {
    const mm = Number(iso[2]);
    const dd = Number(iso[3]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return `${iso[1]}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    }
  }
  const mdy = /\b(\d{1,2})[_-](\d{1,2})[_-](\d{2,4})\b/.exec(fileName);
  if (mdy) {
    return normalizeDateToIso(`${mdy[1]}/${mdy[2]}/${mdy[3]}`);
  }
  return undefined;
}

export function extractClaimLineageRoot(
  claimId: string | null | undefined,
): { root: string; revision: number } | null {
  if (!claimId) return null;
  const cleaned = claimId.trim().toUpperCase();
  // Regence 12-char claim ID: E + 9 digits + 2-digit revision suffix (e.g. E10020030000 -> E10020030001)
  const regenceMatch = /^([A-Z]\d{9})(\d{2})$/.exec(cleaned);
  if (regenceMatch) {
    return {
      root: regenceMatch[1],
      revision: Number(regenceMatch[2]),
    };
  }
  // Premera 15-char claim ID: YYYYJJJTNNNNN + 2-digit suffix (e.g. 2026100T0000100)
  const premeraMatch = /^(\d{7}[A-Z]\d{5})(\d{2})$/.exec(cleaned);
  if (premeraMatch) {
    return {
      root: premeraMatch[1],
      revision: Number(premeraMatch[2]),
    };
  }
  return null;
}

function toCleanTitleCase(name: string): string {
  const collapsed = name
    .replace(/\bVirginia,\s+Mason\b/gi, 'Virginia Mason')
    .replace(/\bVi\s*rgin[ij]a\s*Mason\s*Medical\s*Center\b/gi, 'Virginia Mason Medical Center')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const letters = collapsed.replace(/[^A-Za-z]/g, '');
  const isAllUpper = letters.length > 0 && letters === letters.toUpperCase();
  if (!isAllUpper) return collapsed;

  return collapsed
    .toLowerCase()
    .replace(/\b([a-z])/g, (m) => m.toUpperCase())
    .replace(/\b(Llc|Pllc|Dds|Dmd|Md|Do|Pt|Dpt|Pac|Pa|Pc|Ps)\b/g, (m) => m.toUpperCase());
}

function cleanProviderField(raw: string): string {
  const cut = raw
    .split(/(?:;|\s{2,}|\bProvider\s+(?:NPI|ID|Number)\b|\bIndividual\s+NPI\b|\bNPI\s*:|\bClaim\s+(?:ID|#|Number)\b)/i)[0]
    .replace(/[,;:\s]+$/, '')
    .trim();
  return toCleanTitleCase(cut);
}

export function inferCategoryFromText(text: string): EncounterCategory | undefined {
  const lower = text.toLowerCase();
  if (
    /\b(?:occupational\s+therapy|physical\s+(?:medicine|therapy)|massage\s+therapy|rehab(?:ilitation)?|chiro(?:practic)?|therapeutic\s+associates|\bpt\b|\bot\b)\b/.test(
      lower,
    )
  ) {
    return 'pt_rehab';
  }
  if (/\b(?:pharmacy|prescription|\brx\b|medication|drug\s+tier|refill|express\s+scripts)\b/.test(lower)) {
    return 'rx';
  }
  if (
    /\b(?:dental|dentist|orthodont|periodontal|oral\s+eval|fluoride|optometry|ophthalmology|vision|eyeglass|contact\s+lens|\bdds\b|\bdmd\b)\b/.test(
      lower,
    )
  ) {
    return 'dental_vision';
  }
  if (
    /\b(?:lab(?:oratory)?|radiology|imaging|x-?ray|mri|\bmr\s+(?:pelvis|extremity|brain|spine)\b|ct\s+scan|ultrasound|pathology|blood\s+draw|venipuncture)\b/.test(
      lower,
    )
  ) {
    return 'lab_imaging';
  }
  if (
    /\b(?:behavioral\s+health|mental\s+health|psychiatr|psycholog|counseling|psychotherapy)\b/.test(
      lower,
    )
  ) {
    return 'mental_health';
  }
  if (
    /\b(?:emergency|inpatient|hospital|outpatient\s+surgery|surgery\s+center|anesthesia|anesthesiology|ambulatory\s+surgical|or\s+services|recovery\s+room)\b/.test(
      lower,
    )
  ) {
    return 'hospital';
  }
  if (
    /\b(?:specialist|dermatolog|cardiolog|orthopedic|podiatr|foot\s+and\s+ankle|hand\s*,?\s*wrist|hand\s+surgeons|general\s+surgery|anoscopy|neurolog|urolog|oncolog|gastroenterolog)\b/.test(
      lower,
    )
  ) {
    return 'specialist';
  }
  if (
    /\b(?:primary\s+care|family\s+medicine|office\s+visit|physician\s+visit|preventive|annual\s+wellness|general\s+adult\s+medical\s+exam|clinic)\b/.test(
      lower,
    )
  ) {
    return 'doctor_clinic';
  }
  return undefined;
}

function extractInlineMoneyAfter(
  lines: readonly string[],
  labelRegex: RegExp,
  allowBareDecimal = false,
): number | null {
  for (const line of lines) {
    const m = labelRegex.exec(line);
    if (!m) continue;
    const after = line.slice(m.index + m[0].length);
    const dollar = /\$\s*([\d,]+(?:\.\d{2})?)/.exec(after);
    if (dollar) {
      return parseMoneyStr(dollar[1]);
    }
    if (allowBareDecimal) {
      const bare = /(?:^|[\s:])([\d,]+\.\d{2})\b/.exec(after);
      if (bare) {
        return parseMoneyStr(bare[1]);
      }
    }
  }
  return null;
}

type TableColumnSchema = 'premera_8col' | 'regence_7col';

function detectTableColumnSchema(text: string): TableColumnSchema {
  if (
    /\byour\s+copay\s*\/\s*coinsurance\b|\bwhat\s+you\s+may\s+owe\b|\btotal\s+for\s+all\s+claims\b|\byour\s+discounted\s+rate\b|\bapplied\s+to\s+your\s+deductible\b/i.test(
      text,
    )
  ) {
    return 'regence_7col';
  }
  return 'premera_8col';
}

function classifyRegenceCombinedCostShare(
  combinedVal: number | null,
  deductibleVal: number | null,
  allowedVal: number | null,
): { coinsurance: number | null; copay: number | null } {
  if (combinedVal === null) return { coinsurance: null, copay: null };
  if (combinedVal === 0) return { coinsurance: 0, copay: 0 };

  const ded = deductibleVal ?? 0;
  const baseAfterDed = allowedVal !== null ? Math.max(0, roundCents(allowedVal - ded)) : null;
  const looksLikeExactCoinsPct =
    baseAfterDed !== null &&
    baseAfterDed > 0 &&
    [0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5].some(
      (rate) => Math.abs(roundCents(baseAfterDed * rate) - combinedVal) <= 0.02,
    );

  // Integer copays ($1, $25, $30, $40, $65, $75, $100, $200, $600, $800) with $0 deductible applied
  if (
    ded === 0 &&
    Number.isInteger(combinedVal) &&
    combinedVal > 0 &&
    combinedVal <= 800 &&
    !looksLikeExactCoinsPct
  ) {
    return { coinsurance: 0, copay: combinedVal };
  }

  return { coinsurance: combinedVal, copay: 0 };
}

function sanitizeOptionalBreakdown(
  patientResp: number | null,
  deductible: number | null | undefined,
  coinsurance: number | null | undefined,
  copay: number | null | undefined,
  remarks: readonly string[] = [],
): {
  deductible: number | null;
  coinsurance: number | null;
  copay: number | null;
} {
  if (patientResp === null || !Number.isFinite(patientResp)) {
    return {
      deductible: deductible ?? null,
      coinsurance: coinsurance ?? null,
      copay: copay ?? null,
    };
  }

  const hasAny =
    (deductible !== null && deductible !== undefined) ||
    (coinsurance !== null && coinsurance !== undefined) ||
    (copay !== null && copay !== undefined);

  if (hasAny) {
    const sum = roundCents((deductible ?? 0) + (coinsurance ?? 0) + (copay ?? 0));
    if (Math.abs(sum - patientResp) <= 0.02) {
      return {
        deductible: deductible ?? 0,
        coinsurance: coinsurance ?? 0,
        copay: copay ?? 0,
      };
    }
  }

  // Unambiguous single-remark inference (e.g. Premera 006 Deductible without 010 Coinsurance)
  if (patientResp > 0 && remarks.length > 0) {
    const remarksJoined = remarks.join('\n');
    const hasDedRemark = /\b006\b.*deductible|\bthis\s+is\s+your\s+deductible\s+amount\b/i.test(
      remarksJoined,
    );
    const hasCoinsRemark = /\b010\b.*coinsurance|\bthis\s+is\s+your\s+coinsurance\s+amount\b/i.test(
      remarksJoined,
    );
    const hasCopayRemark = /\bthis\s+is\s+your\s+copay(?:ment)?\s+amount\b/i.test(remarksJoined);

    if (hasDedRemark && !hasCoinsRemark && !hasCopayRemark) {
      return { deductible: patientResp, coinsurance: 0, copay: 0 };
    }
    if (hasCoinsRemark && !hasDedRemark && !hasCopayRemark) {
      return { deductible: 0, coinsurance: patientResp, copay: 0 };
    }
    if (hasCopayRemark && !hasDedRemark && !hasCoinsRemark) {
      return { deductible: 0, coinsurance: 0, copay: patientResp };
    }
  }

  if (patientResp === 0 && hasAny) {
    const sum = roundCents((deductible ?? 0) + (coinsurance ?? 0) + (copay ?? 0));
    if (sum === 0) {
      return { deductible: 0, coinsurance: 0, copay: 0 };
    }
  }

  // Optional sub-breakdown is incomplete or includes non-covered extras; sanitize to null so core EOB balance isn't blocked
  return {
    deductible: null,
    coinsurance: null,
    copay: null,
  };
}

function parseLineItemsAndRemarks(
  lines: readonly string[],
  schema: TableColumnSchema,
): {
  lineItems: ParsedLineItem[];
  totalRowAmounts: number[] | null;
  remarks: string[];
} {
  const lineItems: ParsedLineItem[] = [];
  let totalRowAmounts: number[] | null = null;
  const remarks: string[] = [];

  const dateLineRegex = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\b\s*(.*)$/;
  const moneyTokenRegex = /\$\s*([\d,]+\.\d{2})/g;

  let inRemarks = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();

    if (/^claim\s+remarks\s*:/i.test(line)) {
      inRemarks = true;
      i++;
      continue;
    }

    if (inRemarks) {
      if (
        /^(?:---|ewdoc|\*835|in-network|out\s+of\s+network|claim\s+notes|benefit\s+booklet|how\s+to\s+read)/i.test(
          line,
        )
      ) {
        inRemarks = false;
      } else if (line.length > 3) {
        remarks.push(line);
      }
      i++;
      continue;
    }

    // Inline Regence remark codes like "PDC: Pricing is based on..." or "E21: This claim is being adjusted..."
    if (/^[A-Z][A-Z0-9]{1,4}\s*:\s+[A-Z]/.test(line) && !/^(?:Date|Care|Note|From|Page)\b/i.test(line)) {
      remarks.push(line);
      i++;
      continue;
    }

    // Check Total / Subtotal / TOTAL FOR ALL CLAIMS row
    if (/^(?:total(?:\s+for\s+all\s+claims)?|sub\s*total)\b/i.test(line)) {
      const amounts = Array.from(line.matchAll(moneyTokenRegex)).map((m) => parseMoneyStr(m[1]));
      if (amounts.length >= 3 && amounts.every((a): a is number => a !== null)) {
        // Prefer TOTAL FOR ALL CLAIMS / Total over earlier Subtotal if multiple appear
        if (!totalRowAmounts || /^total\b/i.test(line)) {
          totalRowAmounts = amounts;
        }
      }
      i++;
      continue;
    }

    const dm = dateLineRegex.exec(line);
    if (dm) {
      // Exclude date ranges like "02/06/2025 through 02/06/2025"
      if (/^(?:through|-|to)\b/i.test(dm[2].trim())) {
        i++;
        continue;
      }

      let combinedRow = dm[2];
      let j = i + 1;
      let hasDollars = /\$\s*[\d,]+\.\d{2}/.test(combinedRow);

      while (!hasDollars && j < lines.length && j <= i + 4) {
        const nextLine = lines[j].trim();
        if (
          !nextLine ||
          dateLineRegex.test(nextLine) ||
          /^(?:total|sub\s*total)\b/i.test(nextLine) ||
          /^claim\s+remarks\s*:/i.test(nextLine)
        ) {
          break;
        }
        combinedRow = `${combinedRow} ${nextLine}`.trim();
        hasDollars = /\$\s*[\d,]+\.\d{2}/.test(combinedRow);
        j++;
      }

      // Check for a 1-word wrapped description continuation right below the dollar line (e.g. "Occupational" + "\nTherapy")
      let descContinuation = '';
      if (hasDollars && j < lines.length) {
        const peek = lines[j].trim();
        if (
          /^[A-Za-z][A-Za-z/&-]{2,24}$/.test(peek) &&
          !/^(?:Total|Subtotal|Member|Provider|Claim|This)\b/i.test(peek)
        ) {
          descContinuation = ` ${peek}`;
          j++;
        }
      }

      if (hasDollars) {
        const firstDollarIdx = combinedRow.indexOf('$');
        const descRaw = `${combinedRow.slice(0, firstDollarIdx).replace(/\s+/g, ' ').trim()}${descContinuation}`.trim();
        const amountsPart = combinedRow.slice(firstDollarIdx);
        const amounts = Array.from(amountsPart.matchAll(moneyTokenRegex))
          .map((m) => parseMoneyStr(m[1]))
          .filter((a): a is number => a !== null);

        const trailingMatch = /\$\s*[\d,]+\.\d{2}\s+([A-Z0-9,]{2,24})$/.exec(amountsPart.trim());

        if ((descRaw.length > 1 && amounts.length >= 2) || amounts.length >= 6) {
          const effectiveDesc = descRaw.length > 1 ? descRaw : 'Medical service';
          const isoDate = normalizeDateToIso(dm[1]) ?? dm[1];

          if (schema === 'regence_7col' && amounts.length >= 6) {
            // Regence 7-col: [0] Billed, [1] Not Covered, [2] Discounted Rate (Allowed), [3] Paid, [4] Deductible, [5] Copay/Coins, [6] What you may owe
            const billed = amounts[0] ?? null;
            const notCovered = amounts[1] ?? null;
            const allowed = amounts[2] ?? null;
            const planPayment = amounts[3] ?? null;
            const deductible = amounts[4] ?? null;
            const split = classifyRegenceCombinedCostShare(amounts[5] ?? null, deductible, allowed);
            const rowResp = amounts.length >= 7 ? amounts[6] : null;

            lineItems.push({
              serviceDate: isoDate,
              description: effectiveDesc,
              billed,
              discount: notCovered,
              allowed,
              notCovered,
              deductible,
              coinsurance: split.coinsurance,
              copay: split.copay,
              planPayment,
              patientResponsibility: rowResp,
              remarkCode: trailingMatch?.[1],
            });
          } else {
            // Premera 8-col: [0] Billed, [1] Discount, [2] Allowed, [3] Not Covered, [4] Ded, [5] Co-Ins, [6] Copay, [7] Plan Payment
            const billed = amounts[0] ?? null;
            const discount = amounts.length >= 2 ? amounts[1] : null;
            const allowed = amounts.length >= 3 ? amounts[2] : null;
            const notCovered = amounts.length >= 4 ? amounts[3] : null;
            const deductible = amounts.length >= 5 ? amounts[4] : null;
            const coinsurance = amounts.length >= 6 ? amounts[5] : null;
            const copay = amounts.length >= 7 ? amounts[6] : null;
            const planPayment = amounts.length >= 8 ? amounts[7] : null;

            lineItems.push({
              serviceDate: isoDate,
              description: effectiveDesc,
              billed,
              discount,
              allowed,
              notCovered,
              deductible,
              coinsurance,
              copay,
              planPayment,
              remarkCode: trailingMatch?.[1],
            });
          }
        }
        i = j;
        continue;
      }
    }

    i++;
  }

  return { lineItems, totalRowAmounts, remarks };
}

export function stripEobBoilerplate(rawText: string): string {
  const markers = [
    /\n\s*how\s+to\s+read\s+your\s+explanation\s+of\s+benefits/i,
    /\n\s*notice\s+of\s+availability\s+and\s+nondiscrimination/i,
    /\n\s*you\s+have\s+the\s+right\s+to\s+file\s+an\s+appeal/i,
  ];
  let cutoff = rawText.length;
  for (const marker of markers) {
    const m = marker.exec(rawText);
    if (m && m.index > 150 && m.index < cutoff) {
      cutoff = m.index;
    }
  }
  return rawText.slice(0, cutoff).trim();
}

export function parseEobOrBillText(rawText: string): DeterministicEobResult {
  const normalizedText = rawText.replace(/\r/g, '');
  const lines = normalizedText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const confidentFields: string[] = [];

  const result: DeterministicEobResult = {
    lineItems: [],
    remarks: [],
    confidentFields,
  };

  // 1. Document type
  if (
    /\b(?:explanation\s+of\s+benefits|\(eob\)|this\s+is\s+not\s+a\s+bill|claim\s+summary)\b/i.test(
      normalizedText,
    )
  ) {
    result.doc_type = 'eob';
    confidentFields.push('doc_type');
  } else if (/\b(?:after\s+visit\s+summary|visit\s+summary)\b/i.test(normalizedText)) {
    result.doc_type = 'avs_summary';
    confidentFields.push('doc_type');
  } else if (/\b(?:lab\s+report|laboratory\s+results|reference\s+range)\b/i.test(normalizedText)) {
    result.doc_type = 'lab_report';
    confidentFields.push('doc_type');
  } else if (
    /\b(?:itemized\s+(?:statement|receipt|bill)|patient\s+statement)\b/i.test(normalizedText)
  ) {
    result.doc_type = 'itemized_receipt';
    confidentFields.push('doc_type');
  }

  // 2. Claim ID (prefer Reprocessed Claim ID if present, recording Original Claim ID lineage)
  const reprocessedMatch = /\bReprocessed\s+Claim\s+ID\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(
    normalizedText,
  );
  const originalMatch = /\bOriginal\s+Claim\s+ID\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(
    normalizedText,
  );
  const standardClaimMatch =
    /\b(?<!Original\s)(?<!Reprocessed\s)Claim\s*(?:#|number|id)\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(
      normalizedText,
    );

  if (originalMatch?.[1]) {
    result.original_claim_id = originalMatch[1].trim();
  }
  if (reprocessedMatch?.[1]) {
    result.reprocessed_claim_id = reprocessedMatch[1].trim();
    result.claim_id = reprocessedMatch[1].trim();
    confidentFields.push('claim_id');
  } else if (standardClaimMatch?.[1]) {
    result.claim_id = standardClaimMatch[1].trim();
    confidentFields.push('claim_id');
  }

  // 3. Header-bound line items & claim remarks
  const schema = detectTableColumnSchema(normalizedText);
  const { lineItems, totalRowAmounts, remarks } = parseLineItemsAndRemarks(lines, schema);
  result.lineItems = lineItems;
  result.remarks = remarks;

  const isDuplicateOrDenied =
    remarks.some((r) => /\bLDD\b|\bduplicate\s+of\s+a\s+previously\s+submitted\s+claim\b/i.test(r)) ||
    lineItems.some((li) => li.remarkCode && /\bLDD\b/.test(li.remarkCode));
  if (isDuplicateOrDenied) {
    result.is_duplicate_or_denied = true;
  }

  // 4. Service date (prioritize explicit Service Date & line items, NOT statement header date)
  const forServiceMatch =
    /for\s+service\s+provided\s+by[^\n]{1,100}?\bon\s+(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i.exec(
      normalizedText,
    );
  const explicitDosMatch =
    /date(?:s)?\s+of\s+service\s*[:\-]?\s*(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4})/i.exec(
      normalizedText,
    );
  const claimCycleSingleDateMatch =
    /claim\s+cycle\s*:\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s+through\s+\1\b/i.exec(normalizedText);

  const rawServiceDate =
    forServiceMatch?.[1] ??
    explicitDosMatch?.[1] ??
    lineItems[0]?.serviceDate ??
    claimCycleSingleDateMatch?.[1];
  const isoServiceDate = normalizeDateToIso(rawServiceDate);
  if (isoServiceDate) {
    result.service_date = isoServiceDate;
    confidentFields.push('service_date');
  }

  // 5. Provider name (stop cleanly before "; Provider NPI" or "   Provider NPI:")
  const forProviderMatch =
    /for\s+service\s+provided\s+by\s+([A-Z][A-Za-z0-9 .,'&-]{2,70}?)\s+on\s+\d/i.exec(
      normalizedText,
    );
  const labeledProviderMatch =
    /(?:provider(?:\s+name)?|billing\s+provider|facility)\s*:\s*([^\n]{2,90})/i.exec(
      normalizedText,
    );
  const rawProvider = forProviderMatch?.[1] ?? labeledProviderMatch?.[1];
  if (rawProvider) {
    const cleanProv = cleanProviderField(rawProvider);
    if (cleanProv.length >= 2) {
      result.provider = cleanProv;
      confidentFields.push('provider');
    }
  }

  // 6. Patient name
  const summaryForMatch =
    /claim\s+summary\s+for\s+([A-Z][A-Za-z .'-]{2,50}?)(?=\s*(?:\n|claim\s*#|$))/i.exec(
      normalizedText,
    );
  const inlinePatientMatch =
    /\b(?:patient|member)(?:\s+name)?\s*:\s*([A-Z][A-Za-z .'-]{2,50}?)(?=\s*(?:\n|member\s|claim\s|customer\s|group\s|date\s|$))/i.exec(
      normalizedText,
    );
  let rawPatient = summaryForMatch?.[1] ?? inlinePatientMatch?.[1];

  if (!rawPatient) {
    const patientLabelIdx = lines.findIndex((l) => /^(?:patient|member)\s*:$/i.test(l));
    if (patientLabelIdx >= 0) {
      for (let k = patientLabelIdx + 1; k < Math.min(lines.length, patientLabelIdx + 10); k++) {
        const candidate = lines[k];
        if (
          /^(?:1?\(\d{3}\)|member\b|group\b|product\b|customer\b|your\s+total)/i.test(candidate)
        ) {
          continue;
        }
        if (/^[A-Z][A-Za-z .'-]{3,40}$/.test(candidate) && !candidate.includes(':')) {
          rawPatient = candidate;
          break;
        }
      }
    }
  }

  if (
    rawPatient &&
    !/(?:member\s+identification|group\s+name|customer\s+service|\bID\b)/i.test(rawPatient)
  ) {
    const cleanPat = toCleanTitleCase(rawPatient);
    if (cleanPat.length >= 3) {
      result.patient_name = cleanPat;
      confidentFields.push('patient_name');
    }
  }

  // 7. Header-bound Dollar amounts
  let billed = extractInlineMoneyAfter(
    lines,
    /\b(?:amount\s+billed|total\s+billed|billed\s+amount|charge\s+by\s+provider)\b/i,
  );
  let networkDiscount = extractInlineMoneyAfter(
    lines,
    /\b(?:premera\s+network\s+discount|network\s+discount|provider\s+discount)\b/i,
  );
  let allowed = extractInlineMoneyAfter(
    lines,
    /\b(?:allowed\s+amount|your\s+discounted\s+rate|insurance\s+allowed)\b/i,
  );
  let insurancePaid = extractInlineMoneyAfter(
    lines,
    /\b(?:amount\s+paid\s+by\s+(?:your\s+)?health\s+plan|amount\s+we\s+paid|plan\s+payment|insurance\s+paid|plan\s+paid)\b/i,
  );
  let patientResp = extractInlineMoneyAfter(
    lines,
    /\b(?:your\s+total\s+responsibility|your\s+responsibility|patient\s+responsibility|what\s+you\s+may\s+owe|amount\s+you\s+may\s+owe|total\s+you\s+owe)\b/i,
  );
  let deductible: number | null | undefined =
    extractInlineMoneyAfter(lines, /\b(?:applies?\s+to\s+(?:my|your)\s+deductible)\b/i) ??
    undefined;
  let coinsurance: number | null | undefined = undefined;
  let copay: number | null | undefined = undefined;

  // Stacked Premera summary block fallback
  const billedIdx = lines.findIndex((l) => /^amount\s+billed$/i.test(l));
  if (billedIdx >= 0 && billed === null) {
    const stackedDollars: number[] = [];
    for (let k = billedIdx + 1; k < Math.min(lines.length, billedIdx + 18); k++) {
      const m = /^\$\s*([\d,]+\.\d{2})$/.exec(lines[k]);
      if (m) {
        const parsed = parseMoneyStr(m[1]);
        if (parsed !== null) stackedDollars.push(parsed);
      }
    }
    if (stackedDollars.length >= 5) {
      billed = stackedDollars[0];
      networkDiscount = stackedDollars[1];
      insurancePaid = stackedDollars[2];
      if (patientResp === null) {
        patientResp = stackedDollars[4];
      }
    }
  }

  // Detail table Total row mapping — bound strictly to detected carrier column schema!
  if (totalRowAmounts && totalRowAmounts.length >= 3) {
    if (schema === 'regence_7col' && totalRowAmounts.length >= 6) {
      // Regence 7-col: [0] Billed, [1] Not Covered, [2] Discounted Rate (Allowed), [3] Paid, [4] Deductible, [5] Copay/Coins, [6] What you may owe
      if (billed === null) billed = totalRowAmounts[0];
      if (networkDiscount === null) networkDiscount = totalRowAmounts[1];
      if (allowed === null) allowed = totalRowAmounts[2];
      if (insurancePaid === null) insurancePaid = totalRowAmounts[3];
      if (deductible === undefined) deductible = totalRowAmounts[4];
      const split = classifyRegenceCombinedCostShare(
        totalRowAmounts[5],
        deductible ?? 0,
        allowed,
      );
      if (coinsurance === undefined) coinsurance = split.coinsurance ?? undefined;
      if (copay === undefined) copay = split.copay ?? undefined;
      if (patientResp === null && totalRowAmounts.length >= 7) {
        patientResp = totalRowAmounts[6];
      }
    } else {
      // Premera 8-col: [0] Billed, [1] Discount, [2] Allowed, [3] Not Covered, [4] Ded, [5] Co-Ins, [6] Copay, [7] Plan Payment
      if (billed === null) billed = totalRowAmounts[0];
      if (networkDiscount === null) networkDiscount = totalRowAmounts[1];
      if (allowed === null) allowed = totalRowAmounts[2];
      if (totalRowAmounts.length >= 5 && deductible === undefined) {
        deductible = totalRowAmounts[4];
      }
      if (totalRowAmounts.length >= 6 && coinsurance === undefined) {
        coinsurance = totalRowAmounts[5];
      }
      if (totalRowAmounts.length >= 7 && copay === undefined) {
        copay = totalRowAmounts[6];
      }
      if (insurancePaid === null && totalRowAmounts.length >= 8) {
        insurancePaid = totalRowAmounts[7];
      }
    }
  } else if (lineItems.length > 0) {
    // Sum line items if no Total row was printed
    const sumItems = (fn: (li: ParsedLineItem) => number | null): number | null => {
      const vals = lineItems.map(fn).filter((v): v is number => v !== null);
      return vals.length > 0 ? roundCents(vals.reduce((a, b) => a + b, 0)) : null;
    };
    if (allowed === null) allowed = sumItems((x) => x.allowed);
    if (deductible === undefined) deductible = sumItems((x) => x.deductible) ?? undefined;
    if (coinsurance === undefined) coinsurance = sumItems((x) => x.coinsurance) ?? undefined;
    if (copay === undefined) copay = sumItems((x) => x.copay) ?? undefined;
  }

  // Stage 4 Solver Rule: Never derive Allowed = Billed - Discount when Plan Paid == 0 && Patient Resp == 0 (denied/duplicate LDD claims)
  if (allowed === null) {
    if (
      insurancePaid === 0 &&
      patientResp === 0 &&
      (isDuplicateOrDenied || networkDiscount === 0 || networkDiscount === null)
    ) {
      allowed = 0;
    } else if (
      billed !== null &&
      networkDiscount !== null &&
      billed >= networkDiscount &&
      !(insurancePaid === 0 && patientResp === 0)
    ) {
      const candidate = roundCents(billed - networkDiscount);
      if (
        insurancePaid !== null &&
        patientResp !== null &&
        Math.abs(candidate - roundCents(insurancePaid + patientResp)) > 0.02
      ) {
        allowed = roundCents(insurancePaid + patientResp);
      } else {
        allowed = candidate;
      }
    } else if (insurancePaid !== null && patientResp !== null) {
      allowed = roundCents(insurancePaid + patientResp);
    }
  }

  // Sanitize optional sub-breakdown (Ded / Co-Ins / Copay) so incomplete partial guesses never block balanced EOBs
  const cleanSub = sanitizeOptionalBreakdown(
    patientResp,
    deductible,
    coinsurance,
    copay,
    remarks,
  );
  if (cleanSub.deductible !== null) result.deductible_applied = cleanSub.deductible;
  if (cleanSub.coinsurance !== null) result.coinsurance_applied = cleanSub.coinsurance;
  if (cleanSub.copay !== null) result.copay_applied = cleanSub.copay;

  if (billed !== null) {
    result.billed_amount = billed;
    confidentFields.push('billed_amount');
  }
  if (networkDiscount !== null) {
    result.network_discount = networkDiscount;
  }
  if (allowed !== null) {
    result.allowed_amount = allowed;
    confidentFields.push('allowed_amount');
  }
  if (insurancePaid !== null) {
    result.insurance_paid = insurancePaid;
    confidentFields.push('insurance_paid');
  }
  if (patientResp !== null) {
    result.patient_responsibility = patientResp;
    confidentFields.push('patient_responsibility');
  }

  // 8. Service description, category & line-item breakdown (visit_summary)
  if (lineItems.length > 0) {
    const uniqueDescs = Array.from(new Set(lineItems.map((li) => li.description)));
    result.service_description = uniqueDescs.join(', ');
    confidentFields.push('service_description');

    const inferredCat = inferCategoryFromText(`${result.provider ?? ''} ${uniqueDescs.join(' ')}`);
    if (inferredCat) {
      result.category = inferredCat;
      confidentFields.push('category');
    }

    const extraHeader = isDuplicateOrDenied
      ? 'Duplicate / $0 Responsibility Claim (No Member Action Required)'
      : result.original_claim_id
        ? `Reprocessed adjustment of original claim ${result.original_claim_id}`
        : undefined;

    result.visit_summary = formatLineItemsSummary(lineItems, remarks, extraHeader);
    confidentFields.push('visit_summary');
  } else {
    if (result.provider) {
      const inferredCat = inferCategoryFromText(result.provider);
      if (inferredCat) {
        result.category = inferredCat;
        confidentFields.push('category');
      }
    }
    if (remarks.length > 0) {
      result.visit_summary = `Claim remarks:\n${remarks.map((r) => `- ${r}`).join('\n')}`;
      confidentFields.push('visit_summary');
    }
  }

  if (/\bpreventive\b/i.test(result.service_description ?? '')) {
    result.is_preventive = true;
  }

  return result;
}

/**
 * Checks whether a deterministic EOB extraction already has complete, balanced core accounting
 * and core identifiers, allowing Stage 5 to skip or strictly gate Ollama numeric fields.
 */
export function isDeterministicEobComplete(det: DeterministicEobResult): boolean {
  if (!det.service_date || !det.provider) return false;
  if (
    det.patient_responsibility === null ||
    det.patient_responsibility === undefined ||
    det.allowed_amount === null ||
    det.allowed_amount === undefined ||
    det.insurance_paid === null ||
    det.insurance_paid === undefined
  ) {
    return false;
  }
  const sum = roundCents(det.insurance_paid + det.patient_responsibility);
  if (Math.abs(roundCents(det.allowed_amount - sum)) > 0.02) {
    return false;
  }
  if (
    det.billed_amount !== null &&
    det.billed_amount !== undefined &&
    det.billed_amount + 0.02 < det.allowed_amount
  ) {
    return false;
  }
  return true;
}

export function mergeExtractedDrafts(
  det: DeterministicEobResult,
  ai: ExtractedEncounterDraft | null,
): ExtractedEncounterDraft {
  const today = new Date().toISOString().slice(0, 10);

  const detAccountingLocked =
    det.allowed_amount !== null &&
    det.allowed_amount !== undefined &&
    det.insurance_paid !== null &&
    det.insurance_paid !== undefined &&
    det.patient_responsibility !== null &&
    det.patient_responsibility !== undefined &&
    Math.abs(roundCents(det.allowed_amount - (det.insurance_paid + det.patient_responsibility))) <=
      0.02;

  const billed = det.billed_amount ?? (detAccountingLocked ? null : ai?.billed_amount ?? null);
  const allowed = det.allowed_amount ?? ai?.allowed_amount ?? null;
  const insurancePaid = det.insurance_paid ?? ai?.insurance_paid ?? null;

  const patientResp =
    det.patient_responsibility !== undefined && det.patient_responsibility !== null
      ? det.patient_responsibility
      : (ai?.patient_responsibility ?? 0);

  // Never let noisy LLM 0-guesses pollute optional sub-breakdowns when deterministic accounting is locked!
  const rawDed = detAccountingLocked
    ? (det.deductible_applied ?? null)
    : (det.deductible_applied ?? ai?.deductible_applied ?? null);
  const rawCoins = detAccountingLocked
    ? (det.coinsurance_applied ?? null)
    : (det.coinsurance_applied ?? ai?.coinsurance_applied ?? null);
  const rawCopay = detAccountingLocked
    ? (det.copay_applied ?? null)
    : (det.copay_applied ?? ai?.copay_applied ?? null);

  const cleanSub = sanitizeOptionalBreakdown(
    patientResp,
    rawDed,
    rawCoins,
    rawCopay,
    det.remarks,
  );

  const serviceDesc = det.service_description || ai?.service_description || '';
  const inferredFromMerged = inferCategoryFromText(`${det.provider ?? ai?.provider ?? ''} ${serviceDesc}`);

  const category =
    det.category ??
    (ai?.category && ai.category !== 'other' ? ai.category : undefined) ??
    inferredFromMerged ??
    ai?.category ??
    'other';

  return {
    service_date: det.service_date ?? ai?.service_date ?? today,
    patient_name: det.patient_name ?? ai?.patient_name ?? '',
    provider: det.provider ?? ai?.provider ?? '',
    category,
    is_preventive: det.is_preventive ?? ai?.is_preventive ?? false,
    service_description: serviceDesc,
    visit_summary: det.visit_summary || ai?.visit_summary || '',
    cpt_codes: det.cpt_codes ?? ai?.cpt_codes ?? '',
    diagnosis_codes: det.diagnosis_codes ?? ai?.diagnosis_codes ?? '',
    claim_id: det.claim_id ?? ai?.claim_id ?? '',
    billed_amount: billed,
    allowed_amount: allowed,
    insurance_paid: insurancePaid,
    deductible_applied: cleanSub.deductible,
    coinsurance_applied: cleanSub.coinsurance,
    copay_applied: cleanSub.copay,
    patient_responsibility: patientResp,
    doc_type: det.doc_type ?? ai?.doc_type ?? 'eob',
  };
}

function formatLineItemsSummary(
  lineItems: readonly ParsedLineItem[],
  remarks: readonly string[] = [],
  extraHeader?: string,
): string {
  const summaryLines: string[] = [];
  if (extraHeader) {
    summaryLines.push(extraHeader);
  }
  if (lineItems.length > 0) {
    summaryLines.push('Line items:');
    for (const li of lineItems) {
      const cols = [
        li.serviceDate,
        li.description,
        `Billed ${formatUsd(li.billed)}`,
        li.discount !== null ? `Discount ${formatUsd(li.discount)}` : null,
        `Allowed ${formatUsd(li.allowed)}`,
        li.deductible ? `Ded ${formatUsd(li.deductible)}` : null,
        li.coinsurance ? `Co-Ins ${formatUsd(li.coinsurance)}` : null,
        li.copay ? `Copay ${formatUsd(li.copay)}` : null,
        `Plan Paid ${formatUsd(li.planPayment)}`,
      ].filter(Boolean);
      summaryLines.push(
        `- ${cols.join(' | ')}${li.remarkCode ? ` [${li.remarkCode}]` : ''}`,
      );
    }
  }
  if (remarks.length > 0) {
    if (summaryLines.length > 0) summaryLines.push('');
    summaryLines.push('Claim remarks:');
    for (const rem of remarks) {
      summaryLines.push(`- ${rem}`);
    }
  }
  return summaryLines.join('\n').trim();
}

function extractDocumentPatientName(rawText: string): string | undefined {
  const summaryFor =
    /claim\s+summary\s+for\s+([A-Z][A-Za-z .'-]{2,50}?)(?=\s*(?:\n|claim\s*#|$))/i.exec(rawText);
  if (
    summaryFor?.[1] &&
    !/(?:member\s+identification|group\s+name|customer\s+service)/i.test(summaryFor[1])
  ) {
    return toCleanTitleCase(summaryFor[1]);
  }
  const labeled =
    /\b(?:patient|member)(?:\s+name)?\s*[:\s]\s*([A-Z][A-Za-z .'-]{2,50}?)(?=\s*(?:\n|member\s|claim\s|customer\s|group\s|date\s|birthdate\s|$))/i.exec(
      rawText,
    );
  if (
    labeled?.[1] &&
    !/(?:member\s+identification|group\s+name|customer\s+service|\bid\b|\bnumber\b)/i.test(
      labeled[1],
    )
  ) {
    return toCleanTitleCase(labeled[1]);
  }
  return undefined;
}

function extractRegenceSummaryField(
  blockLines: readonly string[],
  labelRegex: RegExp,
): string | undefined {
  for (let i = 0; i < blockLines.length; i++) {
    const line = blockLines[i];
    const m = labelRegex.exec(line);
    if (!m) continue;
    const inlineVal = line.slice(m.index + m[0].length).replace(/^[\s:\-]+/, '').trim();
    if (inlineVal) return inlineVal;
    const nextLine = blockLines[i + 1]?.trim();
    if (
      nextLine &&
      !/^(?:claim\s*\(|your\s+provider\s+submitted|claim\s+totals?|trace\s+number|transaction\s+(?:details|number|identifier)|confirmation\s+details)/i.test(
        nextLine,
      )
    ) {
      return nextLine;
    }
  }
  return undefined;
}

function parseRegenceFinancialControlTotals(
  headerText: string,
): Omit<MultiClaimControlTotals, 'activeResponsibilitySum' | 'reconcilesWithActiveClaims'> | undefined {
  const ftMatch = /Financial\s+totals(?:\s*\(\s*(\d+)\s+claims?\s*\))?/i.exec(headerText);
  if (!ftMatch) return undefined;

  const slice = headerText.slice(ftMatch.index, ftMatch.index + 600);
  const lines = slice
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  return {
    claimCount: ftMatch[1] ? Number(ftMatch[1]) : undefined,
    billedAmount: extractInlineMoneyAfter(lines, /\bAmount\s+billed\b/i),
    allowedAmount: extractInlineMoneyAfter(lines, /\bYour\s+discounted\s+rate\b/i),
    insurancePaid: extractInlineMoneyAfter(lines, /\bAmount\s+we\s+paid\b/i),
    patientResponsibility: extractInlineMoneyAfter(lines, /\bAmount\s+you\s+may\s+owe\b/i),
    deductibleApplied: extractInlineMoneyAfter(lines, /\bApplies?\s+to\s+my\s+deductible\b/i),
  };
}

function applyClaimLineageSuperseding(entries: ParsedClaimEntry[]): ParsedClaimEntry[] {
  const supersededByOriginalId = new Map<string, string>();
  const highestByRoot = new Map<string, { revision: number; claimId: string }>();

  for (const entry of entries) {
    if (entry.originalClaimId) {
      supersededByOriginalId.set(entry.originalClaimId, entry.claimId);
    }
    const lineage = extractClaimLineageRoot(entry.claimId);
    if (lineage) {
      const prev = highestByRoot.get(lineage.root);
      if (!prev || lineage.revision > prev.revision) {
        highestByRoot.set(lineage.root, {
          revision: lineage.revision,
          claimId: entry.claimId,
        });
      }
    }
  }

  return entries.map((entry) => {
    let adjustedBy = entry.supersededByClaimId ?? supersededByOriginalId.get(entry.claimId);
    let originalId = entry.originalClaimId;

    const lineage = extractClaimLineageRoot(entry.claimId);
    if (lineage) {
      const highest = highestByRoot.get(lineage.root);
      if (highest && highest.revision > lineage.revision && highest.claimId !== entry.claimId) {
        adjustedBy = adjustedBy ?? highest.claimId;
      } else if (lineage.revision > 0 && !originalId) {
        // Record predecessor root00 if present in the same document
        const pred = entries.find((other) => {
          const ol = extractClaimLineageRoot(other.claimId);
          return ol && ol.root === lineage.root && ol.revision < lineage.revision;
        });
        if (pred) {
          originalId = pred.claimId;
        }
      }
    }

    if (!adjustedBy) {
      if (originalId && originalId !== entry.originalClaimId) {
        const adjNote = `Adjustment of original claim ${originalId}`;
        return {
          ...entry,
          originalClaimId: originalId,
          draft: {
            ...entry.draft,
            visit_summary: entry.draft.visit_summary.includes(adjNote)
              ? entry.draft.visit_summary
              : [adjNote, entry.draft.visit_summary].filter(Boolean).join('\n'),
          },
        };
      }
      return entry;
    }

    const note = `Superseded by adjusted claim ${adjustedBy}`;
    const hasNote = entry.draft.visit_summary.includes(note);
    return {
      ...entry,
      isSuperseded: true,
      supersededByClaimId: adjustedBy,
      originalClaimId: originalId,
      draft: {
        ...entry.draft,
        visit_summary: hasNote
          ? entry.draft.visit_summary
          : [note, entry.draft.visit_summary].filter(Boolean).join('\n'),
      },
    };
  });
}

function parseRegenceAnnualSummaryClaims(normalizedText: string): {
  claims: ParsedClaimEntry[];
  controlTotals?: MultiClaimControlTotals;
} {
  const headerRegex = /Claim\s*\(\s*(\d+)\s+of\s+(\d+)\s*\)/gi;
  const matches = Array.from(normalizedText.matchAll(headerRegex));
  if (matches.length < 2) return { claims: [] };

  const preamble = normalizedText.slice(0, matches[0].index);
  const docPatient = extractDocumentPatientName(preamble);
  const rawControl = parseRegenceFinancialControlTotals(preamble);
  const rawEntries: ParsedClaimEntry[] = [];

  for (let idx = 0; idx < matches.length; idx++) {
    const start = matches[idx].index ?? 0;
    const end =
      idx + 1 < matches.length
        ? (matches[idx + 1].index ?? normalizedText.length)
        : normalizedText.length;
    const block = normalizedText.slice(start, end);
    const blockLines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const claimNumMatch = /\bClaim\s+number\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(block);
    const rxNumMatch = /\bPrescription\s+number\s*[:#]?\s*([A-Z0-9-]{4,30})/i.exec(block);
    const claimId = (claimNumMatch?.[1] ?? rxNumMatch?.[1] ?? `CLAIM-${matches[idx][1]}`).trim();

    const adjustedMatch = /\bAdjusted\s+claim\s+number\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(block);
    const originalMatch = /\bOriginal\s+claim\s+number\s*[:#]?\s*([A-Z0-9-]{5,30})/i.exec(block);
    const supersededByClaimId = adjustedMatch?.[1]?.trim();
    const originalClaimId = originalMatch?.[1]?.trim();

    const pharmacyName = extractRegenceSummaryField(blockLines, /\bPharmacy\s+name\b\s*:?/i);
    const prescriberName = extractRegenceSummaryField(blockLines, /\bPrescriber\s+name\b\s*:?/i);
    const medicationName = extractRegenceSummaryField(blockLines, /\bMedication\s+name\b\s*:?/i);
    const fillDateRaw = extractRegenceSummaryField(blockLines, /\bDate\s+of\s+fill\b\s*:?/i);
    const quantity = extractRegenceSummaryField(blockLines, /\bQuantity\b\s*:?/i);
    const daySupply = extractRegenceSummaryField(blockLines, /\bDay\s+supply\b\s*:?/i);

    const providerNameRaw = extractRegenceSummaryField(blockLines, /\bProvider\s+name\b\s*:?/i);
    const dosRaw = extractRegenceSummaryField(blockLines, /\bDate\s+of\s+service\b\s*:?/i);
    const patientRaw =
      extractRegenceSummaryField(blockLines, /\b(?:Patient|Member)\s+name\b\s*:?/i) ??
      docPatient ??
      '';

    const isRx = Boolean(pharmacyName || medicationName || fillDateRaw || rxNumMatch);
    const claimKind: 'medical' | 'rx' = isRx ? 'rx' : 'medical';

    const serviceDate =
      normalizeDateToIso(isRx ? (fillDateRaw ?? dosRaw) : (dosRaw ?? fillDateRaw)) ??
      new Date().toISOString().slice(0, 10);

    const providerRaw = isRx
      ? (pharmacyName ?? prescriberName ?? providerNameRaw ?? 'Pharmacy')
      : (providerNameRaw ?? 'Unknown provider');
    const provider = cleanProviderField(providerRaw);

    const lineHeaderRegex = /Your\s+provider\s+submitted\s*\(\s*Line\s+(\d+)\s+of\s+\d+\s*\)/gi;
    const lineMatches = Array.from(block.matchAll(lineHeaderRegex));
    const lineItems: ParsedLineItem[] = [];
    const cptSet = new Set<string>();
    const diagSet = new Set<string>();
    const descSet = new Set<string>();

    for (let li = 0; li < lineMatches.length; li++) {
      const lStart = lineMatches[li].index ?? 0;
      const lEnd =
        li + 1 < lineMatches.length
          ? (lineMatches[li + 1].index ?? block.length)
          : block.length;
      const lBlock = block.slice(lStart, lEnd);
      const lLines = lBlock
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const typeOfService = extractRegenceSummaryField(lLines, /\bType\s+of\s+service\b\s*:?/i);
      const procCode = extractRegenceSummaryField(lLines, /\bProcedure\s+code\b\s*:?/i);
      const procDesc = extractRegenceSummaryField(lLines, /\bProcedure\s+description\b\s*:?/i);
      const diagCode = extractRegenceSummaryField(lLines, /\bDiagnosis\s+code\b\s*:?/i);
      const diagDesc = extractRegenceSummaryField(lLines, /\bDiagnosis\s+description\b\s*:?/i);

      if (procCode) cptSet.add(procCode.split(/\s+/)[0]);
      if (diagCode) diagSet.add(diagCode.split(/\s+/)[0]);

      const humanDesc = procDesc || typeOfService || diagDesc;
      const itemDesc =
        [procCode, humanDesc].filter(Boolean).join(' - ') || `Line ${lineMatches[li][1]}`;
      if (humanDesc) descSet.add(humanDesc);

      const lBilled = extractInlineMoneyAfter(
        lLines,
        /\b(?:charge\s+by\s+provider|amount\s+billed|billed)\b/i,
      );
      const lNotCovered = extractInlineMoneyAfter(lLines, /\bnot\s+covered\b/i);
      const lAllowed = extractInlineMoneyAfter(
        lLines,
        /\b(?:insurance\s+allowed|allowed\s+amount|your\s+discounted\s+rate)\b/i,
      );
      const lPlanPaid = extractInlineMoneyAfter(
        lLines,
        /\b(?:insurance\s+paid|amount\s+we\s+paid|plan\s+paid)\b/i,
      );
      const lDed = extractInlineMoneyAfter(lLines, /\bdeductible\b/i);
      const lCopay = extractInlineMoneyAfter(lLines, /\bcopay\b/i);
      const lCoins = extractInlineMoneyAfter(lLines, /\bcoinsurance\b/i);

      lineItems.push({
        serviceDate,
        description: itemDesc,
        billed: lBilled,
        discount:
          lBilled !== null && lAllowed !== null ? Math.max(0, roundCents(lBilled - lAllowed)) : null,
        allowed: lAllowed,
        notCovered: lNotCovered,
        deductible: lDed,
        coinsurance: lCoins,
        copay: lCopay,
        planPayment: lPlanPaid,
      });
    }

    const sumField = (fn: (item: ParsedLineItem) => number | null): number | null => {
      const vals = lineItems.map(fn).filter((v): v is number => v !== null);
      if (vals.length === 0) return null;
      return roundCents(vals.reduce((a, b) => a + b, 0));
    };

    const topLines =
      lineMatches.length > 0
        ? block
            .slice(0, lineMatches[0].index ?? block.length)
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
        : blockLines;
    const totalsIdx = block.search(/\bClaim\s+totals?\b/i);
    const totalLines =
      totalsIdx >= 0
        ? block
            .slice(totalsIdx)
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
    const summaryLinesToSearch = [...totalLines, ...topLines];

    let billed =
      extractInlineMoneyAfter(
        summaryLinesToSearch,
        /\b(?:charge\s+by\s+provider|amount\s+billed|total\s+billed|retail\s+price)\b/i,
      ) ?? sumField((x) => x.billed);
    let allowed =
      extractInlineMoneyAfter(
        summaryLinesToSearch,
        /\b(?:insurance\s+allowed|allowed\s+amount|your\s+discounted\s+rate|discounted\s+rate)\b/i,
      ) ?? sumField((x) => x.allowed);
    const insurancePaid =
      extractInlineMoneyAfter(
        summaryLinesToSearch,
        /\b(?:insurance\s+paid|amount\s+we\s+paid|plan\s+paid)\b/i,
      ) ?? sumField((x) => x.planPayment);
    const rawDeductible =
      extractInlineMoneyAfter(
        summaryLinesToSearch,
        /\b(?:applies?\s+to\s+(?:my|your)\s+deductible|deductible)\b/i,
      ) ?? sumField((x) => x.deductible);
    const rawCopay =
      extractInlineMoneyAfter(summaryLinesToSearch, /\bcopay\b/i) ?? sumField((x) => x.copay);
    const rawCoinsurance =
      extractInlineMoneyAfter(summaryLinesToSearch, /\bcoinsurance\b/i) ??
      sumField((x) => x.coinsurance);
    let patientResp = extractInlineMoneyAfter(
      summaryLinesToSearch,
      /\b(?:amount\s+you\s+may\s+owe|what\s+you\s+may\s+owe|your\s+total\s+responsibility|your\s+share|amount\s+you\s+owe)\b/i,
    );

    if (patientResp === null) {
      const partSum = (rawDeductible ?? 0) + (rawCopay ?? 0) + (rawCoinsurance ?? 0);
      if (rawDeductible !== null || rawCopay !== null || rawCoinsurance !== null) {
        patientResp = roundCents(partSum);
      } else if (allowed !== null && insurancePaid !== null) {
        patientResp = Math.max(0, roundCents(allowed - insurancePaid));
      } else {
        patientResp = 0;
      }
    }

    // Bug E4 fix: Regence Annual Summary Rx claims print "Your discounted rate: $0.00" while "Amount we paid: $8.06",
    // and pharmacy vaccine claims report NDC ingredient cost under "Amount billed" while "Amount we paid" includes the vaccine administration fee
    if (
      (isRx || allowed === 0 || allowed === null) &&
      (allowed ?? 0) === 0 &&
      insurancePaid !== null &&
      roundCents(insurancePaid + patientResp) > 0
    ) {
      allowed = roundCents(Math.max(allowed ?? 0, insurancePaid + patientResp));
    }
    if (isRx && allowed !== null && (billed === null || billed < allowed)) {
      billed = allowed;
    }

    const cleanSub = sanitizeOptionalBreakdown(
      patientResp,
      rawDeductible,
      rawCoinsurance,
      rawCopay,
    );

    const rxParts = [
      medicationName,
      quantity ? `Qty ${quantity}` : null,
      daySupply ? `${daySupply}d supply` : null,
    ].filter(Boolean);

    const serviceDescription = isRx
      ? rxParts.join(' · ') || 'Prescription fill'
      : Array.from(descSet).join(', ') || 'Medical claim';

    const extraParts: string[] = [];
    if (isRx && prescriberName) extraParts.push(`Prescriber: ${toCleanTitleCase(prescriberName)}`);
    if (isRx && rxNumMatch?.[1]) extraParts.push(`Rx #: ${rxNumMatch[1]}`);
    if (supersededByClaimId) extraParts.push(`Superseded by adjusted claim ${supersededByClaimId}`);
    if (originalClaimId) extraParts.push(`Adjustment of original claim ${originalClaimId}`);

    const visitSummary = formatLineItemsSummary(
      lineItems,
      [],
      extraParts.length > 0 ? extraParts.join(' | ') : undefined,
    );

    const category: EncounterCategory = isRx
      ? 'rx'
      : (inferCategoryFromText(`${provider} ${serviceDescription}`) ?? 'other');

    const cptsJoined = Array.from(cptSet).join(', ');
    const diagsJoined = Array.from(diagSet).join(', ');
    const isPreventive =
      /\bpreventive\b|\bgeneral\s+adult\s+medical\s+exam/i.test(serviceDescription) ||
      /\b993[89]\d\b/.test(cptsJoined) ||
      /\bZ00\.?0[01]\b/i.test(diagsJoined);

    const draft: ExtractedEncounterDraft = {
      service_date: serviceDate,
      patient_name: toCleanTitleCase(patientRaw),
      provider,
      category,
      is_preventive: isPreventive,
      service_description: serviceDescription,
      visit_summary: visitSummary,
      cpt_codes: cptsJoined,
      diagnosis_codes: diagsJoined,
      claim_id: claimId,
      billed_amount: billed,
      allowed_amount: allowed,
      insurance_paid: insurancePaid,
      deductible_applied: cleanSub.deductible,
      coinsurance_applied: cleanSub.coinsurance,
      copay_applied: cleanSub.copay,
      patient_responsibility: patientResp,
      doc_type: 'eob',
    };

    rawEntries.push({
      index: Number(matches[idx][1]),
      claimId,
      claimKind,
      isSuperseded: Boolean(supersededByClaimId),
      supersededByClaimId,
      originalClaimId,
      draft,
      lineItems,
    });
  }

  const claims = applyClaimLineageSuperseding(rawEntries);
  const activeResponsibilitySum = roundCents(
    claims
      .filter((c) => !c.isSuperseded)
      .reduce((s, c) => s + c.draft.patient_responsibility, 0),
  );

  let controlTotals: MultiClaimControlTotals | undefined;
  if (rawControl) {
    const reconciles =
      rawControl.patientResponsibility !== null
        ? Math.abs(rawControl.patientResponsibility - activeResponsibilitySum) <= 0.02
        : true;
    controlTotals = {
      ...rawControl,
      activeResponsibilitySum,
      reconcilesWithActiveClaims: reconciles,
    };
  }

  return { claims, controlTotals };
}

function parseRegenceMultiClaimEob(normalizedText: string): ParsedClaimEntry[] {
  const careMatch = /\bCare\s+details\b/i.exec(normalizedText);
  const searchRegion = careMatch ? normalizedText.slice(careMatch.index) : normalizedText;
  const claimHeaderRegex = /\b(Original\s+|Reprocessed\s+)?Claim\s+ID\s*:\s*([A-Z0-9-]{5,30})/gi;
  const matches = Array.from(searchRegion.matchAll(claimHeaderRegex));
  if (matches.length < 2) return [];

  // Group blocks by claimId so multi-page claim continuations (which repeat "Reprocessed Claim ID: E...01" at top of Page 2) merge cleanly!
  interface GroupedClaimSection {
    claimId: string;
    isOriginalHeader: boolean;
    isReprocessedHeader: boolean;
    providerContext: string;
    blocks: string[];
  }

  const groupedOrder: string[] = [];
  const groupedMap = new Map<string, GroupedClaimSection>();

  for (let idx = 0; idx < matches.length; idx++) {
    const prefixKind = (matches[idx][1] ?? '').trim().toLowerCase();
    const claimId = matches[idx][2].trim();
    const matchPos = matches[idx].index ?? 0;
    const prevEnd = idx > 0 ? (matches[idx - 1].index ?? 0) + matches[idx - 1][0].length : 0;
    const contextStart = Math.max(prevEnd, matchPos - 220);

    let blockEnd = searchRegion.length;
    if (idx + 1 < matches.length) {
      const nextClaimIdx = matches[idx + 1].index ?? searchRegion.length;
      // If "Member:" / "Provider:" header lines sit immediately above the next Claim ID, stop right before them without clipping the current claim's Subtotal
      const lookaheadBeforeNext = searchRegion.slice(Math.max(matchPos + 40, nextClaimIdx - 190), nextClaimIdx);
      const nextHeaderRel = lookaheadBeforeNext.search(/(?:^|\n)\s*(?:Member|Provider)\s*:/i);
      blockEnd =
        nextHeaderRel >= 0
          ? Math.max(matchPos + 40, nextClaimIdx - 190) + nextHeaderRel
          : nextClaimIdx;
    }

    const preContext = searchRegion.slice(contextStart, matchPos);
    const bodyBlock = searchRegion.slice(matchPos, blockEnd);

    let group = groupedMap.get(claimId);
    if (!group) {
      group = {
        claimId,
        isOriginalHeader: prefixKind.startsWith('original'),
        isReprocessedHeader: prefixKind.startsWith('reprocessed'),
        providerContext: `${preContext}\n${bodyBlock.slice(0, 200)}`,
        blocks: [],
      };
      groupedMap.set(claimId, group);
      groupedOrder.push(claimId);
    } else {
      if (prefixKind.startsWith('original')) group.isOriginalHeader = true;
      if (prefixKind.startsWith('reprocessed')) group.isReprocessedHeader = true;
    }
    group.blocks.push(bodyBlock);
  }

  if (groupedOrder.length < 2) return [];

  const docPatient = extractDocumentPatientName(normalizedText) ?? '';
  const moneyRegex = /\$\s*([\d,]+\.\d{2})/g;
  const dateRowRegex = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\b\s*(.*)$/;
  const rawEntries: ParsedClaimEntry[] = [];

  for (let idx = 0; idx < groupedOrder.length; idx++) {
    const claimId = groupedOrder[idx];
    const group = groupedMap.get(claimId)!;
    const combinedBlock = group.blocks.join('\n');
    const blockLines = combinedBlock
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const providerMatch =
      /\bProvider\s*:\s*([^\n]+)/i.exec(group.providerContext) ??
      /\bProvider\s+([A-Z][^\n]+)/i.exec(combinedBlock);
    const provider = providerMatch?.[1]
      ? cleanProviderField(providerMatch[1])
      : 'Unknown provider';

    const lineItems: ParsedLineItem[] = [];
    const remarks: string[] = [];
    let subtotalAmounts: number[] | null = null;
    const explicitlyOriginallyProcessed =
      group.isOriginalHeader ||
      /\bThis\s+is\s+how\s+the\s+claim\s+was\s+originally\s+processed\b/i.test(combinedBlock);

    for (let li = 0; li < blockLines.length; li++) {
      const line = blockLines[li];
      if (/^total\s+for\s+all\s+claims\b/i.test(line)) {
        break;
      }
      if (/^sub\s*total\b/i.test(line)) {
        const amts = Array.from(line.matchAll(moneyRegex))
          .map((m) => parseMoneyStr(m[1]))
          .filter((v): v is number => v !== null);
        if (amts.length >= 6) subtotalAmounts = amts;
        continue;
      }
      if (/^[A-Z][A-Z0-9]{1,4}\s*:\s+[A-Z]/.test(line) && !/^(?:Date|Care|Note|Claim)\b/i.test(line)) {
        if (!remarks.includes(line)) remarks.push(line);
        continue;
      }

      const dm = dateRowRegex.exec(line);
      if (!dm) continue;
      let row = dm[2];
      let j = li + 1;
      while (!/\$\s*[\d,]+\.\d{2}/.test(row) && j < blockLines.length && j <= li + 3) {
        const nextLine = blockLines[j];
        if (!nextLine || dateRowRegex.test(nextLine) || /^sub\s*total\b/i.test(nextLine)) break;
        row = `${row} ${nextLine}`.trim();
        j++;
      }

      const dollarIdx = row.indexOf('$');
      if (dollarIdx < 0) continue;
      const desc = row.slice(0, dollarIdx).replace(/\s+/g, ' ').trim();
      const amts = Array.from(row.slice(dollarIdx).matchAll(moneyRegex))
        .map((m) => parseMoneyStr(m[1]))
        .filter((v): v is number => v !== null);

      if (amts.length >= 6) {
        const isoDate = normalizeDateToIso(dm[1]) ?? dm[1];
        const rowAllowed = amts[2] ?? null;
        const rowDed = amts[4] ?? null;
        const split = classifyRegenceCombinedCostShare(amts[5] ?? null, rowDed, rowAllowed);
        lineItems.push({
          serviceDate: isoDate,
          description: desc || 'Service',
          billed: amts[0] ?? null,
          notCovered: amts[1] ?? null,
          discount: amts[1] ?? null,
          allowed: rowAllowed,
          planPayment: amts[3] ?? null,
          deductible: rowDed,
          coinsurance: split.coinsurance,
          copay: split.copay,
          patientResponsibility: amts.length >= 7 ? amts[6] : null,
        });
      }
    }

    const billed = roundCents(
      subtotalAmounts?.[0] ?? lineItems.reduce((s, r) => s + (r.billed ?? 0), 0),
    );
    const allowed = roundCents(
      subtotalAmounts?.[2] ?? lineItems.reduce((s, r) => s + (r.allowed ?? 0), 0),
    );
    const insurancePaid = roundCents(
      subtotalAmounts?.[3] ?? lineItems.reduce((s, r) => s + (r.planPayment ?? 0), 0),
    );
    const rawDed = roundCents(
      subtotalAmounts?.[4] ?? lineItems.reduce((s, r) => s + (r.deductible ?? 0), 0),
    );
    const rawCombined =
      subtotalAmounts?.[5] ??
      roundCents(
        lineItems.reduce((s, r) => s + (r.coinsurance ?? 0) + (r.copay ?? 0), 0),
      );
    const splitTotal = classifyRegenceCombinedCostShare(rawCombined, rawDed, allowed);
    const patientResp = roundCents(
      subtotalAmounts && subtotalAmounts.length >= 7
        ? subtotalAmounts[6]
        : rawDed + rawCombined,
    );

    const cleanSub = sanitizeOptionalBreakdown(
      patientResp,
      rawDed,
      splitTotal.coinsurance,
      splitTotal.copay,
      remarks,
    );

    const serviceDate = lineItems[0]?.serviceDate ?? new Date().toISOString().slice(0, 10);
    const uniqueDescs = Array.from(new Set(lineItems.map((x) => x.description).filter(Boolean)));
    const serviceDescription = uniqueDescs.join(', ') || `Claim ${claimId}`;
    const category = inferCategoryFromText(`${provider} ${serviceDescription}`) ?? 'other';

    rawEntries.push({
      index: idx + 1,
      claimId,
      claimKind: category === 'rx' ? 'rx' : 'medical',
      isSuperseded: explicitlyOriginallyProcessed,
      draft: {
        service_date: serviceDate,
        patient_name: docPatient,
        provider,
        category,
        is_preventive: /\bpreventive\b/i.test(serviceDescription),
        service_description: serviceDescription,
        visit_summary: formatLineItemsSummary(lineItems, remarks),
        cpt_codes: '',
        diagnosis_codes: '',
        claim_id: claimId,
        billed_amount: billed,
        allowed_amount: allowed,
        insurance_paid: insurancePaid,
        deductible_applied: cleanSub.deductible,
        coinsurance_applied: cleanSub.coinsurance,
        copay_applied: cleanSub.copay,
        patient_responsibility: patientResp,
        doc_type: 'eob',
      },
      lineItems,
    });
  }

  return applyClaimLineageSuperseding(rawEntries);
}

export function parseMultiClaimDocument(rawText: string): MultiClaimParseResult {
  const normalizedText = rawText.replace(/\r/g, '');
  const patientName = extractDocumentPatientName(normalizedText);

  const annual = parseRegenceAnnualSummaryClaims(normalizedText);
  if (annual.claims.length >= 2) {
    return {
      isMultiClaim: true,
      format: 'regence_annual_summary',
      patientName,
      controlTotals: annual.controlTotals,
      claims: annual.claims,
    };
  }

  const eobClaims = parseRegenceMultiClaimEob(normalizedText);
  if (eobClaims.length >= 2) {
    return {
      isMultiClaim: true,
      format: 'regence_multi_eob',
      patientName,
      claims: eobClaims,
    };
  }

  return {
    isMultiClaim: false,
    patientName,
    claims: [],
  };
}

// ============================================================
// Stage 3 — Multi-Template Payment Receipt Parser (8 Templates)
// ============================================================

export function parsePaymentReceiptText(
  rawText: string,
  fileName = '',
): ParsedPaymentReceipt {
  const normalized = rawText.replace(/\r/g, '');
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^---\s*PAGE\s+\d+\s*---$/i.test(l));

  const notReceipt: ParsedPaymentReceipt = {
    isPaymentReceipt: false,
    totalAmount: null,
    allocations: [],
    notesSummary: '',
  };

  // Never misclassify EOBs, plan documents, carrier premium receipts, or unpaid billing statements
  if (
    /\b(?:explanation\s+of\s+benefits|this\s+is\s+not\s+a\s+bill|claim\s+summary\s+for|statement\s+of\s+hospital\s+services|minimum\s+amount\s+due|account\s+aging)\b/i.test(
      normalized,
    )
  ) {
    return notReceipt;
  }
  if (
    /\b(?:you\s+sent\s+a\s+payment\s+of\s+\$[\d,.]+\s+to|premera\s+blue\s+cross\s+payment\s+receipt|regence\s+blueshield\s+payment\s+receipt)\b/i.test(
      normalized,
    ) &&
    /\b(?:premera\s+blue\s+cross|regence\s+blueshield|kaiser\s+permanente)\b/i.test(normalized)
  ) {
    return notReceipt;
  }

  const isPaymentSummary =
    /\bpayment\s+summary\b/i.test(normalized) ||
    (/\bpayment\s+made\s+to\b/i.test(normalized) && /\bpayment\s+date\b/i.test(normalized));
  const isPaymentComplete = /\bpayment\s+complete\b/i.test(normalized);
  const isEnterpriseReceipt = /\benterprise\s+payment\s+receipt\b/i.test(normalized);
  const isThankYouPayment = /\bthank\s+you\s+for\s+your\s+payment\s+of\s+\$/i.test(normalized);
  const isClinicCopayPos =
    /\b(?:paytype\s*:\s*credit\s+card|amt\s*to\s+visit)\b/i.test(normalized) ||
    (/\breceipt\s*#\s*:/i.test(normalized) && /\btotal\s+payment\s*:/i.test(normalized));
  const isTransactionApproved = /\btransaction\s+approved(?:\s+on)?\b/i.test(normalized);
  const isReceivedPayment = /\bhas\s+received\s+your\s+payment\b/i.test(normalized);
  const isThankYouOrder =
    /\bthank\s+you\s+for\s+your\s+order\b/i.test(normalized) &&
    /\bmerchant\s*:/i.test(normalized);
  const isPosOrCardPointeReceipt =
    /\breceipt\b/i.test(normalized.slice(0, 600)) &&
    (/\bpatient\s+copy\b/i.test(normalized) ||
      /\btransaction\s+amount\b/i.test(normalized) ||
      /\bcardpointe\b/i.test(normalized) ||
      (/\btotal\s*:\s*\$[\d,.]+\s*usd\b/i.test(normalized) && /\bref\s*#\s*:/i.test(normalized)));

  if (
    !isPaymentSummary &&
    !isPaymentComplete &&
    !isEnterpriseReceipt &&
    !isThankYouPayment &&
    !isClinicCopayPos &&
    !isTransactionApproved &&
    !isReceivedPayment &&
    !isThankYouOrder &&
    !isPosOrCardPointeReceipt
  ) {
    return notReceipt;
  }

  let paymentDate: string | undefined;
  let payee: string | undefined;
  let payerName: string | undefined;
  let totalAmount: number | null = null;
  let traceNumber: string | undefined;
  let recordNumber: string | undefined;
  let transactionNumber: string | undefined;
  let isCheckInCopay = false;
  const allocations: PaymentReceiptAllocation[] = [];

  // Card brand & last-4 extraction across all receipt styles
  const cardLast4 =
    /\bending\s+in\s+(\d{4})\b/i.exec(normalized)?.[1] ??
    /(?:\*{4,}|X{4,}|[\s-]+)\s*(\d{4})\b/i.exec(normalized)?.[1] ??
    /\b(?:VISA|MASTERCARD|AMEX|DISCOVER)\s+x?(\d{4})\b/i.exec(normalized)?.[1];
  const cardBrand = /\b(VISA|MASTERCARD|AMEX|DISCOVER|HSA|FSA)\b/i
    .exec(normalized)?.[1]
    ?.toUpperCase();

  // --- Template A: Regence / InstaMed "Payment Summary" ---
  if (isPaymentSummary) {
    const inlinePayDate = extractRegenceSummaryField(lines, /\bPayment\s+Date\b\s*:?/i);
    paymentDate = normalizeDateToIso(inlinePayDate);
    if (!paymentDate) {
      // Multi-column header "Payment for   Payment Date   Payment Method" followed by "Nov 20, 2026 at 4:24 PM ..."
      const headerIdx = lines.findIndex((l) => /\bPayment\s+Date\b/i.test(l));
      if (headerIdx >= 0) {
        for (let k = headerIdx; k <= Math.min(lines.length - 1, headerIdx + 3); k++) {
          const m =
            /\b([A-Za-z]{3,9}\.?\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(
              lines[k],
            );
          if (m) {
            paymentDate = normalizeDateToIso(m[1]);
            if (paymentDate) break;
          }
        }
      }
    }

    // Payee: prefer explicit "appeared on your credit card statement as <Payee>." so "Trace number:" never bleeds in
    const statementAsMatch =
      /appeared\s+on\s+your\s+credit\s+card\s+statement\s+as\s+([^\n.]+?)\.(?:\s|$)/i.exec(
        normalized,
      );
    if (statementAsMatch?.[1]) {
      payee = statementAsMatch[1].trim();
    } else {
      const madeToIdx = lines.findIndex((l) => /\bPayment\s+made\s+to\b/i.test(l));
      if (madeToIdx >= 0) {
        const inline = lines[madeToIdx]
          .replace(/.*?\bPayment\s+made\s+to\b\s*:?/i, '')
          .trim();
        if (inline && !/^trace\s+number/i.test(inline)) {
          payee = inline;
        } else {
          for (let k = madeToIdx + 1; k <= Math.min(lines.length - 1, madeToIdx + 4); k++) {
            const cand = lines[k];
            if (
              /^(?:trace\s+number|transaction\s+(?:details|number|identifier)|confirmation\s+details|record\s+number|\d+\s+[A-Z])/i.test(
                cand,
              )
            ) {
              continue;
            }
            payee = cand;
            break;
          }
        }
      }
    }

    traceNumber = /\bTrace\s+number\s*[:#]?\s*([A-Z0-9-]{3,30})/i.exec(normalized)?.[1];
    recordNumber = /\bRecord\s+Number\s*[:#]?\s*([A-Z0-9-]{3,30})/i.exec(normalized)?.[1];
    transactionNumber = /\bTransaction\s+number\s*[:#]?\s*([A-Z0-9-]{3,30})/i.exec(
      normalized,
    )?.[1];

    // Multi-line visit allocations: "visit with <Provider> on <Date> ... Amount paid: $X"
    const cleanedForVisits = normalized
      .replace(/\b(?:PST|PDT|EST|CST|MST)\b/g, ' ')
      .replace(/\bending\s+in\s+\d{4}\b/gi, ' ');
    const multiVisitRe =
      /\bvisit\s+with\s+([\s\S]{2,80}?)\s+on\s+([A-Za-z]{3,9}\.?\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})[\s\S]{0,60}?\bAmount\s+paid\s*[:\-]?\s*\$\s*([\d,]+\.\d{2})/gi;
    for (const vm of cleanedForVisits.matchAll(multiVisitRe)) {
      const prov = vm[1]
        .replace(/[A-Z][a-z]+\s+[A-Z][a-z]+'s\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const visitDate = normalizeDateToIso(vm[2]);
      const amt = parseMoneyStr(vm[3]);
      if (amt !== null) {
        allocations.push({
          serviceDate: visitDate,
          provider: prov,
          description: `Visit with ${prov} on ${visitDate ?? vm[2]}`,
          amount: amt,
        });
      }
    }
  }

  // --- Template B: "Payment Complete" (WA Foot & Ankle / InstaMed) ---
  if (isPaymentComplete) {
    const org =
      extractRegenceSummaryField(lines, /\bOrganization\b\s*:?/i) ??
      /\bpaying\s+your\s+bill\s+at\s+([^.\n]+?)\./i.exec(normalized)?.[1];
    if (org) payee = org.trim();
    const pdRaw = extractRegenceSummaryField(lines, /\bPayment\s+Date\b\s*:?/i);
    paymentDate = normalizeDateToIso(pdRaw) ?? paymentDate;
    totalAmount =
      extractInlineMoneyAfter(lines, /\bPayment\s+Amount\b\s*:?/i) ?? totalAmount;
    payerName =
      extractRegenceSummaryField(lines, /\b(?:Payer|Cardholder)\s+Name\b\s*:?/i) ?? payerName;
    transactionNumber =
      /\bTransaction\s+Number\s*[:#]?\s*([A-Z0-9-]{3,30})/i.exec(normalized)?.[1] ??
      transactionNumber;
  }

  // --- Template C: CommonSpirit "Enterprise Payment Receipt" ---
  if (isEnterpriseReceipt) {
    const hdrDate = /\bDate\s*:\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i.exec(normalized)?.[1];
    paymentDate = normalizeDateToIso(hdrDate) ?? paymentDate;
    transactionNumber =
      /\bSerial\s*#\s*:\s*([A-Z0-9-]{3,30})/i.exec(normalized)?.[1] ?? transactionNumber;

    const isVm =
      /\bwavmmcs\b|\bvirginia?\s*mason\b/i.test(`${fileName} ${normalized}`);
    payee = isVm ? 'Virginia Mason Medical Center' : 'CommonSpirit Health';

    // Total Paid followed by $X on same or next line
    const totalPaidIdx = lines.findIndex((l) => /^Total\s+Paid\b/i.test(l));
    if (totalPaidIdx >= 0) {
      totalAmount =
        extractInlineMoneyAfter([lines[totalPaidIdx]], /^Total\s+Paid\b/i) ??
        parseMoneyStr(/^\$\s*([\d,]+\.\d{2})$/.exec(lines[totalPaidIdx + 1] ?? '')?.[1]);
    }

    // Parse Acct # lines (note: $amount can appear on line 1 while "Visit on MM/DD/YY" wraps to line 2)
    for (let i = 0; i < lines.length; i++) {
      if (!/^Acct\s*#/i.test(lines[i])) continue;
      let combined = lines[i];
      if (
        i + 1 < lines.length &&
        !/^(?:Acct\s*#|Total\s+Paid|Past\s+|Payment\s+Methods)/i.test(lines[i + 1])
      ) {
        combined = `${combined} ${lines[i + 1]}`;
      }
      const amtMatch = /\$\s*([\d,]+\.\d{2})/.exec(combined);
      const dateMatch = /\bon\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i.exec(combined);
      const descClean = combined
        .replace(/^Acct\s*#\S+\s*-\s*/i, '')
        .replace(/\$\s*[\d,]+\.\d{2}/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const amt = parseMoneyStr(amtMatch?.[1]);
      if (amt !== null) {
        allocations.push({
          serviceDate: normalizeDateToIso(dateMatch?.[1]),
          provider: payee,
          description: descClean || 'Hospital / Clinic Account',
          amount: amt,
        });
      }
    }
  }

  // --- Template D: PatientPay "Thank you for your payment of $X to <Payee>" ---
  if (isThankYouPayment) {
    const tyMatch =
      /Thank\s+you\s+for\s+your\s+payment\s+of\s+\$\s*([\d,]+\.\d{2})\s+to\s+([\s\S]{2,90}?)\s+for\s+healthcare/i.exec(
        normalized,
      );
    if (tyMatch) {
      totalAmount = parseMoneyStr(tyMatch[1]) ?? totalAmount;
      payee = tyMatch[2].replace(/\s+/g, ' ').trim();
    }

    // "Date Paid   Card Ending   Confirmation   Amount Paid" followed by "08/21/2026   Visa 9603   233984275265   $206.59"
    const dpIdx = lines.findIndex((l) => /^Date\s+Paid\b/i.test(l));
    if (dpIdx >= 0 && dpIdx + 1 < lines.length) {
      const row = lines[dpIdx + 1];
      const dm = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(row);
      if (dm) paymentDate = normalizeDateToIso(dm[1]) ?? paymentDate;
      const confMatch = /\b(\d{8,20})\b/.exec(row.slice(10));
      if (confMatch) transactionNumber = confMatch[1];
    }

    // Service rows under "Date of Service"
    const dosHeaderIdx = lines.findIndex((l) => /^Date\s+of(?:\s+Service)?\b/i.test(l));
    if (dosHeaderIdx >= 0) {
      for (let k = dosHeaderIdx + 1; k <= Math.min(lines.length - 1, dosHeaderIdx + 5); k++) {
        if (/^Date\s+Paid\b/i.test(lines[k])) break;
        const sm = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(lines[k]);
        if (!sm) continue;
        const rowDollars = Array.from(lines[k].matchAll(/\$\s*([\d,]+\.\d{2})/g))
          .map((m) => parseMoneyStr(m[1]))
          .filter((v): v is number => v !== null);
        const paidShare = rowDollars[rowDollars.length - 1] ?? totalAmount;
        if (paidShare !== null && paidShare > 0) {
          allocations.push({
            serviceDate: normalizeDateToIso(sm[1]),
            provider: payee,
            description: `Service on ${normalizeDateToIso(sm[1]) ?? sm[1]}`,
            amount: paidShare,
          });
        }
      }
    }
  }

  // --- Template E: Clinic POS Copay Slip ("Amt to Visit", "Paytype: CREDIT CARD - COPAY") ---
  if (isClinicCopayPos) {
    isCheckInCopay = /\bcopay\b/i.test(normalized);
    if (/\bvi\s*rgin[ij]a\b|\bmason\b/i.test(normalized.slice(0, 200))) {
      payee = 'Virginia Mason Medical Center';
    } else {
      payee = toCleanTitleCase(lines[0] ?? 'Medical Clinic');
    }

    // Find date near Receipt#: / Date:
    for (const l of lines.slice(0, 14)) {
      const dm = /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(l);
      if (dm) {
        paymentDate = normalizeDateToIso(dm[1]);
        if (paymentDate) break;
      }
    }

    totalAmount =
      extractInlineMoneyAfter(lines, /\bTotal\s+Payment\s*:/i, true) ??
      extractInlineMoneyAfter(lines, /\bAmt\s*to\s+Visit\s*:/i, true) ??
      totalAmount;

    transactionNumber =
      /\bTransaction\s*#\s*:\s*([A-Z0-9-]{4,30})/i.exec(normalized)?.[1] ??
      /\bReceipt\s*#\s*:\s*(?:Date\s*:\s*)?(\d{5,20})/i.exec(normalized)?.[1] ??
      transactionNumber;

    if (paymentDate && totalAmount !== null && allocations.length === 0) {
      allocations.push({
        serviceDate: paymentDate,
        provider: payee,
        description: isCheckInCopay ? 'Clinic check-in copay' : `Clinic visit payment`,
        amount: totalAmount,
      });
    }
  }

  // --- Template F: "Transaction Approved on" (Proliance Eastside Surgery Center) ---
  if (isTransactionApproved) {
    const appIdx = lines.findIndex((l) => /\bTransaction\s+Approved(?:\s+on)?\b/i.test(l));
    if (appIdx >= 0) {
      for (let k = appIdx; k <= Math.min(lines.length - 1, appIdx + 2); k++) {
        const dm = /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(lines[k]);
        if (dm) {
          paymentDate = normalizeDateToIso(dm[1]);
          if (paymentDate) break;
        }
      }
    }

    const billedToIdx = lines.findIndex((l) => /^Billed\s+To$/i.test(l));
    if (billedToIdx >= 0) {
      const orgParts: string[] = [];
      for (let k = billedToIdx + 1; k <= Math.min(lines.length - 1, billedToIdx + 3); k++) {
        if (/^\d+\s+|^Suite\b|^P:\s*\(/i.test(lines[k])) break;
        orgParts.push(lines[k]);
      }
      if (orgParts.length > 0) {
        payee = orgParts.join(' ').replace(/\s+/g, ' ').trim();
      }
    }

    const amtIdx = lines.findIndex((l) => /\bPayment\s+Amount\b/i.test(l));
    if (amtIdx >= 0) {
      for (let k = amtIdx; k <= Math.min(lines.length - 1, amtIdx + 3); k++) {
        const dm = /\$\s*([\d,]+\.\d{2})/.exec(lines[k]);
        if (dm) {
          totalAmount = parseMoneyStr(dm[1]);
          break;
        }
      }
    }

    transactionNumber =
      /\bStatement\s+Id\s*\n[^\n]*?\b(\d{6,20})\b/i.exec(normalized)?.[1] ??
      /\bAuth\s+Code\s*\n\s*([A-Z0-9]{4,12})\b/i.exec(normalized)?.[1] ??
      transactionNumber;
  }

  // --- Template G: DocuGateway "<Payee> has received your payment." ---
  if (isReceivedPayment) {
    const recvMatch = /^([A-Za-z0-9 .,'&-]{2,60}?)\s+has\s+received\s+your\s+payment\b/im.exec(
      normalized,
    );
    if (recvMatch?.[1]) {
      payee = recvMatch[1].trim();
    }
    const dtRaw = extractRegenceSummaryField(lines, /\bDate\s*\/\s*Time\b\s*:?/i);
    const dm = /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(dtRaw ?? '');
    if (dm) paymentDate = normalizeDateToIso(dm[1]) ?? paymentDate;
    totalAmount =
      extractInlineMoneyAfter(lines, /\bPayment\s+Total\b/i) ?? totalAmount;
    transactionNumber =
      /\bReference\s*#\s*[:#]?\s*([A-Z0-9-]{4,30})/i.exec(normalized)?.[1] ?? transactionNumber;
  }

  // --- Template H: Authorize.Net "Thank you for your order!" ("Merchant: ...") ---
  if (isThankYouOrder) {
    const merch = extractRegenceSummaryField(lines, /\bMerchant\b\s*:/i);
    if (merch) payee = toCleanTitleCase(merch);
    const dtRaw = extractRegenceSummaryField(lines, /\bDate\s*\/\s*Time\b\s*:/i);
    paymentDate = normalizeDateToIso(dtRaw) ?? paymentDate;
    totalAmount = extractInlineMoneyAfter(lines, /\bTotal\s*:/i) ?? totalAmount;
    transactionNumber =
      /\bTransaction\s+ID\s*:\s*([A-Z0-9-]{4,30})/i.exec(normalized)?.[1] ?? transactionNumber;
  }

  // --- Template I: POS "Receipt / Patient Copy" & CardPointe "Receipt" ---
  if (isPosOrCardPointeReceipt && (!payee || !paymentDate || totalAmount === null)) {
    if (!payee) {
      const fromMatch = /\bFrom\s+([^<\n]{3,60}?)\s*<[^>]+>/i.exec(normalized);
      if (fromMatch?.[1]) {
        payee = fromMatch[1].trim();
      } else {
        const receiptLineIdx = lines.findIndex((l) => /^Receipt$/i.test(l));
        if (receiptLineIdx > 0) {
          payee = lines[receiptLineIdx - 1];
        } else if (receiptLineIdx === 0) {
          // CardPointe: look for organization title lines before street address
          const addrIdx = lines.findIndex((l) => /^\d{3,5}\s+[A-Za-z]/.test(l));
          if (addrIdx > 0) {
            const titleLines = lines
              .slice(Math.max(0, addrIdx - 2), addrIdx)
              .filter((l) => !/^(?:From|Date|To|Outlook|Receipt)\b/i.test(l));
            if (titleLines.length > 0) payee = titleLines.join(' ').trim();
          }
        }
      }
    }

    if (!paymentDate) {
      for (const l of lines) {
        if (/^(?:From|To)\b/i.test(l)) continue;
        const dm =
          /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\s+\d{1,2}:\d{2}\s*(?:AM|PM)?\b/i.exec(l) ??
          /\bBILLED\s+TO\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i.exec(l);
        if (dm) {
          paymentDate = normalizeDateToIso(dm[1]);
          if (paymentDate) break;
        }
      }
    }

    if (totalAmount === null) {
      totalAmount =
        extractInlineMoneyAfter(
          lines,
          /\b(?:Transaction\s+Amount|Total)\b\s*:?/i,
        ) ?? null;
    }

    transactionNumber =
      transactionNumber ??
      /\bRef(?:erence)?\s*#\s*:?\s*([A-Z0-9-]{4,30})/i.exec(normalized)?.[1];
  }

  // Generic fallbacks for Total Amount and Printed Date (printed date ALWAYS beats filename date!)
  if (totalAmount === null) {
    totalAmount = extractInlineMoneyAfter(
      lines,
      /\b(?:total\s+(?:amount\s+)?paid|payment\s+total|total\s+payment|transaction\s+amount|payment\s+amount|total)\b/i,
    );
  }
  if (totalAmount === null) {
    for (const line of lines.slice(0, 20)) {
      const m = /^\$\s*([\d,]+\.\d{2})$/.exec(line);
      if (m) {
        totalAmount = parseMoneyStr(m[1]);
        break;
      }
    }
  }
  if (totalAmount === null && allocations.length > 0) {
    totalAmount = roundCents(allocations.reduce((s, a) => s + a.amount, 0));
  }

  if (!paymentDate) {
    for (const line of lines) {
      const m =
        /\b([A-Za-z]{3,9}\.?\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}-[A-Za-z]{3}-\d{4})\b/.exec(
          line,
        );
      if (m) {
        const iso = normalizeDateToIso(m[1]);
        if (iso) {
          paymentDate = iso;
          break;
        }
      }
    }
  }

  const filenameDateHint = fileName ? extractDateHintFromFilename(fileName) : undefined;
  if (!paymentDate && filenameDateHint) {
    paymentDate = filenameDateHint;
  }

  // When filename carries an earlier date of service (e.g. "2025-01-22 - Washington Foot and Ankle.pdf" paid on 2025-04-16),
  // preserve paymentDate = 2025-04-16 and expose filenameServiceDateHint = 2025-01-22 for encounter correlation!
  const filenameServiceDateHint =
    filenameDateHint && paymentDate && filenameDateHint < paymentDate
      ? filenameDateHint
      : undefined;

  const paymentMethodSummary = cardLast4
    ? `${cardBrand ? `${cardBrand} ` : 'Card '}ending in ${cardLast4}`
    : cardBrand;

  const noteLines: string[] = [];
  if (payee) noteLines.push(`Payee: ${payee}`);
  if (paymentMethodSummary) noteLines.push(`Method: ${paymentMethodSummary}`);
  if (traceNumber) noteLines.push(`Trace #: ${traceNumber}`);
  if (recordNumber) noteLines.push(`Record #: ${recordNumber}`);
  if (transactionNumber) noteLines.push(`Transaction #: ${transactionNumber}`);
  if (filenameServiceDateHint && allocations.length === 0) {
    noteLines.push(`Service date hint (filename): ${filenameServiceDateHint}`);
  }
  if (allocations.length > 0) {
    noteLines.push('Visit allocations:');
    for (const a of allocations) {
      noteLines.push(
        `- ${a.serviceDate ?? 'Unknown date'} | ${a.provider ?? payee ?? 'Provider'} | ${formatUsd(a.amount)}`,
      );
    }
  }

  return {
    isPaymentReceipt: true,
    paymentDate,
    filenameServiceDateHint,
    payee,
    payerName,
    cardBrand,
    cardLast4,
    paymentMethodSummary,
    totalAmount,
    traceNumber,
    recordNumber,
    transactionNumber,
    isCheckInCopay,
    allocations,
    notesSummary: noteLines.join('\n'),
  };
}

// ============================================================
// Stage 3 — Provider Statement & Multi-Patient Splitter
// ============================================================

export function parseProviderStatementText(
  rawText: string,
  options?: { trackedPatientFirstName?: string; fileName?: string },
): ParsedProviderStatement {
  const normalized = rawText.replace(/\r/g, '');
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^---\s*PAGE\s+\d+\s*---$/i.test(l));

  const notStatement: ParsedProviderStatement = {
    isProviderStatement: false,
    totalCharges: null,
    insurancePaymentsAndAdjustments: null,
    patientPaymentsRecorded: null,
    balanceDue: null,
    trackedPatientResponsibility: null,
    completedPaymentAmount: null,
    isMultiPatient: false,
    patientShares: [],
    serviceDescription: '',
    visitSummary: '',
    requiresReview: false,
  };

  const looksLikeStatement =
    /\b(?:statement\s+of\s+hospital\s+services|patient\s+balance\s+due|minimum\s+amount\s+due|account\s+aging|balance\s+due\s+now|invoice\s*#\s*:\s*\d+|patient\s+statement|itemized\s+statement)\b/i.test(
      normalized,
    );

  if (!looksLikeStatement) {
    return notStatement;
  }

  // 1. Provider identification
  let provider = 'Medical Provider';
  if (/\bvirginia\s*mason\b|\bvmfh\.org\b/i.test(normalized)) {
    provider = 'Virginia Mason Medical Center';
  } else if (/^Dr\.?\s+[A-Z][A-Za-z .'-]+$/m.test(lines[0] ?? '')) {
    provider = lines[0];
  } else {
    const provLine = lines.find(
      (l) =>
        /\b(?:DDS|DMD|MD|Clinic|Hospital|Medical\s+Center|Physical\s+Therapy|Dental)\b/i.test(l) &&
        l.length <= 65,
    );
    if (provLine) provider = cleanProviderField(provLine);
  }

  // 2. Addressee / Primary Patient Name
  const patientLabeled =
    /\bPatient\s+Name\s*:\s*([A-Z][A-Za-z .'-]{2,45}?)(?=\s{2,}|\s+Payment\s+Activity|\s+Department|\n|$)/i.exec(
      normalized,
    )?.[1];
  const guarantorCandidate = lines.find(
    (l) =>
      /^[A-Z][a-z]+\s+(?:[A-Z][a-z]+\s+)?[A-Z][a-z]+$/.test(l.split(/\s{2,}/)[0]) &&
      !/^(?:Dr\b|Account\s+Aging|Pay\s+Online|Customer\s+Service|Financial\s+Assistance|Statement\s+of)/i.test(
        l,
      ),
  );
  const patientName = toCleanTitleCase(
    patientLabeled ?? guarantorCandidate?.split(/\s{2,}/)[0] ?? '',
  );
  const trackedFirst = (
    options?.trackedPatientFirstName ??
    patientName.split(/\s+/)[0] ??
    ''
  )
    .trim()
    .toLowerCase();

  // 3. Statement Date vs Itemized Service Date
  let statementDate: string | undefined;
  for (const l of lines.slice(0, 15)) {
    const m =
      /\b([A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(l);
    if (m) {
      statementDate = normalizeDateToIso(m[1]);
      if (statementDate) break;
    }
  }

  // Extract earliest itemized charge service date (e.g. "04/04/25 Total Charges" on a 07/05/26 hospital statement!)
  const itemizedDates: string[] = [];
  for (const m of normalized.matchAll(
    /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(?:Total\s+Charges|\d{3,7}\s*-\s*[A-Za-z])/gi,
  )) {
    const iso = normalizeDateToIso(m[1]);
    if (iso) itemizedDates.push(iso);
  }
  const serviceDate = itemizedDates[0] ?? statementDate;

  // 4. Multi-patient line detection (e.g. Dental statement with "Jordan ... $57" and "Alex ... $160")
  const perPatientMap = new Map<string, { amount: number; descriptions: string[] }>();
  const dentalLineRe =
    /^(?:(\d{1,2}\/\d{1,2}\/\d{2,4})\s+)?([A-Z][a-z]{2,15})\s+([A-Z][A-Za-z .'-]{3,35}?)\s+(\d{4,5}\s*-\s*[^\n$]+?)\s+\$\s*([\d,]+\.\d{2})$/;

  for (const line of lines) {
    const dm = dentalLineRe.exec(line);
    if (!dm) continue;
    const patFirst = dm[2].trim();
    const procDesc = dm[4].replace(/-\s*$/, '').trim();
    const fee = parseMoneyStr(dm[5]);
    if (fee === null) continue;
    const prev = perPatientMap.get(patFirst) ?? { amount: 0, descriptions: [] };
    prev.amount = roundCents(prev.amount + fee);
    prev.descriptions.push(`${procDesc} (${formatUsd(fee)})`);
    perPatientMap.set(patFirst, prev);
  }

  const isMultiPatient = perPatientMap.size >= 2;
  const patientShares: StatementPatientShare[] = [];
  if (perPatientMap.size > 0) {
    for (const [patFirst, info] of perPatientMap.entries()) {
      const pLower = patFirst.toLowerCase();
      const included =
        !isMultiPatient ||
        Boolean(
          trackedFirst &&
            (pLower === trackedFirst ||
              trackedFirst.startsWith(pLower) ||
              pLower.startsWith(trackedFirst)),
        );
      patientShares.push({
        patientName: patFirst,
        amount: info.amount,
        included,
        descriptions: info.descriptions,
      });
    }
    // If none matched trackedFirst, default to first patient so share is non-empty and flag for review
    if (isMultiPatient && !patientShares.some((p) => p.included)) {
      patientShares[0].included = true;
    }
  }

  // 5. Totals, Balance Due & Recorded Completed Payments
  const totalCharges =
    extractInlineMoneyAfter(
      lines,
      /\b(?:Charge\(s\)|SubTotal|Total\s+Charges(?:\s*\(from\s+left\s+side\))?)\s*:?/i,
    ) ??
    (lines[5] && /^\$\s*[\d,]+\.\d{2}$/.test(lines[5]) ? parseMoneyStr(lines[5]) : null);

  const recordedPayment =
    extractInlineMoneyAfter(lines, /\bPayment\(s\)\s*:/i) ??
    parseMoneyStr(/\bPayment\s*:\s*\S+\s+for\s+\(\$\s*([\d,]+\.\d{2})\)/i.exec(normalized)?.[1]);

  let balanceDue =
    extractInlineMoneyAfter(lines, /\b(?:Balance\s+Due(?:\s+Now)?|Patient\s+Balance\s+Due)\s*:?/i);

  // Hospital statement bottom aging table: "0-30 Days ... Total Amount Due   Minimum Amount Due\n$273.69 ... $305.68   $305.68"
  const minDueIdx = lines.findIndex((l) => /\bMinimum\s+Amount\b/i.test(l) || /^Amount\s+Due\s+Due$/i.test(l));
  if (minDueIdx >= 0) {
    for (let k = minDueIdx + 1; k <= Math.min(lines.length - 1, minDueIdx + 4); k++) {
      const rowAmts = Array.from(lines[k].matchAll(/\$\s*([\d,]+\.\d{2})/g))
        .map((m) => parseMoneyStr(m[1]))
        .filter((v): v is number => v !== null);
      if (rowAmts.length >= 4) {
        balanceDue = rowAmts[rowAmts.length - 1];
        break;
      }
    }
  }

  // Insurance payments / adjustments summary on hospital statements
  let insurancePaymentsAndAdjustments: number | null = null;
  if (totalCharges !== null && balanceDue !== null && balanceDue > 0 && !recordedPayment) {
    const diff = roundCents(totalCharges - balanceDue);
    if (diff > 0) insurancePaymentsAndAdjustments = diff;
  }

  const includedShareSum =
    patientShares.length > 0
      ? roundCents(
          patientShares.filter((p) => p.included).reduce((s, p) => s + p.amount, 0),
        )
      : null;

  const trackedPatientResponsibility =
    includedShareSum ??
    (balanceDue !== null && balanceDue > 0 ? balanceDue : recordedPayment ?? totalCharges ?? 0);

  // Only create a completed payment when the statement explicitly documents a completed payment leaving $0.00 balance due!
  const hasCompletedFullPayment =
    recordedPayment !== null && recordedPayment > 0 && (balanceDue === 0 || balanceDue === null);

  const completedPaymentAmount = hasCompletedFullPayment
    ? (includedShareSum ?? recordedPayment)
    : null;

  const paymentSerial =
    /\bSimplifeye\s+Payment\s*:\s*([A-Za-z0-9_-]{6,32})\b/i.exec(normalized)?.[1];
  const paymentMethod = /\bVisa\b/i.test(normalized)
    ? 'VISA (on provider statement)'
    : undefined;

  // Build human-readable description & visit summary
  const includedDescs = patientShares
    .filter((p) => p.included)
    .flatMap((p) => p.descriptions);

  const invoiceProviders = Array.from(
    normalized.matchAll(/\bProvider\s*:\s*([A-Z][A-Za-z .'-]+?\b(?:MD|PAC|DO|DDS|DMD))/g),
  ).map((m) => m[1].trim());

  const serviceDescription =
    includedDescs.length > 0
      ? includedDescs.map((d) => d.replace(/\s*\(\$[\d,.]+\)$/, '')).join(', ')
      : invoiceProviders.length > 0
        ? `Hospital / Clinic Statement (${Array.from(new Set(invoiceProviders)).join(', ')})`
        : `Itemized statement — ${provider}`;

  const summaryParts: string[] = [];
  if (isMultiPatient) {
    const includedNames = patientShares
      .filter((p) => p.included)
      .map((p) => `${p.patientName} (${formatUsd(p.amount)})`)
      .join(', ');
    const excludedNames = patientShares
      .filter((p) => !p.included)
      .map((p) => `${p.patientName} (${formatUsd(p.amount)})`)
      .join(', ');
    summaryParts.push(
      `Multi-patient statement (${formatUsd(totalCharges)} total): isolated tracked member ${includedNames}; excluded ${excludedNames}.`,
    );
  }
  if (includedDescs.length > 0) {
    summaryParts.push('Tracked line items:', ...includedDescs.map((d) => `- ${d}`));
  }
  if (balanceDue !== null && balanceDue > 0 && !hasCompletedFullPayment) {
    summaryParts.push(
      `Statement balance due: ${formatUsd(balanceDue)} (awaiting payment receipt — no payment transaction auto-created).`,
    );
  } else if (completedPaymentAmount !== null) {
    summaryParts.push(
      `Statement confirms completed payment (${formatUsd(completedPaymentAmount)} applied to tracked member; Balance Due $0.00).`,
    );
  }

  const category =
    inferCategoryFromText(
      `${provider} ${serviceDescription} ${/statement\s+of\s+hospital\s+services|\b(?:anesthesia|or\s+services|recovery\s+room)\b/i.test(normalized) ? 'hospital' : ''}`,
    ) ?? 'other';

  return {
    isProviderStatement: true,
    statementDate,
    serviceDate,
    provider,
    patientName,
    category,
    totalCharges,
    insurancePaymentsAndAdjustments,
    patientPaymentsRecorded: recordedPayment,
    balanceDue,
    trackedPatientResponsibility,
    completedPaymentAmount,
    paymentSerial,
    paymentMethod,
    isMultiPatient,
    patientShares,
    serviceDescription,
    visitSummary: summaryParts.join('\n'),
    requiresReview: isMultiPatient,
    reviewReason: isMultiPatient
      ? `Multi-patient statement (${formatUsd(totalCharges)} total) — verify isolated ${formatUsd(trackedPatientResponsibility)} share for ${patientShares.filter((p) => p.included).map((p) => p.patientName).join(', ')}`
      : undefined,
  };
}

// ============================================================
// Stage 3 — Insurance Premium Notice / Carrier Payment Parser
// ============================================================

export function parsePremiumStatementText(
  rawText: string,
  fileName = '',
): ParsedPremiumStatement {
  const normalized = rawText.replace(/\r/g, '');
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^---\s*PAGE\s+\d+\s*---$/i.test(l));

  const carrierMatch =
    /\b(Premera\s+Blue\s+Cross|Regence\s+BlueShield|Kaiser\s+Permanente|UnitedHealthcare|Aetna|Cigna|Molina\s+Healthcare|Ambetter|LifeWise)\b/i.exec(
      `${normalized}\n${fileName}`,
    );

  const isPremium =
    Boolean(carrierMatch) &&
    (/\b(?:premium|you\s+sent\s+a\s+payment\s+of\s+\$[\d,.]+\s+to|payment\s+receipt|monthly\s+rate|binder\s+payment)\b/i.test(
      `${normalized}\n${fileName}`,
    ) &&
      !/\b(?:explanation\s+of\s+benefits|this\s+is\s+not\s+a\s+bill|claim\s+summary\s+for)\b/i.test(
        normalized.slice(0, 2000),
      ));

  if (!isPremium) {
    return {
      isPremiumStatement: false,
      amount: null,
      ambiguousCoverageYear: false,
      notesSummary: '',
    };
  }

  const carrierName = toCleanTitleCase(carrierMatch?.[1] ?? 'Health Insurance Carrier');

  const sentAmount = parseMoneyStr(
    /\byou\s+sent\s+a\s+payment\s+of\s+\$\s*([\d,]+\.\d{2})\b/i.exec(normalized)?.[1],
  );
  const amount =
    sentAmount ??
    extractInlineMoneyAfter(
      lines,
      /\b(?:Amount(?:\s+Due|\s+Paid)?|Monthly\s+Premium|Premium\s+Amount|Total)\b\s*:?/i,
    );

  let paymentDate: string | undefined;
  const dateField = extractRegenceSummaryField(lines, /^Date\s*:?/i);
  if (dateField) {
    const cleanDate = dateField.replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+/i, '');
    paymentDate = normalizeDateToIso(cleanDate);
  }
  if (!paymentDate) {
    for (const l of lines) {
      const m =
        /\b([A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/.exec(l);
      if (m) {
        paymentDate = normalizeDateToIso(m[1]);
        if (paymentDate) break;
      }
    }
  }
  if (!paymentDate && fileName) {
    paymentDate = extractDateHintFromFilename(fileName);
  }

  // Check for explicit coverage period (e.g. "Coverage Period: 01/01/2026" or "Billing period: January 2026")
  const explicitCoverageYearMatch =
    /\b(?:coverage\s+(?:period|month|effective)|billing\s+period|for\s+(?:january|february|march|coverage))[^\n]{0,40}\b(202[4-9]|203\d)\b/i.exec(
      normalized,
    );

  const payYear = paymentDate ? Number(paymentDate.slice(0, 4)) : new Date().getFullYear();
  const payMonth = paymentDate ? Number(paymentDate.slice(5, 7)) : 1;

  const ambiguousCoverageYear =
    !explicitCoverageYearMatch && (payMonth === 11 || payMonth === 12);
  const planYear = explicitCoverageYearMatch
    ? Number(explicitCoverageYearMatch[1])
    : ambiguousCoverageYear
      ? payYear + 1
      : payYear;

  const cardLast4 = /(?:\*{4,}|X{4,})\s*(\d{4})\b/.exec(normalized)?.[1];
  const cardBrand = /\b(VISA|MASTERCARD|AMEX|DISCOVER)\b/i
    .exec(normalized)?.[1]
    ?.toUpperCase();
  const paymentMethodSummary = cardLast4
    ? `${cardBrand ? `${cardBrand} ` : 'Card '}ending in ${cardLast4}`
    : cardBrand;
  const serialNumber =
    /\bAuthorization\s+Code\s*:\s*([A-Z0-9-]{4,24})/i.exec(normalized)?.[1] ??
    /\bConfirmation\s*(?:#|Number)?\s*:\s*([A-Z0-9-]{4,24})/i.exec(normalized)?.[1];

  const reviewReason = ambiguousCoverageYear
    ? `Late-year (${paymentDate}) premium payment of ${formatUsd(amount)} to ${carrierName} has no printed coverage period — confirm whether this binder/monthly premium applies to ${payYear} or ${payYear + 1} (HSA-ineligible).`
    : undefined;

  return {
    isPremiumStatement: true,
    paymentDate,
    carrierName,
    amount,
    planYear,
    paymentMethodSummary,
    serialNumber,
    ambiguousCoverageYear,
    candidatePlanYears: ambiguousCoverageYear ? [payYear, payYear + 1] : [planYear],
    reviewReason,
    notesSummary: [
      `Insurance premium payment to ${carrierName} (HSA-ineligible)`,
      paymentMethodSummary ? `Method: ${paymentMethodSummary}` : null,
      serialNumber ? `Auth #: ${serialNumber}` : null,
      reviewReason ?? null,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

// ============================================================
// Stage 3 — Custodian HSA Save-It Printout Summary Parser
// ============================================================

export function parseHsaSaveItSummaryText(rawText: string): ParsedHsaSaveItSummary {
  const normalized = rawText.replace(/\r/g, '');
  const isSaveIt =
    /\bHSA\s+Save-?It!?\b/i.test(normalized) &&
    /\b(?:AVAILABLE\s+TO\s+WITHDRAW|HSA\s+SAVE-?IT!?\s+RECORDS|Optum\s+Financial)\b/i.test(
      normalized,
    );

  if (!isSaveIt) {
    return {
      isHsaSaveItSummary: false,
      saveItAmount: null,
      availableToWithdraw: null,
      hsaBalance: null,
      claimIds: [],
      hasZeroWithdrawals: false,
    };
  }

  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^---\s*PAGE\s+\d+\s*---$/i.test(l));

  const findDollarBelowHeading = (re: RegExp): number | null => {
    const idx = lines.findIndex((l) => re.test(l));
    if (idx < 0) return null;
    for (let k = idx; k <= Math.min(lines.length - 1, idx + 2); k++) {
      const m = /\$\s*([\d,]+\.\d{2})/.exec(lines[k]);
      if (m) return parseMoneyStr(m[1]);
    }
    return null;
  };

  const saveItAmount = findDollarBelowHeading(/\bHSA\s+SAVE-?IT!?\s+AMOUNT\b/i);
  const availableToWithdraw = findDollarBelowHeading(/\bAVAILABLE\s+TO\s+WITHDRAW\b/i);
  const hsaBalance = findDollarBelowHeading(/\bHSA\s+BALANCE\b/i);

  const claimIds = Array.from(
    new Set(Array.from(normalized.matchAll(/\b(\d{8,10})\b/g)).map((m) => m[1])),
  ).filter((id) => !/^1800/.test(id));

  const hasZeroWithdrawals = /\bno\s+withdrawals\s+from\s+HSA\s+Save-?It\b/i.test(normalized);
  const custodianName = /\bOptum\s+Financial\b/i.test(normalized)
    ? 'Optum Financial'
    : 'HSA Custodian';

  return {
    isHsaSaveItSummary: true,
    custodianName,
    saveItAmount,
    availableToWithdraw,
    hsaBalance,
    claimIds,
    hasZeroWithdrawals,
  };
}

// ============================================================
// Stage 3 — Provider Account / Payment Ledger Parser
// ============================================================

function normalizeLastFirstName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  const lastFirst = /^([A-Za-z][A-Za-z'-]{1,35}),\s+([A-Za-z][A-Za-z .'-]{1,35})$/.exec(trimmed);
  if (lastFirst) {
    const rightTokens = lastFirst[2].trim().split(/\s+/);
    const hasCredential = rightTokens.some((tok) =>
      /^(?:md|do|pt|dpt|np|pa|pac|pa-c|rn|dds|dmd|od|dc|llc|pllc|inc|pc|ps|jr|sr|ii|iii)$/i.test(
        tok.replace(/[.,]/g, ''),
      ),
    );
    if (!hasCredential) {
      return `${lastFirst[2].trim()} ${lastFirst[1].trim()}`;
    }
  }
  return trimmed;
}

function isLedgerPayerOrAdjustmentLabel(
  label: string,
  primaryPayer?: string,
): boolean {
  const lower = label.trim().toLowerCase();
  if (!lower) return false;
  if (
    /\b(?:premera|regence|blue\s*cross|blueshield|aetna|cigna|united\s*health|uhc|kaiser|molina|ambetter|lifewise|medicare|medicaid|insurance|adjustment|write[\s-]*off|contractual|discount)\b/i.test(
      lower,
    )
  ) {
    return true;
  }
  if (primaryPayer) {
    const payerLower = primaryPayer.trim().toLowerCase();
    if (payerLower && (lower.includes(payerLower) || payerLower.includes(lower))) {
      return true;
    }
    const payerTokens = payerLower
      .split(/\W+/)
      .filter((t) => t.length >= 3 && !['the', 'and', 'inc', 'llc'].includes(t));
    const hits = payerTokens.filter((t) => lower.includes(t)).length;
    if (hits >= 2) return true;
  }
  return false;
}

export function parseProviderLedgerText(
  rawText: string,
  fileName = '',
): ParsedProviderLedger {
  const normalized = rawText.replace(/\r/g, '');
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !/^---\s*PAGE\s+\d+\s*---$/i.test(l));

  const notLedger: ParsedProviderLedger = {
    isProviderLedger: false,
    visits: [],
    notesSummary: '',
  };

  const hasLedgerHeading =
    /\b(?:account\s+ledger|payment\s+ledger|patient\s+ledger|financial\s+ledger|billing\s+ledger)\b/i.test(
      normalized,
    ) ||
    /^\s*ledger\s*$/im.test(normalized) ||
    /\bledger\b/i.test(`${fileName}\n${normalized.slice(0, 1500)}`);

  const hasLedgerColumns =
    /\bbilled\b/i.test(normalized) &&
    /\b(?:patient\s+paid|patient\s+balance)\b/i.test(normalized) &&
    /\b(?:adjustment|insurance\s+paid)\b/i.test(normalized);

  if (!hasLedgerHeading || !hasLedgerColumns) {
    return notLedger;
  }

  // 1. Metadata extraction (resilient to spatial PDF text AND OCR-reordered columns)
  const extractLabeled = (labelRe: RegExp): string | undefined => {
    const inline = labelRe.exec(normalized);
    if (inline?.[1]?.trim()) {
      return inline[1].trim();
    }
    return undefined;
  };

  const rawName = extractLabeled(/^Name[ \t]*:[ \t]*([^\n]{2,60})$/im);
  let patientName = normalizeLastFirstName(rawName);
  if (!patientName) {
    const nameIdx = lines.findIndex((l) => /^Name\s*:$/i.test(l));
    if (nameIdx >= 0) {
      const candidate = lines.find(
        (l) =>
          /^[A-Za-z][A-Za-z'-]+,\s+[A-Za-z][A-Za-z .'-]+$/.test(l) &&
          !/,\s*(?:WA|OR|CA|ID|NY|TX|FL|CO|AZ|UT|MD|DO|PT|DPT|DDS|DMD|LLC|Inc)\b/i.test(l),
      );
      if (candidate) patientName = normalizeLastFirstName(candidate);
    }
  }
  if (!patientName) {
    const caseIdx = lines.findIndex((l) => /^CASE\s+INFORMATION$/i.test(l));
    const searchSlice = caseIdx >= 0 ? lines.slice(caseIdx, caseIdx + 15) : lines.slice(0, 20);
    const candidate = searchSlice.find(
      (l) =>
        /^[A-Za-z][A-Za-z'-]+,\s+[A-Za-z][A-Za-z .'-]+$/.test(l) &&
        !/,\s*(?:WA|OR|CA|ID|NY|TX|FL|CO|AZ|UT|MD|DO|PT|DPT|DDS|DMD|LLC|Inc)\b/i.test(l),
    );
    if (candidate) patientName = normalizeLastFirstName(candidate);
  }

  const caseName = extractLabeled(/^Case[ \t]*:[ \t]*([^\n]{2,80})$/im);
  const clinic = extractLabeled(/^Clinic[ \t]*:[ \t]*([^\n]{2,80})$/im);
  const caregiver = extractLabeled(/^Caregiver[ \t]*:[ \t]*([^\n]{2,80})$/im);
  const primaryPayer = extractLabeled(/^Primary[ \t]*:[ \t]*([^\n]{2,80})$/im);

  let diagnosisCodes: string | undefined;
  const diagLabeled =
    /^Diagnosis[ \t]*:[ \t]*([A-Z]\d{2}(?:\.[A-Z0-9]{1,4})?(?:[ \t,;]+[A-Z]\d{2}(?:\.[A-Z0-9]{1,4})?)*)/im.exec(
      normalized,
    );
  if (diagLabeled?.[1]) {
    diagnosisCodes = diagLabeled[1].replace(/\s+/g, ' ').trim();
  }

  // Provider: look after "SERVICE PROVIDER", else scan header lines for org keywords
  let provider: string | undefined;
  const orgKeywordRe =
    /\b(?:physical\s+therapy|clinic|medical|associates|dental|hospital|health\s+center|surgery\s+center|rehab|llc|pllc|inc)\b/i;
  const spIdx = lines.findIndex((l) => /^SERVICE\s+PROVIDER$/i.test(l));
  if (spIdx >= 0 && spIdx + 1 < lines.length) {
    const next = lines[spIdx + 1];
    if (
      !/^(?:ledger|date|description|billed|case\s+information|name:|diagnosis:)/i.test(next) &&
      next.length >= 3 &&
      next.length <= 80 &&
      !/^\d+\s+[A-Za-z]/.test(next)
    ) {
      provider = toCleanTitleCase(next);
    }
  }
  if (!provider) {
    const headerSlice = lines.slice(0, 25);
    const orgLine = headerSlice.find(
      (l) =>
        orgKeywordRe.test(l) &&
        !/^(?:clinic|caregiver|case|diagnosis|name|primary|service\s+provider|ledger|date|description)\b/i.test(
          l,
        ) &&
        l.length <= 80 &&
        !/^\d{3,5}\s+/.test(l),
    );
    if (orgLine) provider = toCleanTitleCase(orgLine);
  }
  if (!provider && clinic) {
    provider = toCleanTitleCase(clinic);
  }
  if (!provider && fileName) {
    provider = fileName
      .replace(/\.[^.]+$/, '')
      .replace(/^\d{4}[-_]\d{2}[-_]\d{2}\s*[-_]\s*/, '')
      .replace(/\bledger\b/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 2. Parse visit rows, nested payment/adjustment sub-rows, and Totals control row
  const moneyRe = /\$?\s*([\d,]+\.\d{2})/g;
  const visitDatePrefixRe = /^(\d{1,2}\/\d{1,2}\/\d{2,4})(?:\s+(\d{1,2}:\d{2}\s*(?:am|pm)))?\s+(.*)$/i;

  const visits: ProviderLedgerVisitEntry[] = [];
  let currentVisit: ProviderLedgerVisitEntry | null = null;
  let parsedTotals: Omit<ProviderLedgerControlTotals, 'reconcilesWithVisits'> | null = null;

  const mapLedgerAmounts = (amounts: number[]) => {
    // 6+ cols: [billed, insurancePaid, patientPaid, adjustment, insPending, patientBalance]
    // 5 cols:  [billed, insurancePaid, patientPaid, adjustment, patientBalance]
    const billed = amounts[0] ?? null;
    const insurancePaid = amounts[1] ?? null;
    const patientPaid = amounts[2] ?? 0;
    const adjustment = amounts[3] ?? null;
    const patientBalance = amounts.length >= 6 ? amounts[5] : (amounts[4] ?? null);
    return { billed, insurancePaid, patientPaid, adjustment, patientBalance };
  };

  for (const line of lines) {
    // Totals row
    if (/^Totals?\b/i.test(line)) {
      const amounts = Array.from(line.matchAll(moneyRe))
        .map((m) => parseMoneyStr(m[1]))
        .filter((v): v is number => v !== null);
      if (amounts.length >= 5) {
        parsedTotals = mapLedgerAmounts(amounts);
      }
      currentVisit = null;
      continue;
    }

    const dm = visitDatePrefixRe.exec(line);
    if (!dm) continue;

    const isoDate = normalizeDateToIso(dm[1]);
    if (!isoDate) continue;
    const hasTime = Boolean(dm[2]);
    const rest = dm[3].trim();
    const amounts = Array.from(rest.matchAll(moneyRe))
      .map((m) => parseMoneyStr(m[1]))
      .filter((v): v is number => v !== null);

    // Visit summary row (>= 5 decimal money values)
    if (amounts.length >= 5) {
      const mapped = mapLedgerAmounts(amounts);
      const description =
        rest
          .replace(/\$?\s*[\d,]+\.\d{2}/g, ' ')
          .replace(/\s+/g, ' ')
          .trim() || 'Service';

      const visit: ProviderLedgerVisitEntry = {
        serviceDate: isoDate,
        description,
        billed: mapped.billed,
        insurancePaid: mapped.insurancePaid,
        patientPaid: mapped.patientPaid,
        adjustment: mapped.adjustment,
        patientBalance: mapped.patientBalance,
        payments: [],
      };
      visits.push(visit);
      currentVisit = visit;
      continue;
    }

    // Nested posting sub-row (no time-of-day, 1-2 decimal money values)
    if (currentVisit && !hasTime && amounts.length >= 1 && amounts.length <= 2) {
      const subAmount = amounts[amounts.length - 1];
      const subLabel = rest
        .replace(/\$?\s*[\d,]+\.\d{2}/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (subAmount > 0 && !isLedgerPayerOrAdjustmentLabel(subLabel, primaryPayer)) {
        currentVisit.payments.push({
          paymentDate: isoDate,
          payerName: subLabel || patientName,
          amount: roundCents(subAmount),
        });
      }
    }
  }

  if (visits.length === 0) {
    return notLedger;
  }

  // Synthesize a single payment entry only when a visit reports patientPaid > 0 with zero parsed payment sub-rows
  for (const visit of visits) {
    if (visit.payments.length === 0 && visit.patientPaid > 0) {
      visit.payments.push({
        paymentDate: visit.serviceDate,
        payerName: patientName,
        amount: roundCents(visit.patientPaid),
      });
    }
  }

  // 3. Verify control totals against sum of visit rows
  const sumBilled = roundCents(visits.reduce((s, v) => s + (v.billed ?? 0), 0));
  const sumInsPaid = roundCents(visits.reduce((s, v) => s + (v.insurancePaid ?? 0), 0));
  const sumPatientPaid = roundCents(visits.reduce((s, v) => s + v.patientPaid, 0));
  const sumAdjustment = roundCents(visits.reduce((s, v) => s + (v.adjustment ?? 0), 0));
  const sumBalance = roundCents(visits.reduce((s, v) => s + (v.patientBalance ?? 0), 0));

  const controlTotals: ProviderLedgerControlTotals = parsedTotals
    ? {
        ...parsedTotals,
        reconcilesWithVisits:
          (parsedTotals.billed === null || Math.abs(sumBilled - parsedTotals.billed) <= 0.02) &&
          (parsedTotals.patientPaid === null ||
            Math.abs(sumPatientPaid - parsedTotals.patientPaid) <= 0.02) &&
          (parsedTotals.adjustment === null ||
            Math.abs(sumAdjustment - parsedTotals.adjustment) <= 0.02),
      }
    : {
        billed: sumBilled,
        insurancePaid: sumInsPaid,
        patientPaid: sumPatientPaid,
        adjustment: sumAdjustment,
        patientBalance: sumBalance,
        reconcilesWithVisits: true,
      };

  const category =
    inferCategoryFromText(
      `${provider ?? ''} ${clinic ?? ''} ${caregiver ?? ''} ${caseName ?? ''} ${visits.map((v) => v.description).join(' ')}`,
    ) ?? 'other';

  const summaryLines = [
    provider ? `Provider: ${provider}` : null,
    patientName ? `Patient: ${patientName}` : null,
    diagnosisCodes ? `Diagnosis: ${diagnosisCodes}` : null,
    primaryPayer ? `Primary payer: ${primaryPayer}` : null,
    `Visits: ${visits.length} | Billed: ${formatUsd(sumBilled)} | Adjustments: ${formatUsd(sumAdjustment)} | Patient Paid: ${formatUsd(sumPatientPaid)} | Balance: ${formatUsd(sumBalance)}`,
  ].filter(Boolean);

  return {
    isProviderLedger: true,
    provider,
    clinic,
    caregiver,
    patientName,
    caseName,
    diagnosisCodes,
    primaryPayer,
    category,
    visits,
    controlTotals,
    notesSummary: summaryLines.join('\n'),
  };
}
