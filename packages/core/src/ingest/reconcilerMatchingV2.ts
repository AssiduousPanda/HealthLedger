/**
 * Integer-cent entity matching, claim lineage (`00 -> 01`), bounded subset-sum,
 * and live reconciliation preview (`M4`, §7).
 */

import { extractClaimLineageRoot } from '../../../../src/lib/ai/eobParser';
import {
  looksLikeHealthSystemOrBillingEntity,
  providerSimilarityScore,
} from '../../../../src/lib/vault/visitMatcher';
import type { RowMutation, SqlValue } from '../recovery/offlineVault';
import type { EobClaimDraftV2, IngestParsedArtifactV2 } from './ingestTypesV2';

export interface ReconcilerSqlReader {
  queryAll<T extends Record<string, SqlValue>>(sql: string, params?: SqlValue[]): T[];
}

export interface StagedBlobRef {
  blobId: string;
  fileHmacHex: string;
  byteSize: number;
  paddedByteSize: number;
}

export interface ExistingExpenseRow extends Record<string, SqlValue> {
  id: string;
  person_id: string;
  service_start_date: string;
  payee_or_provider: string;
  canonical_claim_number: string | null;
  allowed_cents: number | null;
  base_obligation_cents: number;
  effective_obligation_cents: number;
  net_paid_cents: number;
  has_auto_copay_payment: number;
}

export interface SuggestedMatchPreview {
  mode: 'new_record' | 'claim_exact' | 'claim_lineage' | 'single_expense' | 'subset_sum' | 'plan_merge';
  label: string;
  expenseIds: string[];
  allocatedCents: number[];
  autoCopayPaymentIdsToUpgrade: string[];
  planIdToUpdate?: string;
  overpaymentNote?: string;
}

export interface BuildIngestWriteSetInput {
  db: ReconcilerSqlReader;
  artifact: IngestParsedArtifactV2;
  fileName: string;
  mimeType: string;
  sourceBlob: StagedBlobRef;
  ocrTokensBlob?: StagedBlobRef | null;
  linkMatches?: boolean;
  overrideExpenseIds?: string[];
  nowIso?: string;
  batchId?: string;
}

export interface BuildIngestWriteSetResult {
  importBatchId: string;
  commandType: string;
  writeSet: RowMutation[];
  summary: {
    insertedExpenses: number;
    insertedRevisions: number;
    insertedPayments: number;
    upgradedAutoCopayCount: number;
    insertedPlans: number;
    skippedDuplicates: number;
    predictedGrade: string;
  };
}

export function makeIngestUuid(): string {
  return crypto.randomUUID().toLowerCase();
}

export function loadActiveExpenses(db: ReconcilerSqlReader): ExistingExpenseRow[] {
  return db.queryAll<ExistingExpenseRow>(`
    SELECT e.id, e.person_id, e.service_start_date, e.payee_or_provider,
           e.canonical_claim_number, e.allowed_cents, e.base_obligation_cents,
           v.effective_obligation_cents, v.net_paid_cents,
           CASE WHEN EXISTS (
             SELECT 1 FROM payment_allocations pa
             JOIN payment_transactions pt ON pt.id = pa.payment_id
             WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL
               AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.is_auto_copay = 1
           ) THEN 1 ELSE 0 END AS has_auto_copay_payment
    FROM expenses e
    JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC, e.id ASC
  `);
}

export function loadAutoCopayPaymentsForExpense(
  db: ReconcilerSqlReader,
  expenseId: string,
): Array<{ payment_id: string; allocation_id: string; allocated_cents: number }> {
  return db.queryAll<{ payment_id: string; allocation_id: string; allocated_cents: number }>(
    `SELECT pt.id AS payment_id, pa.id AS allocation_id, pa.allocated_cents
     FROM payment_allocations pa
     JOIN payment_transactions pt ON pt.id = pa.payment_id
     WHERE pa.expense_id = ? AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.is_auto_copay = 1`,
    [expenseId],
  );
}

export function resolvePersonId(
  db: ReconcilerSqlReader,
  patientName: string,
  nowIso: string,
  writeSet: RowMutation[],
  createdByName: Map<string, string>,
): string {
  const clean = patientName.trim();
  const people = db.queryAll<{ id: string; display_name: string; relationship: string; aliases_json: string }>(
    `SELECT id, display_name, relationship, aliases_json FROM persons WHERE deleted_at IS NULL ORDER BY CASE WHEN relationship = 'self' THEN 0 ELSE 1 END, id ASC`,
  );
  if (clean && clean.toLowerCase() !== 'self') {
    const key = clean.toLowerCase();
    for (const p of people) {
      if (p.display_name.trim().toLowerCase() === key) return p.id;
      try {
        const aliases = JSON.parse(p.aliases_json || '[]') as unknown[];
        if (aliases.some((a) => typeof a === 'string' && a.trim().toLowerCase() === key)) {
          return p.id;
        }
      } catch {
        // ignore invalid JSON
      }
    }
    if (createdByName.has(key)) return createdByName.get(key)!;
    const tokenHit = people.find((p) => {
      const first = p.display_name.trim().toLowerCase().split(/\s+/)[0];
      return first.length >= 2 && key.startsWith(first);
    });
    if (tokenHit) return tokenHit.id;

    if (people.length === 0) {
      const newId = `per_${makeIngestUuid()}`;
      createdByName.set(key, newId);
      writeSet.push({
        op: 'insert',
        table: 'persons',
        pk: { id: newId },
        after: {
          id: newId,
          display_name: clean,
          relationship: 'self',
          tax_qualification_state: 'qualified',
          created_at: nowIso,
        },
      });
      return newId;
    }
  }
  if (people.length > 0) return people[0].id;
  const fallbackId = `per_${makeIngestUuid()}`;
  writeSet.push({
    op: 'insert',
    table: 'persons',
    pk: { id: fallbackId },
    after: {
      id: fallbackId,
      display_name: clean || 'Primary Member',
      relationship: 'self',
      tax_qualification_state: 'qualified',
      created_at: nowIso,
    },
  });
  return fallbackId;
}

export function findMatchingExpenseForClaim(
  expenses: readonly ExistingExpenseRow[],
  claim: EobClaimDraftV2,
): {
  row: ExistingExpenseRow;
  mode: 'claim_exact' | 'claim_lineage' | 'single_expense';
  incomingSupersedes: boolean;
  existingSupersedes: boolean;
} | null {
  const claimId = claim.claimId.trim().toLowerCase();
  if (claimId) {
    const exact = expenses.find((e) => (e.canonical_claim_number ?? '').trim().toLowerCase() === claimId);
    if (exact) {
      return { row: exact, mode: 'claim_exact', incomingSupersedes: false, existingSupersedes: false };
    }
  }
  const orig = claim.originalClaimId?.trim().toLowerCase();
  if (orig) {
    const byOrig = expenses.find((e) => (e.canonical_claim_number ?? '').trim().toLowerCase() === orig);
    if (byOrig) {
      return { row: byOrig, mode: 'claim_lineage', incomingSupersedes: true, existingSupersedes: false };
    }
  }
  const inLin = extractClaimLineageRoot(claim.claimId);
  if (inLin) {
    for (const e of expenses) {
      const exLin = extractClaimLineageRoot(e.canonical_claim_number);
      if (exLin && exLin.root === inLin.root) {
        return {
          row: e,
          mode: 'claim_lineage',
          incomingSupersedes: inLin.revision > exLin.revision,
          existingSupersedes: exLin.revision > inLin.revision,
        };
      }
    }
  }
  const pool = claimId ? expenses.filter((e) => !(e.canonical_claim_number ?? '').trim()) : expenses;
  const sameDate = pool.filter((e) => e.service_start_date === claim.serviceDate);
  for (const e of sameDate) {
    if (providerSimilarityScore(e.payee_or_provider, claim.provider) >= 0.5) {
      return { row: e, mode: 'single_expense', incomingSupersedes: false, existingSupersedes: false };
    }
  }
  return null;
}

export function findReceiptSubsetMatchesCents(
  expenses: readonly ExistingExpenseRow[],
  target: { paymentDate: string; payee: string; totalPaidCents: number },
): { expenseIds: string[]; allocatedCents: number[]; mode: 'single_expense' | 'subset_sum' } | null {
  if (target.totalPaidCents <= 0) return null;
  const payMs = Date.parse(target.paymentDate);

  const candidates = expenses
    .map((e) => {
      if (e.service_start_date > target.paymentDate) return null;
      const encMs = Date.parse(e.service_start_date);
      if (Number.isFinite(payMs) && Number.isFinite(encMs) && (payMs - encMs) / 86_400_000 > 240) {
        return null;
      }
      const matchable =
        Number(e.has_auto_copay_payment) === 1
          ? Number(e.effective_obligation_cents)
          : Math.max(0, Number(e.effective_obligation_cents) - Number(e.net_paid_cents));
      if (matchable <= 0) return null;
      const sim = providerSimilarityScore(e.payee_or_provider, target.payee);
      const sameProv = sim >= 0.35 || (looksLikeHealthSystemOrBillingEntity(target.payee) && sim > 0);
      return { row: e, matchable, sim, sameProv };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const exactSingles = candidates.filter((c) => Math.abs(c.matchable - target.totalPaidCents) <= 1);
  if (exactSingles.length === 1) {
    return {
      expenseIds: [exactSingles[0].row.id],
      allocatedCents: [target.totalPaidCents],
      mode: 'single_expense',
    };
  }
  if (exactSingles.length > 1) {
    const provHits = exactSingles.filter((c) => c.sameProv);
    if (provHits.length === 1) {
      return {
        expenseIds: [provHits[0].row.id],
        allocatedCents: [target.totalPaidCents],
        mode: 'single_expense',
      };
    }
  }

  const solveUnique = (pool: typeof candidates) => {
    if (pool.length < 2 || pool.length > 22) return null;
    const found: number[][] = [];
    const dfs = (start: number, chosen: number[], sum: number, sizeLimit: number) => {
      if (found.length > 1) return;
      if (chosen.length >= 2 && Math.abs(sum - target.totalPaidCents) <= 1) {
        found.push([...chosen]);
        return;
      }
      if (chosen.length >= sizeLimit || sum > target.totalPaidCents + 1) return;
      for (let i = start; i < pool.length; i++) {
        chosen.push(i);
        dfs(i + 1, chosen, sum + pool[i].matchable, sizeLimit);
        chosen.pop();
        if (found.length > 1) return;
      }
    };
    for (let sz = 2; sz <= Math.min(5, pool.length); sz++) {
      found.length = 0;
      dfs(0, [], 0, sz);
      if (found.length === 1) {
        const idxs = found[0];
        const amts = idxs.map((i) => pool[i].matchable);
        const sum = amts.reduce((a, b) => a + b, 0);
        const delta = target.totalPaidCents - sum;
        if (Math.abs(delta) <= 1 && amts.length > 0) {
          amts[amts.length - 1] += delta;
        }
        return {
          expenseIds: idxs.map((i) => pool[i].row.id),
          allocatedCents: amts,
          mode: 'subset_sum' as const,
        };
      }
    }
    return null;
  };

  const strictHit = solveUnique(candidates.filter((c) => c.sameProv));
  if (strictHit) return strictHit;
  if (looksLikeHealthSystemOrBillingEntity(target.payee)) {
    return solveUnique(candidates);
  }
  return null;
}

export function findMatchingPlan(
  db: ReconcilerSqlReader,
  planYear: number,
  carrierName: string,
  planName: string,
): string | undefined {
  const plans = db.queryAll<{ id: string; plan_year: number; carrier_name: string; plan_name: string }>(
    `SELECT id, plan_year, carrier_name, plan_name FROM insurance_plans WHERE deleted_at IS NULL AND plan_year = ?`,
    [planYear],
  );
  const cNorm = carrierName.toLowerCase().trim();
  const pNorm = planName.toLowerCase().trim();
  for (const p of plans) {
    const pc = p.carrier_name.toLowerCase().trim();
    const pn = p.plan_name.toLowerCase().trim();
    if (pc === cNorm && (pn === pNorm || pn.includes(pNorm) || pNorm.includes(pn))) {
      return p.id;
    }
  }
  return undefined;
}

export function previewIngestReconciliationV2(
  db: ReconcilerSqlReader,
  artifact: IngestParsedArtifactV2,
): SuggestedMatchPreview {
  if (artifact.kind === 'eob' && artifact.claims.length > 0) {
    const expenses = loadActiveExpenses(db);
    const active = artifact.claims.find((c) => !c.isSuperseded) ?? artifact.claims[0];
    const hit = findMatchingExpenseForClaim(expenses, active);
    if (hit) {
      return {
        mode: hit.mode,
        label:
          hit.mode === 'claim_lineage'
            ? hit.incomingSupersedes
              ? `Supersedes claim ${hit.row.canonical_claim_number ?? ''}`
              : `Older revision of ${hit.row.canonical_claim_number ?? ''}`
            : `Matches ${hit.row.payee_or_provider} (${hit.row.service_start_date})`,
        expenseIds: [hit.row.id],
        allocatedCents: [active.patientResponsibilityCents],
        autoCopayPaymentIdsToUpgrade: [],
      };
    }
    return {
      mode: 'new_record',
      label: `Create ${artifact.claims.filter((c) => !c.isSuperseded).length} encounter(s)`,
      expenseIds: [],
      allocatedCents: [],
      autoCopayPaymentIdsToUpgrade: [],
    };
  }

  if (artifact.kind === 'payment_receipt') {
    const expenses = loadActiveExpenses(db);
    const match = findReceiptSubsetMatchesCents(expenses, {
      paymentDate: artifact.paymentDate,
      payee: artifact.payee,
      totalPaidCents: artifact.totalPaidCents,
    });
    if (match) {
      const upgradeIds: string[] = [];
      for (const expId of match.expenseIds) {
        for (const auto of loadAutoCopayPaymentsForExpense(db, expId)) {
          upgradeIds.push(auto.payment_id);
        }
      }
      let overpaymentNote: string | undefined;
      if (match.expenseIds.length === 1) {
        const exp = expenses.find((e) => e.id === match.expenseIds[0]);
        if (exp && (exp.allowed_cents !== null || exp.canonical_claim_number)) {
          const excess = artifact.totalPaidCents - Number(exp.effective_obligation_cents);
          if (excess > 2) {
            overpaymentNote = `Check-in / receipt overpayment: Paid $${(artifact.totalPaidCents / 100).toFixed(2)} vs. EOB responsibility $${(Number(exp.effective_obligation_cents) / 100).toFixed(2)} (+$${(excess / 100).toFixed(2)} potential credit/refund).`;
          }
        }
      }
      return {
        mode: match.mode,
        label:
          match.mode === 'subset_sum'
            ? `Bundled match across ${match.expenseIds.length} encounters`
            : `Matches encounter (${match.expenseIds[0].slice(0, 12)})`,
        expenseIds: match.expenseIds,
        allocatedCents: match.allocatedCents,
        autoCopayPaymentIdsToUpgrade: Array.from(new Set(upgradeIds)),
        overpaymentNote,
      };
    }
  }

  if (artifact.kind === 'plan_document') {
    const existingId = findMatchingPlan(db, artifact.planYear, artifact.carrierName, artifact.planName);
    if (existingId) {
      return {
        mode: 'plan_merge',
        label: `Attach ${artifact.docRole.toUpperCase()} to existing ${artifact.planYear} ${artifact.planName}`,
        expenseIds: [],
        allocatedCents: [],
        autoCopayPaymentIdsToUpgrade: [],
        planIdToUpdate: existingId,
      };
    }
  }

  return {
    mode: 'new_record',
    label: 'Create new ledger record',
    expenseIds: [],
    allocatedCents: [],
    autoCopayPaymentIdsToUpgrade: [],
  };
}
