/**
 * Checkpoint-Bootstrapped v1 (v0.1.24) -> v2 (PRAGMA user_version = 207) Genesis Migrator (`M2`).
 * Writes migrated state directly into a `seq = 0` genesis checkpoint with a fresh v2 key epoch,
 * enforcing Tier-1 Raw Accounting Parity (diff === 0) and Tier-2 Rule-Upgrade Delta classification.
 */

import {
  base64ToBytes,
  bytesToHex,
  hmacSha256Bytes,
  utf8ToBytes,
} from '../crypto/bytes';
import { sealHlv2MailSlot, sealHlv2Standard } from '../crypto/hlv2';
import { signJcsHmacBase64 } from '../crypto/jcs';
import { createVaultKeyring } from '../crypto/keyring';
import { VaultEngine } from '../engine/commandEngine';
import type { SqliteDriverFactory } from '../engine/sqliteDriver';
import {
  buildSignedHeadFile,
  type ManifestBlobEntry,
  padSeq10,
  type VaultManifestV2,
} from '../recovery/offlineVault';
import { SCHEMA_USER_VERSION, SQLITE_V2_DDL } from '../schema/sqliteDdl';
import type { ExternalTrustStore, VaultStorageAdapter } from '../storage/vaultFs';
import {
  parseDollarsToCentsStrict,
  parseNullableDollarsToCentsStrict,
  parseRateToBpsStrict,
} from './decimal';
import {
  computeRawAccountingParity,
  computeRuleUpgradeDeltaReport,
} from './parityAndDeltaReport';
import {
  computeV1FileHmacHex,
  decryptV1Bytes,
  decryptV1NullableString,
  decryptV1PendingInboxPayload,
  decryptV1String,
  unwrapV1Dek,
  v1AadForBlob,
  v1AadForColumn,
} from './v1Crypto';
import type {
  ResealedInboxItem,
  V1ToV2MigrationResult,
  V1UnlockCredential,
  V1VaultSnapshot,
} from './v1Types';

export const V1_TO_V2_PARSER_VERSION = 'v1-to-v2-m2.1';

export interface MigrateV1ToV2Options {
  snapshot: V1VaultSnapshot;
  v1Credential: V1UnlockCredential;
  v2Passphrase: string;
  v2HouseholdId?: string;
  v2RecoveryKey?: string;
  deviceId: string;
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
  sqliteFactory: SqliteDriverFactory;
  defaultFamilyTaxQualification?: 'qualified' | 'not_qualified' | 'unknown';
  argon2?: { memoryKiB: number; iterations: number; parallelism: number };
  createdAt?: string;
}

function normalizePersonKey(rel: 'self' | 'spouse' | 'dependent', name: string): string {
  const cleaned = name.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${rel}:${cleaned}`;
}

function inferMimeType(bytes: Uint8Array, filename: string): string {
  if (bytes.byteLength >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return 'application/pdf';
  }
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.txt')) return 'text/plain';
  return 'application/octet-stream';
}

function extractDocIdFromStoragePath(storagePath: string): string | null {
  const m = storagePath.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.enc$/i);
  return m ? m[1].toLowerCase() : null;
}

async function computeDedupHmacHex(keyBytes: Uint8Array, parts: Array<string | number | null | undefined>): Promise<string> {
  const canonical = parts.map((p) => String(p ?? '').trim().toLowerCase()).join('|');
  return bytesToHex(await hmacSha256Bytes(keyBytes, utf8ToBytes(canonical)));
}

export async function migrateV1ToV2Genesis(
  options: MigrateV1ToV2Options,
): Promise<V1ToV2MigrationResult> {
  const { snapshot, storage, trustStore, sqliteFactory, deviceId } = options;
  const now = options.createdAt ?? new Date().toISOString();
  const v2HouseholdId = (options.v2HouseholdId ?? crypto.randomUUID()).toLowerCase();
  const familyTaxQual = options.defaultFamilyTaxQualification ?? 'qualified';

  // 1. Unlock v1 keys (read-only) and create fresh v2 key epoch
  const v1Keys = await unwrapV1Dek(snapshot.user_security_profile, options.v1Credential);
  const createdV2 = await createVaultKeyring({
    householdId: v2HouseholdId,
    passphrase: options.v2Passphrase,
    recoveryKey: options.v2RecoveryKey,
    argon2: options.argon2,
    createdAt: now,
  });

  const db = sqliteFactory();
  db.exec(SQLITE_V2_DDL);
  const importBatchId = `mig_${crypto.randomUUID()}`;
  const blobsMeta: ManifestBlobEntry[] = [];
  let v1PlaintextBlobBytes = 0;
  let standalonePlanDocsCount = 0;
  const voidedStandaloneRefundPaymentIds = new Set<string>();
  const resealedPendingInboxItems: ResealedInboxItem[] = [];

  try {
    const placeholderHash = `INIT:${v2HouseholdId}`;
    db.run(
      `INSERT INTO household_config (household_id, name, last_backup_at, last_command_seq, last_command_hash, min_keyring_version, updated_at)
       VALUES (?, ?, ?, 0, ?, ?, ?)`,
      [
        v2HouseholdId,
        snapshot.household.name || 'My Household',
        snapshot.household.last_backup_at,
        placeholderHash,
        createdV2.keyring.keyringVersion,
        now,
      ],
    );

    const totalItemCount =
      snapshot.clinical_encounters.length +
      snapshot.payment_transactions.length +
      snapshot.payment_allocations.length +
      snapshot.hsa_distributions.length +
      snapshot.hsa_distribution_lines.length +
      snapshot.encrypted_documents.length +
      snapshot.insurance_plans.length +
      snapshot.connected_portals.length +
      snapshot.longitudinal_metrics.length +
      snapshot.local_ai_insights.length;

    db.run(
      `INSERT INTO import_batches (id, source_type, description, item_count, parser_version, ocr_engine_version, created_at)
       VALUES (?, 'v1_migration', ?, ?, ?, NULL, ?)`,
      [importBatchId, `Migrated from v1 household ${snapshot.household.id}`, totalItemCount, V1_TO_V2_PARSER_VERSION, now],
    );

    // 2. Decrypt clinical_encounters first so we can deduplicate persons deterministically
    const decryptedEncounters = await Promise.all(
      snapshot.clinical_encounters.map(async (row) => {
        const [
          patientName,
          provider,
          providerAddress,
          cptCodes,
          diagnosisCodes,
          serviceDescription,
          visitSummary,
        ] = await Promise.all([
          decryptV1String(v1Keys.dek, row.patient_name_encrypted, v1AadForColumn('clinical_encounters', 'patient_name_encrypted', row.id)),
          decryptV1String(v1Keys.dek, row.provider_encrypted, v1AadForColumn('clinical_encounters', 'provider_encrypted', row.id)),
          decryptV1NullableString(v1Keys.dek, row.provider_address_encrypted, v1AadForColumn('clinical_encounters', 'provider_address_encrypted', row.id)),
          decryptV1NullableString(v1Keys.dek, row.cpt_codes_encrypted, v1AadForColumn('clinical_encounters', 'cpt_codes_encrypted', row.id)),
          decryptV1NullableString(v1Keys.dek, row.diagnosis_codes_encrypted, v1AadForColumn('clinical_encounters', 'diagnosis_codes_encrypted', row.id)),
          decryptV1String(v1Keys.dek, row.service_description_encrypted, v1AadForColumn('clinical_encounters', 'service_description_encrypted', row.id)),
          decryptV1NullableString(v1Keys.dek, row.visit_summary_encrypted, v1AadForColumn('clinical_encounters', 'visit_summary_encrypted', row.id)),
        ]);
        return {
          row,
          patientName: patientName.trim() || 'Primary Member',
          provider: provider.trim(),
          providerAddress: providerAddress.trim() || null,
          cptCodes: cptCodes.trim() || null,
          diagnosisCodes: diagnosisCodes.trim() || null,
          serviceDescription: serviceDescription.trim(),
          visitSummary: visitSummary.trim() || null,
        };
      }),
    );

    // 3. Build persons (deduplicated by relationship + normalized name)
    const personKeyToId = new Map<string, string>();
    const personRecords = new Map<
      string,
      { id: string; displayName: string; relationship: 'self' | 'spouse' | 'dependent'; aliases: Set<string> }
    >();
    let primarySelfPersonId: string | null = null;

    for (const dec of decryptedEncounters) {
      const key = normalizePersonKey(dec.row.relationship, dec.patientName);
      let id = personKeyToId.get(key);
      if (!id) {
        id = `per_${crypto.randomUUID()}`;
        personKeyToId.set(key, id);
        personRecords.set(id, {
          id,
          displayName: dec.patientName.replace(/\s+/g, ' '),
          relationship: dec.row.relationship,
          aliases: new Set([dec.patientName]),
        });
        if (!primarySelfPersonId && dec.row.relationship === 'self') {
          primarySelfPersonId = id;
        }
      } else {
        personRecords.get(id)!.aliases.add(dec.patientName);
      }
    }

    if (!primarySelfPersonId) {
      primarySelfPersonId = `per_${crypto.randomUUID()}`;
      personRecords.set(primarySelfPersonId, {
        id: primarySelfPersonId,
        displayName: snapshot.household.name || 'Primary Member',
        relationship: 'self',
        aliases: new Set(),
      });
    }

    const createdPersons: V1ToV2MigrationResult['createdPersons'] = [];
    for (const p of personRecords.values()) {
      const taxQual = p.relationship === 'self' ? 'qualified' : familyTaxQual;
      db.run(
        `INSERT INTO persons (id, display_name, relationship, tax_qualification_state, aliases_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [p.id, p.displayName, p.relationship, taxQual, JSON.stringify([...p.aliases]), now],
      );
      createdPersons.push({
        id: p.id,
        displayName: p.displayName,
        relationship: p.relationship,
        aliasCount: p.aliases.size,
      });
    }

    // 4. Build hsa_accounts (one per distinct non-empty custodian_name, plus primary fallback)
    const effectiveEstablishedDate = snapshot.household.hsa_establishment_date ?? '1900-01-01';
    const sortedDists = [...snapshot.hsa_distributions].sort((a, b) =>
      a.distribution_date.localeCompare(b.distribution_date),
    );
    const custodianKeyToAccountId = new Map<string, string>();
    const createdHsaAccounts: V1ToV2MigrationResult['createdHsaAccounts'] = [];
    let primaryHsaAccountId: string | null = null;

    for (const dist of sortedDists) {
      const name = dist.custodian_name?.trim() || 'Primary HSA';
      const key = name.toLowerCase();
      if (!custodianKeyToAccountId.has(key)) {
        const accId = `hsa_${crypto.randomUUID()}`;
        custodianKeyToAccountId.set(key, accId);
        if (!primaryHsaAccountId) primaryHsaAccountId = accId;
        db.run(
          `INSERT INTO hsa_accounts (id, owner_person_id, custodian_name, opened_date, effective_established_date, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [accId, primarySelfPersonId, name, effectiveEstablishedDate, effectiveEstablishedDate, now],
        );
        createdHsaAccounts.push({ id: accId, custodianName: name, effectiveEstablishedDate });
      }
    }
    if (!primaryHsaAccountId) {
      primaryHsaAccountId = `hsa_${crypto.randomUUID()}`;
      db.run(
        `INSERT INTO hsa_accounts (id, owner_person_id, custodian_name, opened_date, effective_established_date, created_at)
         VALUES (?, ?, 'Primary HSA', ?, ?, ?)`,
        [primaryHsaAccountId, primarySelfPersonId, effectiveEstablishedDate, effectiveEstablishedDate, now],
      );
      createdHsaAccounts.push({ id: primaryHsaAccountId, custodianName: 'Primary HSA', effectiveEstablishedDate });
    }

    // 5. Migrate care_episodes, expenses, claim_revisions, claim_line_items
    const usedExpenseDedup = new Set<string>();
    const validExpenseIds = new Set<string>();

    for (const dec of decryptedEncounters) {
      const r = dec.row;
      const personId = personKeyToId.get(normalizePersonKey(r.relationship, dec.patientName))!;
      const episodeId = `ep_${r.id}`;
      validExpenseIds.add(r.id);

      db.run(
        `INSERT INTO care_episodes (id, person_id, start_date, end_date, primary_provider, category, is_preventive, visit_summary, fhir_encounter_id, import_batch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          episodeId,
          personId,
          r.service_date,
          r.service_date,
          dec.provider,
          r.category,
          r.is_preventive ? 1 : 0,
          dec.visitSummary,
          r.fhir_encounter_id,
          importBatchId,
          r.created_at,
        ],
      );

      const billedCents = parseNullableDollarsToCentsStrict(r.billed_amount, 'billed_amount');
      const allowedCents = parseNullableDollarsToCentsStrict(r.allowed_amount, 'allowed_amount');
      const insurancePaidCents = parseNullableDollarsToCentsStrict(r.insurance_paid, 'insurance_paid');
      const deductibleCents = parseNullableDollarsToCentsStrict(r.deductible_applied, 'deductible_applied');
      const coinsuranceCents = parseNullableDollarsToCentsStrict(r.coinsurance_applied, 'coinsurance_applied');
      const copayCents = parseNullableDollarsToCentsStrict(r.copay_applied, 'copay_applied');
      const baseObligationCents = parseDollarsToCentsStrict(r.patient_responsibility, 'patient_responsibility');
      const reimbursedElsewhereCents = parseDollarsToCentsStrict(r.reimbursed_elsewhere, 'reimbursed_elsewhere');

      const expenseKind =
        r.category === 'premium'
          ? r.hsa_eligible
            ? 'premium_cobra'
            : 'premium_standard_ineligible'
          : 'medical_claim';

      const hsaEligibility = !r.hsa_eligible
        ? 'ineligible'
        : r.lmn_required === 'yes'
          ? 'conditional_lmn'
          : 'eligible';

      const itemizedDeductedCents = r.taken_as_itemized_deduction ? baseObligationCents : 0;
      const itemizedTaxYear = r.taken_as_itemized_deduction
        ? Number(r.service_date.slice(0, 4))
        : null;

      let dedupHmac: string | null = null;
      if (r.claim_id?.trim()) {
        const candidate = await computeDedupHmacHex(createdV2.subkeys.kHmac, [
          'encounter',
          r.service_date,
          dec.provider,
          dec.patientName,
          baseObligationCents,
          r.claim_id.trim(),
        ]);
        if (!usedExpenseDedup.has(candidate)) {
          usedExpenseDedup.add(candidate);
          dedupHmac = candidate;
        }
      }

      const provenanceJson = JSON.stringify({
        migratedFrom: 'v1',
        v1EncounterId: r.id,
        v1DedupHash: r.dedup_hash,
      });

      db.run(
        `INSERT INTO expenses (
           id, episode_id, person_id, plan_year, service_start_date, service_end_date,
           expense_incurred_date, payee_or_provider, provider_address, expense_kind, category,
           is_preventive, description, canonical_claim_number, payer_eob_fhir_id,
           clinical_portal_id, payer_portal_id, billed_cents, allowed_cents, insurance_paid_cents,
           deductible_cents, coinsurance_cents, copay_cents, base_obligation_cents,
           hsa_eligibility, reimbursed_elsewhere_cents, other_reimbursement_source,
           itemized_deducted_cents, itemized_tax_year, lmn_required, manual_status_override,
           is_historical_backfill, include_in_plan_simulator, dedup_hmac, provenance_json,
           import_batch_id, created_at, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          r.id, episodeId, personId, r.plan_year, r.service_date, r.service_date,
          r.service_date, dec.provider, dec.providerAddress, expenseKind, r.category,
          r.is_preventive ? 1 : 0, dec.serviceDescription, r.claim_id?.trim() || null, r.payer_eob_fhir_id,
          r.clinical_portal_id, r.payer_portal_id, billedCents, allowedCents, insurancePaidCents,
          deductibleCents, coinsuranceCents, copayCents, baseObligationCents,
          hsaEligibility, reimbursedElsewhereCents, r.other_reimbursement_source,
          itemizedDeductedCents, itemizedTaxYear, r.lmn_required, r.manual_status_override,
          r.is_historical_backfill ? 1 : 0, r.include_in_plan_simulator ? 1 : 0, dedupHmac, provenanceJson,
          importBatchId, r.created_at, r.created_at,
        ],
      );

      const hasClaimData =
        expenseKind === 'medical_claim' &&
        (Boolean(r.claim_id?.trim()) ||
          billedCents !== null ||
          allowedCents !== null ||
          insurancePaidCents !== null ||
          deductibleCents !== null ||
          coinsuranceCents !== null ||
          copayCents !== null ||
          dec.cptCodes !== null ||
          dec.diagnosisCodes !== null);

      if (hasClaimData) {
        const revId = `rev0_${r.id}`;
        db.run(
          `INSERT INTO claim_revisions (
             id, expense_id, payer_rank, revision_number, raw_claim_id,
             billed_cents, allowed_cents, insurance_paid_cents,
             deductible_cents, coinsurance_cents, copay_cents,
             patient_responsibility_cents, recorded_at, import_batch_id
           ) VALUES (?, ?, 'primary', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            revId, r.id, r.claim_id?.trim() || null,
            billedCents, allowedCents, insurancePaidCents,
            deductibleCents, coinsuranceCents, copayCents,
            baseObligationCents, r.created_at, importBatchId,
          ],
        );
        db.run(
          `INSERT INTO claim_line_items (
             id, claim_revision_id, line_index, service_date, cpt_code, diagnosis_codes,
             description, billed_cents, allowed_cents, deductible_cents,
             coinsurance_cents, copay_cents, plan_paid_cents, patient_resp_cents
           ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `cli0_${r.id}`, revId, r.service_date, dec.cptCodes, dec.diagnosisCodes,
            dec.serviceDescription, billedCents, allowedCents, deductibleCents,
            coinsuranceCents, copayCents, insurancePaidCents, baseObligationCents,
          ],
        );
      }

      db.run(
        `INSERT INTO fts_ledger (entity_type, entity_id, title, party, codes, body) VALUES ('expense', ?, ?, ?, ?, ?)`,
        [r.id, dec.serviceDescription, dec.provider, [r.claim_id, dec.cptCodes, dec.diagnosisCodes].filter(Boolean).join(' '), dec.visitSummary ?? ''],
      );
    }

    // 6. Migrate payment_transactions (parents first, then negative child refunds)
    const payRowsParsed = await Promise.all(
      snapshot.payment_transactions.map(async (p) => {
        const [payee, notes] = await Promise.all([
          decryptV1String(v1Keys.dek, p.payee_encrypted, v1AadForColumn('payment_transactions', 'payee_encrypted', p.id)),
          decryptV1NullableString(v1Keys.dek, p.notes_encrypted, v1AadForColumn('payment_transactions', 'notes_encrypted', p.id)),
        ]);
        const totalPaidCents = parseDollarsToCentsStrict(p.total_paid, 'payment.total_paid');
        return { row: p, payee: payee.trim(), notes: notes.trim() || null, totalPaidCents };
      }),
    );

    const parentIdsWithNegativeChild = new Set<string>();
    for (const p of payRowsParsed) {
      if (p.row.refund_of_payment_id && p.totalPaidCents < 0) {
        parentIdsWithNegativeChild.add(p.row.refund_of_payment_id);
      }
    }
    const allocIdsWithDistLine = new Set(snapshot.hsa_distribution_lines.map((l) => l.allocation_id));
    const paymentIdsWithDistLine = new Set<string>();
    for (const a of snapshot.payment_allocations) {
      if (allocIdsWithDistLine.has(a.id)) paymentIdsWithDistLine.add(a.payment_id);
    }

    const usedPayDedup = new Set<string>();
    const insertedParents = new Map<string, { totalPaidCents: number; status: 'paid' | 'pending' | 'voided' }>();
    const parentRefundRunningAbs = new Map<string, number>();

    const insertPaymentRow = async (item: (typeof payRowsParsed)[number], isChildPass: boolean) => {
      const p = item.row;
      let status: 'paid' | 'pending' | 'voided';
      if (p.payment_status === 'paid') {
        status = 'paid';
      } else if (p.payment_status === 'pending') {
        status = 'pending';
      } else {
        // v1 'refunded' canonicalization
        if (item.totalPaidCents < 0) {
          status = 'paid';
        } else if (parentIdsWithNegativeChild.has(p.id) || paymentIdsWithDistLine.has(p.id)) {
          status = 'paid';
        } else {
          status = 'voided';
          voidedStandaloneRefundPaymentIds.add(p.id);
        }
      }

      let refundParentId: string | null = isChildPass ? p.refund_of_payment_id : null;
      let detachedParentId: string | null = null;
      if (isChildPass && refundParentId) {
        const parent = insertedParents.get(refundParentId);
        const alreadyAbs = parentRefundRunningAbs.get(refundParentId) ?? 0;
        const canAttach =
          parent !== undefined &&
          parent.status === 'paid' &&
          parent.totalPaidCents > 0 &&
          item.totalPaidCents < 0 &&
          alreadyAbs + Math.abs(item.totalPaidCents) <= parent.totalPaidCents;
        if (canAttach) {
          parentRefundRunningAbs.set(refundParentId, alreadyAbs + Math.abs(item.totalPaidCents));
        } else {
          detachedParentId = refundParentId;
          refundParentId = null;
        }
      }

      const isAutoCopay = p.receipt_serial?.startsWith('AUTO-COPAY:') ? 1 : 0;
      let dedupHmac: string | null = null;
      if (p.receipt_serial?.trim()) {
        const candidate = await computeDedupHmacHex(createdV2.subkeys.kHmac, [
          'payment',
          p.payment_date,
          item.payee,
          item.totalPaidCents,
          p.receipt_serial.trim(),
        ]);
        if (!usedPayDedup.has(candidate)) {
          usedPayDedup.add(candidate);
          dedupHmac = candidate;
        }
      }

      const provObj: Record<string, unknown> = {
        migratedFrom: 'v1',
        v1PaymentStatus: p.payment_status,
        v1LegacyRowReference: p.legacy_row_reference,
      };
      if (detachedParentId) provObj.detachedRefundOfPaymentId = detachedParentId;

      db.run(
        `INSERT INTO payment_transactions (
           id, payment_date, payee, total_paid_cents, payment_method,
           paid_directly_with_hsa, hsa_account_id, receipt_serial, is_auto_copay,
           payment_status, refund_of_payment_id, import_source, notes,
           dedup_hmac, provenance_json, import_batch_id, created_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          p.id, p.payment_date, item.payee, item.totalPaidCents, p.payment_method,
          p.paid_directly_with_hsa ? 1 : 0, p.paid_directly_with_hsa ? primaryHsaAccountId : null,
          p.receipt_serial?.trim() || null, isAutoCopay, status, refundParentId,
          p.import_source, item.notes, dedupHmac, JSON.stringify(provObj), importBatchId, p.created_at,
        ],
      );
      if (!isChildPass) {
        insertedParents.set(p.id, { totalPaidCents: item.totalPaidCents, status });
      }
      db.run(
        `INSERT INTO fts_ledger (entity_type, entity_id, title, party, codes, body) VALUES ('payment', ?, ?, ?, ?, ?)`,
        [p.id, item.payee, item.payee, p.receipt_serial ?? '', item.notes ?? ''],
      );
    };

    for (const item of payRowsParsed) {
      if (!item.row.refund_of_payment_id) await insertPaymentRow(item, false);
    }
    for (const item of payRowsParsed) {
      if (item.row.refund_of_payment_id) await insertPaymentRow(item, true);
    }

    // 7. Migrate payment_allocations
    const allocById = new Map<string, (typeof snapshot.payment_allocations)[number]>();
    for (const a of snapshot.payment_allocations) {
      allocById.set(a.id, a);
      const allocatedCents = parseDollarsToCentsStrict(a.allocated_amount, 'allocation.allocated_amount');
      db.run(
        `INSERT INTO payment_allocations (id, payment_id, expense_id, allocation_type, allocated_cents, import_batch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [a.id, a.payment_id, a.encounter_id, a.allocation_type, allocatedCents, importBatchId, a.created_at],
      );
    }

    // 8. Migrate hsa_distributions & hsa_distribution_lines
    for (const d of snapshot.hsa_distributions) {
      const custKey = (d.custodian_name?.trim() || 'Primary HSA').toLowerCase();
      const hsaAccountId = custodianKeyToAccountId.get(custKey) ?? primaryHsaAccountId;
      const notes = await decryptV1NullableString(
        v1Keys.dek,
        d.notes_encrypted,
        v1AadForColumn('hsa_distributions', 'notes_encrypted', d.id),
      );
      db.run(
        `INSERT INTO hsa_distributions (id, hsa_account_id, tax_year, distribution_date, total_cents, confirmation_number, notes, import_batch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          d.id, hsaAccountId, d.tax_year, d.distribution_date,
          parseDollarsToCentsStrict(d.total_amount, 'distribution.total_amount'),
          d.confirmation_number, notes.trim() || null, importBatchId, d.created_at,
        ],
      );
    }

    for (const l of snapshot.hsa_distribution_lines) {
      const alloc = allocById.get(l.allocation_id);
      if (!alloc) throw new Error(`v1 hsa_distribution_line ${l.id} references missing allocation ${l.allocation_id}`);
      db.run(
        `INSERT INTO hsa_distribution_lines (id, distribution_id, expense_id, allocation_id, amount_cents, import_batch_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          l.id, l.distribution_id, alloc.encounter_id, l.allocation_id,
          parseDollarsToCentsStrict(l.amount, 'dist_line.amount'),
          importBatchId, l.created_at,
        ],
      );
    }

    // 9. Build plan-document linkage index, migrate documents & blobs (Kind=3), and insurance_plans
    const planDocRoleByDocId = new Map<string, { planId: string; role: 'sbc' | 'benefit_booklet' }>();
    const planDocRoleByPath = new Map<string, { planId: string; role: 'sbc' | 'benefit_booklet' }>();

    for (const plan of snapshot.insurance_plans) {
      const rules = (plan.copay_rules_json ?? {}) as Record<string, unknown>;
      const details = (rules.benefit_details ?? {}) as Record<string, unknown>;
      if (typeof details.sbc_document_id === 'string' && details.sbc_document_id) {
        planDocRoleByDocId.set(details.sbc_document_id, { planId: plan.id, role: 'sbc' });
      }
      if (typeof details.booklet_document_id === 'string' && details.booklet_document_id) {
        planDocRoleByDocId.set(details.booklet_document_id, { planId: plan.id, role: 'benefit_booklet' });
      }
      if (plan.sbc_storage_path) {
        planDocRoleByPath.set(plan.sbc_storage_path, { planId: plan.id, role: 'sbc' });
      }
      if (plan.benefit_booklet_storage_path) {
        planDocRoleByPath.set(plan.benefit_booklet_storage_path, { planId: plan.id, role: 'benefit_booklet' });
      }
    }

    const migratedDocIds = new Set<string>();
    const sealAndInsertDoc = async (params: {
      docId: string;
      v1StoragePath: string;
      expectedV1Hmac?: string;
      docType: string;
      standardizedFilename: string;
      originalFilename: string;
      createdAt: string;
      links: Array<{ targetType: 'expense' | 'payment' | 'plan'; targetId: string }>;
    }) => {
      const encBytes = snapshot.encryptedBlobsByStoragePath.get(params.v1StoragePath);
      if (!encBytes) {
        throw new Error(`Missing encrypted v1 blob for document ${params.docId} at ${params.v1StoragePath}`);
      }
      const plaintext = await decryptV1Bytes(v1Keys.dek, encBytes, v1AadForBlob(params.docId));
      if (params.expectedV1Hmac) {
        const actualV1Hmac = await computeV1FileHmacHex(v1Keys.hmacKey, plaintext);
        if (actualV1Hmac !== params.expectedV1Hmac) {
          throw new Error(`V1_FILE_HMAC_MISMATCH for document ${params.docId}`);
        }
      }

      const blobId = params.docId.toLowerCase();
      const prefix = blobId.replaceAll('-', '').slice(0, 2);
      const blobRelPath = `blobs/${prefix}/${blobId}.enc`;
      const v2FileHmacHex = bytesToHex(await hmacSha256Bytes(createdV2.subkeys.kHmac, plaintext));
      const sealed = await sealHlv2Standard({
        key: createdV2.subkeys.kBlob,
        kind: 3,
        householdId: v2HouseholdId,
        objectId: blobId,
        plaintext,
        compress: plaintext.byteLength > 256,
      });
      await storage.writeFileAtomic(blobRelPath, sealed.envelope);
      v1PlaintextBlobBytes += plaintext.byteLength;
      blobsMeta.push({
        blobId,
        path: blobRelPath,
        fileHmacHex: v2FileHmacHex,
        byteSize: plaintext.byteLength,
        paddedByteSize: sealed.paddedByteSize,
      });

      const mimeType = inferMimeType(plaintext, params.originalFilename || params.standardizedFilename);
      db.run(
        `INSERT INTO documents (
           id, blob_id, file_hmac, doc_type, standardized_filename, original_filename,
           mime_type, documented_amount_cents, byte_size, padded_byte_size,
           import_batch_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        [
          params.docId, blobId, v2FileHmacHex, params.docType,
          params.standardizedFilename, params.originalFilename,
          mimeType, plaintext.byteLength, sealed.paddedByteSize,
          importBatchId, params.createdAt,
        ],
      );

      for (const link of params.links) {
        db.run(
          `INSERT OR IGNORE INTO document_links (id, document_id, target_type, target_id, import_batch_id)
           VALUES (?, ?, ?, ?, ?)`,
          [`dl_${params.docId}_${link.targetType}_${link.targetId}`, params.docId, link.targetType, link.targetId, importBatchId],
        );
      }

      db.run(
        `INSERT INTO fts_ledger (entity_type, entity_id, title, party, codes, body) VALUES ('document', ?, ?, '', '', ?)`,
        [params.docId, params.originalFilename, params.standardizedFilename],
      );
      migratedDocIds.add(params.docId.toLowerCase());
    };

    for (const doc of snapshot.encrypted_documents) {
      const originalFilename = await decryptV1String(
        v1Keys.dek,
        doc.original_filename_encrypted,
        v1AadForColumn('encrypted_documents', 'original_filename_encrypted', doc.id),
      );
      const planMatch = planDocRoleByDocId.get(doc.id) ?? planDocRoleByPath.get(doc.storage_path);
      const upgradedDocType =
        doc.doc_type === 'other' && planMatch ? planMatch.role : doc.doc_type;

      const links: Array<{ targetType: 'expense' | 'payment' | 'plan'; targetId: string }> = [];
      if (doc.encounter_id) links.push({ targetType: 'expense', targetId: doc.encounter_id });
      if (doc.payment_id) links.push({ targetType: 'payment', targetId: doc.payment_id });
      if (planMatch) links.push({ targetType: 'plan', targetId: planMatch.planId });

      await sealAndInsertDoc({
        docId: doc.id,
        v1StoragePath: doc.storage_path,
        expectedV1Hmac: doc.file_hmac,
        docType: upgradedDocType,
        standardizedFilename: doc.standardized_filename,
        originalFilename,
        createdAt: doc.created_at,
        links,
      });
    }

    for (const plan of snapshot.insurance_plans) {
      db.run(
        `INSERT INTO insurance_plans (
           id, plan_year, carrier_name, plan_name, plan_type, is_active_plan,
           monthly_premium_cents, estimated_monthly_aptc_cents, employer_hsa_seed_cents,
           annual_deductible_ind_cents, annual_deductible_fam_cents,
           oop_max_ind_cents, oop_max_fam_cents, coinsurance_bps, copay_rules_json, created_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          plan.id, plan.plan_year, plan.carrier_name, plan.plan_name, plan.plan_type,
          plan.is_active_plan ? 1 : 0,
          parseDollarsToCentsStrict(plan.monthly_premium, 'plan.monthly_premium'),
          parseDollarsToCentsStrict(plan.estimated_monthly_aptc, 'plan.estimated_monthly_aptc'),
          parseDollarsToCentsStrict(plan.employer_hsa_seed, 'plan.employer_hsa_seed'),
          parseDollarsToCentsStrict(plan.annual_deductible_individual, 'plan.annual_deductible_individual'),
          parseNullableDollarsToCentsStrict(plan.annual_deductible_family, 'plan.annual_deductible_family'),
          parseDollarsToCentsStrict(plan.oop_max_individual, 'plan.oop_max_individual'),
          parseNullableDollarsToCentsStrict(plan.oop_max_family, 'plan.oop_max_family'),
          parseRateToBpsStrict(plan.coinsurance_rate, 'plan.coinsurance_rate'),
          JSON.stringify(plan.copay_rules_json ?? {}),
          plan.created_at,
        ],
      );

      for (const extra of [
        { path: plan.sbc_storage_path, role: 'sbc' as const },
        { path: plan.benefit_booklet_storage_path, role: 'benefit_booklet' as const },
      ]) {
        if (!extra.path) continue;
        const docId = extractDocIdFromStoragePath(extra.path);
        if (!docId || migratedDocIds.has(docId) || !snapshot.encryptedBlobsByStoragePath.has(extra.path)) continue;
        standalonePlanDocsCount += 1;
        await sealAndInsertDoc({
          docId,
          v1StoragePath: extra.path,
          docType: extra.role,
          standardizedFilename: `${plan.plan_year}_${extra.role}_${docId.slice(0, 8)}.pdf`,
          originalFilename: `${plan.plan_year}_${plan.carrier_name}_${extra.role}.pdf`,
          createdAt: plan.created_at,
          links: [{ targetType: 'plan', targetId: plan.id }],
        });
      }
    }

    // 10. Migrate connected_portals (metadata only — omit OAuth tokens from SQLite!)
    for (const portal of snapshot.connected_portals) {
      db.run(
        `INSERT INTO connected_portals (id, portal_type, organization_name, fhir_base_url, client_id, last_sync_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [portal.id, portal.portal_type, portal.organization_name, portal.fhir_base_url, portal.client_id, portal.last_sync_at, portal.created_at],
      );
    }

    // 11. Migrate longitudinal_metrics & local_ai_insights
    for (const m of snapshot.longitudinal_metrics) {
      const jsonStr = await decryptV1String(
        v1Keys.dek,
        m.payload_encrypted,
        v1AadForColumn('longitudinal_metrics', 'payload_encrypted', m.id),
      );
      const payload = JSON.parse(jsonStr) as {
        metric_name: string;
        metric_value: number;
        unit?: string;
        ref_low?: number | null;
        ref_high?: number | null;
      };
      const expenseId = m.encounter_id && validExpenseIds.has(m.encounter_id) ? m.encounter_id : null;
      db.run(
        `INSERT INTO longitudinal_metrics (
           id, person_id, recorded_date, source, category, metric_name, metric_value, unit, ref_low, ref_high, expense_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          m.id, primarySelfPersonId, m.recorded_date, m.source, m.category,
          payload.metric_name, Number(payload.metric_value), payload.unit ?? null,
          payload.ref_low ?? null, payload.ref_high ?? null, expenseId, m.created_at,
        ],
      );
    }

    for (const insight of snapshot.local_ai_insights) {
      const md = await decryptV1String(
        v1Keys.dek,
        insight.insight_markdown_encrypted,
        v1AadForColumn('local_ai_insights', 'insight_markdown_encrypted', insight.id),
      );
      db.run(
        `INSERT INTO local_ai_insights (id, generated_at, model_name, time_window_days, prompt_focus, insight_markdown)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [insight.id, insight.generated_at, insight.model_name, insight.time_window_days, insight.prompt_focus, md],
      );
    }

    // 12. Re-seal pending v1 RSA-OAEP inbox items into HLV2 Kind=4 X25519 mail-slot envelopes
    const pendingItems = snapshot.pending_inbox.filter((item) => item.status === 'pending');
    if (pendingItems.length > 0) {
      const v1InboxPrivPkcs8 = await decryptV1String(
        v1Keys.dek,
        snapshot.household.inbox_private_key_encrypted,
        v1AadForColumn('households', 'inbox_private_key_encrypted', snapshot.household.id),
      );
      const v2InboxPubRaw = base64ToBytes(createdV2.keyring.inboxPubKeyX25519B64);

      for (const item of pendingItems) {
        const encBytes = item.storage_path
          ? snapshot.encryptedBlobsByStoragePath.get(item.storage_path)
          : item.payload_encrypted
            ? base64ToBytes(item.payload_encrypted)
            : undefined;
        if (!encBytes) {
          throw new Error(`Missing encrypted payload for pending_inbox item ${item.id}`);
        }
        const decInbox = await decryptV1PendingInboxPayload({
          privateKeyPkcs8Base64: v1InboxPrivPkcs8,
          inboxId: item.id,
          wrappedAesKeyBase64: item.wrapped_aes_key,
          encryptedFileBytes: encBytes,
          metadataEncrypted: item.metadata_encrypted,
        });
        const sealedMail = await sealHlv2MailSlot({
          householdId: v2HouseholdId,
          inboxId: item.id,
          inboxPublicKeyRaw: v2InboxPubRaw,
          plaintext: decInbox.fileBytes,
          compress: decInbox.fileBytes.byteLength > 256,
        });
        resealedPendingInboxItems.push({
          inboxId: item.id,
          source: item.source,
          mimeType: item.mime_type,
          createdAt: item.created_at,
          envelope: sealedMail.envelope,
          envelopeSha256: sealedMail.envelopeSha256,
          paddedByteSize: sealedMail.paddedByteSize,
        });
      }
    }

    // 13. Seal seq=0 Genesis Checkpoint & write signed VaultDirectory artifacts
    await storage.writeFileAtomic(
      'keys/keyring.json',
      utf8ToBytes(JSON.stringify(createdV2.keyring, null, 2)),
    );
    await storage.writeFileAtomic('keys/desktop_secrets.enc', createdV2.desktopSecretsEnvelope);

    const checkpointId = crypto.randomUUID().toLowerCase();
    const sqliteBytes = db.serialize();
    const sealedChk = await sealHlv2Standard({
      key: createdV2.subkeys.kEnc,
      kind: 2,
      householdId: v2HouseholdId,
      objectId: checkpointId,
      plaintext: sqliteBytes,
      compress: true,
    });
    const checkpointFile = `checkpoints/chk-${padSeq10(0)}-${checkpointId}.enc`;
    await storage.writeFileAtomic(checkpointFile, sealedChk.envelope);
    const genesisCommandHash = `CHECKPOINT_GENESIS:${sealedChk.envelopeSha256}`;

    // Re-save final checkpoint with exact genesisCommandHash inside household_config
    db.run(
      `UPDATE household_config SET last_command_seq = 0, last_command_hash = ?, updated_at = ? WHERE household_id = ?`,
      [genesisCommandHash, now, v2HouseholdId],
    );
    const finalChkId = crypto.randomUUID().toLowerCase();
    const finalChkSealed = await sealHlv2Standard({
      key: createdV2.subkeys.kEnc,
      kind: 2,
      householdId: v2HouseholdId,
      objectId: finalChkId,
      plaintext: db.serialize(),
      compress: true,
    });
    await storage.deleteFile(checkpointFile);
    const finalCheckpointFile = `checkpoints/chk-${padSeq10(0)}-${finalChkId}.enc`;
    await storage.writeFileAtomic(finalCheckpointFile, finalChkSealed.envelope);
    const finalGenesisHash = `CHECKPOINT_GENESIS:${finalChkSealed.envelopeSha256}`;

    const { path: headPath, head } = await buildSignedHeadFile({
      metaMacKey: createdV2.subkeys.kMetaMac,
      householdId: v2HouseholdId,
      deviceId,
      seq: 0,
      commandHash: finalGenesisHash,
      createdAt: now,
    });
    await storage.writeFileAtomic(headPath, utf8ToBytes(JSON.stringify(head, null, 2)));

    const unsignedManifest: Omit<VaultManifestV2, 'manifestHmacB64'> = {
      format: 'HLV2-MANIFEST',
      version: 2,
      householdId: v2HouseholdId,
      vaultHkdfSaltB64: createdV2.keyring.vaultHkdfSaltB64,
      schemaUserVersion: SCHEMA_USER_VERSION,
      createdAt: now,
      latestSeq: 0,
      latestCommandHash: finalGenesisHash,
      checkpointFile: finalCheckpointFile,
      checkpointSeq: 0,
      checkpointId: finalChkId,
      checkpointSha256: finalChkSealed.envelopeSha256,
      commandFiles: [],
      blobs: blobsMeta,
    };
    const manifestHmacB64 = await signJcsHmacBase64(
      createdV2.subkeys.kMetaMac,
      unsignedManifest as unknown as Record<string, unknown>,
    );
    await storage.writeFileAtomic(
      'manifest.json',
      utf8ToBytes(JSON.stringify({ ...unsignedManifest, manifestHmacB64 }, null, 2)),
    );

    await trustStore.writeTrustState({
      format: 'HLV2-TRUST-STATE',
      version: 2,
      householdId: v2HouseholdId,
      highestSeenSeq: 0,
      highestSeenCommandHash: finalGenesisHash,
      minKeyringVersion: createdV2.keyring.keyringVersion,
      updatedAt: now,
    });

    // 14. Re-open through VaultEngine & run Two-Tier Gate
    const reopened = await VaultEngine.open({
      storage,
      trustStore,
      sqliteFactory,
      deviceId,
      subkeys: createdV2.subkeys,
    });
    try {
      if (reopened.status !== 'writable' || reopened.currentSeq !== 0) {
        throw new Error(`Post-migration VaultEngine check failed: status=${reopened.status}, seq=${reopened.currentSeq}`);
      }

      const parityReport = computeRawAccountingParity({
        snapshot,
        db: reopened.db,
        standalonePlanDocsCount,
        v1PlaintextBlobBytes,
        v2ManifestBlobCount: reopened.blobsMeta.length,
        v2ManifestBlobBytes: reopened.blobsMeta.reduce((acc, b) => acc + b.byteSize, 0),
      });
      if (!parityReport.passed) {
        throw new Error(
          `MIGRATION_PARITY_FAILED: ${parityReport.failedChecks.map((c) => `${c.name} (v1=${c.v1Value}, v2=${c.v2Value})`).join('; ')}`,
        );
      }

      const deltaReport = computeRuleUpgradeDeltaReport({
        snapshot,
        db: reopened.db,
        effectiveEstablishedDate,
        voidedStandaloneRefundPaymentIds,
      });
      if (deltaReport.unexplainedExpenseDeltas.length > 0) {
        throw new Error(
          `MIGRATION_UNEXPLAINED_DELTA: ${deltaReport.unexplainedExpenseDeltas.map((d) => d.expenseId).join(', ')}`,
        );
      }

      return {
        sourceMode: snapshot.sourceMode,
        v1HouseholdId: snapshot.household.id,
        v2HouseholdId,
        recoveryKey: createdV2.recoveryKey,
        checkpointSeq: 0,
        checkpointId: finalChkId,
        checkpointFile: finalCheckpointFile,
        checkpointSha256: finalChkSealed.envelopeSha256,
        genesisCommandHash: finalGenesisHash,
        createdPersons,
        createdHsaAccounts,
        importBatchId,
        resealedPendingInboxItems,
        parityReport,
        deltaReport,
      };
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
  }
}

export { decryptV1Bytes } from './v1Crypto';
