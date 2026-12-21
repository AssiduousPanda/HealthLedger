import type {
  ClinicalEncounter,
  DerivedEncounterStatus,
  DocumentType,
  HsaDistribution,
  LmnRequired,
  ManualStatusOverride,
  SubstantiationGrade,
} from '@/types/database';

export interface SubstantiationComputationInput {
  allowedAmount: number | null;
  patientResponsibility: number;
  hsaEligible: boolean;
  reimbursedElsewhere: number;
  takenAsItemizedDeduction: boolean;
  lmnRequired: LmnRequired;
  manualStatusOverride: ManualStatusOverride;
  netPaid: number;
  paidWithHsaAmount: number;
  hsaReimbursedAmount: number;
  docTypes: ReadonlyArray<DocumentType>;
  isHistoricalBackfill?: boolean;
}

export interface SubstantiationSummary {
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

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeSubstantiationSummary(
  input: SubstantiationComputationInput,
): SubstantiationSummary {
  const hasItemizedReceipt = input.docTypes.includes('itemized_receipt');
  const hasEob = input.docTypes.includes('eob');
  const hasPaymentProof = input.docTypes.includes('payment_proof');
  const hasLmn = input.docTypes.includes('lmn');

  let hsaReimbursableRemaining = 0;
  if (input.hsaEligible && !input.takenAsItemizedDeduction) {
    hsaReimbursableRemaining = Math.max(
      roundCurrency(
        input.netPaid -
          input.paidWithHsaAmount -
          input.hsaReimbursedAmount -
          input.reimbursedElsewhere,
      ),
      0,
    );
  }

  const isHistoricalBackfill = Boolean(input.isHistoricalBackfill);
  let grade: SubstantiationGrade = 'C';
  if (input.lmnRequired === 'yes' && !hasLmn) {
    grade = 'C';
  } else if ((hasEob || hasItemizedReceipt) && hasPaymentProof) {
    grade = 'A';
  } else if (hasEob || hasItemizedReceipt || hasPaymentProof || isHistoricalBackfill) {
    grade = 'B';
  }

  let status: DerivedEncounterStatus;
  if (input.manualStatusOverride) {
    status = input.manualStatusOverride;
  } else if (input.allowedAmount === null && !hasEob) {
    status = 'awaiting_eob';
  } else if (roundCurrency(input.netPaid) >= roundCurrency(input.patientResponsibility)) {
    status = 'paid_in_full';
  } else {
    status = 'balance_due';
  }

  return {
    net_paid: roundCurrency(input.netPaid),
    paid_with_hsa_amount: roundCurrency(input.paidWithHsaAmount),
    hsa_reimbursed_amount: roundCurrency(input.hsaReimbursedAmount),
    hsa_reimbursable_remaining: hsaReimbursableRemaining,
    has_itemized_receipt: hasItemizedReceipt,
    has_eob: hasEob,
    has_payment_proof: hasPaymentProof,
    has_lmn: hasLmn,
    substantiation_grade: grade,
    derived_encounter_status: status,
  };
}

export interface ComplianceWarning {
  id: string;
  severity: 'amber' | 'red';
  title: string;
  detail: string;
  encounterId?: string;
  distributionId?: string;
}

export function collectComplianceWarnings(
  encounters: ReadonlyArray<ClinicalEncounter>,
  distributions: ReadonlyArray<
    HsaDistribution & { allocated_line_total: number }
  >,
  hsaEstablishmentDate: string | null,
): ComplianceWarning[] {
  const warnings: ComplianceWarning[] = [];

  for (const enc of encounters) {
    if (
      hsaEstablishmentDate &&
      enc.hsa_eligible &&
      enc.service_date < hsaEstablishmentDate
    ) {
      warnings.push({
        id: `pre-hsa-${enc.id}`,
        severity: 'red',
        title: 'Expense incurred before HSA establishment date',
        detail: `${enc.service_date} (${enc.provider}) predates your HSA establishment date (${hsaEstablishmentDate}). Per IRS Pub 969, it is not eligible for tax-free HSA reimbursement.`,
        encounterId: enc.id,
      });
    }

    if (enc.category === 'premium' && enc.hsa_eligible) {
      warnings.push({
        id: `premium-hsa-${enc.id}`,
        severity: 'amber',
        title: 'Insurance premium marked HSA-eligible',
        detail: `${enc.service_date} (${enc.provider}) is categorized as a premium. Health insurance premiums are generally ineligible for HSA reimbursement unless under specific COBRA/LTC/Medicare exceptions.`,
        encounterId: enc.id,
      });
    }

    if (enc.lmn_required === 'yes' && !enc.substantiation.has_lmn) {
      warnings.push({
        id: `missing-lmn-${enc.id}`,
        severity: 'amber',
        title: 'Letter of Medical Necessity (LMN) missing',
        detail: `${enc.service_date} (${enc.provider}) requires an LMN. Upload an LMN document to unlock Grade A/B substantiation.`,
        encounterId: enc.id,
      });
    }

    if (
      enc.hsa_eligible &&
      !enc.taken_as_itemized_deduction &&
      (enc.substantiation.paid_with_hsa_amount > 0 ||
        enc.substantiation.hsa_reimbursed_amount > 0) &&
      enc.substantiation.substantiation_grade === 'C'
    ) {
      warnings.push({
        id: `weak-proof-${enc.id}`,
        severity: 'amber',
        title: 'HSA-funded encounter has Grade C substantiation',
        detail: `${enc.service_date} (${enc.provider}) already has HSA dollars applied without any EOB, itemized receipt, or payment proof attached.`,
        encounterId: enc.id,
      });
    }
  }

  for (const dist of distributions) {
    const remainder = roundCurrency(dist.total_amount - dist.allocated_line_total);
    if (remainder > 0.01) {
      warnings.push({
        id: `unreconciled-dist-${dist.id}`,
        severity: 'amber',
        title: 'Unreconciled HSA distribution remainder',
        detail: `Distribution on ${dist.distribution_date} ($${dist.total_amount.toFixed(2)}) has $${remainder.toFixed(2)} not yet linked to specific payment allocations.`,
        distributionId: dist.id,
      });
    }
  }

  return warnings;
}

export interface BackupAgeStatus {
  daysSinceBackup: number | null;
  level: 'ok' | 'warn' | 'critical' | 'never';
  label: string;
}

export function computeBackupAgeStatus(
  lastBackupAt: string | null,
  nowMs: number = Date.now(),
): BackupAgeStatus {
  if (!lastBackupAt) {
    return {
      daysSinceBackup: null,
      level: 'never',
      label: 'Never backed up',
    };
  }
  const timestamp = Date.parse(lastBackupAt);
  if (Number.isNaN(timestamp)) {
    return {
      daysSinceBackup: null,
      level: 'never',
      label: 'Never backed up',
    };
  }
  const diffDays = Math.max(0, Math.floor((nowMs - timestamp) / (1000 * 60 * 60 * 24)));
  if (diffDays > 90) {
    return {
      daysSinceBackup: diffDays,
      level: 'critical',
      label: `${diffDays}d since backup`,
    };
  }
  if (diffDays > 30) {
    return {
      daysSinceBackup: diffDays,
      level: 'warn',
      label: `${diffDays}d since backup`,
    };
  }
  return {
    daysSinceBackup: diffDays,
    level: 'ok',
    label: diffDays === 0 ? 'Backed up today' : `${diffDays}d since backup`,
  };
}
