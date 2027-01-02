/**
 * Exact integer-cent money formatting & parsing helpers (`M3b`).
 * Zero floating-point multiplication for dollar-to-cent conversions.
 */

export function formatCents(cents: number | null | undefined): string {
  const value = Number(cents ?? 0);
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}$${whole.toLocaleString('en-US')}.${frac}`;
}

export function centsToDollarsInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(Number(cents))) return '';
  const rounded = Math.round(Number(cents));
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

export function parseDollarsToCentsInput(
  raw: string,
  opts?: { allowNegative?: boolean; allowZero?: boolean },
): number | null {
  const allowNegative = Boolean(opts?.allowNegative);
  const allowZero = opts?.allowZero ?? true;
  const cleaned = raw.replace(/[$,\s]/g, '').trim();
  if (!cleaned) return null;
  if (!/^-?\d+(?:\.\d{0,2})?$/.test(cleaned)) return null;

  const isNeg = cleaned.startsWith('-');
  if (isNeg && !allowNegative) return null;
  const unsigned = isNeg ? cleaned.slice(1) : cleaned;
  const [wholePart, fracPart = ''] = unsigned.split('.');
  const cents = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  const signed = isNeg ? -cents : cents;
  if (!allowZero && signed === 0) return null;
  return signed === 0 ? 0 : signed;
}

export function parsePercentToBpsInput(raw: string): number | null {
  const cleaned = raw.replace(/[%\s]/g, '').trim();
  if (!cleaned || !/^\d+(?:\.\d{0,2})?$/.test(cleaned)) return null;
  const [wholePart, fracPart = ''] = cleaned.split('.');
  const bps = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) return null;
  return bps;
}

export function bpsToPercentInput(bps: number | null | undefined): string {
  const value = Math.round(Number(bps ?? 0));
  if (!Number.isFinite(value)) return '0';
  const whole = Math.floor(value / 100);
  const frac = value % 100;
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatShortDate(isoDate: string | null | undefined): string {
  if (!isoDate) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) return isoDate;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  if (monthIdx < 0 || monthIdx > 11 || !Number.isInteger(day)) return isoDate;
  return `${SHORT_MONTHS[monthIdx]} ${String(day).padStart(2, '0')}, ${year}`;
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function formatStatusLabel(status: string): string {
  switch (status) {
    case 'awaiting_eob':
      return 'Awaiting EOB';
    case 'paid_in_full':
      return 'Paid in full';
    case 'balance_due':
      return 'Balance due';
    case 'overpaid_credit_due':
      return 'Overpaid (credit due)';
    case 'deleted_with_active_hsa_draw':
      return 'Archived with active draw';
    case 'scheduled':
      return 'Scheduled';
    case 'disputed':
      return 'Disputed';
    default:
      return status.replaceAll('_', ' ');
  }
}

export function formatGradeLabel(grade: string): string {
  switch (grade) {
    case 'A':
      return 'Audit-Ready (A)';
    case 'B':
      return 'Needs Proof (B)';
    case 'B_AUTO':
      return 'Auto-Copay (B)';
    case 'C':
      return 'At Risk (C)';
    default:
      return grade;
  }
}

export function formatGradePillLabel(grade: string): string {
  return formatGradeLabel(grade);
}

export const EXPENSE_CATEGORIES = [
  'doctor_clinic',
  'specialist',
  'pt_rehab',
  'hospital',
  'lab_imaging',
  'rx',
  'dental_vision',
  'mental_health',
  'premium',
  'other',
] as const;

export const EXPENSE_CATEGORY_LABELS: Record<string, string> = {
  doctor_clinic: 'Doctor / clinic',
  specialist: 'Specialist',
  pt_rehab: 'PT / rehab',
  hospital: 'Hospital',
  lab_imaging: 'Lab / imaging',
  rx: 'Pharmacy / Rx',
  dental_vision: 'Dental / vision',
  mental_health: 'Mental health',
  premium: 'Insurance premium',
  other: 'Other',
};

export const EXPENSE_KINDS = [
  'medical_claim',
  'dental_vision_direct',
  'rx_direct',
  'otc_item',
  'mileage',
  'dpc_membership',
  'premium_cobra',
  'premium_unemployment',
  'premium_ltc_qualified',
  'premium_medicare_65plus',
  'premium_standard_ineligible',
  'other',
] as const;

export const EXPENSE_KIND_LABELS: Record<string, string> = {
  medical_claim: 'Medical claim',
  dental_vision_direct: 'Dental / vision direct',
  rx_direct: 'Pharmacy direct',
  otc_item: 'OTC item',
  mileage: 'Medical mileage',
  dpc_membership: 'DPC membership',
  premium_cobra: 'COBRA premium',
  premium_unemployment: 'Unemployment premium',
  premium_ltc_qualified: 'Qualified LTC premium',
  premium_medicare_65plus: 'Medicare 65+ premium',
  premium_standard_ineligible: 'Standard premium (ineligible)',
  other: 'Other',
};

export const DOC_TYPE_LABELS: Record<string, string> = {
  eob: 'EOB',
  itemized_receipt: 'Itemized receipt',
  payment_proof: 'Payment proof',
  lmn: 'Letter of medical necessity',
  avs_summary: 'After-visit summary',
  lab_report: 'Lab report',
  sbc: 'Plan SBC',
  benefit_booklet: 'Benefit booklet',
  premium_notice: 'Premium notice',
  other: 'Other document',
};
