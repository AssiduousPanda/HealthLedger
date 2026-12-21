import type { UpsertEncounterInput, UpsertPaymentInput } from '@/lib/vault/records';
import { providerSimilarityScore } from '@/lib/vault/visitMatcher';
import type { ClinicalEncounter, PaymentTransaction } from '@/types/database';
import { inferCategoryFromText } from './claimsCsv';
import { normalizeDateString, parseCsv, parseCurrencyString } from './csv';

export interface LegacyColumnMapping {
  service_date: string;
  provider: string;
  patient_name: string;
  service_description: string;
  category: string;
  patient_responsibility: string;
  payment_date: string;
  amount_paid: string;
  payment_method: string;
  paid_with_hsa: string;
  notes: string;
  claim_id?: string;
}

export interface MappedLegacyRow {
  rowReference: string;
  encounter: UpsertEncounterInput;
  payment: UpsertPaymentInput | null;
}

export interface ReconciledSaveItRow extends MappedLegacyRow {
  isDuplicateOfExisting: boolean;
  duplicateReason?: string;
}

export async function readSpreadsheetFile(
  file: File,
): Promise<{ headers: string[]; rows: Array<Record<string, string>> }> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.csv') || file.type === 'text/csv') {
    const text = await file.text();
    return parseCsv(text);
  }

  const { readSheet } = await import('read-excel-file/browser');
  const sheetRows = await readSheet(file);
  if (sheetRows.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = sheetRows[0].map((cell) => String(cell ?? '').trim());
  const rows: Array<Record<string, string>> = [];

  for (let r = 1; r < sheetRows.length; r++) {
    const rawRow = sheetRows[r];
    if (!rawRow || rawRow.every((c) => c === null || c === undefined || String(c).trim() === '')) {
      continue;
    }
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const header = headers[c];
      if (!header) continue;
      const val = rawRow[c];
      if (val instanceof Date) {
        record[header] = val.toISOString().slice(0, 10);
      } else {
        record[header] = val === null || val === undefined ? '' : String(val).trim();
      }
    }
    rows.push(record);
  }

  return { headers, rows };
}

function findHeader(headers: ReadonlyArray<string>, patterns: ReadonlyArray<RegExp>): string {
  for (const pattern of patterns) {
    const match = headers.find((h) => pattern.test(h));
    if (match) return match;
  }
  return '';
}

export function autoDetectLegacyColumnMapping(
  headers: ReadonlyArray<string>,
): LegacyColumnMapping {
  return {
    service_date: findHeader(headers, [/service.?date/i, /date\s+of\s+service/i, /^date$/i, /dos/i]),
    provider: findHeader(headers, [
      /vendor/i,
      /provider/i,
      /payee/i,
      /clinic/i,
      /doctor/i,
      /merchant/i,
    ]),
    patient_name: findHeader(headers, [/patient/i, /member/i, /person/i]),
    service_description: findHeader(headers, [/description/i, /service(?!.*date)/i, /item/i, /visit/i]),
    category: findHeader(headers, [/category/i, /type/i]),
    patient_responsibility: findHeader(headers, [
      /amount\s*available/i,
      /unreimbursed/i,
      /responsib/i,
      /owed/i,
      /billed/i,
      /cost/i,
      /amount/i,
    ]),
    payment_date: findHeader(headers, [/pay.?date/i, /paid.?on/i]),
    amount_paid: findHeader(headers, [
      /paid(?!.*hsa)/i,
      /payment/i,
      /outflow/i,
      /amount\s*available/i,
      /unreimbursed/i,
    ]),
    payment_method: findHeader(headers, [/method/i, /card/i, /account/i]),
    paid_with_hsa: findHeader(headers, [/hsa.?direct/i, /paid.?with.?hsa/i, /^hsa$/i]),
    notes: findHeader(headers, [/note/i, /comment/i, /memo/i]),
    claim_id: findHeader(headers, [/claim.?id/i, /claim.?number/i, /^claim$/i]),
  };
}

export function mapLegacyRows(
  rows: ReadonlyArray<Record<string, string>>,
  mapping: LegacyColumnMapping,
  options?: { isSaveItMode?: boolean },
): MappedLegacyRow[] {
  const mapped: MappedLegacyRow[] = [];
  const isSaveIt = Boolean(options?.isSaveItMode);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const serviceDate = normalizeDateString(mapping.service_date ? row[mapping.service_date] : '');
    if (!serviceDate) continue;

    const provider =
      (mapping.provider ? row[mapping.provider] : '').trim() || 'Legacy Provider';
    const patient = (mapping.patient_name ? row[mapping.patient_name] : '').trim() || 'Self';
    const claimIdRaw = (mapping.claim_id ? row[mapping.claim_id] : '')?.trim() || '';
    const claimId = claimIdRaw.length > 0 ? claimIdRaw : null;

    const rawDesc = (mapping.service_description ? row[mapping.service_description] : '').trim();
    const description =
      rawDesc ||
      (isSaveIt
        ? claimId
          ? `HSA Save-It custodian claim #${claimId}`
          : `${provider} out-of-pocket expense`
        : `${provider} expense`);

    const categoryRaw = mapping.category ? row[mapping.category] : '';
    const category = inferCategoryFromText(`${categoryRaw} ${provider} ${description}`);

    const respParsed = mapping.patient_responsibility
      ? parseCurrencyString(row[mapping.patient_responsibility])
      : null;
    const paidParsedRaw = mapping.amount_paid
      ? parseCurrencyString(row[mapping.amount_paid])
      : null;
    const paidParsed = paidParsedRaw ?? (isSaveIt && respParsed !== null ? respParsed : null);
    const responsibility = Math.max(0, respParsed ?? Math.abs(paidParsed ?? 0));

    const encounter: UpsertEncounterInput = {
      plan_year: Number(serviceDate.slice(0, 4)),
      service_date: serviceDate,
      patient_name: patient,
      relationship: 'self',
      provider,
      category,
      is_preventive: /preventive|wellness/i.test(`${categoryRaw} ${description}`),
      service_description: description,
      claim_id: claimId,
      patient_responsibility: responsibility,
      hsa_eligible: category !== 'premium',
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
      is_historical_backfill: true,
      include_in_plan_simulator: false,
    };

    let payment: UpsertPaymentInput | null = null;
    if (paidParsed !== null && paidParsed !== 0) {
      const payDate =
        normalizeDateString(mapping.payment_date ? row[mapping.payment_date] : '') || serviceDate;
      const hsaRaw = (mapping.paid_with_hsa ? row[mapping.paid_with_hsa] : '').toLowerCase();
      const paidWithHsa = isSaveIt ? false : /^(y|yes|true|1|hsa)$/i.test(hsaRaw);
      const method =
        (mapping.payment_method ? row[mapping.payment_method] : '').trim() ||
        (isSaveIt ? 'Out-of-pocket (HSA Save-It)' : null);
      const userNotes = (mapping.notes ? row[mapping.notes] : '').trim();
      const notes =
        userNotes ||
        (isSaveIt
          ? claimId
            ? `Imported from HSA Save-It backlog (Claim #${claimId})`
            : 'Imported from HSA Save-It manual row'
          : '');

      payment = {
        payment_date: payDate,
        payee: provider,
        total_paid: paidParsed,
        payment_method: method,
        paid_directly_with_hsa: paidWithHsa,
        receipt_serial: isSaveIt && claimId ? `SAVEIT:${claimId}` : null,
        payment_status: paidParsed < 0 ? 'refunded' : 'paid',
        import_source: 'legacy_excel',
        legacy_row_reference: `row-${i + 2}`,
        notes,
      };
    }

    mapped.push({
      rowReference: `row-${i + 2}`,
      encounter,
      payment,
    });
  }

  return mapped;
}

function providersShareFamily(a: string, b: string): boolean {
  if (providerSimilarityScore(a, b) >= 0.3) return true;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\bwa\b/g, 'washington')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4 && !/^(clinic|center|medical|health|sports|medicine|group|office)$/.test(t));
  const setA = new Set(norm(a));
  const setB = new Set(norm(b));
  for (const tok of setA) {
    if (setB.has(tok)) return true;
  }
  return false;
}

function findExactSubsetIndices(
  amounts: readonly number[],
  targetAmount: number,
  maxSubsetSize = 5,
): number[] | null {
  const targetCents = Math.round(targetAmount * 100);
  if (targetCents <= 0 || amounts.length === 0) return null;

  const cents = amounts.map((a) => Math.round(a * 100));

  function searchExactSize(startIdx: number, chosen: number[], sumCents: number, targetLen: number): number[] | null {
    if (chosen.length === targetLen) {
      return Math.abs(sumCents - targetCents) <= 1 ? [...chosen] : null;
    }
    if (sumCents > targetCents + 1) {
      return null;
    }
    for (let i = startIdx; i < cents.length; i++) {
      chosen.push(i);
      const hit = searchExactSize(i + 1, chosen, sumCents + cents[i], targetLen);
      chosen.pop();
      if (hit) return hit;
    }
    return null;
  }

  // Prefer smaller subsets (1-to-1 before 2-row or 3-row bundles)
  for (let size = 1; size <= Math.min(maxSubsetSize, cents.length); size++) {
    const match = searchExactSize(0, [], 0, size);
    if (match) return match;
  }
  return null;
}

/**
 * Deduplicates HSA Save-It rows against existing encounters and uploaded payment receipts,
 * catching both 1-to-1 duplicates and multi-row component sums (e.g. $25.00 + $175.00 = $200.00).
 */
export function deduplicateSaveItRowsAgainstLedger(
  rows: readonly MappedLegacyRow[],
  existingEncounters: readonly Pick<
    ClinicalEncounter,
    'id' | 'claim_id' | 'service_date' | 'provider' | 'patient_responsibility'
  >[],
  existingPayments: readonly Pick<
    PaymentTransaction,
    'id' | 'payment_date' | 'payee' | 'total_paid' | 'import_source' | 'receipt_serial'
  >[],
): ReconciledSaveItRow[] {
  const results: ReconciledSaveItRow[] = rows.map((r) => ({
    ...r,
    isDuplicateOfExisting: false,
  }));

  // 1. Exact claim_id or exact encounter (date, provider, responsibility) match
  for (const row of results) {
    const cid = row.encounter.claim_id?.trim().toLowerCase();
    if (cid) {
      const byClaim = existingEncounters.find(
        (e) => e.claim_id && e.claim_id.trim().toLowerCase() === cid,
      );
      if (byClaim) {
        row.isDuplicateOfExisting = true;
        row.duplicateReason = `Already imported (Claim #${byClaim.claim_id})`;
        continue;
      }
    }

    const byEnc = existingEncounters.find(
      (e) =>
        e.service_date === row.encounter.service_date &&
        Math.abs(e.patient_responsibility - row.encounter.patient_responsibility) <= 0.01 &&
        providersShareFamily(e.provider, row.encounter.provider),
    );
    if (byEnc) {
      row.isDuplicateOfExisting = true;
      row.duplicateReason = `Matches existing encounter on ${byEnc.service_date} ($${byEnc.patient_responsibility.toFixed(2)})`;
    }
  }

  // 2. Subset-sum matching against existing uploaded payment receipts (e.g. $25.00 + $175.00 = $200.00)
  const nonLegacyPayments = existingPayments.filter(
    (p) => p.total_paid > 0 && !(p.receipt_serial ?? '').startsWith('SAVEIT:'),
  );

  for (const pay of nonLegacyPayments) {
    const candidateIndices: number[] = [];
    for (let idx = 0; idx < results.length; idx++) {
      const r = results[idx];
      if (r.isDuplicateOfExisting) continue;
      if (r.encounter.service_date > pay.payment_date) continue;

      const svcMs = Date.parse(r.encounter.service_date);
      const payMs = Date.parse(pay.payment_date);
      const diffDays = (payMs - svcMs) / (1000 * 60 * 60 * 24);
      if (Number.isFinite(diffDays) && diffDays > 240) continue;

      if (providersShareFamily(r.encounter.provider, pay.payee)) {
        candidateIndices.push(idx);
      }
    }

    if (candidateIndices.length === 0 || candidateIndices.length > 18) continue;
    const candidateAmounts = candidateIndices.map(
      (i) => results[i].encounter.patient_responsibility,
    );
    const matchedLocalIndices = findExactSubsetIndices(candidateAmounts, pay.total_paid, 5);
    if (matchedLocalIndices) {
      for (const localIdx of matchedLocalIndices) {
        const globalIdx = candidateIndices[localIdx];
        results[globalIdx].isDuplicateOfExisting = true;
        results[globalIdx].duplicateReason =
          matchedLocalIndices.length > 1
            ? `Bundled in existing receipt ($${pay.total_paid.toFixed(2)} to ${pay.payee} on ${pay.payment_date})`
            : `Covered by existing receipt ($${pay.total_paid.toFixed(2)} to ${pay.payee} on ${pay.payment_date})`;
      }
    }
  }

  return results;
}
