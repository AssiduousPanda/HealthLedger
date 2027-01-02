/**
 * Pure integer-cent HSA reimbursement planner (`M3b`).
 * Ranks Grade A before Grade B / B_AUTO and allocates FIFO by incurred date.
 */

export interface ReimbursementCandidate {
  expenseId: string;
  serviceDate: string;
  incurredDate: string;
  provider: string;
  personName: string;
  availableFromAccountCents: number;
  substantiationGrade: 'A' | 'B' | 'B_AUTO' | 'C' | string;
  singleCashAllocationId?: string | null;
}

export interface PlannedDrawLine {
  expenseId: string;
  serviceDate: string;
  incurredDate: string;
  provider: string;
  personName: string;
  substantiationGrade: string;
  availableFromAccountCents: number;
  plannedCents: number;
  allocationId: string | null;
}

export interface ReimbursementPlanResult {
  lines: PlannedDrawLine[];
  totalPlannedCents: number;
  shortfallCents: number;
  totalEligiblePoolCents: number;
}

function gradeRank(grade: string): number {
  if (grade === 'A') return 0;
  if (grade === 'B') return 1;
  if (grade === 'B_AUTO') return 2;
  return 9;
}

export function planHsaReimbursement(
  candidates: ReadonlyArray<ReimbursementCandidate>,
  options: { targetCents: number | null; includeGradeB?: boolean },
): ReimbursementPlanResult {
  const includeGradeB = Boolean(options.includeGradeB);
  const eligible = candidates
    .filter((c) => {
      if (c.availableFromAccountCents <= 0) return false;
      if (c.substantiationGrade === 'A') return true;
      if (includeGradeB && (c.substantiationGrade === 'B' || c.substantiationGrade === 'B_AUTO')) {
        return true;
      }
      return false;
    })
    .sort((a, b) => {
      const gDiff = gradeRank(a.substantiationGrade) - gradeRank(b.substantiationGrade);
      if (gDiff !== 0) return gDiff;
      const dDiff = a.incurredDate.localeCompare(b.incurredDate);
      if (dDiff !== 0) return dDiff;
      return a.expenseId.localeCompare(b.expenseId);
    });

  const totalEligiblePoolCents = eligible.reduce((acc, c) => acc + c.availableFromAccountCents, 0);
  const normalizedTarget =
    options.targetCents === null ? null : Math.max(0, Math.floor(options.targetCents));

  let remaining = normalizedTarget === null ? totalEligiblePoolCents : normalizedTarget;
  const lines: PlannedDrawLine[] = [];
  let totalPlannedCents = 0;

  for (const row of eligible) {
    if (remaining <= 0) break;
    const plannedCents =
      normalizedTarget === null
        ? row.availableFromAccountCents
        : Math.min(remaining, row.availableFromAccountCents);
    if (plannedCents <= 0) continue;
    lines.push({
      expenseId: row.expenseId,
      serviceDate: row.serviceDate,
      incurredDate: row.incurredDate,
      provider: row.provider,
      personName: row.personName,
      substantiationGrade: row.substantiationGrade,
      availableFromAccountCents: row.availableFromAccountCents,
      plannedCents,
      allocationId: row.singleCashAllocationId ?? null,
    });
    totalPlannedCents += plannedCents;
    remaining -= plannedCents;
  }

  const shortfallCents =
    normalizedTarget === null ? 0 : Math.max(0, normalizedTarget - totalPlannedCents);

  return {
    lines,
    totalPlannedCents,
    shortfallCents,
    totalEligiblePoolCents,
  };
}
