import type { SupabaseClient } from '@supabase/supabase-js';
import {
  aadForColumn,
  decryptNullableString,
  encryptNullableString,
} from '@/lib/crypto/aes';
import {
  extractBundleEntries,
  mapFhirEncounterToDraft,
  mapFhirEobToEncounter,
  mapFhirObservationToMetric,
  type FhirEncounterResource,
  type FhirExplanationOfBenefit,
  type FhirObservationResource,
} from '@/lib/fhir/mappers';
import { createEncryptedMetric } from '@/lib/vault/phase3Records';
import {
  listDecryptedEncounters,
  upsertEncryptedEncounter,
  type VaultCryptoContext,
} from '@/lib/vault/records';
import type {
  ConnectedPortal,
  ConnectedPortalRow,
  PortalType,
} from '@/types/database';

export function encodePortalTokenPayload(
  accessToken: string,
  fhirPatientId?: string | null,
): string {
  const cleanPatient = fhirPatientId?.trim();
  if (!cleanPatient) return accessToken;
  return JSON.stringify({ v: 1, accessToken, patientId: cleanPatient });
}

export function decodePortalTokenPayload(raw: string): {
  accessToken: string;
  fhirPatientId: string | null;
} {
  if (raw.startsWith('{"v":1,')) {
    try {
      const parsed = JSON.parse(raw) as {
        v?: number;
        accessToken?: string;
        patientId?: string;
      };
      if (parsed.v === 1 && typeof parsed.accessToken === 'string') {
        return {
          accessToken: parsed.accessToken,
          fhirPatientId: typeof parsed.patientId === 'string' && parsed.patientId ? parsed.patientId : null,
        };
      }
    } catch {
      // Fall through to legacy plain-string token
    }
  }
  return { accessToken: raw, fhirPatientId: null };
}

export async function listDecryptedPortals(
  supabase: SupabaseClient,
  householdId: string,
  dek: CryptoKey,
): Promise<ConnectedPortal[]> {
  const { data, error } = await supabase
    .from('connected_portals')
    .select('*')
    .eq('household_id', householdId)
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);
  const rows = (data ?? []) as ConnectedPortalRow[];

  return Promise.all(
    rows.map(async (row) => {
      const [rawAccessToken, refresh_token] = await Promise.all([
        decryptNullableString(
          dek,
          row.access_token_encrypted,
          aadForColumn('connected_portals', 'access_token_encrypted', row.id),
        ),
        decryptNullableString(
          dek,
          row.refresh_token_encrypted,
          aadForColumn('connected_portals', 'refresh_token_encrypted', row.id),
        ),
      ]);
      const decodedToken = decodePortalTokenPayload(rawAccessToken);
      return {
        id: row.id,
        household_id: row.household_id,
        user_id: row.user_id,
        portal_type: row.portal_type,
        organization_name: row.organization_name,
        fhir_base_url: row.fhir_base_url,
        client_id: row.client_id,
        access_token: decodedToken.accessToken,
        refresh_token,
        fhir_patient_id: decodedToken.fhirPatientId,
        token_expires_at: row.token_expires_at,
        last_sync_at: row.last_sync_at,
        created_at: row.created_at,
      };
    }),
  );
}

export async function upsertConnectedPortal(
  supabase: SupabaseClient,
  householdId: string,
  userId: string,
  dek: CryptoKey,
  input: {
    id?: string;
    portal_type: PortalType;
    organization_name: string;
    fhir_base_url: string;
    client_id: string;
    access_token?: string;
    refresh_token?: string;
    token_expires_at?: string | null;
  },
): Promise<string> {
  const id = input.id ?? crypto.randomUUID();
  const [access_token_encrypted, refresh_token_encrypted] = await Promise.all([
    encryptNullableString(
      dek,
      input.access_token,
      aadForColumn('connected_portals', 'access_token_encrypted', id),
    ),
    encryptNullableString(
      dek,
      input.refresh_token,
      aadForColumn('connected_portals', 'refresh_token_encrypted', id),
    ),
  ]);

  const payload = {
    id,
    household_id: householdId,
    user_id: userId,
    portal_type: input.portal_type,
    organization_name: input.organization_name.trim(),
    fhir_base_url: input.fhir_base_url.trim().replace(/\/+$/, ''),
    client_id: input.client_id.trim(),
    ...(input.access_token !== undefined ? { access_token_encrypted } : {}),
    ...(input.refresh_token !== undefined ? { refresh_token_encrypted } : {}),
    ...(input.token_expires_at !== undefined
      ? { token_expires_at: input.token_expires_at }
      : {}),
  };

  const { error } = input.id
    ? await supabase
        .from('connected_portals')
        .update(payload)
        .eq('id', id)
        .eq('household_id', householdId)
    : await supabase.from('connected_portals').insert(payload);

  if (error) throw new Error(error.message);
  return id;
}

export async function savePortalTokens(
  supabase: SupabaseClient,
  householdId: string,
  portalId: string,
  dek: CryptoKey,
  tokens: {
    accessToken: string;
    refreshToken?: string;
    fhirPatientId?: string;
    expiresInSeconds?: number;
  },
): Promise<void> {
  const encodedAccess = encodePortalTokenPayload(tokens.accessToken, tokens.fhirPatientId);
  const [access_token_encrypted, refresh_token_encrypted] = await Promise.all([
    encryptNullableString(
      dek,
      encodedAccess,
      aadForColumn('connected_portals', 'access_token_encrypted', portalId),
    ),
    tokens.refreshToken
      ? encryptNullableString(
          dek,
          tokens.refreshToken,
          aadForColumn('connected_portals', 'refresh_token_encrypted', portalId),
        )
      : Promise.resolve(undefined),
  ]);

  const expiresAt = tokens.expiresInSeconds
    ? new Date(Date.now() + tokens.expiresInSeconds * 1000).toISOString()
    : null;

  const { error } = await supabase
    .from('connected_portals')
    .update({
      access_token_encrypted,
      ...(refresh_token_encrypted !== undefined ? { refresh_token_encrypted } : {}),
      token_expires_at: expiresAt,
    })
    .eq('id', portalId)
    .eq('household_id', householdId);

  if (error) throw new Error(error.message);
}

export async function deleteConnectedPortal(
  supabase: SupabaseClient,
  householdId: string,
  portalId: string,
): Promise<void> {
  const { error } = await supabase
    .from('connected_portals')
    .delete()
    .eq('id', portalId)
    .eq('household_id', householdId);
  if (error) throw new Error(error.message);
}

export interface PortalSyncResult {
  importedEncounters: number;
  importedLabs: number;
  skippedDuplicates: number;
  warnings: string[];
}

function extractFhirErrorDiagnostics(details: unknown, wwwAuthenticate?: string): string {
  if (details && typeof details === 'object') {
    const obj = details as {
      issue?: Array<{ diagnostics?: string; details?: { text?: string }; code?: string }>;
      error_description?: string;
      message?: string;
    };
    if (Array.isArray(obj.issue) && obj.issue.length > 0) {
      const parts = obj.issue
        .map((i) => i.diagnostics || i.details?.text || i.code)
        .filter(Boolean);
      if (parts.length > 0) return parts.join(' | ');
    }
    const fallback = obj.error_description || obj.message;
    if (fallback) return fallback;
  }
  if (wwwAuthenticate) {
    const errMatch = wwwAuthenticate.match(/error="([^"]+)"/i);
    const descMatch = wwwAuthenticate.match(/error_description="([^"]+)"/i);
    if (errMatch || descMatch) {
      return [errMatch?.[1], descMatch?.[1]].filter(Boolean).join(': ');
    }
    return wwwAuthenticate;
  }
  return '';
}

async function proxyFetchBundle(
  fhirBaseUrl: string,
  resourcePath: string,
  accessToken: string,
): Promise<unknown> {
  const resp = await fetch('/api/fhir/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'fetch_bundle',
      fhirBaseUrl,
      resourcePath,
      accessToken,
    }),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    error?: string;
    details?: unknown;
    wwwAuthenticate?: string;
  };
  if (!resp.ok) {
    const diag = extractFhirErrorDiagnostics(json.details, json.wwwAuthenticate);
    const baseMsg = json.error ?? `FHIR sync failed (${resp.status})`;
    throw new Error(
      `${baseMsg} on "${resourcePath}"${diag ? ` — ${diag}` : ''}`,
    );
  }
  return json;
}

export async function syncPortalNow(
  supabase: SupabaseClient,
  ctx: VaultCryptoContext,
  userId: string,
  portal: ConnectedPortal,
): Promise<PortalSyncResult> {
  if (!portal.access_token) {
    throw new Error('Portal is not authorized yet. Click Connect / Re-authorize first.');
  }

  const existing = await listDecryptedEncounters(supabase, ctx);
  const knownEobIds = new Set(existing.map((e) => e.payer_eob_fhir_id).filter(Boolean));
  const knownFhirEncIds = new Set(existing.map((e) => e.fhir_encounter_id).filter(Boolean));

  let importedEncounters = 0;
  let importedLabs = 0;
  let skippedDuplicates = 0;
  const warnings: string[] = [];

  const patientParam = portal.fhir_patient_id
    ? `patient=${encodeURIComponent(portal.fhir_patient_id)}&`
    : '';

  if (portal.portal_type === 'payer_eob') {
    const bundle = await proxyFetchBundle(
      portal.fhir_base_url,
      `ExplanationOfBenefit?${patientParam}_count=50`,
      portal.access_token,
    );
    const resources = extractBundleEntries(bundle);
    for (const res of resources) {
      if (res.resourceType !== 'ExplanationOfBenefit' || !res.id) continue;
      const eob = res as unknown as FhirExplanationOfBenefit;
      if (knownEobIds.has(eob.id)) {
        skippedDuplicates++;
        continue;
      }
      const draft = mapFhirEobToEncounter(eob, portal.id);
      await upsertEncryptedEncounter(supabase, ctx, draft);
      knownEobIds.add(eob.id);
      importedEncounters++;
    }
  } else {
    const [encRes, obsRes] = await Promise.allSettled([
      proxyFetchBundle(
        portal.fhir_base_url,
        `Encounter?${patientParam}_count=50`,
        portal.access_token,
      ),
      proxyFetchBundle(
        portal.fhir_base_url,
        `Observation?${patientParam}category=laboratory&_count=100`,
        portal.access_token,
      ),
    ]);

    if (encRes.status === 'rejected' && obsRes.status === 'rejected') {
      const hint = !portal.fhir_patient_id
        ? ' (No FHIR patient ID was saved on this token — click Re-authorize first.)'
        : ' (Verify Encounter.Search (R4) and Observation.Search (Labs, R4) are selected under Incoming APIs on fhir.epic.com.)';
      const e1 = encRes.reason instanceof Error ? encRes.reason.message : String(encRes.reason);
      const e2 = obsRes.reason instanceof Error ? obsRes.reason.message : String(obsRes.reason);
      throw new Error(`${e1}; ${e2}${hint}`);
    }

    if (encRes.status === 'fulfilled') {
      for (const res of extractBundleEntries(encRes.value)) {
        if (res.resourceType !== 'Encounter' || !res.id) continue;
        const enc = res as unknown as FhirEncounterResource;
        if (knownFhirEncIds.has(enc.id)) {
          skippedDuplicates++;
          continue;
        }
        const draft = mapFhirEncounterToDraft(enc, portal.id);
        await upsertEncryptedEncounter(supabase, ctx, draft);
        knownFhirEncIds.add(enc.id);
        importedEncounters++;
      }
    } else {
      warnings.push(
        `Encounters skipped: ${encRes.reason instanceof Error ? encRes.reason.message : String(encRes.reason)}`,
      );
    }

    if (obsRes.status === 'fulfilled') {
      for (const res of extractBundleEntries(obsRes.value)) {
        if (res.resourceType !== 'Observation') continue;
        const metric = mapFhirObservationToMetric(res as unknown as FhirObservationResource);
        if (!metric) continue;
        await createEncryptedMetric(supabase, ctx.householdId, userId, ctx.dek, metric);
        importedLabs++;
      }
    } else {
      const msg = obsRes.reason instanceof Error ? obsRes.reason.message : String(obsRes.reason);
      const labHint = /403|insufficient_scope/i.test(msg)
        ? ' — enable Observation.Search (Labs) (R4) under Incoming APIs on fhir.epic.com and re-authorize to sync lab results.'
        : '';
      warnings.push(`Labs skipped: ${msg}${labHint}`);
    }
  }

  const { error: updErr } = await supabase
    .from('connected_portals')
    .update({ last_sync_at: new Date().toISOString() })
    .eq('id', portal.id)
    .eq('household_id', ctx.householdId);
  if (updErr) throw new Error(updErr.message);

  return { importedEncounters, importedLabs, skippedDuplicates, warnings };
}
