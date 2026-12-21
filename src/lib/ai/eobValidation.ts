export interface EobArithmeticInput {
  billed_amount: number | null;
  allowed_amount: number | null;
  insurance_paid: number | null;
  deductible_applied: number | null;
  coinsurance_applied: number | null;
  copay_applied: number | null;
  patient_responsibility: number;
}

export interface EobValidationIssue {
  field: string;
  message: string;
  optionalBreakdownOnly?: boolean;
}

export interface EobValidationResult {
  valid: boolean;
  issues: EobValidationIssue[];
}

const TOLERANCE = 0.02;

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Stage 4 Solver helper: when core EOB accounting (`Allowed == Insurance Paid + Patient Responsibility`
 * and `Billed >= Allowed`) is balanced, sanitizes incomplete/unreconciled optional sub-breakdowns
 * (`Deductible / Coinsurance / Copay`) to `null` so optional breakdown noise never blocks auto-commit.
 */
export function sanitizeEobBreakdownForAutoCommit(
  input: EobArithmeticInput,
): EobArithmeticInput {
  const hasBreakdown =
    input.deductible_applied !== null ||
    input.coinsurance_applied !== null ||
    input.copay_applied !== null;

  if (!hasBreakdown) return input;

  const breakdownSum = roundCents(
    (input.deductible_applied ?? 0) +
      (input.coinsurance_applied ?? 0) +
      (input.copay_applied ?? 0),
  );

  if (Math.abs(roundCents(input.patient_responsibility - breakdownSum)) <= TOLERANCE) {
    return {
      ...input,
      deductible_applied: input.deductible_applied ?? 0,
      coinsurance_applied: input.coinsurance_applied ?? 0,
      copay_applied: input.copay_applied ?? 0,
    };
  }

  const coreBalanced =
    input.allowed_amount !== null &&
    input.insurance_paid !== null &&
    Math.abs(
      roundCents(input.allowed_amount - (input.insurance_paid + input.patient_responsibility)),
    ) <= TOLERANCE &&
    (input.billed_amount === null || input.billed_amount + TOLERANCE >= input.allowed_amount);

  if (coreBalanced) {
    return {
      ...input,
      deductible_applied: null,
      coinsurance_applied: null,
      copay_applied: null,
    };
  }

  return input;
}

export function validateEobArithmetic(input: EobArithmeticInput): EobValidationResult {
  const issues: EobValidationIssue[] = [];

  if (
    input.billed_amount !== null &&
    input.allowed_amount !== null &&
    input.billed_amount + TOLERANCE < input.allowed_amount
  ) {
    issues.push({
      field: 'allowed_amount',
      message: `Allowed ($${input.allowed_amount.toFixed(2)}) exceeds Billed ($${input.billed_amount.toFixed(2)}).`,
    });
  }

  if (input.allowed_amount !== null && input.insurance_paid !== null) {
    const sum = roundCents(input.insurance_paid + input.patient_responsibility);
    const diff = Math.abs(roundCents(input.allowed_amount - sum));
    if (diff > TOLERANCE) {
      issues.push({
        field: 'patient_responsibility',
        message: `Allowed ($${input.allowed_amount.toFixed(2)}) does not equal Insurance Paid ($${input.insurance_paid.toFixed(2)}) + Patient Responsibility ($${input.patient_responsibility.toFixed(2)}) = $${sum.toFixed(2)}.`,
      });
    }
  }

  const hasBreakdown =
    input.deductible_applied !== null ||
    input.coinsurance_applied !== null ||
    input.copay_applied !== null;

  if (hasBreakdown) {
    const breakdownSum = roundCents(
      (input.deductible_applied ?? 0) +
        (input.coinsurance_applied ?? 0) +
        (input.copay_applied ?? 0),
    );
    const diff = Math.abs(roundCents(input.patient_responsibility - breakdownSum));
    if (diff > TOLERANCE) {
      issues.push({
        field: 'patient_responsibility',
        message: `Patient Responsibility ($${input.patient_responsibility.toFixed(2)}) does not equal Deductible + Coinsurance + Copay ($${breakdownSum.toFixed(2)}).`,
        optionalBreakdownOnly: true,
      });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}
