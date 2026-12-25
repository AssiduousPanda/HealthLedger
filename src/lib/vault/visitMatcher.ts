import {
  extractClaimLineageRoot,
  type PaymentReceiptAllocation,
} from '../ai/eobParser';
import {
  sanitizeEobBreakdownForAutoCommit,
  validateEobArithmetic,
} from '../ai/eobValidation';
import type {
  ClinicalEncounter,
  EncounterCategory,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';
import type { UpsertEncounterInput } from './records';

const CREDENTIAL_AND_SUFFIX_STOPWORDS = new Set([
  'md',
  'do',
  'pt',
  'dpt',
  'np',
  'pa',
  'pac',
  'rn',
  'dds',
  'dmd',
  'od',
  'dc',
  'lcsw',
  'phd',
  'psyd',
  'fnp',
  'aprn',
  'central',
  'billing',
  'office',
  'llc',
  'inc',
  'pc',
  'pllc',
  'ps',
  'corp',
  'ltd',
]);

export type VisitMatchReason =
  | 'claim_id'
  | 'claim_lineage'
  | 'date_and_provider'
  | 'date_and_amount'
  | 'sole_date_visit'
  | 'prior_unpaid_provider_amount';

export interface VisitMatchResult {
  encounter: ClinicalEncounter;
  reason: VisitMatchReason;
  score: number;
  incomingSupersedesExisting?: boolean;
  existingSupersedesIncoming?: boolean;
}

export interface SubsetSumMatchResult {
  encounters: ClinicalEncounter[];
  allocatedAmounts: number[];
}

export interface AutoCopaySpec {
  amount: number;
  receiptSerial: string;
  reason: 'front_desk_copay' | 'pharmacy_rx';
  notes: string;
}

export interface AutoCommitEvaluation {
  clean: boolean;
  issues: string[];
}

export const INFERRED_RECEIPT_DESCRIPTION_PREFIX = 'Inferred from payment receipt';
export const AUTO_COPAY_SERIAL_PREFIX = 'AUTO-COPAY:';
export const STANDING_RULE_SERIAL_PREFIX = 'STANDING-PAID:';

function roundCents(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Normalizes a provider or payee string by stripping punctuation, credentials,
 * billing suffixes, and collapsing whitespace.
 */
export function normalizeProviderName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/\bpa-c\b/g, 'pac')
    .replace(/[^a-z0-9\s]/g, ' ');

  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !CREDENTIAL_AND_SUFFIX_STOPWORDS.has(t));

  const meaningful =
    tokens.length >= 3 ? tokens.filter((t) => t.length > 1) : tokens;

  return meaningful.sort().join(' ');
}

function tokenizeNormalized(name: string): Set<string> {
  const norm = normalizeProviderName(name);
  if (!norm) return new Set();
  return new Set(norm.split(' ').filter(Boolean));
}

/**
 * Computes token similarity between two provider/payee names in [0, 1].
 */
export function providerSimilarityScore(a: string, b: string): number {
  const setA = tokenizeNormalized(a);
  const setB = tokenizeNormalized(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) overlap += 1;
  }
  if (overlap === 0) return 0;

  const union = new Set([...setA, ...setB]).size;
  const jaccard = overlap / union;
  const minContainment = overlap / Math.min(setA.size, setB.size);

  if (minContainment === 1 && Math.min(setA.size, setB.size) >= 2) {
    return Math.max(jaccard, 0.85);
  }
  return jaccard;
}

export function looksLikeHealthSystemOrBillingEntity(name: string): boolean {
  return /\b(?:billing|associates|medical\s+center|clinic|hospital|group|health|commonspirit|central|surgery\s+center|physical\s+therapy|foot\s+and\s+ankle|hand\s*,?\s*wrist|proliance)\b/i.test(
    name,
  );
}

/**
 * Finds an existing ClinicalEncounter matching a claim or receipt line, using:
 * 1) Exact claim_id
 * 1b) Root claim_id lineage (`E10020030000` <-> `E10020030001` or `originalClaimId`)
 * 2) Same service_date + normalized provider similarity >= 0.5 (yielding to exact amount match when target is a facility/system name)
 * 3) Same service_date + unique patient_responsibility amount match
 * 4) Sole visit on service_date when target looks like a billing office or existing visit was inferred
 * 5) Unique unpaid encounter <= paymentDate with exact amount match (`±$0.02`) for post-visit bill receipts that don't print service_date
 */
export function findMatchingEncounter(
  encounters: readonly ClinicalEncounter[],
  target: {
    serviceDate?: string;
    paymentDate?: string;
    provider?: string;
    amount?: number | null;
    claimId?: string | null;
    originalClaimId?: string | null;
    excludeEncounterIds?: ReadonlySet<string>;
  },
): VisitMatchResult | null {
  const pool = target.excludeEncounterIds
    ? encounters.filter((e) => !target.excludeEncounterIds!.has(e.id))
    : encounters;

  const targetClaim = target.claimId?.trim().toLowerCase();
  if (targetClaim) {
    const byClaim = pool.find(
      (enc) => enc.claim_id && enc.claim_id.trim().toLowerCase() === targetClaim,
    );
    if (byClaim) {
      return { encounter: byClaim, reason: 'claim_id', score: 1 };
    }
  }

  // 1b. Root claim-ID lineage (`00 -> 01` adjustments & explicit originalClaimId)
  const targetOrig = target.originalClaimId?.trim().toLowerCase();
  if (targetOrig) {
    const byOrig = pool.find(
      (enc) => enc.claim_id && enc.claim_id.trim().toLowerCase() === targetOrig,
    );
    if (byOrig) {
      return {
        encounter: byOrig,
        reason: 'claim_lineage',
        score: 0.98,
        incomingSupersedesExisting: true,
      };
    }
  }

  const targetLineage = extractClaimLineageRoot(target.claimId);
  if (targetLineage) {
    const byRoot = pool.find((enc) => {
      const encLin = extractClaimLineageRoot(enc.claim_id);
      return encLin !== null && encLin.root === targetLineage.root;
    });
    if (byRoot) {
      const existingLin = extractClaimLineageRoot(byRoot.claim_id)!;
      return {
        encounter: byRoot,
        reason: 'claim_lineage',
        score: 0.98,
        incomingSupersedesExisting: targetLineage.revision > existingLin.revision,
        existingSupersedesIncoming: existingLin.revision > targetLineage.revision,
      };
    }
  }

  const targetProv = target.provider?.trim() ?? '';
  const hasValidAmount =
    target.amount !== undefined &&
    target.amount !== null &&
    Number.isFinite(target.amount) &&
    target.amount > 0;

  // Guard: If the incoming document carries a claim_id and did NOT match an encounter
  // via exact claim_id (step 1) or claim_lineage (step 1b), never merge it into an
  // existing encounter that already has a different, non-lineage claim_id.
  // Encounters without a claim_id (e.g., inferred receipt placeholders) remain eligible.
  const compatiblePool = targetClaim
    ? pool.filter((enc) => !enc.claim_id || !enc.claim_id.trim())
    : pool;

  if (target.serviceDate) {
    const sameDate = compatiblePool.filter((enc) => enc.service_date === target.serviceDate);
    if (sameDate.length > 0) {
      // Check if an exact unique dollar match exists on sameDate when target is a generic facility/billing entity
      const exactAmtMatches = hasValidAmount
        ? sameDate.filter((enc) => Math.abs(enc.patient_responsibility - target.amount!) <= 0.02)
        : [];

      if (targetProv) {
        let bestEnc: ClinicalEncounter | null = null;
        let bestScore = 0;
        for (const enc of sameDate) {
          const score = providerSimilarityScore(enc.provider, targetProv);
          if (score >= 0.5 && score > bestScore) {
            bestScore = score;
            bestEnc = enc;
          }
        }
        if (bestEnc) {
          // If target is a hospital/system receipt (e.g. "Cascade General Medical Center" for a $12.50 lab visit with "Dr. Casey Lin")
          // and bestEnc has a totally different responsibility ($145.00) while exactAmtMatches uniquely identifies that $12.50 visit, prefer the exact amount match!
          if (
            hasValidAmount &&
            looksLikeHealthSystemOrBillingEntity(targetProv) &&
            Math.abs(bestEnc.patient_responsibility - target.amount!) > 0.02 &&
            exactAmtMatches.length === 1
          ) {
            return {
              encounter: exactAmtMatches[0],
              reason: 'date_and_amount',
              score: 0.88,
            };
          }
          return { encounter: bestEnc, reason: 'date_and_provider', score: bestScore };
        }
      }

      if (exactAmtMatches.length === 1) {
        return { encounter: exactAmtMatches[0], reason: 'date_and_amount', score: 0.75 };
      }

      if (sameDate.length === 1) {
        const sole = sameDate[0];
        const looksLikeBillingEntity =
          !targetProv || looksLikeHealthSystemOrBillingEntity(targetProv);
        const soleWasInferred =
          sole.service_description.startsWith(INFERRED_RECEIPT_DESCRIPTION_PREFIX) ||
          looksLikeHealthSystemOrBillingEntity(sole.provider);
        if (looksLikeBillingEntity || soleWasInferred) {
          return { encounter: sole, reason: 'sole_date_visit', score: 0.6 };
        }
      }
    }
  }

  // 5. Post-visit receipt correlation when the receipt prints only paymentDate (no serviceDate):
  // match a unique prior encounter (`service_date <= paymentDate`, within 210 days) whose unpaid balance (or responsibility) equals `target.amount` within ±$0.02
  const maxDate = target.paymentDate ?? target.serviceDate;
  if (hasValidAmount && maxDate && !target.claimId) {
    const maxMs = Date.parse(maxDate);
    const priorCandidates = pool.filter((enc) => {
      if (enc.service_date > maxDate) return false;
      const encMs = Date.parse(enc.service_date);
      if (Number.isFinite(maxMs) && Number.isFinite(encMs)) {
        const days = (maxMs - encMs) / (1000 * 60 * 60 * 24);
        if (days > 210) return false;
      }
      const unpaid = roundCents(enc.patient_responsibility - enc.substantiation.net_paid);
      return (
        Math.abs(unpaid - target.amount!) <= 0.02 ||
        (enc.substantiation.net_paid === 0 &&
          Math.abs(enc.patient_responsibility - target.amount!) <= 0.02)
      );
    });

    if (priorCandidates.length > 1 && targetProv) {
      const provFiltered = priorCandidates.filter(
        (enc) => providerSimilarityScore(enc.provider, targetProv) >= 0.35,
      );
      if (provFiltered.length === 1) {
        return {
          encounter: provFiltered[0],
          reason: 'prior_unpaid_provider_amount',
          score: 0.82,
        };
      }
    } else if (priorCandidates.length === 1) {
      const solePrior = priorCandidates[0];
      if (
        !targetProv ||
        providerSimilarityScore(solePrior.provider, targetProv) >= 0.35 ||
        looksLikeHealthSystemOrBillingEntity(targetProv)
      ) {
        return {
          encounter: solePrior,
          reason: 'prior_unpaid_provider_amount',
          score: 0.78,
        };
      }
    }
  }

  return null;
}

/**
 * Bounded Subset-Sum Matcher for un-itemized bundled portal receipts (2..5 encounters summing to totalPaid within ±$0.01,
 * e.g. $257.50 = $145.00 + $100.00 + $12.50). Considers unpaid balances as well as encounters currently holding only an AUTO-COPAY placeholder.
 */
export function findSubsetSumEncounterMatches(
  encounters: readonly ClinicalEncounter[],
  target: {
    paymentDate: string;
    payee: string;
    totalPaid: number;
    autoCopayEncounterIds?: ReadonlySet<string>;
    maxSubsetSize?: number;
  },
): SubsetSumMatchResult | null {
  const targetCents = Math.round(target.totalPaid * 100);
  if (targetCents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(target.paymentDate)) {
    return null;
  }
  const maxSubset = Math.min(5, Math.max(2, target.maxSubsetSize ?? 5));
  const payMs = Date.parse(target.paymentDate);

  const candidates: Array<{ enc: ClinicalEncounter; matchableCents: number; sameProv: boolean }> = [];
  for (const enc of encounters) {
    if (enc.service_date > target.paymentDate) continue;
    const encMs = Date.parse(enc.service_date);
    if (Number.isFinite(payMs) && Number.isFinite(encMs)) {
      const diffDays = (payMs - encMs) / (1000 * 60 * 60 * 24);
      if (diffDays > 240) continue;
    }

    const isAutoCopayOnly = target.autoCopayEncounterIds?.has(enc.id) ?? false;
    const remaining = isAutoCopayOnly
      ? enc.patient_responsibility
      : roundCents(enc.patient_responsibility - enc.substantiation.net_paid);
    const cents = Math.round(remaining * 100);
    if (cents <= 0 || cents > targetCents + 1) continue;

    const sameProv =
      providerSimilarityScore(enc.provider, target.payee) >= 0.35 ||
      (looksLikeHealthSystemOrBillingEntity(target.payee) &&
        looksLikeHealthSystemOrBillingEntity(enc.provider) &&
        providerSimilarityScore(enc.provider, target.payee) > 0);

    candidates.push({ enc, matchableCents: cents, sameProv });
  }

  if (candidates.length < 2) return null;

  const solveUniqueSubset = (
    pool: typeof candidates,
  ): SubsetSumMatchResult | null => {
    if (pool.length < 2 || pool.length > 22) return null;

    const matches: number[][] = [];
    function dfs(startIdx: number, chosen: number[], sumCents: number, sizeLimit: number) {
      if (matches.length > 1) return; // Ambiguous if >1 distinct subset matches at this size
      if (chosen.length >= 2 && Math.abs(sumCents - targetCents) <= 1) {
        matches.push([...chosen]);
        return;
      }
      if (chosen.length >= sizeLimit || sumCents > targetCents + 1) return;
      for (let i = startIdx; i < pool.length; i++) {
        chosen.push(i);
        dfs(i + 1, chosen, sumCents + pool[i].matchableCents, sizeLimit);
        chosen.pop();
        if (matches.length > 1) return;
      }
    }

    for (let sz = 2; sz <= Math.min(maxSubset, pool.length); sz++) {
      matches.length = 0;
      dfs(0, [], 0, sz);
      if (matches.length === 1) {
        const idxs = matches[0];
        const matchedEncs = idxs.map((i) => pool[i].enc);
        const rawAmts = idxs.map((i) => pool[i].matchableCents / 100);
        // Adjust final cent if ±$0.01 rounding occurred so sum(allocatedAmounts) === totalPaid
        const rawSum = roundCents(rawAmts.reduce((a, b) => a + b, 0));
        const delta = roundCents(target.totalPaid - rawSum);
        if (Math.abs(delta) <= 0.01 && rawAmts.length > 0) {
          rawAmts[rawAmts.length - 1] = roundCents(rawAmts[rawAmts.length - 1] + delta);
        }
        return {
          encounters: matchedEncs,
          allocatedAmounts: rawAmts,
        };
      }
    }
    return null;
  };

  // Try strict same-provider subset first
  const sameProvPool = candidates.filter((c) => c.sameProv);
  const strictRes = solveUniqueSubset(sameProvPool);
  if (strictRes) return strictRes;

  // For health-system / hospital portal receipts (where EOBs list individual attending clinicians), allow cross-clinician unique subset
  if (looksLikeHealthSystemOrBillingEntity(target.payee)) {
    return solveUniqueSubset(candidates);
  }

  return null;
}

/**
 * Computes a clear discrepancy note when a check-in copay or payment receipt exceeds the final EOB patient responsibility
 * (e.g. $30.00 check-in copay on 2025-03-27 vs. $1.00 final EOB responsibility -> +$29.00 overpayment).
 */
export function computeReceiptOverpaymentNote(
  paidAmount: number,
  encounter: Pick<ClinicalEncounter, 'patient_responsibility' | 'allowed_amount' | 'claim_id' | 'service_date' | 'provider'>,
): string | null {
  // Only flag overpayment when the encounter has an authoritative EOB (allowed_amount !== null or claim_id present)
  const hasAuthoritativeEob = encounter.allowed_amount !== null || Boolean(encounter.claim_id);
  if (!hasAuthoritativeEob) return null;

  const excess = roundCents(paidAmount - encounter.patient_responsibility);
  if (excess <= 0.02) return null;

  return `Check-in / receipt overpayment discrepancy: Paid $${paidAmount.toFixed(2)} vs. final EOB responsibility $${encounter.patient_responsibility.toFixed(2)} on ${encounter.service_date} (${encounter.provider}) — +$${excess.toFixed(2)} potential provider credit/refund (receipt governs cash paid; EOB governs responsibility).`;
}

/**
 * Determines whether an EOB encounter qualifies for automatic Grade B counter-copay / pharmacy auto-banking (`AUTO-COPAY:<claim_id>`).
 */
export function computeAutoCopaySpec(
  draft: Pick<
    UpsertEncounterInput,
    | 'category'
    | 'copay_applied'
    | 'patient_responsibility'
    | 'claim_id'
    | 'service_date'
    | 'provider'
  >,
): AutoCopaySpec | null {
  if (!Number.isFinite(draft.patient_responsibility) || draft.patient_responsibility <= 0) {
    return null;
  }

  const isRx = draft.category === 'rx';
  const copayAmt = draft.copay_applied ?? 0;

  if (!isRx && copayAmt <= 0) {
    return null;
  }

  const amount = isRx
    ? roundCents(draft.patient_responsibility)
    : roundCents(Math.min(copayAmt, draft.patient_responsibility));
  if (amount <= 0) return null;

  const key =
    draft.claim_id?.trim() || `${draft.service_date}:${normalizeProviderName(draft.provider)}`;
  const receiptSerial = `${AUTO_COPAY_SERIAL_PREFIX}${key}`;
  const reason: AutoCopaySpec['reason'] = isRx ? 'pharmacy_rx' : 'front_desk_copay';

  const notes = isRx
    ? `Auto-banked pharmacy prescription payment on fill date (${draft.service_date}). Automatically upgrades to Grade A if a pharmacy receipt is uploaded.`
    : `Auto-banked front-desk check-in copay ($${amount.toFixed(2)} on ${draft.service_date}). Automatically upgrades in-place to Grade A if a payment receipt is uploaded.`;

  return {
    amount,
    receiptSerial,
    reason,
    notes,
  };
}

/**
 * Finds an existing `AUTO-COPAY:` payment transaction linked to `encounterId` so an arriving real receipt
 * can upgrade/replace it in-place (Grade B -> Grade A) with zero double-counting.
 */
export function findAutoCopayPaymentToUpgrade(
  encounterId: string,
  payments: readonly PaymentTransaction[],
  allocations: readonly PaymentAllocationRow[],
): { payment: PaymentTransaction; allocation: PaymentAllocationRow } | null {
  const payMap = new Map<string, PaymentTransaction>();
  for (const p of payments) {
    if ((p.receipt_serial ?? '').startsWith(AUTO_COPAY_SERIAL_PREFIX)) {
      payMap.set(p.id, p);
    }
  }
  for (const alloc of allocations) {
    if (alloc.encounter_id !== encounterId) continue;
    const pay = payMap.get(alloc.payment_id);
    if (pay) {
      return { payment: pay, allocation: alloc };
    }
  }
  return null;
}

/**
 * Merges incoming EOB/claim details into an existing (receipt-inferred, earlier-revision `00`, or Annual Summary) visit
 * idempotently without duplicating rows or letting an older `00` revision overwrite a `01` reprocessed adjustment.
 */
export function mergeEobIntoExistingEncounter(
  existing: ClinicalEncounter,
  incoming: UpsertEncounterInput,
): UpsertEncounterInput {
  const existingLin = extractClaimLineageRoot(existing.claim_id);
  const incomingLin = extractClaimLineageRoot(incoming.claim_id);
  const existingIsNewerRevision =
    existingLin !== null &&
    incomingLin !== null &&
    existingLin.root === incomingLin.root &&
    existingLin.revision > incomingLin.revision;

  const existingIsPlaceholder = existing.service_description.startsWith(
    INFERRED_RECEIPT_DESCRIPTION_PREFIX,
  );

  // Keep the richer description when merging Annual Summary <-> individual EOB
  let serviceDescription: string;
  if (existingIsPlaceholder) {
    serviceDescription = incoming.service_description.trim() || existing.service_description;
  } else if (!incoming.service_description.trim()) {
    serviceDescription = existing.service_description;
  } else if (
    existing.service_description.length > incoming.service_description.length &&
    /\b\d{5}\b/.test(existing.service_description)
  ) {
    serviceDescription = existing.service_description;
  } else {
    serviceDescription = incoming.service_description.trim();
  }

  const category: EncounterCategory =
    existing.category === 'other' && incoming.category !== 'other'
      ? incoming.category
      : incoming.category !== 'other'
        ? incoming.category
        : existing.category;

  const mergedVisitSummary = existingIsNewerRevision
    ? existing.visit_summary || incoming.visit_summary?.trim() || ''
    : incoming.visit_summary?.trim() &&
        incoming.visit_summary.trim().length >= (existing.visit_summary?.length ?? 0)
      ? incoming.visit_summary.trim()
      : existing.visit_summary || incoming.visit_summary?.trim() || '';

  return {
    ...incoming,
    id: existing.id,
    plan_year: incoming.plan_year || existing.plan_year,
    service_date: existingIsNewerRevision
      ? existing.service_date
      : incoming.service_date || existing.service_date,
    patient_name: incoming.patient_name.trim() || existing.patient_name,
    relationship: incoming.relationship || existing.relationship,
    provider:
      incoming.provider.trim() && incoming.provider !== 'Unknown provider'
        ? incoming.provider
        : existing.provider,
    provider_address: incoming.provider_address || existing.provider_address,
    category,
    is_preventive: incoming.is_preventive || existing.is_preventive,
    cpt_codes: incoming.cpt_codes?.trim() || existing.cpt_codes,
    diagnosis_codes: incoming.diagnosis_codes?.trim() || existing.diagnosis_codes,
    service_description: serviceDescription,
    visit_summary: mergedVisitSummary,
    claim_id: existingIsNewerRevision
      ? existing.claim_id
      : incoming.claim_id?.trim() || existing.claim_id,
    billed_amount: existingIsNewerRevision
      ? existing.billed_amount
      : (incoming.billed_amount ?? existing.billed_amount),
    allowed_amount: existingIsNewerRevision
      ? existing.allowed_amount
      : (incoming.allowed_amount ?? existing.allowed_amount),
    insurance_paid: existingIsNewerRevision
      ? existing.insurance_paid
      : (incoming.insurance_paid ?? existing.insurance_paid),
    deductible_applied: existingIsNewerRevision
      ? existing.deductible_applied
      : (incoming.deductible_applied ?? existing.deductible_applied),
    coinsurance_applied: existingIsNewerRevision
      ? existing.coinsurance_applied
      : (incoming.coinsurance_applied ?? existing.coinsurance_applied),
    copay_applied: existingIsNewerRevision
      ? existing.copay_applied
      : (incoming.copay_applied ?? existing.copay_applied),
    patient_responsibility: existingIsNewerRevision
      ? existing.patient_responsibility
      : incoming.patient_responsibility,
    hsa_eligible: incoming.hsa_eligible,
    reimbursed_elsewhere: incoming.reimbursed_elsewhere ?? existing.reimbursed_elsewhere,
    other_reimbursement_source:
      incoming.other_reimbursement_source ?? existing.other_reimbursement_source ?? undefined,
    taken_as_itemized_deduction:
      incoming.taken_as_itemized_deduction ?? existing.taken_as_itemized_deduction,
    lmn_required: incoming.lmn_required ?? existing.lmn_required,
    manual_status_override: incoming.manual_status_override ?? existing.manual_status_override,
  };
}

/**
 * Checks whether a single scanned EOB/bill encounter draft is clean enough to auto-commit
 * during bulk queue scanning, returning concrete human-readable issues if not.
 */
export function evaluateEncounterForAutoCommit(
  draft: UpsertEncounterInput,
): AutoCommitEvaluation {
  const issues: string[] = [];

  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.service_date)) {
    issues.push('Missing or invalid service date');
  }
  const prov = draft.provider.trim();
  if (prov.length < 2 || /^unknown\s+provider$/i.test(prov)) {
    issues.push('Missing provider name');
  }
  if (!Number.isFinite(draft.patient_responsibility) || draft.patient_responsibility < 0) {
    issues.push('Patient responsibility must be zero or positive');
  }

  const hasFinancialSignal =
    (draft.billed_amount !== null && draft.billed_amount !== undefined) ||
    (draft.allowed_amount !== null && draft.allowed_amount !== undefined) ||
    (draft.insurance_paid !== null && draft.insurance_paid !== undefined) ||
    draft.patient_responsibility > 0;

  if (!hasFinancialSignal) {
    issues.push('No dollar figures detected on document');
  }

  const sanitizedArithInput = sanitizeEobBreakdownForAutoCommit({
    billed_amount: draft.billed_amount ?? null,
    allowed_amount: draft.allowed_amount ?? null,
    insurance_paid: draft.insurance_paid ?? null,
    deductible_applied: draft.deductible_applied ?? null,
    coinsurance_applied: draft.coinsurance_applied ?? null,
    copay_applied: draft.copay_applied ?? null,
    patient_responsibility: draft.patient_responsibility,
  });

  const arith = validateEobArithmetic(sanitizedArithInput);

  if (!arith.valid) {
    for (const issue of arith.issues) {
      issues.push(issue.message);
    }
  }

  return {
    clean: issues.length === 0,
    issues,
  };
}

/**
 * Evaluates a multi-claim draft (all selected/included claims) for auto-commit.
 */
export function evaluateMultiClaimForAutoCommit(
  claims: ReadonlyArray<{
    claimId: string;
    included: boolean;
    draft: Omit<
      UpsertEncounterInput,
      | 'plan_year'
      | 'relationship'
      | 'hsa_eligible'
      | 'taken_as_itemized_deduction'
      | 'lmn_required'
    >;
  }>,
): AutoCommitEvaluation {
  const included = claims.filter((c) => c.included);
  if (included.length === 0) {
    return {
      clean: false,
      issues: ['No active claims selected for import'],
    };
  }

  const issues: string[] = [];
  for (const entry of included) {
    const evalRes = evaluateEncounterForAutoCommit({
      ...entry.draft,
      plan_year: Number(entry.draft.service_date.slice(0, 4)) || new Date().getFullYear(),
      relationship: 'self',
      hsa_eligible: entry.draft.category !== 'premium',
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
    });
    if (!evalRes.clean) {
      for (const msg of evalRes.issues) {
        issues.push(`Claim ${entry.claimId}: ${msg}`);
      }
    }
  }

  return {
    clean: issues.length === 0,
    issues,
  };
}

/**
 * Evaluates a parsed payment receipt for auto-commit during bulk queue scanning.
 */
export function evaluatePaymentReceiptForAutoCommit(receipt: {
  paymentDate: string;
  payee: string;
  totalPaid: number;
  allocations: readonly PaymentReceiptAllocation[];
}): AutoCommitEvaluation {
  const issues: string[] = [];

  if (!/^\d{4}-\d{2}-\d{2}$/.test(receipt.paymentDate)) {
    issues.push('Missing or invalid payment date');
  }
  const payee = receipt.payee.trim();
  if (payee.length < 2 || /^medical\s+provider$/i.test(payee)) {
    issues.push('Missing payee / provider name');
  }
  if (!Number.isFinite(receipt.totalPaid) || receipt.totalPaid <= 0) {
    issues.push('Payment total must be greater than $0.00');
  }

  if (receipt.allocations.length > 0) {
    const badAlloc = receipt.allocations.some(
      (a) => !Number.isFinite(a.amount) || a.amount <= 0,
    );
    if (badAlloc) {
      issues.push('One or more itemized visit allocations have an invalid amount');
    }
    const allocSum = receipt.allocations.reduce((sum, a) => sum + a.amount, 0);
    if (Math.abs(allocSum - receipt.totalPaid) > 0.05) {
      issues.push(
        `Itemized visit sum ($${allocSum.toFixed(2)}) does not match receipt total ($${receipt.totalPaid.toFixed(2)})`,
      );
    }
  }

  return {
    clean: issues.length === 0,
    issues,
  };
}
