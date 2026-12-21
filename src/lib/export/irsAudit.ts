import JSZip from 'jszip';
import type {
  ClinicalEncounter,
  EncryptedDocument,
  HsaDistribution,
  HsaDistributionLineRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = FORMULA_INJECTION_PREFIX.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildCsv(headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>): string {
  const lines = [headers.map((h) => escapeCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => escapeCsvCell(cell)).join(','));
  }
  return lines.join('\r\n');
}

export interface AuditBundleInput {
  label: string;
  taxYear: number;
  encounters: ReadonlyArray<ClinicalEncounter>;
  payments: ReadonlyArray<PaymentTransaction>;
  allocations: ReadonlyArray<PaymentAllocationRow>;
  distributions: ReadonlyArray<HsaDistribution>;
  distributionLines: ReadonlyArray<HsaDistributionLineRow>;
  documents: ReadonlyArray<EncryptedDocument>;
  fetchDecryptedDocumentBytes: (doc: EncryptedDocument) => Promise<Uint8Array<ArrayBuffer>>;
}

export interface BuiltAuditBundle {
  blob: Blob;
  filename: string;
  encounterCount: number;
  documentCount: number;
}

export async function exportIrsAuditBundle(
  input: AuditBundleInput,
): Promise<BuiltAuditBundle> {
  const zip = new JSZip();

  const encounterMap = new Map(input.encounters.map((e) => [e.id, e]));
  const paymentMap = new Map(input.payments.map((p) => [p.id, p]));
  const allocationMap = new Map(input.allocations.map((a) => [a.id, a]));

  const ledgerHeaders = [
    'Encounter ID',
    'Service Date',
    'Plan Year',
    'Patient',
    'Provider',
    'Category',
    'Preventive',
    'Service Description',
    'CPT Codes',
    'Diagnosis Codes',
    'Patient Responsibility',
    'Net Paid',
    'Paid Directly With HSA',
    'HSA Reimbursed (Distributions)',
    'Reimbursed Elsewhere',
    'HSA Reimbursable Remaining',
    'HSA Eligible',
    'Itemized Deduction Taken',
    'LMN Required',
    'Substantiation Grade',
    'Has Itemized Receipt',
    'Has EOB',
    'Has Payment Proof',
    'Has LMN',
  ];

  const ledgerRows = input.encounters.map((enc) => [
    enc.id,
    enc.service_date,
    enc.plan_year,
    enc.patient_name,
    enc.provider,
    enc.category,
    enc.is_preventive ? 'Yes' : 'No',
    enc.service_description,
    enc.cpt_codes,
    enc.diagnosis_codes,
    enc.patient_responsibility.toFixed(2),
    enc.substantiation.net_paid.toFixed(2),
    enc.substantiation.paid_with_hsa_amount.toFixed(2),
    enc.substantiation.hsa_reimbursed_amount.toFixed(2),
    enc.reimbursed_elsewhere.toFixed(2),
    enc.substantiation.hsa_reimbursable_remaining.toFixed(2),
    enc.hsa_eligible ? 'Yes' : 'No',
    enc.taken_as_itemized_deduction ? 'Yes' : 'No',
    enc.lmn_required,
    enc.substantiation.substantiation_grade,
    enc.substantiation.has_itemized_receipt ? 'Yes' : 'No',
    enc.substantiation.has_eob ? 'Yes' : 'No',
    enc.substantiation.has_payment_proof ? 'Yes' : 'No',
    enc.substantiation.has_lmn ? 'Yes' : 'No',
  ]);

  zip.file('audit_ledger.csv', buildCsv(ledgerHeaders, ledgerRows));

  const distHeaders = [
    'Distribution ID',
    'Tax Year',
    'Distribution Date',
    'Custodian',
    'Confirmation Number',
    'Distribution Total',
    'Line Amount',
    'Payment Date',
    'Payee',
    'Encounter Service Date',
    'Provider',
    'Notes',
  ];

  const distRows: Array<Array<string | number>> = [];
  for (const dist of input.distributions) {
    const lines = input.distributionLines.filter((l) => l.distribution_id === dist.id);
    if (lines.length === 0) {
      distRows.push([
        dist.id,
        dist.tax_year,
        dist.distribution_date,
        dist.custodian_name ?? '',
        dist.confirmation_number ?? '',
        dist.total_amount.toFixed(2),
        '0.00',
        '',
        '',
        '',
        '',
        dist.notes,
      ]);
      continue;
    }

    for (const line of lines) {
      const alloc = allocationMap.get(line.allocation_id);
      const pay = alloc ? paymentMap.get(alloc.payment_id) : undefined;
      const enc = alloc ? encounterMap.get(alloc.encounter_id) : undefined;
      distRows.push([
        dist.id,
        dist.tax_year,
        dist.distribution_date,
        dist.custodian_name ?? '',
        dist.confirmation_number ?? '',
        dist.total_amount.toFixed(2),
        line.amount.toFixed(2),
        pay?.payment_date ?? '',
        pay?.payee ?? '',
        enc?.service_date ?? '',
        enc?.provider ?? '',
        dist.notes,
      ]);
    }
  }

  zip.file('hsa_distributions.csv', buildCsv(distHeaders, distRows));

  const docsFolder = zip.folder('documents');
  const seenNames = new Set<string>();
  let exportedDocs = 0;

  for (const doc of input.documents) {
    const bytes = await input.fetchDecryptedDocumentBytes(doc);
    let targetName = doc.standardized_filename;
    if (seenNames.has(targetName)) {
      targetName = `${doc.id.slice(0, 6)}_${doc.standardized_filename}`;
    }
    seenNames.add(targetName);
    docsFolder?.file(targetName, bytes);
    exportedDocs++;
  }

  const safeLabel = input.label.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const filename = `HealthLedger_IRS_Audit_${safeLabel}.zip`;
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });

  return {
    blob,
    filename,
    encounterCount: input.encounters.length,
    documentCount: exportedDocs,
  };
}
