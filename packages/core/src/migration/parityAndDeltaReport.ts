/**
 * Two-Tier M2 Migration Verification Gate:
 *  - Tier 1: Raw Accounting Parity (diff === 0 across counts, cent sums, and blob bytes)
 *  - Tier 2: Rule-Upgrade Delta Report (every v1 -> v2 view delta explained by code)
 */

import type { SqliteDriver } from '../engine/sqliteDriver';
import {
  parseDollarsToCentsStrict,
  parseNullableDollarsToCentsStrict,
} from './decimal';
import type {
  ExpenseRuleDeltaEntry,
  ParityMetricCheck,
  RawAccountingParityReport,
  RuleUpgradeDeltaCode,
  RuleUpgradeDeltaReport,
  UnlinkedDistributionDeltaEntry,
  V1ToV2MigrationResult,
  V1VaultSnapshot,
} from './v1Types';

export interface V1BaselineRow {
  encounterId: string;
  serviceDate: string;
  patientResponsibilityCents: number;
  hsaEligible: boolean;
  takenAsItemizedDeduction: boolean;
  netPaidCents: number;
  paidWithHsaCents: number;
  hsaReimbursedCents: number;
  hsaReimbursableRemainingCents: number;
  hasItemizedReceipt: boolean;
  hasEob: boolean;
  hasPaymentProof: boolean;
  hasLmn: boolean;
  substantiationGrade: 'A' | 'B' | 'C';
  derivedStatus: string;
}

export function computeV1SubstantiationBaseline(
  snapshot: V1VaultSnapshot,
): Map<string, V1BaselineRow> {
  const map = new Map<string, V1BaselineRow>();

  if (snapshot.live_substantiation_rows && snapshot.live_substantiation_rows.length > 0) {
    for (const r of snapshot.live_substantiation_rows) {
      map.set(r.encounter_id, {
        encounterId: r.encounter_id,
        serviceDate: r.service_date,
        patientResponsibilityCents: parseDollarsToCentsStrict(r.patient_responsibility, 'v1.sub.patient_responsibility'),
        hsaEligible: Boolean(r.hsa_eligible),
        takenAsItemizedDeduction: Boolean(r.taken_as_itemized_deduction),
        netPaidCents: parseDollarsToCentsStrict(r.net_paid, 'v1.sub.net_paid'),
        paidWithHsaCents: parseDollarsToCentsStrict(r.paid_with_hsa_amount, 'v1.sub.paid_with_hsa_amount'),
        hsaReimbursedCents: parseDollarsToCentsStrict(r.hsa_reimbursed_amount, 'v1.sub.hsa_reimbursed_amount'),
        hsaReimbursableRemainingCents: parseDollarsToCentsStrict(r.hsa_reimbursable_remaining, 'v1.sub.hsa_reimbursable_remaining'),
        hasItemizedReceipt: Boolean(r.has_itemized_receipt),
        hasEob: Boolean(r.has_eob),
        hasPaymentProof: Boolean(r.has_payment_proof),
        hasLmn: Boolean(r.has_lmn),
        substantiationGrade: r.substantiation_grade,
        derivedStatus: r.derived_encounter_status,
      });
    }
    return map;
  }

  // Exact replica of v1 0003_refine_substantiation_grades.sql in integer cents for .hlvault.zip backups
  const paymentById = new Map(snapshot.payment_transactions.map((p) => [p.id, p]));
  const distByAllocId = new Map<string, number>();
  for (const line of snapshot.hsa_distribution_lines) {
    const amt = parseDollarsToCentsStrict(line.amount, 'v1.dist_line.amount');
    distByAllocId.set(line.allocation_id, (distByAllocId.get(line.allocation_id) ?? 0) + amt);
  }

  const docTypesByEncounter = new Map<string, Set<string>>();
  const addDoc = (encId: string, docType: string) => {
    let set = docTypesByEncounter.get(encId);
    if (!set) {
      set = new Set<string>();
      docTypesByEncounter.set(encId, set);
    }
    set.add(docType);
  };
  const allocsByPayment = new Map<string, string[]>();
  for (const a of snapshot.payment_allocations) {
    const list = allocsByPayment.get(a.payment_id) ?? [];
    list.push(a.encounter_id);
    allocsByPayment.set(a.payment_id, list);
  }
  for (const doc of snapshot.encrypted_documents) {
    if (doc.encounter_id) addDoc(doc.encounter_id, doc.doc_type);
    if (doc.payment_id) {
      for (const encId of allocsByPayment.get(doc.payment_id) ?? []) {
        addDoc(encId, doc.doc_type);
      }
    }
  }

  const allocSums = new Map<string, { netPaid: number; paidWithHsa: number; hsaReimbursed: number }>();
  for (const a of snapshot.payment_allocations) {
    const pay = paymentById.get(a.payment_id);
    if (!pay) continue;
    const amt = parseDollarsToCentsStrict(a.allocated_amount, 'v1.alloc.allocated_amount');
    const cur = allocSums.get(a.encounter_id) ?? { netPaid: 0, paidWithHsa: 0, hsaReimbursed: 0 };
    cur.netPaid += amt;
    if (pay.paid_directly_with_hsa) cur.paidWithHsa += amt;
    cur.hsaReimbursed += distByAllocId.get(a.id) ?? 0;
    allocSums.set(a.encounter_id, cur);
  }

  for (const enc of snapshot.clinical_encounters) {
    const resp = parseDollarsToCentsStrict(enc.patient_responsibility, 'v1.enc.patient_responsibility');
    const reimbElsewhere = parseDollarsToCentsStrict(enc.reimbursed_elsewhere, 'v1.enc.reimbursed_elsewhere');
    const totals = allocSums.get(enc.id) ?? { netPaid: 0, paidWithHsa: 0, hsaReimbursed: 0 };
    const docs = docTypesByEncounter.get(enc.id) ?? new Set<string>();
    const hasItemizedReceipt = docs.has('itemized_receipt');
    const hasEob = docs.has('eob');
    const hasPaymentProof = docs.has('payment_proof');
    const hasLmn = docs.has('lmn');

    const hsaReimbursableRemainingCents =
      !enc.hsa_eligible || enc.taken_as_itemized_deduction
        ? 0
        : Math.max(0, totals.netPaid - totals.paidWithHsa - totals.hsaReimbursed - reimbElsewhere);

    let substantiationGrade: 'A' | 'B' | 'C';
    if (enc.lmn_required === 'yes' && !hasLmn) {
      substantiationGrade = 'C';
    } else if ((hasEob || hasItemizedReceipt) && hasPaymentProof) {
      substantiationGrade = 'A';
    } else if (hasEob || hasItemizedReceipt || hasPaymentProof || enc.is_historical_backfill) {
      substantiationGrade = 'B';
    } else {
      substantiationGrade = 'C';
    }

    let derivedStatus: string;
    if (enc.manual_status_override) derivedStatus = enc.manual_status_override;
    else if (enc.allowed_amount === null && !hasEob) derivedStatus = 'awaiting_eob';
    else if (totals.netPaid >= resp) derivedStatus = 'paid_in_full';
    else derivedStatus = 'balance_due';

    map.set(enc.id, {
      encounterId: enc.id,
      serviceDate: enc.service_date,
      patientResponsibilityCents: resp,
      hsaEligible: Boolean(enc.hsa_eligible),
      takenAsItemizedDeduction: Boolean(enc.taken_as_itemized_deduction),
      netPaidCents: totals.netPaid,
      paidWithHsaCents: totals.paidWithHsa,
      hsaReimbursedCents: totals.hsaReimbursed,
      hsaReimbursableRemainingCents,
      hasItemizedReceipt,
      hasEob,
      hasPaymentProof,
      hasLmn,
      substantiationGrade,
      derivedStatus,
    });
  }
  return map;
}

function queryNumber(db: SqliteDriver, sql: string): number {
  const row = db.queryOne(sql) as { v?: number | bigint | null } | undefined;
  return Number(row?.v ?? 0);
}

function sumNullable(values: Array<number | string | null | undefined>, field: string): number {
  let total = 0;
  for (const v of values) {
    const parsed = parseNullableDollarsToCentsStrict(v, field);
    if (parsed !== null) total += parsed;
  }
  return total;
}

export function computeRawAccountingParity(params: {
  snapshot: V1VaultSnapshot;
  db: SqliteDriver;
  standalonePlanDocsCount: number;
  v1PlaintextBlobBytes: number;
  v2ManifestBlobCount: number;
  v2ManifestBlobBytes: number;
}): RawAccountingParityReport {
  const { snapshot, db } = params;
  const checks: ParityMetricCheck[] = [];
  const push = (name: string, v1Value: number, v2Value: number) => {
    checks.push({ name, v1Value, v2Value, diff: v2Value - v1Value });
  };

  // Row counts
  push('count.expenses', snapshot.clinical_encounters.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('count.payment_transactions', snapshot.payment_transactions.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM payment_transactions'));
  push('count.payment_allocations', snapshot.payment_allocations.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM payment_allocations WHERE deleted_at IS NULL'));
  push('count.hsa_distributions', snapshot.hsa_distributions.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM hsa_distributions WHERE deleted_at IS NULL'));
  push('count.hsa_distribution_lines', snapshot.hsa_distribution_lines.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM hsa_distribution_lines WHERE deleted_at IS NULL'));
  push(
    'count.documents',
    snapshot.encrypted_documents.length + params.standalonePlanDocsCount,
    queryNumber(db, 'SELECT COUNT(*) AS v FROM documents WHERE deleted_at IS NULL'),
  );
  push('count.insurance_plans', snapshot.insurance_plans.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM insurance_plans WHERE deleted_at IS NULL'));
  push('count.connected_portals', snapshot.connected_portals.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM connected_portals WHERE deleted_at IS NULL'));
  push('count.longitudinal_metrics', snapshot.longitudinal_metrics.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM longitudinal_metrics WHERE deleted_at IS NULL'));
  push('count.local_ai_insights', snapshot.local_ai_insights.length, queryNumber(db, 'SELECT COUNT(*) AS v FROM local_ai_insights WHERE deleted_at IS NULL'));

  // Exact integer-cent accounting sums
  const v1Resp = sumNullable(snapshot.clinical_encounters.map((e) => e.patient_responsibility), 'enc.patient_responsibility');
  push('cents.expenses.base_obligation', v1Resp, queryNumber(db, 'SELECT COALESCE(SUM(base_obligation_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.view.effective_obligation', v1Resp, queryNumber(db, 'SELECT COALESCE(SUM(effective_obligation_cents),0) AS v FROM v_expense_substantiation'));
  push('cents.expenses.billed', sumNullable(snapshot.clinical_encounters.map((e) => e.billed_amount), 'enc.billed_amount'), queryNumber(db, 'SELECT COALESCE(SUM(billed_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.allowed', sumNullable(snapshot.clinical_encounters.map((e) => e.allowed_amount), 'enc.allowed_amount'), queryNumber(db, 'SELECT COALESCE(SUM(allowed_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.insurance_paid', sumNullable(snapshot.clinical_encounters.map((e) => e.insurance_paid), 'enc.insurance_paid'), queryNumber(db, 'SELECT COALESCE(SUM(insurance_paid_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.deductible', sumNullable(snapshot.clinical_encounters.map((e) => e.deductible_applied), 'enc.deductible_applied'), queryNumber(db, 'SELECT COALESCE(SUM(deductible_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.coinsurance', sumNullable(snapshot.clinical_encounters.map((e) => e.coinsurance_applied), 'enc.coinsurance_applied'), queryNumber(db, 'SELECT COALESCE(SUM(coinsurance_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.copay', sumNullable(snapshot.clinical_encounters.map((e) => e.copay_applied), 'enc.copay_applied'), queryNumber(db, 'SELECT COALESCE(SUM(copay_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));
  push('cents.expenses.reimbursed_elsewhere', sumNullable(snapshot.clinical_encounters.map((e) => e.reimbursed_elsewhere), 'enc.reimbursed_elsewhere'), queryNumber(db, 'SELECT COALESCE(SUM(reimbursed_elsewhere_cents),0) AS v FROM expenses WHERE deleted_at IS NULL'));

  push('cents.payments.total_paid', sumNullable(snapshot.payment_transactions.map((p) => p.total_paid), 'pay.total_paid'), queryNumber(db, 'SELECT COALESCE(SUM(total_paid_cents),0) AS v FROM payment_transactions'));
  push('cents.allocations.allocated', sumNullable(snapshot.payment_allocations.map((a) => a.allocated_amount), 'alloc.allocated_amount'), queryNumber(db, 'SELECT COALESCE(SUM(allocated_cents),0) AS v FROM payment_allocations WHERE deleted_at IS NULL'));
  push('cents.distributions.total', sumNullable(snapshot.hsa_distributions.map((d) => d.total_amount), 'dist.total_amount'), queryNumber(db, 'SELECT COALESCE(SUM(total_cents),0) AS v FROM hsa_distributions WHERE deleted_at IS NULL'));
  push('cents.dist_lines.amount', sumNullable(snapshot.hsa_distribution_lines.map((l) => l.amount), 'dist_line.amount'), queryNumber(db, 'SELECT COALESCE(SUM(amount_cents),0) AS v FROM hsa_distribution_lines WHERE deleted_at IS NULL'));

  push('cents.plans.monthly_premium', sumNullable(snapshot.insurance_plans.map((p) => p.monthly_premium), 'plan.monthly_premium'), queryNumber(db, 'SELECT COALESCE(SUM(monthly_premium_cents),0) AS v FROM insurance_plans WHERE deleted_at IS NULL'));
  push('cents.plans.deductible_ind', sumNullable(snapshot.insurance_plans.map((p) => p.annual_deductible_individual), 'plan.annual_deductible_individual'), queryNumber(db, 'SELECT COALESCE(SUM(annual_deductible_ind_cents),0) AS v FROM insurance_plans WHERE deleted_at IS NULL'));
  push('cents.plans.oop_max_ind', sumNullable(snapshot.insurance_plans.map((p) => p.oop_max_individual), 'plan.oop_max_individual'), queryNumber(db, 'SELECT COALESCE(SUM(oop_max_ind_cents),0) AS v FROM insurance_plans WHERE deleted_at IS NULL'));

  // Blob integrity parity
  push('count.blobs', snapshot.encrypted_documents.length + params.standalonePlanDocsCount, params.v2ManifestBlobCount);
  push('bytes.blobs_plaintext', params.v1PlaintextBlobBytes, params.v2ManifestBlobBytes);

  const failedChecks = checks.filter((c) => c.diff !== 0);
  return {
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
  };
}

export function computeRuleUpgradeDeltaReport(params: {
  snapshot: V1VaultSnapshot;
  db: SqliteDriver;
  effectiveEstablishedDate: string;
  voidedStandaloneRefundPaymentIds: Set<string>;
}): RuleUpgradeDeltaReport {
  const { snapshot, db } = params;
  const baseline = computeV1SubstantiationBaseline(snapshot);

  const householdNotices: RuleUpgradeDeltaCode[] = [];
  if (!snapshot.household.hsa_establishment_date) {
    householdNotices.push('MISSING_V1_HSA_ESTABLISHMENT_DATE_DEFAULTED');
  }
  if (snapshot.omittedTables.length > 0) {
    householdNotices.push('LEGACY_ZIP_OMITTED_PHASE3_4_TABLES');
  }

  const pendingPaymentIds = new Set(
    snapshot.payment_transactions.filter((p) => p.payment_status === 'pending').map((p) => p.id),
  );
  const encIdsWithPendingPay = new Set<string>();
  const encIdsWithVoidedRefund = new Set<string>();
  const encIdsWithAutoCopay = new Set<string>();
  const encIdsWithDirectHsaCard = new Set<string>();
  const payById = new Map(snapshot.payment_transactions.map((p) => [p.id, p]));

  for (const alloc of snapshot.payment_allocations) {
    const pay = payById.get(alloc.payment_id);
    if (!pay) continue;
    if (pendingPaymentIds.has(pay.id)) encIdsWithPendingPay.add(alloc.encounter_id);
    if (params.voidedStandaloneRefundPaymentIds.has(pay.id)) encIdsWithVoidedRefund.add(alloc.encounter_id);
    if (pay.receipt_serial?.startsWith('AUTO-COPAY:')) encIdsWithAutoCopay.add(alloc.encounter_id);
    if (pay.paid_directly_with_hsa) encIdsWithDirectHsaCard.add(alloc.encounter_id);
  }

  const encById = new Map(snapshot.clinical_encounters.map((e) => [e.id, e]));
  const v2Rows = db.queryAll(`SELECT * FROM v_expense_substantiation ORDER BY expense_id ASC`);

  const codeCounts: Partial<Record<RuleUpgradeDeltaCode, number>> = {};
  const bump = (code: RuleUpgradeDeltaCode) => {
    codeCounts[code] = (codeCounts[code] ?? 0) + 1;
  };
  for (const notice of householdNotices) bump(notice);

  const expenseDeltas: ExpenseRuleDeltaEntry[] = [];
  const unexplainedExpenseDeltas: ExpenseRuleDeltaEntry[] = [];

  for (const r of v2Rows) {
    const expenseId = String(r.expense_id);
    const v1 = baseline.get(expenseId);
    const enc = encById.get(expenseId);
    if (!v1 || !enc) continue;

    const v2Avail = Number(r.available_to_reimburse_cents ?? 0);
    const v2Grade = String(r.substantiation_grade);
    const v2Status = String(r.derived_expense_status);
    const v2Over = Number(r.over_reimbursed_cents ?? 0);
    const v2Card = Number(r.nonqualified_hsa_card_spend_cents ?? 0);
    const v2NetPaid = Number(r.net_paid_cents ?? 0);
    const v2EffOblig = Number(r.effective_obligation_cents ?? 0);

    const changed =
      v2Avail !== v1.hsaReimbursableRemainingCents ||
      v2Grade !== v1.substantiationGrade ||
      v2Status !== v1.derivedStatus ||
      v2Over > 0 ||
      v2Card > 0;
    if (!changed) continue;

    const reasonCodes: RuleUpgradeDeltaCode[] = [];

    if (v1.substantiationGrade === 'A' && v2Grade === 'B' && v1.hasPaymentProof) {
      reasonCodes.push('PROOF_AMOUNT_NULL_CAPS_AT_B');
    }
    if (v1.substantiationGrade === 'C' && v2Grade === 'B' && (v1.hasEob || v1.hasItemizedReceipt || v1.hasPaymentProof)) {
      reasonCodes.push('SINGLE_AUTHORITATIVE_DOC_UPGRADED_TO_B');
    }
    if (v2Grade === 'B_AUTO' && encIdsWithAutoCopay.has(expenseId)) {
      reasonCodes.push('AUTO_COPAY_GRADED_B_AUTO');
    }
    if (enc.service_date < params.effectiveEstablishedDate) {
      reasonCodes.push('PRE_HSA_ESTABLISHMENT_DATE');
    }
    if (v2Status === 'overpaid_credit_due' && v1.derivedStatus === 'paid_in_full' && v2NetPaid > v2EffOblig) {
      reasonCodes.push('OVERPAID_CREDIT_DUE_STATUS');
    }
    if (enc.category === 'premium' && v1.derivedStatus === 'awaiting_eob' && v2Status !== 'awaiting_eob') {
      reasonCodes.push('PREMIUM_EXPENSE_KIND_NO_EOB_WAIT');
    }
    if (encIdsWithVoidedRefund.has(expenseId)) {
      reasonCodes.push('STANDALONE_REFUNDED_PAYMENT_VOIDED');
    }
    if (encIdsWithPendingPay.has(expenseId)) {
      reasonCodes.push('PENDING_PAYMENT_EXCLUDED_FROM_NET_PAID');
    }
    if (v2Card > 0 && encIdsWithDirectHsaCard.has(expenseId)) {
      reasonCodes.push('DIRECT_HSA_CARD_PRE_ESTABLISHMENT_OR_INELIGIBLE');
    }
    if (v2Over > 0) {
      reasonCodes.push('OVER_REIMBURSED_EXPENSE_ALERT');
    }

    for (const code of reasonCodes) bump(code);

    const entry: ExpenseRuleDeltaEntry = {
      expenseId,
      serviceDate: enc.service_date,
      v1AvailableCents: v1.hsaReimbursableRemainingCents,
      v2AvailableCents: v2Avail,
      v1Grade: v1.substantiationGrade,
      v2Grade,
      v1Status: v1.derivedStatus,
      v2Status,
      v2OverReimbursedCents: v2Over,
      v2NonqualifiedCardCents: v2Card,
      reasonCodes,
    };
    expenseDeltas.push(entry);
    if (reasonCodes.length === 0) {
      unexplainedExpenseDeltas.push(entry);
    }
  }

  const distAuditRows = db.queryAll(
    `SELECT distribution_id, distribution_date, total_cents, net_allocated_lines_cents, unsubstantiated_distribution_cents
     FROM v_hsa_distribution_audit
     WHERE unsubstantiated_distribution_cents > 0
     ORDER BY distribution_date ASC, distribution_id ASC`,
  );
  const unlinkedDistributions: UnlinkedDistributionDeltaEntry[] = distAuditRows.map((d) => {
    bump('UNLINKED_DISTRIBUTION_BALANCE');
    return {
      distributionId: String(d.distribution_id),
      distributionDate: String(d.distribution_date),
      totalCents: Number(d.total_cents ?? 0),
      netAllocatedLinesCents: Number(d.net_allocated_lines_cents ?? 0),
      unsubstantiatedDistributionCents: Number(d.unsubstantiated_distribution_cents ?? 0),
    };
  });

  const sumRow = db.queryOne(`SELECT * FROM v_household_hsa_summary`) ?? {};
  return {
    householdNotices,
    codeCounts,
    expenseDeltas,
    unexplainedExpenseDeltas,
    unlinkedDistributions,
    v2HouseholdSummary: {
      totalAvailableToReimburseCents: Number(sumRow.total_available_to_reimburse_cents ?? 0),
      totalExpenseOverReimbursedCents: Number(sumRow.total_expense_over_reimbursed_cents ?? 0),
      totalUnlinkedDistributionCents: Number(sumRow.total_unlinked_distribution_cents ?? 0),
      totalNonqualifiedHsaCardSpendCents: Number(sumRow.total_nonqualified_hsa_card_spend_cents ?? 0),
      totalActionableHsaAlertCents: Number(sumRow.total_actionable_hsa_alert_cents ?? 0),
    },
  };
}

export function formatMigrationReportMarkdown(result: V1ToV2MigrationResult): string {
  const lines: string[] = [
    '# HealthLedger Vault — v1 → v2 Migration Report (M2)',
    '',
    `- **Source Mode:** \`${result.sourceMode}\``,
    `- **Genesis Checkpoint:** \`${result.checkpointFile}\` (\`seq = 0\`)`,
    `- **Genesis Hash:** \`${result.genesisCommandHash}\``,
    `- **Tier 1 Raw Accounting Parity:** **${result.parityReport.passed ? 'PASS (diff = 0)' : 'FAIL'}** (${result.parityReport.checks.length} checks)`,
    `- **Tier 2 Unexplained Deltas:** **${result.deltaReport.unexplainedExpenseDeltas.length}**`,
    `- **Persons Created:** ${result.createdPersons.length} (${result.createdPersons.map((p) => p.relationship).join(', ')})`,
    `- **HSA Accounts Created:** ${result.createdHsaAccounts.length}`,
    `- **Resealed Pending Inbox Items (Kind=4 X25519):** ${result.resealedPendingInboxItems.length}`,
    '',
    '## Tier 1 — Raw Accounting Parity',
    '',
    '| Metric | v1 | v2 | Diff |',
    '|---|---:|---:|---:|',
  ];
  for (const c of result.parityReport.checks) {
    lines.push(`| \`${c.name}\` | ${c.v1Value} | ${c.v2Value} | ${c.diff} |`);
  }

  lines.push('', '## Tier 2 — Rule-Upgrade Delta Summary', '');
  const codes = Object.entries(result.deltaReport.codeCounts);
  if (codes.length === 0) {
    lines.push('- Zero rule-upgrade deltas.');
  } else {
    for (const [code, count] of codes) {
      lines.push(`- \`${code}\`: **${count}**`);
    }
  }

  const s = result.deltaReport.v2HouseholdSummary;
  lines.push(
    '',
    '## v2 Household HSA Summary (cents)',
    '',
    `- Available to reimburse: \`${s.totalAvailableToReimburseCents}\``,
    `- Expense over-reimbursed: \`${s.totalExpenseOverReimbursedCents}\``,
    `- Unlinked distributions: \`${s.totalUnlinkedDistributionCents}\``,
    `- Nonqualified HSA card spend: \`${s.totalNonqualifiedHsaCardSpendCents}\``,
    `- Total actionable alerts: \`${s.totalActionableHsaAlertCents}\``,
  );

  // PHI-free per-expense rule-upgrade delta breakdown (capped at 200 rows; no names/providers/descriptions/claims)
  if (result.deltaReport.expenseDeltas.length > 0) {
    const MAX_DELTA_ROWS = 200;
    const shown = result.deltaReport.expenseDeltas.slice(0, MAX_DELTA_ROWS);
    lines.push(
      '',
      '## Per-Expense Rule-Upgrade Deltas (PHI-Free)',
      '',
      '| Expense ID | Service Date | Grade (v1 → v2) | Status (v1 → v2) | Available ¢ (v1 → v2) | Over-Reimb ¢ | Nonqual Card ¢ | Reason Codes |',
      '|---|---|---|---|---|---:|---:|---|',
    );
    for (const d of shown) {
      lines.push(
        `| \`${d.expenseId}\` | ${d.serviceDate} | ${d.v1Grade} → ${d.v2Grade} | ${d.v1Status} → ${d.v2Status} | ${d.v1AvailableCents} → ${d.v2AvailableCents} | ${d.v2OverReimbursedCents} | ${d.v2NonqualifiedCardCents} | ${d.reasonCodes.map((c) => `\`${c}\``).join(', ')} |`,
      );
    }
    if (result.deltaReport.expenseDeltas.length > MAX_DELTA_ROWS) {
      lines.push(
        '',
        `_Showing first ${MAX_DELTA_ROWS} of ${result.deltaReport.expenseDeltas.length} delta rows._`,
      );
    }
  }

  if (result.deltaReport.unlinkedDistributions.length > 0) {
    lines.push(
      '',
      '## Unlinked Distributions (PHI-Free)',
      '',
      '| Distribution ID | Date | Total ¢ | Allocated ¢ | Unsubstantiated ¢ |',
      '|---|---|---:|---:|---:|',
    );
    for (const u of result.deltaReport.unlinkedDistributions) {
      lines.push(
        `| \`${u.distributionId}\` | ${u.distributionDate} | ${u.totalCents} | ${u.netAllocatedLinesCents} | ${u.unsubstantiatedDistributionCents} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}
