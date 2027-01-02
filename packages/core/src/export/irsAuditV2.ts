/**
 * Integer-cent IRS Audit Binder `.zip` exporter for v2 vaults (`M3b`).
 * Guards CSV cells against formula injection and bundles decrypted proof documents.
 */

import JSZip from 'jszip';
import type { VaultEngine } from '../engine/commandEngine';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

export function escapeCsvCellV2(value: string | number | boolean | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = FORMULA_INJECTION_PREFIX.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsvV2(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
): string {
  const lines = [headers.map((h) => escapeCsvCellV2(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCellV2(cell)).join(','));
  }
  return lines.join('\r\n');
}

function centsToDollarsStr(cents: number | null | undefined): string {
  const value = Number(cents ?? 0);
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(Math.round(value));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

export interface BuildIrsAuditZipOptions {
  taxYear?: number | 'all';
  hsaAccountId?: string;
  label?: string;
}

export interface BuiltIrsAuditZipV2 {
  zipBytes: Uint8Array;
  filename: string;
  expenseCount: number;
  distributionCount: number;
  documentCount: number;
}

export async function buildIrsAuditZipV2(
  engine: VaultEngine,
  options: BuildIrsAuditZipOptions = {},
): Promise<BuiltIrsAuditZipV2> {
  const taxYear = options.taxYear ?? 'all';
  const hsaAccountId = options.hsaAccountId?.trim() || null;

  const distParams: Array<string | number> = [];
  const distWhere: string[] = ['hd.deleted_at IS NULL'];
  if (typeof taxYear === 'number') {
    distWhere.push('hd.tax_year = ?');
    distParams.push(taxYear);
  }
  if (hsaAccountId) {
    distWhere.push('hd.hsa_account_id = ?');
    distParams.push(hsaAccountId);
  }

  const distRowsRaw = engine.db.queryAll<{
    distribution_id: string;
    hsa_account_id: string;
    custodian_name: string;
    tax_year: number;
    distribution_date: string;
    total_cents: number;
    net_allocated_lines_cents: number;
    unsubstantiated_distribution_cents: number;
    form_1099sa_code: string | null;
    confirmation_number: string | null;
    notes: string | null;
  }>(
    `SELECT
       hd.id AS distribution_id,
       hd.hsa_account_id,
       ha.custodian_name,
       hd.tax_year,
       hd.distribution_date,
       hd.total_cents,
       a.net_allocated_lines_cents,
       a.unsubstantiated_distribution_cents,
       hd.form_1099sa_code,
       hd.confirmation_number,
       hd.notes
     FROM hsa_distributions hd
     JOIN hsa_accounts ha ON ha.id = hd.hsa_account_id
     JOIN v_hsa_distribution_audit a ON a.distribution_id = hd.id
     WHERE ${distWhere.join(' AND ')}
     ORDER BY hd.distribution_date ASC, hd.id ASC`,
    distParams,
  );

  const distIds = new Set(distRowsRaw.map((d) => d.distribution_id));

  const distLinesRaw = engine.db.queryAll<{
    id: string;
    distribution_id: string;
    expense_id: string;
    allocation_id: string | null;
    amount_cents: number;
    service_start_date: string;
    payee_or_provider: string;
  }>(
    `SELECT
       l.id, l.distribution_id, l.expense_id, l.allocation_id, l.amount_cents,
       e.service_start_date, e.payee_or_provider
     FROM hsa_distribution_lines l
     JOIN expenses e ON e.id = l.expense_id
     WHERE l.deleted_at IS NULL
     ORDER BY l.distribution_id ASC, l.id ASC`,
  ).filter((l) => distIds.has(l.distribution_id));

  const linkedExpenseIdsFromDists = new Set(distLinesRaw.map((l) => l.expense_id));

  const allExpenses = engine.db.queryAll<{
    expense_id: string;
    plan_year: number;
    service_start_date: string;
    expense_incurred_date: string;
    patient_name: string;
    payee_or_provider: string;
    expense_kind: string;
    category: string;
    description: string;
    canonical_claim_number: string | null;
    effective_obligation_cents: number;
    eligible_obligation_cents: number;
    net_paid_cents: number;
    paid_with_hsa_cents: number;
    net_hsa_reimbursed_cents: number;
    effective_reimbursed_elsewhere_cents: number;
    available_to_reimburse_cents: number;
    over_reimbursed_cents: number;
    nonqualified_hsa_card_spend_cents: number;
    substantiation_grade: string;
    derived_expense_status: string;
    has_itemized_receipt: number;
    has_eob: number;
    has_payment_proof: number;
    has_lmn: number;
  }>(
    `SELECT
       v.expense_id, e.plan_year, e.service_start_date, e.expense_incurred_date,
       p.display_name AS patient_name, e.payee_or_provider, e.expense_kind, e.category,
       e.description, e.canonical_claim_number, v.effective_obligation_cents,
       v.eligible_obligation_cents, v.net_paid_cents, v.paid_with_hsa_cents,
       v.net_hsa_reimbursed_cents, v.effective_reimbursed_elsewhere_cents,
       v.available_to_reimburse_cents, v.over_reimbursed_cents,
       v.nonqualified_hsa_card_spend_cents, v.substantiation_grade,
       v.derived_expense_status, v.has_itemized_receipt, v.has_eob,
       v.has_payment_proof, v.has_lmn
     FROM v_expense_substantiation v
     JOIN expenses e ON e.id = v.expense_id
     JOIN persons p ON p.id = e.person_id
     WHERE e.deleted_at IS NULL
     ORDER BY e.expense_incurred_date ASC, v.expense_id ASC`,
  );

  const scopedExpenses =
    typeof taxYear === 'number'
      ? allExpenses.filter(
          (e) => e.plan_year === taxYear || linkedExpenseIdsFromDists.has(e.expense_id),
        )
      : allExpenses;

  const expenseIds = new Set(scopedExpenses.map((e) => e.expense_id));

  const corrRowsRaw = engine.db.queryAll<{
    id: string;
    distribution_id: string | null;
    hsa_card_payment_id: string | null;
    expense_id: string | null;
    applies_to_unlinked_balance: number;
    correction_type: string;
    amount_cents: number;
    correction_date: string;
    irs_deadline_date: string | null;
    custodian_status: string;
    confirmation_number: string | null;
    notes: string | null;
  }>(
    `SELECT
       id, distribution_id, hsa_card_payment_id, expense_id, applies_to_unlinked_balance,
       correction_type, amount_cents, correction_date, irs_deadline_date,
       custodian_status, confirmation_number, notes
     FROM hsa_distribution_corrections
     WHERE deleted_at IS NULL
     ORDER BY correction_date ASC, id ASC`,
  ).filter(
    (c) =>
      taxYear === 'all' ||
      (c.distribution_id !== null && distIds.has(c.distribution_id)) ||
      (c.expense_id !== null && expenseIds.has(c.expense_id)),
  );

  const corrIds = new Set(corrRowsRaw.map((c) => c.id));
  const corrAllocs = engine.db.queryAll<{
    correction_id: string;
    distribution_line_id: string;
    amount_cents: number;
  }>(
    `SELECT correction_id, distribution_line_id, amount_cents
     FROM hsa_correction_allocations
     WHERE deleted_at IS NULL
     ORDER BY correction_id ASC, id ASC`,
  );
  const allocSummaryByCorr = new Map<string, string>();
  for (const ca of corrAllocs) {
    if (!corrIds.has(ca.correction_id)) continue;
    const prev = allocSummaryByCorr.get(ca.correction_id);
    const entry = `${ca.distribution_line_id}:${centsToDollarsStr(ca.amount_cents)}`;
    allocSummaryByCorr.set(ca.correction_id, prev ? `${prev}; ${entry}` : entry);
  }

  // Gather active payments allocated to scoped expenses for linked payment_proof docs
  const linkedPaymentIds = new Set(
    engine.db
      .queryAll<{ payment_id: string; expense_id: string }>(
        `SELECT pa.payment_id, pa.expense_id
         FROM payment_allocations pa
         JOIN payment_transactions pt ON pt.id = pa.payment_id
         WHERE pa.deleted_at IS NULL AND pt.deleted_at IS NULL`,
      )
      .filter((r) => expenseIds.has(r.expense_id))
      .map((r) => r.payment_id),
  );

  const activeDocLinks = engine.db.queryAll<{
    document_id: string;
    target_type: string;
    target_id: string;
    blob_id: string;
    standardized_filename: string;
    doc_type: string;
  }>(
    `SELECT dl.document_id, dl.target_type, dl.target_id, d.blob_id, d.standardized_filename, d.doc_type
     FROM document_links dl
     JOIN documents d ON d.id = dl.document_id
     WHERE dl.deleted_at IS NULL AND d.deleted_at IS NULL
     ORDER BY d.standardized_filename ASC, d.id ASC`,
  );

  const docsToExport = new Map<string, { id: string; blobId: string; filename: string }>();
  for (const dl of activeDocLinks) {
    const match =
      (dl.target_type === 'expense' && expenseIds.has(dl.target_id)) ||
      (dl.target_type === 'payment' && linkedPaymentIds.has(dl.target_id)) ||
      (dl.target_type === 'distribution' && distIds.has(dl.target_id)) ||
      (dl.target_type === 'correction' && corrIds.has(dl.target_id));
    if (match && !docsToExport.has(dl.document_id)) {
      docsToExport.set(dl.document_id, {
        id: dl.document_id,
        blobId: dl.blob_id,
        filename: dl.standardized_filename || `${dl.document_id}.bin`,
      });
    }
  }

  const zip = new JSZip();

  zip.file(
    'audit_expenses.csv',
    buildCsvV2(
      [
        'Expense ID',
        'Plan Year',
        'Service Date',
        'Incurred Date',
        'Patient',
        'Provider',
        'Kind',
        'Category',
        'Description',
        'Claim Number',
        'Effective Obligation',
        'Eligible Obligation',
        'Net Paid',
        'Paid Directly With HSA',
        'Net HSA Reimbursed',
        'Reimbursed Elsewhere',
        'Available to Reimburse',
        'Over Reimbursed',
        'Nonqualified HSA Card Spend',
        'Evidence Completeness Grade',
        'Financial Status',
        'Has Itemized Receipt',
        'Has EOB',
        'Has Payment Proof',
        'Has LMN',
      ],
      scopedExpenses.map((e) => [
        e.expense_id,
        e.plan_year,
        e.service_start_date,
        e.expense_incurred_date,
        e.patient_name,
        e.payee_or_provider,
        e.expense_kind,
        e.category,
        e.description,
        e.canonical_claim_number ?? '',
        centsToDollarsStr(e.effective_obligation_cents),
        centsToDollarsStr(e.eligible_obligation_cents),
        centsToDollarsStr(e.net_paid_cents),
        centsToDollarsStr(e.paid_with_hsa_cents),
        centsToDollarsStr(e.net_hsa_reimbursed_cents),
        centsToDollarsStr(e.effective_reimbursed_elsewhere_cents),
        centsToDollarsStr(e.available_to_reimburse_cents),
        centsToDollarsStr(e.over_reimbursed_cents),
        centsToDollarsStr(e.nonqualified_hsa_card_spend_cents),
        e.substantiation_grade,
        e.derived_expense_status,
        e.has_itemized_receipt ? 'Yes' : 'No',
        e.has_eob ? 'Yes' : 'No',
        e.has_payment_proof ? 'Yes' : 'No',
        e.has_lmn ? 'Yes' : 'No',
      ]),
    ),
  );

  const distCsvRows: Array<Array<string | number>> = [];
  for (const d of distRowsRaw) {
    const lines = distLinesRaw.filter((l) => l.distribution_id === d.distribution_id);
    if (lines.length === 0) {
      distCsvRows.push([
        d.distribution_id,
        d.tax_year,
        d.distribution_date,
        d.custodian_name,
        d.form_1099sa_code ?? '',
        d.confirmation_number ?? '',
        centsToDollarsStr(d.total_cents),
        centsToDollarsStr(d.net_allocated_lines_cents),
        centsToDollarsStr(d.unsubstantiated_distribution_cents),
        '',
        '',
        '',
        '0.00',
        d.notes ?? '',
      ]);
      continue;
    }
    for (const l of lines) {
      distCsvRows.push([
        d.distribution_id,
        d.tax_year,
        d.distribution_date,
        d.custodian_name,
        d.form_1099sa_code ?? '',
        d.confirmation_number ?? '',
        centsToDollarsStr(d.total_cents),
        centsToDollarsStr(d.net_allocated_lines_cents),
        centsToDollarsStr(d.unsubstantiated_distribution_cents),
        l.expense_id,
        l.service_start_date,
        l.payee_or_provider,
        centsToDollarsStr(l.amount_cents),
        d.notes ?? '',
      ]);
    }
  }

  zip.file(
    'hsa_distributions.csv',
    buildCsvV2(
      [
        'Distribution ID',
        'Tax Year',
        'Distribution Date',
        'Custodian',
        '1099-SA Code',
        'Confirmation Number',
        'Distribution Total',
        'Net Allocated Lines',
        'Unsubstantiated Balance',
        'Expense ID',
        'Expense Service Date',
        'Provider',
        'Line Amount',
        'Notes',
      ],
      distCsvRows,
    ),
  );

  zip.file(
    'hsa_corrections.csv',
    buildCsvV2(
      [
        'Correction ID',
        'Correction Date',
        'Correction Type',
        'Amount',
        'Custodian Status',
        'Distribution ID',
        'HSA Card Payment ID',
        'Expense ID',
        'Applies To Unlinked Balance',
        'IRS Deadline',
        'Confirmation Number',
        'Line Allocations',
        'Notes',
      ],
      corrRowsRaw.map((c) => [
        c.id,
        c.correction_date,
        c.correction_type,
        centsToDollarsStr(c.amount_cents),
        c.custodian_status,
        c.distribution_id ?? '',
        c.hsa_card_payment_id ?? '',
        c.expense_id ?? '',
        c.applies_to_unlinked_balance ? 'Yes' : 'No',
        c.irs_deadline_date ?? '',
        c.confirmation_number ?? '',
        allocSummaryByCorr.get(c.id) ?? '',
        c.notes ?? '',
      ]),
    ),
  );

  const docsFolder = zip.folder('documents');
  const seenNames = new Set<string>();
  let exportedDocs = 0;

  for (const doc of docsToExport.values()) {
    const bytes = await engine.readBlob(doc.blobId);
    let safeName = doc.filename.replace(/[\\/]/g, '_');
    if (seenNames.has(safeName)) {
      safeName = `${doc.id.slice(0, 6)}_${safeName}`;
    }
    seenNames.add(safeName);
    docsFolder?.file(safeName, bytes);
    exportedDocs += 1;
  }

  const labelRaw = options.label ?? (taxYear === 'all' ? 'All_Years' : String(taxYear));
  const safeLabel = labelRaw.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const filename = `HealthLedger_IRS_Audit_${safeLabel}.zip`;
  const zipBytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });

  return {
    zipBytes,
    filename,
    expenseCount: scopedExpenses.length,
    distributionCount: distRowsRaw.length,
    documentCount: exportedDocs,
  };
}
