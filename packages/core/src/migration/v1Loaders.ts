/**
 * Read-only v1 (v0.1.24) snapshot loaders:
 *  1. `.hlvault.zip` backup archives (with SHA-256 verification)
 *  2. Live v1 Supabase (paginated across all 13 tables + v_encounter_substantiation + phi-vault blobs)
 */

import JSZip from 'jszip';
import { sha256Hex, toArrayBuffer, utf8ToBytes } from '../crypto/bytes';
import type {
  V1BackupManifest,
  V1ClinicalEncounterRow,
  V1ConnectedPortalRow,
  V1EncounterSubstantiationRow,
  V1EncryptedDocumentRow,
  V1HouseholdMemberRow,
  V1HouseholdRow,
  V1HsaDistributionLineRow,
  V1HsaDistributionRow,
  V1InsurancePlanRow,
  V1LocalAiInsightRow,
  V1LongitudinalMetricRow,
  V1PaymentAllocationRow,
  V1PaymentTransactionRow,
  V1PendingInboxRow,
  V1UserSecurityProfileRow,
  V1VaultSnapshot,
} from './v1Types';

const OPTIONAL_PHASE34_TABLES = [
  'insurance_plans',
  'connected_portals',
  'longitudinal_metrics',
  'local_ai_insights',
  'pending_inbox',
] as const;

export async function loadV1FromBackupZip(
  archiveBytes: Uint8Array | ArrayBuffer,
): Promise<V1VaultSnapshot> {
  const zip = await JSZip.loadAsync(archiveBytes);
  const manifestFile = zip.file('manifest.json');
  const dbFile = zip.file('database.json');
  if (!manifestFile || !dbFile) {
    throw new Error('v1 backup archive is missing manifest.json or database.json');
  }

  const manifest = JSON.parse(await manifestFile.async('string')) as V1BackupManifest;
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Unsupported v1 backup schemaVersion: ${String(manifest.schemaVersion)}`);
  }

  const databaseJsonText = await dbFile.async('string');
  const actualDbSha = await sha256Hex(utf8ToBytes(databaseJsonText));
  if (actualDbSha !== manifest.hashes.databaseJsonSha256) {
    throw new Error('V1_BACKUP_DB_SHA256_MISMATCH: database.json failed hash verification');
  }

  const rawDump = JSON.parse(databaseJsonText) as Record<string, unknown>;
  const household = rawDump.household as V1HouseholdRow;
  const userSecurityProfile = rawDump.user_security_profile as V1UserSecurityProfileRow;
  if (!household?.id || !userSecurityProfile?.user_id) {
    throw new Error('v1 backup database.json missing household or user_security_profile');
  }

  const encryptedDocuments = (rawDump.encrypted_documents ?? []) as V1EncryptedDocumentRow[];
  const encryptedBlobsByStoragePath = new Map<string, Uint8Array<ArrayBuffer>>();
  const docIdToStoragePath = new Map<string, string>();

  for (const doc of encryptedDocuments) {
    const expectedPath = `${household.id}/${doc.id}.enc`;
    if (doc.storage_path.toLowerCase() !== expectedPath.toLowerCase()) {
      throw new Error(`Invalid v1 storage_path for document ${doc.id}: ${doc.storage_path}`);
    }
    if (!manifest.hashes.blobsSha256[doc.id]) {
      throw new Error(`Document ${doc.id} is missing from manifest.hashes.blobsSha256`);
    }
    docIdToStoragePath.set(doc.id, doc.storage_path);
  }

  for (const [docId, expectedHash] of Object.entries(manifest.hashes.blobsSha256)) {
    const entry = zip.file(`blobs/${docId}.enc`);
    if (!entry) {
      throw new Error(`Missing encrypted blob blobs/${docId}.enc in v1 backup`);
    }
    const bytes = toArrayBuffer(await entry.async('uint8array'));
    const actualHash = await sha256Hex(bytes);
    if (actualHash !== expectedHash) {
      throw new Error(`V1_BACKUP_BLOB_SHA256_MISMATCH: blobs/${docId}.enc`);
    }
    const path = docIdToStoragePath.get(docId) ?? `${household.id}/${docId}.enc`;
    encryptedBlobsByStoragePath.set(path, bytes);
  }

  const omittedTables: string[] = [];
  for (const name of OPTIONAL_PHASE34_TABLES) {
    if (!Array.isArray(rawDump[name])) {
      omittedTables.push(name);
    }
  }

  return {
    sourceMode: 'v1_backup_zip',
    household,
    household_members: (rawDump.household_members ?? []) as V1HouseholdMemberRow[],
    user_security_profile: userSecurityProfile,
    clinical_encounters: (rawDump.clinical_encounters ?? []) as V1ClinicalEncounterRow[],
    payment_transactions: (rawDump.payment_transactions ?? []) as V1PaymentTransactionRow[],
    payment_allocations: (rawDump.payment_allocations ?? []) as V1PaymentAllocationRow[],
    hsa_distributions: (rawDump.hsa_distributions ?? []) as V1HsaDistributionRow[],
    hsa_distribution_lines: (rawDump.hsa_distribution_lines ?? []) as V1HsaDistributionLineRow[],
    encrypted_documents: encryptedDocuments,
    insurance_plans: Array.isArray(rawDump.insurance_plans)
      ? (rawDump.insurance_plans as V1InsurancePlanRow[])
      : [],
    connected_portals: Array.isArray(rawDump.connected_portals)
      ? (rawDump.connected_portals as V1ConnectedPortalRow[])
      : [],
    longitudinal_metrics: Array.isArray(rawDump.longitudinal_metrics)
      ? (rawDump.longitudinal_metrics as V1LongitudinalMetricRow[])
      : [],
    local_ai_insights: Array.isArray(rawDump.local_ai_insights)
      ? (rawDump.local_ai_insights as V1LocalAiInsightRow[])
      : [],
    pending_inbox: Array.isArray(rawDump.pending_inbox)
      ? (rawDump.pending_inbox as V1PendingInboxRow[])
      : [],
    encryptedBlobsByStoragePath,
    omittedTables,
  };
}

// ============================================================
// Live Read-Only v1 Supabase Paginated Loader
// ============================================================

export interface V1SupabaseQueryResult<T = Record<string, unknown>> {
  data: T[] | null;
  error: { message: string } | null;
}

export interface V1SupabaseSingleResult<T = Record<string, unknown>> {
  data: T | null;
  error: { message: string } | null;
}

export interface V1SupabaseQueryBuilder {
  select(columns: string): V1SupabaseQueryBuilder;
  eq(column: string, value: string): V1SupabaseQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): V1SupabaseQueryBuilder;
  range(from: number, to: number): PromiseLike<V1SupabaseQueryResult>;
  single(): PromiseLike<V1SupabaseSingleResult>;
}

export interface V1SupabaseReadClient {
  from(table: string): V1SupabaseQueryBuilder;
  storage: {
    from(bucket: string): {
      createSignedUrl(
        path: string,
        expiresIn: number,
      ): PromiseLike<{ data: { signedUrl: string } | null; error: { message: string } | null }>;
    };
  };
}

export interface LoadLiveV1Options {
  householdId: string;
  userId: string;
  pageSize?: number;
  concurrency?: number;
  downloadBlob?: (storagePath: string) => Promise<Uint8Array>;
  onProgress?: (stage: string, count: number) => void;
}

async function fetchAllPages<T>(
  pageSize: number,
  buildPage: (from: number, to: number) => PromiseLike<V1SupabaseQueryResult>,
): Promise<T[]> {
  const rows: T[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await buildPage(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as T[];
    if (page.length === 0) break;
    rows.push(...page);
    if (page.length < pageSize) break;
    offset += page.length;
  }
  return rows;
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      await worker(items[idx]);
    }
  });
  await Promise.all(workers);
}

export async function loadV1FromLiveSupabase(
  client: V1SupabaseReadClient,
  options: LoadLiveV1Options,
): Promise<V1VaultSnapshot> {
  const pageSize = Math.max(1, options.pageSize ?? 1000);
  const concurrency = Math.max(1, options.concurrency ?? 5);
  const hhId = options.householdId;

  const [hhRes, secRes] = await Promise.all([
    client.from('households').select('*').eq('id', hhId).single(),
    client.from('user_security_profile').select('*').eq('user_id', options.userId).single(),
  ]);
  if (hhRes.error || !hhRes.data) {
    throw new Error(hhRes.error?.message ?? `v1 household not found: ${hhId}`);
  }
  if (secRes.error || !secRes.data) {
    throw new Error(secRes.error?.message ?? `v1 user_security_profile not found: ${options.userId}`);
  }

  const fetchHhById = <T>(table: string) =>
    fetchAllPages<T>(pageSize, (from, to) =>
      client.from(table).select('*').eq('household_id', hhId).order('id', { ascending: true }).range(from, to),
    );

  const [
    household_members,
    clinical_encounters,
    payment_transactions,
    payment_allocations,
    hsa_distributions,
    hsa_distribution_lines,
    encrypted_documents,
    insurance_plans,
    connected_portals,
    longitudinal_metrics,
    local_ai_insights,
    pending_inbox,
    live_substantiation_rows,
  ] = await Promise.all([
    fetchAllPages<V1HouseholdMemberRow>(pageSize, (from, to) =>
      client
        .from('household_members')
        .select('*')
        .eq('household_id', hhId)
        .order('household_id', { ascending: true })
        .order('user_id', { ascending: true })
        .range(from, to),
    ),
    fetchHhById<V1ClinicalEncounterRow>('clinical_encounters'),
    fetchHhById<V1PaymentTransactionRow>('payment_transactions'),
    fetchHhById<V1PaymentAllocationRow>('payment_allocations'),
    fetchHhById<V1HsaDistributionRow>('hsa_distributions'),
    fetchHhById<V1HsaDistributionLineRow>('hsa_distribution_lines'),
    fetchHhById<V1EncryptedDocumentRow>('encrypted_documents'),
    fetchHhById<V1InsurancePlanRow>('insurance_plans'),
    fetchHhById<V1ConnectedPortalRow>('connected_portals'),
    fetchAllPages<V1LongitudinalMetricRow>(pageSize, (from, to) =>
      client
        .from('longitudinal_metrics')
        .select('*')
        .eq('household_id', hhId)
        .order('recorded_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchHhById<V1LocalAiInsightRow>('local_ai_insights'),
    fetchHhById<V1PendingInboxRow>('pending_inbox'),
    fetchAllPages<V1EncounterSubstantiationRow>(pageSize, (from, to) =>
      client
        .from('v_encounter_substantiation')
        .select('*')
        .eq('household_id', hhId)
        .order('encounter_id', { ascending: true })
        .range(from, to),
    ),
  ]);

  options.onProgress?.('tables_loaded', clinical_encounters.length + longitudinal_metrics.length);

  // Collect all unique encrypted Storage paths referenced by v1 rows
  const storagePaths = new Set<string>();
  for (const doc of encrypted_documents) {
    if (doc.storage_path) storagePaths.add(doc.storage_path);
  }
  for (const plan of insurance_plans) {
    if (plan.sbc_storage_path) storagePaths.add(plan.sbc_storage_path);
    if (plan.benefit_booklet_storage_path) storagePaths.add(plan.benefit_booklet_storage_path);
  }
  for (const inboxItem of pending_inbox) {
    if (inboxItem.status === 'pending' && inboxItem.storage_path) {
      storagePaths.add(inboxItem.storage_path);
    }
  }

  const encryptedBlobsByStoragePath = new Map<string, Uint8Array<ArrayBuffer>>();
  const downloadOne =
    options.downloadBlob ??
    (async (storagePath: string) => {
      const { data: signed, error: signErr } = await client.storage
        .from('phi-vault')
        .createSignedUrl(storagePath, 120);
      if (signErr || !signed) {
        throw new Error(signErr?.message ?? `Failed to sign v1 blob: ${storagePath}`);
      }
      const resp = await fetch(signed.signedUrl);
      if (!resp.ok) {
        throw new Error(`Failed to fetch v1 blob ${storagePath} (${resp.status})`);
      }
      return new Uint8Array(await resp.arrayBuffer());
    });

  let downloaded = 0;
  await runBounded([...storagePaths], concurrency, async (storagePath) => {
    const bytes = await downloadOne(storagePath);
    encryptedBlobsByStoragePath.set(storagePath, toArrayBuffer(bytes));
    downloaded += 1;
    options.onProgress?.('blobs_downloaded', downloaded);
  });

  return {
    sourceMode: 'v1_live_supabase',
    household: hhRes.data as unknown as V1HouseholdRow,
    household_members,
    user_security_profile: secRes.data as unknown as V1UserSecurityProfileRow,
    clinical_encounters,
    payment_transactions,
    payment_allocations,
    hsa_distributions,
    hsa_distribution_lines,
    encrypted_documents,
    insurance_plans,
    connected_portals,
    longitudinal_metrics,
    local_ai_insights,
    pending_inbox,
    live_substantiation_rows,
    encryptedBlobsByStoragePath,
    omittedTables: [],
  };
}
