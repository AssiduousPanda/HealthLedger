'use client';

import React, { Suspense, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { consumePendingSmartAuth } from '@/lib/fhir/smartAuth';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { savePortalTokens } from '@/lib/vault/phase4Records';

function SmartCallbackInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { household, dek } = useVault();
  const [statusMessage, setStatusMessage] = useState('Completing SMART on FHIR OAuth exchange...');
  const [error, setError] = useState<string | null>(null);
  const handledRef = useRef(false);

  useEffect(() => {
    if (!household || !dek || handledRef.current) return;
    handledRef.current = true;
    let cancelled = false;

    async function completeOAuth() {
      if (!household || !dek) return;
      const errParam = searchParams.get('error');
      if (errParam) {
        setError(searchParams.get('error_description') || errParam);
        return;
      }

      const code = searchParams.get('code');
      const state = searchParams.get('state');
      if (!code || !state) {
        setError('Missing authorization code or state parameter.');
        return;
      }

      const pending = consumePendingSmartAuth(state);
      if (!pending) {
        setError('OAuth state mismatch or expired session. Please try connecting again.');
        return;
      }

      try {
        const resp = await fetch('/api/fhir/proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'token',
            tokenEndpoint: pending.tokenEndpoint,
            grantType: 'authorization_code',
            clientId: pending.clientId,
            code,
            redirectUri: pending.redirectUri,
            codeVerifier: pending.codeVerifier,
          }),
        });

        const tokenJson = (await resp.json()) as {
          access_token?: string;
          refresh_token?: string;
          patient?: string;
          expires_in?: number;
          error?: string;
        };

        if (!resp.ok || !tokenJson.access_token) {
          throw new Error(tokenJson.error ?? 'Token exchange failed');
        }

        const supabase = getSupabaseBrowserClient();
        await savePortalTokens(supabase, household.id, pending.portalId, dek, {
          accessToken: tokenJson.access_token,
          refreshToken: tokenJson.refresh_token,
          fhirPatientId: tokenJson.patient,
          expiresInSeconds: tokenJson.expires_in,
        });

        if (!cancelled) {
          setStatusMessage('Portal authorized and tokens encrypted with your Household DEK.');
          router.replace('/portals');
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'OAuth callback failed');
        }
      }
    }

    const id = setTimeout(() => {
      void completeOAuth();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [dek, household, router, searchParams]);

  return (
    <div className="mx-auto max-w-lg rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-3">
      <h1 className="text-lg font-semibold text-[#0F172A]">SMART on FHIR Authorization</h1>
      {error ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
          <Link
            href="/portals"
            className="inline-flex items-center rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
          >
            &larr; Back to Portals
          </Link>
        </div>
      ) : (
        <p className="text-sm text-[#475569]">{statusMessage}</p>
      )}
    </div>
  );
}

export default function PortalsCallbackPage() {
  return (
    <AppShell>
      <Suspense
        fallback={
          <div className="mx-auto max-w-lg rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
            Loading OAuth callback...
          </div>
        }
      >
        <SmartCallbackInner />
      </Suspense>
    </AppShell>
  );
}
