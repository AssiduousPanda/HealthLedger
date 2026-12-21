import type {
  DerivedEncounterStatus,
  DocumentType,
  EncounterCategory,
  SubstantiationGrade,
} from '@/types/database';

export function formatCurrency(amount: number | null | undefined): string {
  const num = Number(amount ?? 0);
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

export function formatDate(isoDate: string | null | undefined): string {
  if (!isoDate) return '—';
  return isoDate.slice(0, 10);
}

export const CATEGORY_LABELS: Record<EncounterCategory, string> = {
  doctor_clinic: 'Doctor / Clinic',
  specialist: 'Specialist',
  pt_rehab: 'PT / Rehab',
  hospital: 'Hospital',
  lab_imaging: 'Lab / Imaging',
  rx: 'Pharmacy (Rx)',
  dental_vision: 'Dental / Vision',
  mental_health: 'Mental health',
  premium: 'Insurance premium',
  other: 'Other',
};

export const DOC_TYPE_LABELS: Record<DocumentType, string> = {
  itemized_receipt: 'Itemized receipt',
  eob: 'Explanation of Benefits (EOB)',
  payment_proof: 'Payment proof / statement',
  lmn: 'Letter of Medical Necessity (LMN)',
  avs_summary: 'After Visit Summary (AVS)',
  lab_report: 'Lab report',
  other: 'Other document',
};

export const STATUS_LABELS: Record<DerivedEncounterStatus, string> = {
  scheduled: 'Scheduled',
  disputed: 'Disputed',
  awaiting_eob: 'Awaiting EOB',
  paid_in_full: 'Paid in full',
  balance_due: 'Balance due',
};

export const GRADE_DESCRIPTIONS: Record<SubstantiationGrade, string> = {
  A: 'Audit ready (EOB or Itemized receipt + Payment proof)',
  B: 'Single proof or historical Save-It record (EOB, Receipt, Payment proof, or Backfill)',
  C: 'Unsubstantiated (no documents attached or missing required LMN)',
};

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
