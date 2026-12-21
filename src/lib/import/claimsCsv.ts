import { validateEobArithmetic, type EobValidationResult } from '@/lib/ai/eobValidation';
import type { UpsertEncounterInput } from '@/lib/vault/records';
import type { EncounterCategory } from '@/types/database';
import { normalizeDateString, parseCsv, parseCurrencyString } from './csv';

export interface ClaimsColumnMapping {
  claim_id: string;
  service_date: string;
  patient_name: string;
  provider: string;
  claim_type: string;
  service_description: string;
  billed_amount: string;
  allowed_amount: string;
  insurance_paid: string;
  deductible_applied: string;
  coinsurance_applied: string;
  copay_applied: string;
  patient_responsibility: string;
}

export interface ParsedClaimRow {
  rowNumber: number;
  encounter: UpsertEncounterInput;
  validation: EobValidationResult;
}

function findBestHeader(
  headers: ReadonlyArray<string>,
  exactAliases: ReadonlyArray<string>,
  substringAliases: ReadonlyArray<string>,
): string {
  for (const alias of exactAliases) {
    const lower = alias.toLowerCase();
    const match = headers.find((h) => h.trim().toLowerCase() === lower);
    if (match) return match;
  }
  for (const alias of substringAliases) {
    const lower = alias.toLowerCase();
    const match = headers.find((h) => h.trim().toLowerCase().includes(lower));
    if (match) return match;
  }
  return '';
}

export function autoDetectClaimsColumnMapping(
  headers: ReadonlyArray<string>,
): ClaimsColumnMapping {
  return {
    claim_id: findBestHeader(
      headers,
      ['Claim Number', 'Claim ID', 'Claim #', 'Claim'],
      ['claim number', 'claim id', 'claim #'],
    ),
    service_date: findBestHeader(
      headers,
      ['Service Date', 'Date of Service', 'DOS', 'Date'],
      ['service date', 'date of service', 'dos'],
    ),
    patient_name: findBestHeader(
      headers,
      ['Patient', 'Patient Name', 'Member Name', 'Member'],
      ['patient', 'member'],
    ),
    provider: findBestHeader(
      headers,
      ['Provider', 'Provider Name', 'Billing Provider', 'Facility', 'Doctor'],
      ['provider', 'facility', 'clinic'],
    ),
    claim_type: findBestHeader(
      headers,
      ['Claim Type', 'Service Type', 'Type', 'Category'],
      ['claim type', 'service type', 'category'],
    ),
    service_description: findBestHeader(
      headers,
      ['Service Description', 'Description', 'Procedure', 'Benefit'],
      ['description', 'procedure', 'service'],
    ),
    billed_amount: findBestHeader(
      headers,
      ['Billed', 'Billed Amount', 'Amount Billed', 'Total Billed', 'Total Charges', 'Charged'],
      ['billed', 'total charges', 'charged'],
    ),
    allowed_amount: findBestHeader(
      headers,
      ['Allowed', 'Allowed Amount', 'Plan Allowed', 'Approved Amount', 'Eligible Amount'],
      ['allowed', 'approved'],
    ),
    insurance_paid: findBestHeader(
      headers,
      [
        'Plan Paid',
        'Insurance Paid',
        'Premera Paid',
        'Regence Paid',
        'Amount Paid',
        'Paid by Plan',
        'Benefits Paid',
      ],
      ['plan paid', 'insurance paid', 'premera paid', 'regence paid', 'paid by plan', 'benefits paid'],
    ),
    deductible_applied: findBestHeader(
      headers,
      ['Deductible', 'Deductible Amount'],
      ['deductible'],
    ),
    coinsurance_applied: findBestHeader(
      headers,
      ['Coinsurance', 'Co-insurance', 'Coinsurance Amount'],
      ['coinsurance', 'co-insurance'],
    ),
    copay_applied: findBestHeader(
      headers,
      ['Copay', 'Co-pay', 'Copay Amount'],
      ['copay', 'co-pay'],
    ),
    patient_responsibility: findBestHeader(
      headers,
      [
        'Member Responsibility',
        'Patient Responsibility',
        'What You Owe',
        'You May Owe',
        'Your Share',
        'Amount You Owe',
        'Out of Pocket',
      ],
      ['responsibility', 'what you owe', 'you may owe', 'your share', 'amount you owe', 'out of pocket'],
    ),
  };
}

export function inferCategoryFromText(raw: string): EncounterCategory {
  const text = raw.toLowerCase();
  if (/pharm|rx|prescription|drug|medication/.test(text)) return 'rx';
  if (/lab|x-ray|xray|mri|ct|imaging|radiolog|ultrasound|blood/.test(text)) return 'lab_imaging';
  if (/physical therapy|\bpt\b|rehab|chiro|occupational/.test(text)) return 'pt_rehab';
  if (/dental|vision|optom|eye|orthodont/.test(text)) return 'dental_vision';
  if (/mental|psych|counsel|therapy|behavioral/.test(text)) return 'mental_health';
  if (/hospital|emergency|\ber\b|inpatient|outpatient|surgery/.test(text)) return 'hospital';
  if (/specialist|cardio|dermat|ortho|neuro|gastro|endo/.test(text)) return 'specialist';
  if (/premium/.test(text)) return 'premium';
  if (/office|clinic|primary|physician|doctor|medical|preventive|wellness/.test(text)) {
    return 'doctor_clinic';
  }
  return 'other';
}

function readCell(row: Record<string, string>, columnName: string): string {
  return columnName ? (row[columnName] ?? '').trim() : '';
}

export function mapClaimsCsvRows(
  rows: ReadonlyArray<Record<string, string>>,
  mapping: ClaimsColumnMapping,
): ParsedClaimRow[] {
  const parsed: ParsedClaimRow[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const serviceDate = normalizeDateString(readCell(row, mapping.service_date));
    if (!serviceDate) continue;

    const provider = readCell(row, mapping.provider) || 'Unknown Provider';
    const patient = readCell(row, mapping.patient_name) || 'Self';
    const claimId = readCell(row, mapping.claim_id);
    const claimType = readCell(row, mapping.claim_type);
    const description =
      readCell(row, mapping.service_description) || claimType || `${provider} claim`;

    const billed = parseCurrencyString(readCell(row, mapping.billed_amount));
    const allowed = parseCurrencyString(readCell(row, mapping.allowed_amount));
    const insurancePaid = parseCurrencyString(readCell(row, mapping.insurance_paid));
    const deductible = parseCurrencyString(readCell(row, mapping.deductible_applied));
    const coinsurance = parseCurrencyString(readCell(row, mapping.coinsurance_applied));
    const copay = parseCurrencyString(readCell(row, mapping.copay_applied));
    const responsibility =
      parseCurrencyString(readCell(row, mapping.patient_responsibility)) ?? 0;

    const category = inferCategoryFromText(`${claimType} ${description}`);
    const isPreventive = /preventive|wellness|annual physical|immunization|screening/i.test(
      `${claimType} ${description}`,
    );

    const encounter: UpsertEncounterInput = {
      plan_year: Number(serviceDate.slice(0, 4)),
      service_date: serviceDate,
      patient_name: patient,
      relationship: 'self',
      provider,
      category,
      is_preventive: isPreventive,
      service_description: description,
      claim_id: claimId || null,
      billed_amount: billed,
      allowed_amount: allowed,
      insurance_paid: insurancePaid,
      deductible_applied: deductible,
      coinsurance_applied: coinsurance,
      copay_applied: copay,
      patient_responsibility: Math.max(0, responsibility),
      hsa_eligible: category !== 'premium',
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
      include_in_plan_simulator: true,
    };

    const validation = validateEobArithmetic({
      billed_amount: encounter.billed_amount ?? null,
      allowed_amount: encounter.allowed_amount ?? null,
      insurance_paid: encounter.insurance_paid ?? null,
      deductible_applied: encounter.deductible_applied ?? null,
      coinsurance_applied: encounter.coinsurance_applied ?? null,
      copay_applied: encounter.copay_applied ?? null,
      patient_responsibility: encounter.patient_responsibility,
    });

    parsed.push({
      rowNumber: i + 2,
      encounter,
      validation,
    });
  }

  return parsed;
}

export function parseClaimsCsv(csvText: string): ParsedClaimRow[] {
  const { headers, rows } = parseCsv(csvText);
  const mapping = autoDetectClaimsColumnMapping(headers);
  return mapClaimsCsvRows(rows, mapping);
}
