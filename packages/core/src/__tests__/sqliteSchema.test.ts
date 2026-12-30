import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SCHEMA_USER_VERSION, SQLITE_V2_DDL } from '../index';

const T = '2026-01-01T00:00:00Z';

function ins(db: DatabaseSync, table: string, obj: Record<string, unknown>) {
  const keys = Object.keys(obj);
  db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(
    ...keys.map((k) => obj[k] as string | number | bigint | Uint8Array | null),
  );
}

function seedBase(db: DatabaseSync, openedDate = '2025-01-01', personOverrides: Record<string, unknown> = {}) {
  ins(db, 'persons', { id: 'per1', display_name: 'Alice', relationship: 'self', created_at: T, ...personOverrides });
  ins(db, 'hsa_accounts', {
    id: 'hsa1',
    owner_person_id: 'per1',
    custodian_name: 'Fidelity',
    opened_date: openedDate,
    effective_established_date: openedDate,
    created_at: T,
  });
}

function addExpense(db: DatabaseSync, overrides: Record<string, unknown> = {}) {
  ins(db, 'expenses', {
    id: 'e1',
    person_id: 'per1',
    plan_year: 2026,
    service_start_date: '2026-03-01',
    service_end_date: '2026-03-01',
    expense_incurred_date: '2026-03-01',
    payee_or_provider: 'Clinic',
    expense_kind: 'medical_claim',
    category: 'doctor_clinic',
    description: 'Office visit',
    allowed_cents: 10000,
    base_obligation_cents: 10000,
    hsa_eligibility: 'eligible',
    created_at: T,
    updated_at: T,
    ...overrides,
  });
}

function addPayment(db: DatabaseSync, id: string, amt: number, expenseId = 'e1', overrides: Record<string, unknown> = {}, allocOverrides: Record<string, unknown> = {}) {
  ins(db, 'payment_transactions', {
    id,
    payment_date: '2026-03-02',
    payee: 'Clinic',
    total_paid_cents: amt,
    import_source: 'manual',
    created_at: T,
    ...overrides,
  });
  ins(db, 'payment_allocations', {
    id: `a_${id}_${expenseId}`,
    payment_id: id,
    expense_id: expenseId,
    allocation_type: amt >= 0 ? 'payment' : 'refund',
    allocated_cents: amt,
    created_at: T,
    ...allocOverrides,
  });
}

function addDist(db: DatabaseSync, id: string, amt: number, lines: Array<Record<string, unknown>>, hsaAccountId = 'hsa1', overrides: Record<string, unknown> = {}) {
  ins(db, 'hsa_distributions', {
    id,
    hsa_account_id: hsaAccountId,
    tax_year: 2026,
    distribution_date: '2026-05-01',
    total_cents: amt,
    created_at: T,
    ...overrides,
  });
  for (const line of lines) {
    ins(db, 'hsa_distribution_lines', {
      id: line.id,
      distribution_id: id,
      expense_id: line.expense_id,
      expense_item_id: line.expense_item_id ?? null,
      allocation_id: line.allocation_id ?? null,
      amount_cents: line.amount_cents,
      created_at: T,
    });
  }
}

function addDoc(db: DatabaseSync, id: string, docType: string, linkTargetType: string, linkTargetId: string, extra: Record<string, unknown> = {}) {
  ins(db, 'documents', {
    id,
    blob_id: `blob_${id}`,
    file_hmac: `hmac_${id}`,
    doc_type: docType,
    standardized_filename: `${id}.pdf`,
    original_filename: `${id}.pdf`,
    mime_type: 'application/pdf',
    byte_size: 100,
    padded_byte_size: 65536,
    created_at: T,
    ...extra,
  });
  ins(db, 'document_links', {
    id: `dl_${id}_${linkTargetType}_${linkTargetId}`,
    document_id: id,
    target_type: linkTargetType,
    target_id: linkTargetId,
  });
}

function qAll(db: DatabaseSync): Array<Record<string, number | string | null>> {
  return db
    .prepare(
      `SELECT expense_id, effective_obligation_cents, effective_reimbursed_elsewhere_cents,
              net_paid_cents, net_hsa_reimbursed_cents,
              available_to_reimburse_cents, over_reimbursed_cents, nonqualified_hsa_card_spend_cents,
              taxed_nonqualified_cents, hsa_reimbursable_balance_cents, has_stale_cob_warning,
              is_tax_qualified_patient, substantiation_grade, derived_expense_status
       FROM v_expense_substantiation ORDER BY expense_id`,
    )
    .all() as Array<Record<string, number | string | null>>;
}

const tests: Array<[string, (db: DatabaseSync) => void]> = [
  ['T1 pre-establishment service', (db) => {
    seedBase(db, '2027-01-01'); addExpense(db); addPayment(db, 'p1', 10000);
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.over_reimbursed_cents, 0);
  }],
  ['T2 pending payment', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000, 'e1', { payment_status: 'pending' });
    const [r] = qAll(db);
    assert.equal(r.net_paid_cents, 0);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.derived_expense_status, 'balance_due');
  }],
  ['T3 reverted batch (no HSA draw)', (db) => {
    seedBase(db);
    ins(db, 'import_batches', { id: 'b1', source_type: 'csv', description: 'b', created_at: T });
    addExpense(db, { import_batch_id: 'b1' });
    addPayment(db, 'p1', 10000, 'e1', { import_batch_id: 'b1' });
    db.prepare('UPDATE import_batches SET reverted_at = ? WHERE id = ?').run(T, 'b1');
    assert.equal(qAll(db).length, 0);
  }],
  ['T4 soft-deleted distribution', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    db.prepare('UPDATE hsa_distributions SET deleted_at = ? WHERE id = ?').run(T, 'd1');
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 10000);
    assert.equal(r.net_hsa_reimbursed_cents, 0);
  }],
  ['T5 ineligible after reimbursement', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    db.prepare("UPDATE expenses SET hsa_eligibility = 'ineligible' WHERE id = 'e1'").run();
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.over_reimbursed_cents, 10000);
    assert.equal(r.hsa_reimbursable_balance_cents, -10000);
  }],
  ['T6 paid $50, responsibility $30', (db) => {
    seedBase(db); addExpense(db, { allowed_cents: 3000, base_obligation_cents: 3000 }); addPayment(db, 'p1', 5000);
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 3000);
    assert.equal(r.derived_expense_status, 'overpaid_credit_due');
    assert.equal(r.net_paid_cents, 5000);
  }],
  ['T7 FSA covered, nothing paid', (db) => {
    seedBase(db); addExpense(db, { reimbursed_elsewhere_cents: 10000 });
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.over_reimbursed_cents, 0);
  }],
  ['T8 mistaken dist repaid (accepted)', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca1', correction_id: 'c1', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 10000);
    assert.equal(r.over_reimbursed_cents, 0);
    assert.equal(r.net_hsa_reimbursed_cents, 0);
  }],
  ['T9 proof on soft-deleted payment', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    db.prepare("UPDATE payment_transactions SET deleted_at = ? WHERE id = 'p1'").run(T);
    addDoc(db, 'doc1', 'payment_proof', 'payment', 'p1', { documented_amount_cents: 10000 });
    const [r] = qAll(db);
    assert.equal(r.substantiation_grade, 'C');
    assert.equal(r.net_paid_cents, 0);
  }],
  ['T10 re-import after soft-delete', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000, 'e1', { dedup_hmac: 'z' });
    db.prepare("UPDATE payment_transactions SET deleted_at = ? WHERE id = 'p1'").run(T);
    addPayment(db, 'p2', 10000, 'e1', { dedup_hmac: 'z' });
    const [r] = qAll(db);
    assert.equal(r.net_paid_cents, 10000);
  }],
  ['S9 $5000 expense + EOB + $1 proof', (db) => {
    seedBase(db); addExpense(db, { allowed_cents: 500000, base_obligation_cents: 500000 }); addPayment(db, 'p1', 500000);
    addDoc(db, 'd_eob', 'eob', 'expense', 'e1');
    addDoc(db, 'd_prf', 'payment_proof', 'payment', 'p1', { documented_amount_cents: 100 });
    const [r] = qAll(db);
    assert.equal(r.substantiation_grade, 'B');
  }],
  ['A1 $100 bill: $50 FSA + $50 OOP', (db) => {
    seedBase(db); addExpense(db, { reimbursed_elsewhere_cents: 5000 }); addPayment(db, 'p1', 5000);
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 5000);
    assert.equal(r.over_reimbursed_cents, 0);
  }],
  ['A2 HSA card pays $100 ineligible', (db) => {
    seedBase(db); addExpense(db, { hsa_eligibility: 'ineligible' });
    addPayment(db, 'p1', 10000, 'e1', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1' });
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.nonqualified_hsa_card_spend_cents, 10000);
  }],
  ['A3 person relationship=other defaults non-qualified', (db) => {
    seedBase(db);
    ins(db, 'persons', { id: 'per2', display_name: 'Partner', relationship: 'other', created_at: T });
    addExpense(db, { person_id: 'per2' }); addPayment(db, 'p1', 10000);
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
  }],
  ['A4 draw from HSA opened after expense', (db) => {
    seedBase(db, '2025-01-01');
    ins(db, 'hsa_accounts', {
      id: 'hsa_new', owner_person_id: 'per1', custodian_name: 'Lively',
      opened_date: '2028-01-01', effective_established_date: '2028-01-01', created_at: T,
    });
    addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }], 'hsa_new');
    const [r] = qAll(db);
    assert.equal(r.over_reimbursed_cents, 10000);
    assert.equal(r.available_to_reimburse_cents, 0);
  }],
  ['A5 expense deleted after draw keeps warning', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    db.prepare("UPDATE expenses SET deleted_at = ? WHERE id = 'e1'").run(T);
    const [r] = qAll(db);
    assert.equal(r.derived_expense_status, 'deleted_with_active_hsa_draw');
    assert.equal(r.over_reimbursed_cents, 10000);
  }],
  ['A6 refunded status rejected by CHECK constraint (canonical refunds only)', (db) => {
    seedBase(db); addExpense(db);
    assert.throws(() => addPayment(db, 'p1', 10000, 'e1', { payment_status: 'refunded' }), /CHECK constraint/);
  }],
  ['A7 explicit multi-expense returned draw ($60/$40 via hsa_correction_allocations)', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 6000, allowed_cents: 6000 });
    addExpense(db, { id: 'e2', base_obligation_cents: 4000, allowed_cents: 4000 });
    addPayment(db, 'p1', 6000, 'e1');
    addPayment(db, 'p2', 4000, 'e2');
    addDist(db, 'd1', 10000, [
      { id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 6000 },
      { id: 'l2', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 4000 },
    ]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c1', distribution_line_id: 'l1', amount_cents: 6000, created_at: T });
    ins(db, 'hsa_correction_allocations', { id: 'ca2', correction_id: 'c1', distribution_line_id: 'l2', amount_cents: 4000, created_at: T });
    const [r1, r2] = qAll(db);
    assert.equal(r1.available_to_reimburse_cents, 6000);
    assert.equal(r1.over_reimbursed_cents, 0);
    assert.equal(r2.available_to_reimburse_cents, 4000);
    assert.equal(r2.over_reimbursed_cents, 0);
  }],
  ['A8 nonqualified_taxable resolves alert', (db) => {
    seedBase(db); addExpense(db, { hsa_eligibility: 'ineligible' }); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', distribution_id: 'd1', expense_id: null,
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca1', correction_id: 'c1', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.over_reimbursed_cents, 0);
    assert.equal(r.taxed_nonqualified_cents, 10000);
  }],
  ['A9 proof with NULL amount caps at Grade B', (db) => {
    seedBase(db); addExpense(db, { allowed_cents: 500000, base_obligation_cents: 500000 }); addPayment(db, 'p1', 500000);
    addDoc(db, 'd_eob', 'eob', 'expense', 'e1');
    addDoc(db, 'd_prf', 'payment_proof', 'payment', 'p1', { documented_amount_cents: null });
    const [r] = qAll(db);
    assert.equal(r.substantiation_grade, 'B');
  }],
  ['A10 shared $100 proof across two $100 bills -> both B ($200 -> both A)', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addExpense(db, { id: 'e2' });
    addPayment(db, 'p1', 10000, 'e1'); addPayment(db, 'p2', 10000, 'e2');
    addDoc(db, 'eob1', 'eob', 'expense', 'e1'); addDoc(db, 'eob2', 'eob', 'expense', 'e2');
    ins(db, 'documents', {
      id: 'shared_p', blob_id: 'b_sp', file_hmac: 'h_sp', doc_type: 'payment_proof',
      standardized_filename: 's.pdf', original_filename: 's.pdf', mime_type: 'application/pdf',
      documented_amount_cents: 10000, byte_size: 100, padded_byte_size: 65536, created_at: T,
    });
    ins(db, 'document_links', { id: 'l_s1', document_id: 'shared_p', target_type: 'expense', target_id: 'e1' });
    ins(db, 'document_links', { id: 'l_s2', document_id: 'shared_p', target_type: 'expense', target_id: 'e2' });
    let rows = qAll(db);
    assert.equal(rows[0].substantiation_grade, 'B');
    assert.equal(rows[1].substantiation_grade, 'B');
    db.prepare("UPDATE documents SET documented_amount_cents = 20000 WHERE id = 'shared_p'").run();
    rows = qAll(db);
    assert.equal(rows[0].substantiation_grade, 'A');
    assert.equal(rows[1].substantiation_grade, 'A');
  }],
  ['A11 re-import after reverting batch', (db) => {
    seedBase(db);
    ins(db, 'import_batches', { id: 'b1', source_type: 'csv', description: 'b1', created_at: T });
    addExpense(db, { id: 'e1', dedup_hmac: 'dup_e', import_batch_id: 'b1' });
    addPayment(db, 'p1', 10000, 'e1', { dedup_hmac: 'dup_p', import_batch_id: 'b1' });
    db.prepare("UPDATE import_batches SET reverted_at = ? WHERE id = 'b1'").run(T);
    addExpense(db, { id: 'e2', dedup_hmac: 'dup_e' });
    addPayment(db, 'p2', 10000, 'e2', { dedup_hmac: 'dup_p' });
    const [r] = qAll(db);
    assert.equal(r.expense_id, 'e2');
    assert.equal(r.available_to_reimburse_cents, 10000);
  }],
  ['A12 +$100 and -$100 never cancel in aggregates', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addPayment(db, 'p1', 10000, 'e1');
    addExpense(db, { id: 'e2', hsa_eligibility: 'ineligible' }); addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l2', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 10000 }]);
    const agg = db.prepare(
      'SELECT SUM(available_to_reimburse_cents) AS avail, SUM(over_reimbursed_cents) AS over FROM v_expense_substantiation',
    ).get() as Record<string, number | string | null>;
    assert.equal(agg.avail, 10000);
    assert.equal(agg.over, 10000);
  }],
  ['TR1 cap triggers reject over-allocation & over-dist', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 5000);
    assert.throws(
      () => ins(db, 'payment_allocations', {
        id: 'a_bad', payment_id: 'p1', expense_id: 'e1', allocation_type: 'payment', allocated_cents: 1000, created_at: T,
      }),
      /ALLOCATION_EXCEEDS_PAYMENT_TOTAL/,
    );
    addDist(db, 'd1', 5000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 5000 }]);
    assert.throws(
      () => ins(db, 'hsa_distribution_lines', {
        id: 'l_bad', distribution_id: 'd1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 100, created_at: T,
      }),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
  }],
  ['TR2 view resolves claim_revisions 00->01 & secondary COB (no mutating triggers)', (db) => {
    seedBase(db); addExpense(db, { base_obligation_cents: 0, allowed_cents: null });
    ins(db, 'claim_revisions', {
      id: 'rev0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 20000, insurance_paid_cents: 12000, patient_responsibility_cents: 8000, recorded_at: T,
    });
    assert.equal(qAll(db)[0].effective_obligation_cents, 8000);
    ins(db, 'claim_revisions', {
      id: 'rev1', expense_id: 'e1', payer_rank: 'primary', revision_number: 1,
      allowed_cents: 20000, insurance_paid_cents: 15000, patient_responsibility_cents: 5000, recorded_at: T,
    });
    db.prepare("UPDATE claim_revisions SET superseded_by_revision_id='rev1' WHERE id='rev0'").run();
    assert.equal(qAll(db)[0].effective_obligation_cents, 5000);
    ins(db, 'claim_revisions', {
      id: 'rev_sec', expense_id: 'e1', payer_rank: 'secondary', revision_number: 0,
      based_on_primary_revision_id: 'rev1',
      allowed_cents: 20000, insurance_paid_cents: 4000, patient_responsibility_cents: 1000, recorded_at: T,
    });
    assert.equal(qAll(db)[0].effective_obligation_cents, 1000);
    // Underlying expenses.base_obligation_cents was NOT silently mutated!
    assert.equal((db.prepare("SELECT base_obligation_cents FROM expenses WHERE id='e1'").get() as { base_obligation_cents: number }).base_obligation_cents, 0);
  }],
  ['T11 per-account HSA eligibility (HSA_2020 vs HSA_2027)', (db) => {
    seedBase(db, '2020-01-01');
    ins(db, 'hsa_accounts', {
      id: 'hsa_2027', owner_person_id: 'per1', custodian_name: 'Lively',
      opened_date: '2027-01-01', effective_established_date: '2027-01-01', created_at: T,
    });
    addExpense(db); addPayment(db, 'p1', 10000);
    const rows = db.prepare(
      'SELECT hsa_account_id, is_eligible_for_account, available_from_account_cents FROM v_hsa_account_reimbursable ORDER BY hsa_account_id',
    ).all();
    assert.deepEqual({ ...rows[0] }, { hsa_account_id: 'hsa1', is_eligible_for_account: 1, available_from_account_cents: 10000 });
    assert.deepEqual({ ...rows[1] }, { hsa_account_id: 'hsa_2027', is_eligible_for_account: 0, available_from_account_cents: 0 });
  }],
  ['T12 partner B HSA reimburses non-qualifying partner A', (db) => {
    seedBase(db, '2020-01-01');
    ins(db, 'persons', { id: 'per_b', display_name: 'Bob', relationship: 'other', tax_qualification_state: 'not_qualified', created_at: T });
    ins(db, 'hsa_accounts', {
      id: 'hsa_bob', owner_person_id: 'per_b', custodian_name: 'Optum',
      opened_date: '2020-01-01', effective_established_date: '2020-01-01', created_at: T,
    });
    ins(db, 'person_tax_relationships', {
      id: 'ptr1', owner_person_id: 'per_b', patient_person_id: 'per1', tax_year: 2026, is_qualifying_individual: 0,
    });
    addExpense(db, { person_id: 'per1' }); addPayment(db, 'p1', 10000);
    const acct = db.prepare(
      "SELECT is_eligible_for_account, available_from_account_cents FROM v_hsa_account_reimbursable WHERE hsa_account_id = 'hsa_bob'",
    ).get() as Record<string, number | string | null>;
    assert.equal(acct.is_eligible_for_account, 0);
    assert.equal(acct.available_from_account_cents, 0);
    addDist(db, 'd_bad', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }], 'hsa_bob');
    const [r] = qAll(db);
    assert.equal(r.over_reimbursed_cents, 10000);
    assert.equal(r.available_to_reimburse_cents, 0);
  }],
  ['T13 mixed $200 receipt: payment allocated only to ineligible item', (db) => {
    seedBase(db);
    addExpense(db, { base_obligation_cents: 20000, allowed_cents: 20000, hsa_eligibility: 'eligible' });
    ins(db, 'expense_items', { id: 'it_rx', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 10000, hsa_eligibility: 'eligible' });
    ins(db, 'expense_items', { id: 'it_cos', expense_id: 'e1', line_index: 1, description: 'Personal care', amount_cents: 10000, hsa_eligibility: 'ineligible' });
    addPayment(db, 'p1', 10000, 'e1', {}, { expense_item_id: 'it_cos' });
    let [r] = qAll(db);
    assert.equal(r.net_paid_cents, 10000);
    assert.equal(r.available_to_reimburse_cents, 0);
    db.prepare("UPDATE payment_allocations SET expense_item_id = 'it_rx' WHERE id = 'a_p1_e1'").run();
    [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 10000);
  }],
  ['T14 explicit hsa_correction_allocations ($25/$10 split)', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 6000, allowed_cents: 6000 });
    addExpense(db, { id: 'e2', base_obligation_cents: 4000, allowed_cents: 4000 });
    addPayment(db, 'p1', 6000, 'e1'); addPayment(db, 'p2', 4000, 'e2');
    addDist(db, 'd1', 10000, [
      { id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 6000 },
      { id: 'l2', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 4000 },
    ]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 3500,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c1', distribution_line_id: 'l1', amount_cents: 2500, created_at: T });
    ins(db, 'hsa_correction_allocations', { id: 'ca2', correction_id: 'c1', distribution_line_id: 'l2', amount_cents: 1000, created_at: T });
    const [r1, r2] = qAll(db);
    assert.equal(r1.available_to_reimburse_cents, 2500);
    assert.equal(r1.net_hsa_reimbursed_cents, 3500);
    assert.equal(r2.available_to_reimburse_cents, 1000);
    assert.equal(r2.net_hsa_reimbursed_cents, 3000);
    assert.throws(
      () => ins(db, 'hsa_correction_allocations', { id: 'ca_bad', correction_id: 'c1', distribution_line_id: 'l2', amount_cents: 100, created_at: T }),
      /CORRECTION_ALLOCS_EXCEED_CORRECTION/,
    );
  }],
  ['T15 secondary COB arrives after HSA draw ($80 -> $10)', (db) => {
    seedBase(db); addExpense(db, { base_obligation_cents: 0, allowed_cents: null });
    ins(db, 'claim_revisions', {
      id: 'r0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 20000, insurance_paid_cents: 12000, patient_responsibility_cents: 8000, recorded_at: T,
    });
    addPayment(db, 'p1', 8000);
    addDist(db, 'd1', 8000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 8000 }]);
    ins(db, 'claim_revisions', {
      id: 'r_sec', expense_id: 'e1', payer_rank: 'secondary', revision_number: 0,
      based_on_primary_revision_id: 'r0',
      allowed_cents: 20000, insurance_paid_cents: 7000, patient_responsibility_cents: 1000, recorded_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.effective_obligation_cents, 1000);
    assert.equal(r.over_reimbursed_cents, 7000);
    assert.equal(r.derived_expense_status, 'overpaid_credit_due');
  }],
  ['T16 same $50 proof linked at BOTH expense & payment levels (no double-count)', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDoc(db, 'eob1', 'eob', 'expense', 'e1');
    addDoc(db, 'prf_dup', 'payment_proof', 'expense', 'e1', { documented_amount_cents: 5000 });
    ins(db, 'document_links', { id: 'dl_dup2', document_id: 'prf_dup', target_type: 'payment', target_id: 'p1' });
    const [r] = qAll(db);
    assert.equal(r.substantiation_grade, 'B');
  }],
  ['T17 expense_reimbursements ledger (+60 settled, -20 reversal, +10 pending)', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    ins(db, 'expense_reimbursements', { id: 'er1', expense_id: 'e1', source_type: 'fsa', payer_name: 'WageWorks', amount_cents: 6000, reimbursed_date: '2026-04-01', status: 'settled', created_at: T });
    ins(db, 'expense_reimbursements', { id: 'er2', expense_id: 'e1', source_type: 'fsa', payer_name: 'WageWorks', amount_cents: -2000, reimbursed_date: '2026-04-15', status: 'settled', created_at: T });
    ins(db, 'expense_reimbursements', { id: 'er3', expense_id: 'e1', source_type: 'hra', payer_name: 'HRA', amount_cents: 1000, reimbursed_date: '2026-04-20', status: 'pending', created_at: T });
    const [r] = qAll(db);
    assert.equal(r.effective_reimbursed_elsewhere_cents, 4000);
    assert.equal(r.available_to_reimburse_cents, 6000);
  }],
  // ---- New Claude Round-3 Tests (R3_1 - R3_10) ----
  ['R3_1 rejected repayment does not block nonqualified_taxable', (db) => {
    seedBase(db); addExpense(db, { hsa_eligibility: 'ineligible' }); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rej', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'rejected', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca_rej', correction_id: 'c_rej', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_tax', distribution_id: 'd1', expense_id: null,
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-15', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca_tax', correction_id: 'c_tax', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.over_reimbursed_cents, 0);
    assert.equal(r.taxed_nonqualified_cents, 10000);
  }],
  ['R3_2 reallocate_out releases distribution line capacity', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addExpense(db, { id: 'e2' });
    addPayment(db, 'p1', 10000, 'e1'); addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rel', distribution_id: 'd1', expense_id: null,
      correction_type: 'reallocate_out', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c_rel', distribution_line_id: 'l1', amount_cents: 10000, created_at: T });
    // Now adding $100 replacement line on e2 must SUCCEED!
    ins(db, 'hsa_distribution_lines', { id: 'l2', distribution_id: 'd1', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 10000, created_at: T });
    const [r1, r2] = qAll(db);
    assert.equal(r1.available_to_reimburse_cents, 10000);
    assert.equal(r2.net_hsa_reimbursed_cents, 10000);
    assert.equal(r2.available_to_reimburse_cents, 0);
  }],
  ['R3_3 reverting batch that added rev1 ($40) restores rev0 ($100)', (db) => {
    seedBase(db);
    ins(db, 'import_batches', { id: 'b1', source_type: 'pdf', description: 'b1', created_at: T });
    ins(db, 'import_batches', { id: 'b2', source_type: 'pdf', description: 'b2', created_at: T });
    addExpense(db, { base_obligation_cents: 0, import_batch_id: 'b1' });
    ins(db, 'claim_revisions', {
      id: 'rev0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 10000, insurance_paid_cents: 0, patient_responsibility_cents: 10000, recorded_at: T, import_batch_id: 'b1',
    });
    ins(db, 'claim_revisions', {
      id: 'rev1', expense_id: 'e1', payer_rank: 'primary', revision_number: 1,
      allowed_cents: 10000, insurance_paid_cents: 6000, patient_responsibility_cents: 4000, recorded_at: T, import_batch_id: 'b2',
    });
    db.prepare("UPDATE claim_revisions SET superseded_by_revision_id='rev1' WHERE id='rev0'").run();
    assert.equal(qAll(db)[0].effective_obligation_cents, 4000);
    db.prepare("UPDATE import_batches SET reverted_at = ? WHERE id = 'b2'").run(T);
    assert.equal(qAll(db)[0].effective_obligation_cents, 10000);
  }],
  ['R3_4 standalone duplicate submission $0 rev1 does not override valid $100 rev0', (db) => {
    seedBase(db); addExpense(db, { base_obligation_cents: 0 });
    ins(db, 'claim_revisions', {
      id: 'rev0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 10000, patient_responsibility_cents: 10000, is_duplicate_submission: 0, recorded_at: T,
    });
    ins(db, 'claim_revisions', {
      id: 'rev_dup', expense_id: 'e1', payer_rank: 'primary', revision_number: 1,
      allowed_cents: 0, patient_responsibility_cents: 0, is_duplicate_submission: 1, recorded_at: T,
    });
    assert.equal(qAll(db)[0].effective_obligation_cents, 10000);
  }],
  ['R3_5 newer primary rev after secondary COB sets has_stale_cob_warning=1', (db) => {
    seedBase(db); addExpense(db, { base_obligation_cents: 0 });
    ins(db, 'claim_revisions', {
      id: 'pri0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 10000, patient_responsibility_cents: 8000, recorded_at: '2026-03-01T00:00:00Z',
    });
    ins(db, 'claim_revisions', {
      id: 'sec0', expense_id: 'e1', payer_rank: 'secondary', revision_number: 0,
      based_on_primary_revision_id: 'pri0',
      allowed_cents: 10000, patient_responsibility_cents: 1000, recorded_at: '2026-03-10T00:00:00Z',
    });
    ins(db, 'claim_revisions', {
      id: 'pri1', expense_id: 'e1', payer_rank: 'primary', revision_number: 1,
      allowed_cents: 10000, patient_responsibility_cents: 5000, recorded_at: '2026-04-01T00:00:00Z',
    });
    db.prepare("UPDATE claim_revisions SET superseded_by_revision_id='pri1' WHERE id='pri0'").run();
    const [r] = qAll(db);
    assert.equal(r.has_stale_cob_warning, 1);
    assert.equal(r.effective_obligation_cents, 5000);
  }],
  ['R3_6 canonical refund ($100 + -$50 = $50); voiding original aborts', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000, 'e1');
    addPayment(db, 'r1', -5000, 'e1', { refund_of_payment_id: 'p1' });
    assert.equal(qAll(db)[0].net_paid_cents, 5000);
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET payment_status='voided' WHERE id='p1'").run(),
      /CANNOT_VOID_PAYMENT_WITH_ACTIVE_REFUNDS/,
    );
  }],
  ['R3_7 patient not_qualified + per-year override=1 agree across BOTH views', (db) => {
    seedBase(db, '2020-01-01');
    ins(db, 'persons', { id: 'per2', display_name: 'Partner', relationship: 'other', tax_qualification_state: 'not_qualified', created_at: T });
    ins(db, 'person_tax_relationships', {
      id: 'ptr1', owner_person_id: 'per1', patient_person_id: 'per2', tax_year: 2026, is_qualifying_individual: 1,
    });
    addExpense(db, { person_id: 'per2' }); addPayment(db, 'p1', 10000);
    const [v1] = qAll(db);
    const v2 = db.prepare("SELECT is_eligible_for_account, available_from_account_cents FROM v_hsa_account_reimbursable WHERE hsa_account_id='hsa1'").get() as Record<string, number | string | null>;
    assert.equal(v1.is_tax_qualified_patient, 1);
    assert.equal(v2.is_eligible_for_account, 1);
    assert.equal(v1.available_to_reimburse_cents, 10000);
    assert.equal(v2.available_from_account_cents, 10000);
  }],
  ['R3_8 $500 draw with 0 lines surfaces in v_hsa_distribution_audit & summary', (db) => {
    seedBase(db); addDist(db, 'd_empty', 50000, []);
    const audit = db.prepare("SELECT unsubstantiated_distribution_cents FROM v_hsa_distribution_audit WHERE distribution_id='d_empty'").get() as Record<string, number | string | null>;
    const sum = db.prepare('SELECT total_unlinked_distribution_cents, total_actionable_hsa_alert_cents FROM v_household_hsa_summary').get() as Record<string, number | string | null>;
    assert.equal(audit.unsubstantiated_distribution_cents, 50000);
    assert.equal(sum.total_unlinked_distribution_cents, 50000);
    assert.equal(sum.total_actionable_hsa_alert_cents, 50000);
  }],
  ['R3_9 hsa_card_payment_id correction clears nonqualified_hsa_card_spend_cents', (db) => {
    seedBase(db); addExpense(db, { hsa_eligibility: 'ineligible' });
    addPayment(db, 'p_card', 10000, 'e1', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1' });
    assert.equal(qAll(db)[0].nonqualified_hsa_card_spend_cents, 10000);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_card', hsa_card_payment_id: 'p_card', expense_id: 'e1',
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.nonqualified_hsa_card_spend_cents, 0);
    assert.equal(r.taxed_nonqualified_cents, 10000);
  }],
  ['R3_10 lowering payment total or dist total below children aborts', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET total_paid_cents=1 WHERE id='p1'").run(),
      /PAYMENT_TOTAL_BELOW_ALLOCATIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE hsa_distributions SET total_cents=1 WHERE id='d1'").run(),
      /DISTRIBUTION_TOTAL_BELOW_LINES/,
    );
  }],
  // ---- New Claude Round-4 Freeze Tests (R4_1 - R4_6) ----
  ['R4_1 reallocate_out does not block subsequent mistaken-distribution repayment', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addExpense(db, { id: 'e2', hsa_eligibility: 'ineligible' });
    addPayment(db, 'p1', 10000, 'e1'); addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rel', distribution_id: 'd1', correction_type: 'reallocate_out', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c_rel', distribution_line_id: 'l1', amount_cents: 10000, created_at: T });
    ins(db, 'hsa_distribution_lines', { id: 'l2', distribution_id: 'd1', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 10000, created_at: T });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rep', distribution_id: 'd1', correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-15', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca2', correction_id: 'c_rep', distribution_line_id: 'l2', amount_cents: 10000, created_at: T });
    const [r1, r2] = qAll(db);
    assert.equal(r1.available_to_reimburse_cents, 10000);
    assert.equal(r2.over_reimbursed_cents, 0);
    assert.equal(r2.net_hsa_reimbursed_cents, 0);
  }],
  ['R4_2 returning unlinked $400 of $500 draw does NOT double-credit linked $100 expense', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000);
    addDist(db, 'd500', 50000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_unl', distribution_id: 'd500', expense_id: null, applies_to_unlinked_balance: 1,
      correction_type: 'mistaken_dist_repayment', amount_cents: 40000,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    const [r] = qAll(db);
    assert.equal(r.available_to_reimburse_cents, 0);
    assert.equal(r.net_hsa_reimbursed_cents, 10000);
    const audit = db.prepare("SELECT unsubstantiated_distribution_cents FROM v_hsa_distribution_audit WHERE distribution_id='d500'").get() as Record<string, number | string | null>;
    assert.equal(audit.unsubstantiated_distribution_cents, 0);
    assert.throws(
      () => ins(db, 'hsa_distribution_corrections', {
        id: 'c_over', distribution_id: 'd500', expense_id: null, applies_to_unlinked_balance: 1,
        correction_type: 'nonqualified_taxable', amount_cents: 100,
        correction_date: '2026-06-02', custodian_status: 'pending', created_at: T,
      }),
      /UNLINKED_CORRECTION_EXCEEDS_UNLINKED_DRAW/,
    );
    assert.throws(
      () => ins(db, 'hsa_distribution_lines', { id: 'l_over', distribution_id: 'd500', expense_id: 'e1', amount_cents: 100, created_at: T }),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
  }],
  ['R4_3 real denial (is_denied=1) raising owed from $20 to $100 updates obligation', (db) => {
    seedBase(db); addExpense(db, { base_obligation_cents: 0 });
    ins(db, 'claim_revisions', {
      id: 'rev0', expense_id: 'e1', payer_rank: 'primary', revision_number: 0,
      allowed_cents: 10000, insurance_paid_cents: 8000, patient_responsibility_cents: 2000, recorded_at: T,
    });
    ins(db, 'claim_revisions', {
      id: 'rev_den', expense_id: 'e1', payer_rank: 'primary', revision_number: 1,
      allowed_cents: 0, insurance_paid_cents: 0, patient_responsibility_cents: 10000,
      is_duplicate_submission: 0, is_denied: 1, recorded_at: T,
    });
    assert.equal(qAll(db)[0].effective_obligation_cents, 10000);
  }],
  ['R4_4 multi-expense $100 HSA card swipe requires expense_id & caps per allocation', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', hsa_eligibility: 'ineligible', base_obligation_cents: 6000, allowed_cents: 6000 });
    addExpense(db, { id: 'e2', hsa_eligibility: 'ineligible', base_obligation_cents: 4000, allowed_cents: 4000 });
    ins(db, 'payment_transactions', {
      id: 'pc', payment_date: '2026-03-02', payee: 'Pharmacy', total_paid_cents: 10000,
      paid_directly_with_hsa: 1, hsa_account_id: 'hsa1', import_source: 'manual', created_at: T,
    });
    ins(db, 'payment_allocations', { id: 'ap1', payment_id: 'pc', expense_id: 'e1', allocation_type: 'payment', allocated_cents: 6000, created_at: T });
    ins(db, 'payment_allocations', { id: 'ap2', payment_id: 'pc', expense_id: 'e2', allocation_type: 'payment', allocated_cents: 4000, created_at: T });
    assert.throws(
      () => ins(db, 'hsa_distribution_corrections', {
        id: 'c_noexp', hsa_card_payment_id: 'pc', expense_id: null,
        correction_type: 'nonqualified_taxable', amount_cents: 10000, correction_date: '2026-06-01', created_at: T,
      }),
      /CARD_CORRECTION_MISSING_ALLOCATION|CHECK constraint/,
    );
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_e1', hsa_card_payment_id: 'pc', expense_id: 'e1',
      correction_type: 'nonqualified_taxable', amount_cents: 6000, correction_date: '2026-06-01', created_at: T,
    });
    const [r1, r2] = qAll(db);
    assert.equal(r1.nonqualified_hsa_card_spend_cents, 0);
    assert.equal(r1.taxed_nonqualified_cents, 6000);
    assert.equal(r2.nonqualified_hsa_card_spend_cents, 4000);
    assert.throws(
      () => ins(db, 'hsa_distribution_corrections', {
        id: 'c_e1_over', hsa_card_payment_id: 'pc', expense_id: 'e1',
        correction_type: 'nonqualified_taxable', amount_cents: 100, correction_date: '2026-06-02', created_at: T,
      }),
      /CARD_CORRECTION_EXCEEDS_EXPENSE_ALLOCATION/,
    );
  }],
  ['R4_5 updating rejected card correction to accepted over cap aborts', (db) => {
    seedBase(db); addExpense(db, { hsa_eligibility: 'ineligible' });
    addPayment(db, 'pc', 10000, 'e1', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1' });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_ok', hsa_card_payment_id: 'pc', expense_id: 'e1',
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rej', hsa_card_payment_id: 'pc', expense_id: 'e1',
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-02', custodian_status: 'rejected', created_at: T,
    });
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_corrections SET custodian_status='accepted_mistaken_return' WHERE id='c_rej'").run(),
      /CARD_CORRECTION_EXCEEDS_EXPENSE_ALLOCATION/,
    );
  }],
  ['R4_6 soft-deleting payment with active refund aborts', (db) => {
    seedBase(db); addExpense(db); addPayment(db, 'p1', 10000, 'e1');
    addPayment(db, 'r1', -5000, 'e1', { refund_of_payment_id: 'p1' });
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET deleted_at=? WHERE id='p1'").run(T),
      /CANNOT_DELETE_PAYMENT_WITH_ACTIVE_REFUNDS/,
    );
  }],
  ['R4_7 distribution corrections disallow expense_id bypass, cross-dist allocs & rejected->accepted over-line', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addExpense(db, { id: 'e2' });
    addPayment(db, 'p1', 10000, 'e1'); addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    addDist(db, 'd2', 10000, [{ id: 'l2', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 10000 }]);
    // (a) Direct expense_id on distribution correction blocked by CHECK
    assert.throws(
      () => ins(db, 'hsa_distribution_corrections', {
        id: 'c_bypass', distribution_id: 'd1', expense_id: 'e1',
        correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
        correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
      }),
      /CHECK constraint/,
    );
    // (b) Cross-distribution hsa_correction_allocations blocked
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_d1', distribution_id: 'd1', expense_id: null,
      correction_type: 'reallocate_out', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    assert.throws(
      () => ins(db, 'hsa_correction_allocations', {
        id: 'ca_xdist', correction_id: 'c_d1', distribution_line_id: 'l2', amount_cents: 5000, created_at: T,
      }),
      /CORRECTION_LINE_DISTRIBUTION_MISMATCH/,
    );
    // (c) Valid allocation on d1/l1, then flipping a rejected correction on d1/l1 to accepted aborts
    ins(db, 'hsa_correction_allocations', {
      id: 'ca_ok', correction_id: 'c_d1', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rej', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-02', custodian_status: 'rejected', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca_rej', correction_id: 'c_rej', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_corrections SET custodian_status='accepted_mistaken_return' WHERE id='c_rej'").run(),
      /CORRECTION_ALLOCS_EXCEED_LINE/,
    );
  }],
  ['R4_8 BEFORE UPDATE & soft-delete symmetry guards on corr allocs, expense items, refunds & dist lines', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 10000, allowed_cents: 10000 });
    ins(db, 'expense_items', { id: 'it1', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 6000, hsa_eligibility: 'eligible' });
    ins(db, 'expense_items', { id: 'it2', expense_id: 'e1', line_index: 1, description: 'OTC', amount_cents: 4000, hsa_eligibility: 'eligible' });
    // (b) Raising item amount above base_obligation_cents or lowering base below items aborts
    assert.throws(
      () => db.prepare("UPDATE expense_items SET amount_cents=6001 WHERE id='it1'").run(),
      /EXPENSE_ITEMS_EXCEED_OBLIGATION/,
    );
    assert.throws(
      () => db.prepare("UPDATE expenses SET base_obligation_cents=9999 WHERE id='e1'").run(),
      /EXPENSE_ITEMS_EXCEED_OBLIGATION/,
    );
    // (c) Enlarging a negative refund past parent payment via UPDATE aborts
    addPayment(db, 'p1', 10000, 'e1');
    addPayment(db, 'r1', -5000, 'e1', { refund_of_payment_id: 'p1' });
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET total_paid_cents=-10001 WHERE id='r1'").run(),
      /REFUND_EXCEEDS_ORIGINAL_PAYMENT/,
    );
    // (a) Raising hsa_correction_allocations.amount_cents past cap via UPDATE aborts
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 5000,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca1', correction_id: 'c1', distribution_line_id: 'l1', amount_cents: 5000, created_at: T,
    });
    assert.throws(
      () => db.prepare("UPDATE hsa_correction_allocations SET amount_cents=5001 WHERE id='ca1'").run(),
      /CORRECTION_ALLOCS_EXCEED_CORRECTION/,
    );
    // (d) Soft-deleting a distribution line with active correction allocations aborts
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_lines SET deleted_at=? WHERE id='l1'").run(T),
      /CANNOT_DELETE_DIST_LINE_WITH_ACTIVE_CORRECTIONS/,
    );
  }],
  // ---- ChatGPT Rev 7 Hardening Tests (R5_1 - R5_4) ----
  ['R5_1 bidirectional parent-update guard blocks cross-distribution moves of correction or line', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' }); addExpense(db, { id: 'e2' });
    addPayment(db, 'p1', 10000, 'e1'); addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    addDist(db, 'd2', 10000, []);
    ins(db, 'hsa_distribution_corrections', {
      id: 'r1', distribution_id: 'd1', expense_id: null,
      correction_type: 'mistaken_dist_repayment', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'accepted_mistaken_return', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', {
      id: 'ca1', correction_id: 'r1', distribution_line_id: 'l1', amount_cents: 10000, created_at: T,
    });
    // Attack A: move correction r1 from d1 -> d2 while ca1 points to l1 (in d1)
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_corrections SET distribution_id='d2' WHERE id='r1'").run(),
      /CORRECTION_LINE_DISTRIBUTION_MISMATCH/,
    );
    // Attack B: move line l1 from d1 -> d2 while ca1 belongs to r1 (in d1)
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_lines SET distribution_id='d2' WHERE id='l1'").run(),
      /CORRECTION_LINE_DISTRIBUTION_MISMATCH/,
    );
  }],
  ['R5_2 zero/negative base_obligation_cents cannot bypass expense_items cap', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 10000, allowed_cents: 10000 });
    ins(db, 'expense_items', { id: 'it1', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 10000, hsa_eligibility: 'eligible' });
    // Setting base_obligation_cents = 0 with $100 active item must abort
    assert.throws(
      () => db.prepare("UPDATE expenses SET base_obligation_cents=0 WHERE id='e1'").run(),
      /EXPENSE_ITEMS_EXCEED_OBLIGATION/,
    );
    // Negative base_obligation_cents rejected by CHECK on INSERT and blocked on UPDATE
    assert.throws(
      () => addExpense(db, { id: 'e_neg', base_obligation_cents: -100 }),
      /CHECK constraint/,
    );
    // Inserting an item onto a $0 obligation expense must abort; negative UPDATE blocked by trigger/CHECK
    addExpense(db, { id: 'e2', base_obligation_cents: 0, allowed_cents: 0 });
    assert.throws(
      () => db.prepare("UPDATE expenses SET base_obligation_cents=-100 WHERE id='e2'").run(),
      /EXPENSE_ITEMS_EXCEED_OBLIGATION|CHECK constraint/,
    );
    assert.throws(
      () => ins(db, 'expense_items', { id: 'it2', expense_id: 'e2', line_index: 0, description: 'OTC', amount_cents: 10000, hsa_eligibility: 'eligible' }),
      /EXPENSE_ITEMS_EXCEED_OBLIGATION/,
    );
  }],
  ['R5_3 retracting active reallocate_out or moving/deleting referenced items/allocations aborts', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 10000, allowed_cents: 10000 });
    addExpense(db, { id: 'e2', base_obligation_cents: 10000, allowed_cents: 10000 });
    ins(db, 'expense_items', { id: 'it1', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 10000, hsa_eligibility: 'eligible' });
    addPayment(db, 'p1', 10000, 'e1', {}, { expense_item_id: 'it1' });
    addPayment(db, 'p2', 10000, 'e2');
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', expense_item_id: 'it1', allocation_id: 'a_p1_e1', amount_cents: 10000 }]);
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rel', distribution_id: 'd1', expense_id: null,
      correction_type: 'reallocate_out', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c_rel', distribution_line_id: 'l1', amount_cents: 10000, created_at: T });
    // Replacement line l2 consumes the released $100 capacity
    ins(db, 'hsa_distribution_lines', { id: 'l2', distribution_id: 'd1', expense_id: 'e2', allocation_id: 'a_p2_e2', amount_cents: 10000, created_at: T });
    // Soft-deleting, rejecting, or shrinking the reallocate_out must abort
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_corrections SET deleted_at=? WHERE id='c_rel'").run(T),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
    assert.throws(
      () => db.prepare("UPDATE hsa_distribution_corrections SET custodian_status='rejected' WHERE id='c_rel'").run(),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
    assert.throws(
      () => db.prepare("UPDATE hsa_correction_allocations SET amount_cents=5000 WHERE id='ca1'").run(),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
    assert.throws(
      () => db.prepare("UPDATE hsa_correction_allocations SET deleted_at=? WHERE id='ca1'").run(T),
      /DISTRIBUTION_LINES_EXCEED_TOTAL/,
    );
    // Moving or soft-deleting referenced expense_item or payment_allocation must abort
    assert.throws(
      () => db.prepare("UPDATE expense_items SET expense_id='e2' WHERE id='it1'").run(),
      /ITEM_REFERENCED_BY_ACTIVE_ALLOCATION/,
    );
    assert.throws(
      () => db.prepare("UPDATE expense_items SET deleted_at=? WHERE id='it1'").run(T),
      /ITEM_REFERENCED_BY_ACTIVE_ALLOCATION/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_allocations SET deleted_at=? WHERE id='a_p1_e1'").run(T),
      /CANNOT_DELETE_ALLOCATION_WITH_ACTIVE_DIST_LINES/,
    );
  }],
  ['R5_4 lowering parent payment total below active refunds aborts', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1' });
    addPayment(db, 'p1', 10000, 'e1');
    addPayment(db, 'r1', -5000, 'e1', { refund_of_payment_id: 'p1' });
    // Lower p1's allocation first so PAYMENT_TOTAL_BELOW_ALLOCATIONS won't mask the refund guard
    db.prepare("UPDATE payment_allocations SET allocated_cents=2000 WHERE id='a_p1_e1'").run();
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET total_paid_cents=2000 WHERE id='p1'").run(),
      /PAYMENT_TOTAL_BELOW_ACTIVE_REFUNDS/,
    );
  }],
  // ---- Claude Rev 8 Final Freeze Tests (R6_1 - R6_2) ----
  ['R6_1 corrected HSA card swipe cannot be orphaned to hide a second uncorrected swipe', (db) => {
    seedBase(db);
    addExpense(db, { id: 'e1', base_obligation_cents: 20000, allowed_cents: 20000, hsa_eligibility: 'ineligible' });
    addExpense(db, { id: 'e2', base_obligation_cents: 10000, allowed_cents: 10000, hsa_eligibility: 'ineligible' });
    addPayment(db, 'p1', 10000, 'e1', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1' });
    addPayment(db, 'p2', 10000, 'e1', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1' });
    ins(db, 'hsa_distribution_corrections', {
      id: 'c1', hsa_card_payment_id: 'p1', expense_id: 'e1',
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', created_at: T,
    });
    assert.equal(qAll(db)[0].nonqualified_hsa_card_spend_cents, 10000);
    // Allocation edits on p1 must abort
    assert.throws(
      () => db.prepare("UPDATE payment_allocations SET deleted_at=? WHERE id='a_p1_e1'").run(T),
      /ALLOCATION_BELOW_CARD_CORRECTIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_allocations SET allocated_cents=1 WHERE id='a_p1_e1'").run(),
      /ALLOCATION_BELOW_CARD_CORRECTIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_allocations SET expense_id='e2' WHERE id='a_p1_e1'").run(),
      /ALLOCATION_BELOW_CARD_CORRECTIONS/,
    );
    // Payment flag/status/soft-delete edits on p1 must abort
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET paid_directly_with_hsa=0 WHERE id='p1'").run(),
      /PAYMENT_HAS_CARD_CORRECTIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET payment_status='pending' WHERE id='p1'").run(),
      /PAYMENT_HAS_CARD_CORRECTIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET payment_status='voided' WHERE id='p1'").run(),
      /PAYMENT_HAS_CARD_CORRECTIONS/,
    );
    assert.throws(
      () => db.prepare("UPDATE payment_transactions SET deleted_at=? WHERE id='p1'").run(T),
      /PAYMENT_HAS_CARD_CORRECTIONS/,
    );
    // Second swipe's $100 alert remains intact
    assert.equal(qAll(db)[0].nonqualified_hsa_card_spend_cents, 10000);
  }],
  ['R6_2 topological batch revert succeeds for complex batch and blocks orphaned cross-batch card correction', (db) => {
    seedBase(db);
    ins(db, 'import_batches', { id: 'b1', source_type: 'pdf', description: 'complex', created_at: T });
    addExpense(db, { id: 'e1', base_obligation_cents: 10000, allowed_cents: 10000, import_batch_id: 'b1' });
    addExpense(db, { id: 'e2', base_obligation_cents: 10000, allowed_cents: 10000, hsa_eligibility: 'ineligible', import_batch_id: 'b1' });
    ins(db, 'expense_items', { id: 'it1', expense_id: 'e1', line_index: 0, description: 'Rx', amount_cents: 10000, hsa_eligibility: 'eligible', import_batch_id: 'b1' });
    addPayment(db, 'p1', 10000, 'e1', { import_batch_id: 'b1' }, { expense_item_id: 'it1', import_batch_id: 'b1' });
    addPayment(db, 'r1', -2000, 'e1', { refund_of_payment_id: 'p1', import_batch_id: 'b1' }, { import_batch_id: 'b1' });
    addPayment(db, 'pc', 10000, 'e2', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1', import_batch_id: 'b1' }, { import_batch_id: 'b1' });
    ins(db, 'hsa_distribution_corrections', {
      id: 'cc1', hsa_card_payment_id: 'pc', expense_id: 'e2',
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', import_batch_id: 'b1', created_at: T,
    });
    addDist(db, 'd1', 10000, [{ id: 'l1', expense_id: 'e1', expense_item_id: 'it1', allocation_id: 'a_p1_e1', amount_cents: 10000 }], 'hsa1', { import_batch_id: 'b1' });
    db.prepare("UPDATE hsa_distribution_lines SET import_batch_id='b1' WHERE id='l1'").run();
    ins(db, 'hsa_distribution_corrections', {
      id: 'c_rel', distribution_id: 'd1', expense_id: null,
      correction_type: 'reallocate_out', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', import_batch_id: 'b1', created_at: T,
    });
    ins(db, 'hsa_correction_allocations', { id: 'ca1', correction_id: 'c_rel', distribution_line_id: 'l1', amount_cents: 10000, import_batch_id: 'b1', created_at: T });
    ins(db, 'hsa_distribution_lines', { id: 'l2', distribution_id: 'd1', expense_id: 'e2', allocation_id: 'a_pc_e2', amount_cents: 10000, import_batch_id: 'b1', created_at: T });
    // Reverting the entire self-contained batch succeeds cleanly in topological order
    db.prepare("UPDATE import_batches SET reverted_at=? WHERE id='b1'").run(T);
    assert.equal(qAll(db).length, 0);

    // Now test cross-batch safety: reverting b2 fails if b3 holds an active card correction on b2's payment
    ins(db, 'import_batches', { id: 'b2', source_type: 'csv', description: 'card', created_at: T });
    ins(db, 'import_batches', { id: 'b3', source_type: 'manual', description: 'corr', created_at: T });
    addExpense(db, { id: 'e3', base_obligation_cents: 10000, allowed_cents: 10000, hsa_eligibility: 'ineligible', import_batch_id: 'b2' });
    addPayment(db, 'pc2', 10000, 'e3', { paid_directly_with_hsa: 1, hsa_account_id: 'hsa1', import_batch_id: 'b2' }, { import_batch_id: 'b2' });
    ins(db, 'hsa_distribution_corrections', {
      id: 'cc2', hsa_card_payment_id: 'pc2', expense_id: 'e3',
      correction_type: 'nonqualified_taxable', amount_cents: 10000,
      correction_date: '2026-06-01', custodian_status: 'pending', import_batch_id: 'b3', created_at: T,
    });
    assert.throws(
      () => db.prepare("UPDATE import_batches SET reverted_at=? WHERE id='b2'").run(T),
      /ALLOCATION_BELOW_CARD_CORRECTIONS|PAYMENT_HAS_CARD_CORRECTIONS/,
    );
  }],
];


describe('SQLite v2 Rev 9 schema (PRAGMA user_version = 207)', () => {
  it('matches the literal SQLite DDL block in SPEC-v2.md byte-for-byte', () => {
    const spec = fs.readFileSync(path.resolve(process.cwd(), 'SPEC-v2.md'), 'utf8');
    const blocks = [...spec.matchAll(/```sql\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
    const specDdl = blocks.find((b) => b.includes('PRAGMA user_version = 207;'));
    expect(specDdl).toBeDefined();
    expect(SCHEMA_USER_VERSION).toBe(207);
    expect(SQLITE_V2_DDL).toBe(specDdl);
  });

  for (const [name, fn] of tests) {
    it(name, () => {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(SQLITE_V2_DDL);
        fn(db);
      } finally {
        db.close();
      }
    });
  }
});
