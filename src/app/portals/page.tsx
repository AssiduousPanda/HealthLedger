'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  HelpCircle,
  Link2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import {
  PORTAL_PRESETS,
  buildSmartAuthorizeUrl,
  generatePkcePair,
  savePendingSmartAuth,
  type PortalPreset,
} from '@/lib/fhir/smartAuth';
import { formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  deleteConnectedPortal,
  listDecryptedPortals,
  savePortalTokens,
  syncPortalNow,
  upsertConnectedPortal,
} from '@/lib/vault/phase4Records';
import { listDecryptedEncounters } from '@/lib/vault/records';
import type { ClinicalEncounter, ConnectedPortal, PortalType } from '@/types/database';

const CANONICAL_HTTPS_CALLBACK_URL = 'https://healthledger-vault.vercel.app/portals/callback';

export default function PortalsPage() {
  const { household, user, dek, hmacKey, isDesktopApp } = useVault();
  const [portals, setPortals] = useState<ConnectedPortal[]>([]);
  const [missingEobEncounters, setMissingEobEncounters] = useState<ClinicalEncounter[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastAuthDebug, setLastAuthDebug] = useState<{
    authorizationEndpoint: string;
    clientId: string;
    redirectUri: string;
    scope: string;
    aud: string;
  } | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);

  const [selectedPresetId, setSelectedPresetId] = useState<string>(PORTAL_PRESETS[0].id);
  const [originUrl, setOriginUrl] = useState('https://healthledger-vault.vercel.app');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [portalType, setPortalType] = useState<PortalType>('ehr_clinical');
  const [orgName, setOrgName] = useState(PORTAL_PRESETS[0].organization_name);
  const [fhirBaseUrl, setFhirBaseUrl] = useState(PORTAL_PRESETS[0].fhir_base_url);
  const [clientId, setClientId] = useState('');
  const [scopes, setScopes] = useState(PORTAL_PRESETS[0].default_scopes);
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const [portalList, encounters] = await Promise.all([
        listDecryptedPortals(supabase, household.id, dek),
        listDecryptedEncounters(supabase, { householdId: household.id, dek, hmacKey }),
      ]);
      setPortals(portalList);
      setMissingEobEncounters(
        encounters.filter(
          (e) => Boolean(e.payer_eob_fhir_id) && !e.substantiation.has_eob,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load FHIR portals');
    } finally {
      setLoading(false);
    }
  }, [dek, hmacKey, household]);

  useEffect(() => {
    const id = setTimeout(() => {
      setOriginUrl(window.location.origin);
      void loadData();
    }, 0);
    return () => clearTimeout(id);
  }, [loadData]);

  function applyPreset(preset: PortalPreset) {
    setSelectedPresetId(preset.id);
    setPortalType(preset.portal_type);
    setOrgName(preset.organization_name);
    setFhirBaseUrl(preset.fhir_base_url);
    setScopes(preset.default_scopes);
  }

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // Clipboard unavailable in restricted context
    }
  }

  const activePreset =
    PORTAL_PRESETS.find((p) => p.id === selectedPresetId) ?? PORTAL_PRESETS[0];
  // On Desktop (Electron), use the canonical HTTPS callback URL so Epic/insurers never reject http://localhost;
  // Electron's OAuth popup intercepts the HTTPS redirect and forwards ?code=&state= to the local server.
  const redirectUri = isDesktopApp
    ? CANONICAL_HTTPS_CALLBACK_URL
    : `${originUrl}/portals/callback`;

  async function handleSavePortal(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !user || !dek) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await upsertConnectedPortal(supabase, household.id, user.id, dek, {
        portal_type: portalType,
        organization_name: orgName,
        fhir_base_url: fhirBaseUrl,
        client_id: clientId,
      });
      setOrgName('');
      setFhirBaseUrl('');
      setClientId('');
      setNotice('Portal saved. Click Connect / Re-authorize to complete SMART on FHIR OAuth.');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save portal');
    } finally {
      setSaving(false);
    }
  }

  async function handleConnectSmart(portal: ConnectedPortal) {
    setError(null);
    try {
      const discResp = await fetch('/api/fhir/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'discover',
          fhirBaseUrl: portal.fhir_base_url,
        }),
      });
      const discJson = (await discResp.json()) as {
        authorization_endpoint?: string;
        token_endpoint?: string;
        error?: string;
      };
      if (!discResp.ok || !discJson.authorization_endpoint || !discJson.token_endpoint) {
        throw new Error(discJson.error ?? 'Failed to discover SMART endpoints');
      }

      const { codeVerifier, codeChallenge } = await generatePkcePair();
      const state = crypto.randomUUID();
      const activeRedirectUri = isDesktopApp
        ? CANONICAL_HTTPS_CALLBACK_URL
        : `${window.location.origin}/portals/callback`;

      savePendingSmartAuth({
        portalId: portal.id,
        state,
        codeVerifier,
        tokenEndpoint: discJson.token_endpoint,
        redirectUri: activeRedirectUri,
        clientId: portal.client_id,
      });

      const preset = PORTAL_PRESETS.find((p) => p.portal_type === portal.portal_type);
      const effectiveScope =
        portal.portal_type === portalType && scopes.trim()
          ? scopes.trim()
          : (preset?.default_scopes ?? scopes.trim());
      setLastAuthDebug({
        authorizationEndpoint: discJson.authorization_endpoint,
        clientId: portal.client_id,
        redirectUri: activeRedirectUri,
        scope: effectiveScope,
        aud: portal.fhir_base_url,
      });
      const authUrl = buildSmartAuthorizeUrl({
        authorizationEndpoint: discJson.authorization_endpoint,
        clientId: portal.client_id,
        redirectUri: activeRedirectUri,
        scope: effectiveScope,
        state,
        codeChallenge,
        aud: portal.fhir_base_url,
      });

      const desktopAuth =
        typeof window !== 'undefined'
          ? (
              window as Window & {
                __HEALTHLEDGER_DESKTOP__?: {
                  openPortalAuthWindow?: (payload: {
                    authUrl: string;
                    callbackUrl: string;
                  }) => Promise<{
                    ok: boolean;
                    callbackUrl?: string;
                    cancelled?: boolean;
                    error?: string;
                  }>;
                };
              }
            ).__HEALTHLEDGER_DESKTOP__?.openPortalAuthWindow
          : undefined;

      if (desktopAuth) {
        if (!household || !dek) {
          throw new Error('Unlock your vault before connecting a portal.');
        }
        setNotice(
          `Opened ${portal.organization_name} sign-in in a separate window. Close that window at any time to cancel.`,
        );
        const res = await desktopAuth({ authUrl, callbackUrl: activeRedirectUri });
        if (res.cancelled) {
          setNotice('Portal sign-in window closed.');
          return;
        }
        if (!res.ok || !res.callbackUrl) {
          throw new Error(res.error ?? 'Portal authorization did not complete.');
        }

        const parsedCallback = new URL(res.callbackUrl);
        const cbError = parsedCallback.searchParams.get('error');
        if (cbError) {
          throw new Error(parsedCallback.searchParams.get('error_description') || cbError);
        }
        const cbCode = parsedCallback.searchParams.get('code');
        const cbState = parsedCallback.searchParams.get('state');
        if (!cbCode || !cbState) {
          throw new Error('Portal redirect did not include an authorization code or state.');
        }
        if (cbState !== state) {
          throw new Error('OAuth state mismatch. Please try connecting again.');
        }

        setNotice(`Completing ${portal.organization_name} token exchange...`);
        const tokenResp = await fetch('/api/fhir/proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'token',
            tokenEndpoint: discJson.token_endpoint,
            grantType: 'authorization_code',
            clientId: portal.client_id,
            code: cbCode,
            redirectUri: activeRedirectUri,
            codeVerifier,
          }),
        });
        const tokenJson = (await tokenResp.json()) as {
          access_token?: string;
          refresh_token?: string;
          patient?: string;
          expires_in?: number;
          error?: string;
          details?: { error_description?: string; error?: string };
        };
        if (!tokenResp.ok || !tokenJson.access_token) {
          const detail = tokenJson.details?.error_description || tokenJson.details?.error;
          throw new Error(
            `${tokenJson.error ?? 'Token exchange failed'}${detail ? ` — ${detail}` : ''}`,
          );
        }

        const supabase = getSupabaseBrowserClient();
        await savePortalTokens(supabase, household.id, portal.id, dek, {
          accessToken: tokenJson.access_token,
          refreshToken: tokenJson.refresh_token,
          fhirPatientId: tokenJson.patient,
          expiresInSeconds: tokenJson.expires_in,
        });
        await loadData();
        setNotice(
          `Connected ${portal.organization_name} and encrypted your access token. Click Sync now to import records.`,
        );
      } else {
        window.location.assign(authUrl);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start SMART OAuth flow');
    }
  }

  async function handleSync(portal: ConnectedPortal) {
    if (!household || !user || !dek || !hmacKey) return;
    setSyncingId(portal.id);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const res = await syncPortalNow(
        supabase,
        { householdId: household.id, dek, hmacKey },
        user.id,
        portal,
      );
      setNotice(
        `Synced ${portal.organization_name}: ${res.importedEncounters} encounters, ${res.importedLabs} lab results (${res.skippedDuplicates} duplicates skipped).${res.warnings.length > 0 ? ` Warnings: ${res.warnings.join(' | ')}` : ''}`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Portal sync failed');
    } finally {
      setSyncingId(null);
    }
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A]">
            FHIR R4 portals (Epic & CARIN Blue Button)
          </h1>
          <p className="text-sm text-[#475569]">
            Optional SMART on FHIR R4 sync for Swedish/Providence Epic clinical records and Regence
            / Premera payer EOB claims. OAuth tokens are encrypted client-side with your Household
            DEK.
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
            {notice}
          </div>
        )}

        {lastAuthDebug && (
          <details className="rounded-lg border border-[#E2E6EC] bg-white px-4 py-3 text-xs text-[#475569]">
            <summary className="cursor-pointer font-semibold text-[#0F172A]">
              Last OAuth Request Diagnostics (compare against Epic App Registration)
            </summary>
            <dl className="mt-2.5 grid gap-1.5 font-mono">
              <div>
                <dt className="inline font-sans font-semibold text-[#0F172A]">Redirect URI: </dt>
                <dd className="inline break-all">{lastAuthDebug.redirectUri}</dd>
              </div>
              <div>
                <dt className="inline font-sans font-semibold text-[#0F172A]">Client ID: </dt>
                <dd className="inline break-all">{lastAuthDebug.clientId}</dd>
              </div>
              <div>
                <dt className="inline font-sans font-semibold text-[#0F172A]">Scopes: </dt>
                <dd className="inline break-all">{lastAuthDebug.scope}</dd>
              </div>
              <div>
                <dt className="inline font-sans font-semibold text-[#0F172A]">Audience (aud): </dt>
                <dd className="inline break-all">{lastAuthDebug.aud}</dd>
              </div>
              <div>
                <dt className="inline font-sans font-semibold text-[#0F172A]">Authorize URL: </dt>
                <dd className="inline break-all">{lastAuthDebug.authorizationEndpoint}</dd>
              </div>
            </dl>
          </details>
        )}

        {/* Missing EOB PDF Reminders */}
        {missingEobEncounters.length > 0 && (
          <section className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-5 space-y-2 text-sm">
            <div className="flex items-center gap-2 font-semibold text-[#B45309]">
              <AlertTriangle className="h-4 w-4" />
              <span>
                Missing EOB PDF reminder ({missingEobEncounters.length} FHIR-stubbed claims)
              </span>
            </div>
            <p className="text-xs text-[#475569]">
              These claims were synced via CARIN Blue Button EOB API and still need their official
              EOB PDF archived in{' '}
              <Link href="/documents" className="font-medium text-[#0F5132] underline">
                Documents
              </Link>{' '}
              for Grade A IRS audit substantiation.
            </p>
            <ul className="space-y-1 text-xs text-[#0F172A]">
              {missingEobEncounters.slice(0, 6).map((enc) => (
                <li key={enc.id} className="tabular-nums">
                  {enc.service_date} — {enc.provider} ({enc.service_description})
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Add Portal Form */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-[#0F172A]">Add FHIR R4 portal</h2>
            <span className="text-xs text-[#475569]">
              Optional — you can also export claims CSV / EOB PDFs and drop them in{' '}
              <Link href="/import" className="font-medium text-[#0F5132] underline">
                Import Files
              </Link>
              .
            </span>
          </div>

          <div className="flex flex-wrap gap-2">
            {PORTAL_PRESETS.map((preset) => {
              const active = preset.id === activePreset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className={`hl-transition rounded-lg border px-3 py-1.5 text-xs font-medium ${
                    active
                      ? 'border-[#0F5132] bg-[#ECFDF5] text-[#0F5132]'
                      : 'border-[#E2E6EC] bg-[#EEF1F4] text-[#0F172A] hover:bg-[#E2E6EC]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#0F172A]">
                <HelpCircle className="h-4 w-4 text-[#0F5132]" />
                How to get a SMART OAuth Client ID for {activePreset.organization_name || 'this portal'}
              </span>
              {activePreset.registrationUrl && (
                <a
                  href={activePreset.registrationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-[#0F5132] hover:underline"
                >
                  Open developer portal
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
            <p className="leading-relaxed text-[#475569]">{activePreset.setupNotes}</p>
            <ol className="list-decimal space-y-2 pl-4 text-[#475569]">
              <li>
                Choose <strong>App Type: Public Client (PKCE · No client secret)</strong> and{' '}
                <strong>Patient-Facing Access (FHIR R4)</strong>.
              </li>
              <li>
                Set <strong>Redirect URI</strong> to:{' '}
                <span className="mt-1 inline-flex flex-wrap items-center gap-1.5">
                  <code className="rounded bg-white px-2 py-0.5 font-mono text-[11px] text-[#0F172A] border border-[#E2E6EC]">
                    {redirectUri}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyValue('redirect', redirectUri)}
                    className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] bg-white px-2 py-0.5 text-[11px] font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                  >
                    {copiedKey === 'redirect' ? (
                      <>
                        <Check className="h-3 w-3 text-[#0F5132]" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" /> Copy
                      </>
                    )}
                  </button>
                </span>
                {originUrl.startsWith('http://localhost') && (
                  <span className="mt-1 block text-[11px] text-[#B45309]">
                    Note: Most insurers require an <code>https://</code> Redirect URI, so register{' '}
                    <code>https://healthledger-vault.vercel.app/portals/callback</code> and authorize
                    from the Vercel web app (synced data still shows on your desktop app).
                  </span>
                )}
              </li>
              <li>
                Enable these <strong>OAuth Scopes</strong>:{' '}
                <span className="mt-1 inline-flex flex-wrap items-center gap-1.5">
                  <code className="break-all rounded bg-white px-2 py-0.5 font-mono text-[11px] text-[#0F172A] border border-[#E2E6EC]">
                    {scopes}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyValue('scopes', scopes)}
                    className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] bg-white px-2 py-0.5 text-[11px] font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                  >
                    {copiedKey === 'scopes' ? (
                      <>
                        <Check className="h-3 w-3 text-[#0F5132]" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" /> Copy
                      </>
                    )}
                  </button>
                </span>
              </li>
              <li>
                Paste the issued <strong>Client ID</strong> below, click <strong>Save portal</strong>,
                then click <strong>Connect / Re-authorize</strong> on the saved card to sync.
              </li>
            </ol>
          </div>

          <form onSubmit={handleSavePortal} className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block font-medium">Portal type</label>
              <select
                value={portalType}
                onChange={(e) => setPortalType(e.target.value as PortalType)}
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="ehr_clinical">EHR Clinical (US Core R4)</option>
                <option value="payer_eob">Payer EOB (CARIN Blue Button R4)</option>
              </select>
            </div>
            <div>
              <label className="block font-medium">Organization name</label>
              <input
                type="text"
                required
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                placeholder="Swedish / Providence or Regence WA"
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
              />
            </div>
            <div>
              <label className="block font-medium">FHIR R4 base URL (https://)</label>
              <input
                type="url"
                required
                value={fhirBaseUrl}
                onChange={(e) => setFhirBaseUrl(e.target.value)}
                placeholder="https://fhir.example.org/r4"
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
              />
            </div>
            <div>
              <label className="block font-medium">SMART OAuth Client ID</label>
              <input
                type="text"
                required
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="Registered SMART app client_id"
                className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
              />
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={saving}
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                {saving ? 'Saving...' : 'Save portal'}
              </button>
            </div>
          </form>
        </section>

        {/* Connected Portals List */}
        <section className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
          <div className="border-b border-[#E2E6EC] px-5 py-3 text-sm font-semibold text-[#0F172A]">
            Configured portals ({portals.length})
          </div>
          {loading ? (
            <div className="p-6 text-sm text-[#475569]">Decrypting portal credentials...</div>
          ) : portals.length === 0 ? (
            <div className="p-6 text-sm text-[#475569]">
              No FHIR portals configured yet. CSV/PDF imports on the Import and Inbox pages work
              without any portal registration.
            </div>
          ) : (
            <div className="divide-y divide-[#E2E6EC]">
              {portals.map((portal) => (
                <div
                  key={portal.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 text-sm"
                >
                  <div>
                    <p className="font-semibold text-[#0F172A]">{portal.organization_name}</p>
                    <p className="text-xs text-[#475569]">
                      {portal.portal_type === 'ehr_clinical' ? 'EHR US Core R4' : 'Payer CARIN EOB'} ·{' '}
                      {portal.fhir_base_url}
                    </p>
                    <p className="mt-0.5 text-xs text-[#475569] tabular-nums">
                      Token: {portal.access_token ? 'Authorized (encrypted)' : 'Not connected'} ·
                      Last sync: {portal.last_sync_at ? formatDate(portal.last_sync_at) : 'Never'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => void handleConnectSmart(portal)}
                      className="hl-transition inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      {portal.access_token ? 'Re-authorize' : 'Connect'}
                    </button>
                    <button
                      type="button"
                      disabled={!portal.access_token || syncingId === portal.id}
                      onClick={() => void handleSync(portal)}
                      className="hl-transition inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {syncingId === portal.id ? 'Syncing...' : 'Sync now'}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!household || !window.confirm('Remove this portal?')) return;
                        const supabase = getSupabaseBrowserClient();
                        await deleteConnectedPortal(supabase, household.id, portal.id);
                        await loadData();
                      }}
                      aria-label={`Delete ${portal.organization_name}`}
                      className="text-[#475569] hover:text-[#B91C1C]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
