/**
 * Milestone M3b core ledger commands (`packages/core`).
 * Provides tail-command inspection, 1-click payment proof amount confirmation (`B -> A`),
 * and atomic duplicate `persons` merging (preserving `aliases_json` & tax relationships).
 */

import type { RowMutation } from '../recovery/offlineVault';
import { HLV2_MAX_CHUNK_MUTATIONS, type VaultEngine } from './commandEngine';

export interface TailCommandSummary {
  commandId: string;
  seq: number;
  commandType: string;
  createdAt: string;
  domainSummary?: Record<string, unknown>;
  tableCount: number;
}

export function listTailCommandSummaries(engine: VaultEngine, limit = 25): TailCommandSummary[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return [...engine.commandLog]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, safeLimit)
    .map((rec) => {
      const tables = new Set(rec.payload.writeSet.map((m) => m.table));
      return {
        commandId: rec.commandId,
        seq: rec.seq,
        commandType: rec.payload.commandType,
        createdAt: rec.payload.createdAt,
        domainSummary: rec.payload.domainSummary,
        tableCount: tables.size,
      };
    });
}

export async function confirmDocumentAmount(
  engine: VaultEngine,
  params: { documentId: string; documentedAmountCents: number; nowIso?: string },
): Promise<{ seq: number; commandId: string }> {
  if (!Number.isInteger(params.documentedAmountCents) || params.documentedAmountCents < 0) {
    throw new Error('documentedAmountCents must be a nonnegative integer');
  }
  const existing = engine.db.queryOne<{ id: string; deleted_at: string | null }>(
    'SELECT id, deleted_at FROM documents WHERE id = ?',
    [params.documentId],
  );
  if (!existing || existing.deleted_at !== null) {
    throw new Error(`Active document not found: ${params.documentId}`);
  }
  const now = params.nowIso ?? new Date().toISOString();
  const rec = await engine.commitCommand({
    commandType: 'ConfirmDocumentAmount',
    createdAt: now,
    domainSummary: {
      documentId: params.documentId,
      documentedAmountCents: params.documentedAmountCents,
    },
    writeSet: [
      {
        op: 'update',
        table: 'documents',
        pk: { id: params.documentId },
        after: { documented_amount_cents: params.documentedAmountCents },
      },
    ],
  });
  return { seq: rec.seq, commandId: rec.commandId };
}

function parseAliasesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  } catch {
    return [];
  }
}

export interface MergeDuplicatePersonsResult {
  rePointedCount: number;
  mergedAliases: string[];
  lastSeq: number;
}

export async function mergeDuplicatePersons(
  engine: VaultEngine,
  params: { sourcePersonId: string; targetPersonId: string; nowIso?: string },
): Promise<MergeDuplicatePersonsResult> {
  const { sourcePersonId, targetPersonId } = params;
  if (!sourcePersonId || !targetPersonId) {
    throw new Error('Both sourcePersonId and targetPersonId are required');
  }
  if (sourcePersonId === targetPersonId) {
    throw new Error('Cannot merge a household member into themselves');
  }

  const source = engine.db.queryOne<{
    id: string;
    display_name: string;
    aliases_json: string;
    deleted_at: string | null;
  }>('SELECT id, display_name, aliases_json, deleted_at FROM persons WHERE id = ?', [sourcePersonId]);
  if (!source || source.deleted_at !== null) {
    throw new Error(`Source member not found or already archived: ${sourcePersonId}`);
  }

  const target = engine.db.queryOne<{
    id: string;
    display_name: string;
    aliases_json: string;
    deleted_at: string | null;
  }>('SELECT id, display_name, aliases_json, deleted_at FROM persons WHERE id = ?', [targetPersonId]);
  if (!target || target.deleted_at !== null) {
    throw new Error(`Target member not found or already archived: ${targetPersonId}`);
  }

  const now = params.nowIso ?? new Date().toISOString();
  const targetNameLower = target.display_name.trim().toLowerCase();
  const seenLower = new Set<string>([targetNameLower]);
  const mergedAliases: string[] = [];

  for (const candidate of [
    ...parseAliasesJson(target.aliases_json),
    source.display_name,
    ...parseAliasesJson(source.aliases_json),
  ]) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    mergedAliases.push(trimmed);
  }

  const writeSet: RowMutation[] = [];
  let rePointedCount = 0;

  const hsaRows = engine.db.queryAll<{ id: string }>(
    'SELECT id FROM hsa_accounts WHERE owner_person_id = ? ORDER BY id',
    [sourcePersonId],
  );
  for (const r of hsaRows) {
    writeSet.push({
      op: 'update',
      table: 'hsa_accounts',
      pk: { id: r.id },
      after: { owner_person_id: targetPersonId },
    });
    rePointedCount += 1;
  }

  const episodeRows = engine.db.queryAll<{ id: string }>(
    'SELECT id FROM care_episodes WHERE person_id = ? ORDER BY id',
    [sourcePersonId],
  );
  for (const r of episodeRows) {
    writeSet.push({
      op: 'update',
      table: 'care_episodes',
      pk: { id: r.id },
      after: { person_id: targetPersonId },
    });
    rePointedCount += 1;
  }

  const expenseRows = engine.db.queryAll<{ id: string }>(
    'SELECT id FROM expenses WHERE person_id = ? ORDER BY id',
    [sourcePersonId],
  );
  for (const r of expenseRows) {
    writeSet.push({
      op: 'update',
      table: 'expenses',
      pk: { id: r.id },
      after: { person_id: targetPersonId, updated_at: now },
    });
    rePointedCount += 1;
  }

  const metricRows = engine.db.queryAll<{ id: string }>(
    'SELECT id FROM longitudinal_metrics WHERE person_id = ? ORDER BY id',
    [sourcePersonId],
  );
  for (const r of metricRows) {
    writeSet.push({
      op: 'update',
      table: 'longitudinal_metrics',
      pk: { id: r.id },
      after: { person_id: targetPersonId },
    });
    rePointedCount += 1;
  }

  const rollupRows = engine.db.queryAll<{ id: string }>(
    'SELECT id FROM metric_monthly_rollups WHERE person_id = ? ORDER BY id',
    [sourcePersonId],
  );
  for (const r of rollupRows) {
    writeSet.push({
      op: 'update',
      table: 'metric_monthly_rollups',
      pk: { id: r.id },
      after: { person_id: targetPersonId },
    });
    rePointedCount += 1;
  }

  // Handle UNIQUE (owner_person_id, patient_person_id, tax_year) including soft-deleted rows
  const allTaxRels = engine.db.queryAll<{
    id: string;
    owner_person_id: string;
    patient_person_id: string;
    tax_year: number;
  }>('SELECT id, owner_person_id, patient_person_id, tax_year FROM person_tax_relationships ORDER BY id');

  const takenKeys = new Set<string>();
  const toRewire: typeof allTaxRels = [];
  for (const rel of allTaxRels) {
    if (rel.owner_person_id === sourcePersonId || rel.patient_person_id === sourcePersonId) {
      toRewire.push(rel);
    } else {
      takenKeys.add(`${rel.owner_person_id}|${rel.patient_person_id}|${rel.tax_year}`);
    }
  }

  for (const rel of toRewire) {
    const nextOwner = rel.owner_person_id === sourcePersonId ? targetPersonId : rel.owner_person_id;
    const nextPatient =
      rel.patient_person_id === sourcePersonId ? targetPersonId : rel.patient_person_id;
    const nextKey = `${nextOwner}|${nextPatient}|${rel.tax_year}`;
    if (nextOwner === nextPatient || takenKeys.has(nextKey)) {
      writeSet.push({
        op: 'delete',
        table: 'person_tax_relationships',
        pk: { id: rel.id },
      });
    } else {
      takenKeys.add(nextKey);
      writeSet.push({
        op: 'update',
        table: 'person_tax_relationships',
        pk: { id: rel.id },
        after: { owner_person_id: nextOwner, patient_person_id: nextPatient },
      });
      rePointedCount += 1;
    }
  }

  writeSet.push(
    {
      op: 'update',
      table: 'persons',
      pk: { id: targetPersonId },
      after: { aliases_json: JSON.stringify(mergedAliases) },
    },
    {
      op: 'update',
      table: 'persons',
      pk: { id: sourcePersonId },
      after: { deleted_at: now },
    },
  );

  let lastSeq: number;
  if (writeSet.length <= HLV2_MAX_CHUNK_MUTATIONS) {
    const rec = await engine.commitCommand({
      commandType: 'MergeDuplicatePersons',
      createdAt: now,
      domainSummary: {
        sourcePersonId,
        targetPersonId,
        sourceDisplayName: source.display_name,
        targetDisplayName: target.display_name,
        rePointedCount,
      },
      writeSet,
    });
    lastSeq = rec.seq;
  } else {
    const recs = await engine.commitChunkedWriteSet({
      commandType: 'MergeDuplicatePersons',
      batchId: crypto.randomUUID().toLowerCase(),
      writeSet,
      maxMutationsPerPart: HLV2_MAX_CHUNK_MUTATIONS,
    });
    lastSeq = recs[recs.length - 1]?.seq ?? engine.currentSeq;
  }

  return { rePointedCount, mergedAliases, lastSeq };
}
