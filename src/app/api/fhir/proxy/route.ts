import { NextResponse } from 'next/server';
import { assertSafeFhirDns, validateSafeFhirUrl } from '@/lib/fhir/ssrf';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const SAFE_RESOURCE_PATH_REGEX =
  /^(ExplanationOfBenefit|Encounter|Observation|Patient)(\?[^#]*)?$/;
const FHIR_FETCH_TIMEOUT_MS = 15_000;
const MAX_SAFE_REDIRECTS = 2;

async function safeFhirFetch(rawUrl: string, init: RequestInit): Promise<Response> {
  let currentUrl = validateSafeFhirUrl(rawUrl);
  await assertSafeFhirDns(currentUrl);

  for (let hop = 0; hop <= MAX_SAFE_REDIRECTS; hop++) {
    const resp = await fetch(currentUrl.toString(), {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(FHIR_FETCH_TIMEOUT_MS),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location || hop === MAX_SAFE_REDIRECTS) {
        throw new Error('FHIR endpoint returned an unsafe or excessive redirect');
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = validateSafeFhirUrl(nextUrl.toString());
      await assertSafeFhirDns(currentUrl);
      continue;
    }

    return resp;
  }

  throw new Error('FHIR endpoint redirect limit exceeded');
}

function extractCapabilityEndpoints(capability: Record<string, unknown>): {
  authorization_endpoint?: string;
  token_endpoint?: string;
} {
  const rest = Array.isArray(capability.rest) ? capability.rest : [];
  for (const r of rest) {
    const security = (r as { security?: { extension?: Array<Record<string, unknown>> } })?.security;
    const exts = Array.isArray(security?.extension) ? security.extension : [];
    for (const ext of exts) {
      if (
        ext.url === 'http://fhir-registry.smarthealthit.org/StructureDefinition/oauth-uris' &&
        Array.isArray(ext.extension)
      ) {
        let authUrl: string | undefined;
        let tokenUrl: string | undefined;
        for (const sub of ext.extension as Array<{ url?: string; valueUri?: string }>) {
          if (sub.url === 'authorize' && sub.valueUri) authUrl = sub.valueUri;
          if (sub.url === 'token' && sub.valueUri) tokenUrl = sub.valueUri;
        }
        return { authorization_endpoint: authUrl, token_endpoint: tokenUrl };
      }
    }
  }
  return {};
}

export async function POST(request: Request) {
  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    return NextResponse.json(
      { error: 'Supabase is not configured' },
      { status: 500 },
    );
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const action = String(body.action ?? '');

  if (action === 'discover') {
    let baseUrl: URL;
    try {
      baseUrl = validateSafeFhirUrl(String(body.fhirBaseUrl ?? ''));
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Invalid FHIR base URL' },
        { status: 400 },
      );
    }

    const base = baseUrl.toString().replace(/\/+$/, '');
    try {
      const smartResp = await safeFhirFetch(`${base}/.well-known/smart-configuration`, {
        headers: { Accept: 'application/json' },
      });
      if (smartResp.ok) {
        const smartJson = (await smartResp.json()) as {
          authorization_endpoint?: string;
          token_endpoint?: string;
        };
        if (smartJson.authorization_endpoint && smartJson.token_endpoint) {
          validateSafeFhirUrl(smartJson.authorization_endpoint);
          validateSafeFhirUrl(smartJson.token_endpoint);
          return NextResponse.json({
            authorization_endpoint: smartJson.authorization_endpoint,
            token_endpoint: smartJson.token_endpoint,
          });
        }
      }

      const metaResp = await safeFhirFetch(`${base}/metadata`, {
        headers: { Accept: 'application/fhir+json, application/json' },
      });
      if (!metaResp.ok) {
        return NextResponse.json(
          { error: `FHIR discovery failed (HTTP ${metaResp.status})` },
          { status: 502 },
        );
      }
      const cap = (await metaResp.json()) as Record<string, unknown>;
      const endpoints = extractCapabilityEndpoints(cap);
      if (!endpoints.authorization_endpoint || !endpoints.token_endpoint) {
        return NextResponse.json(
          { error: 'Could not locate SMART authorization/token endpoints in FHIR metadata' },
          { status: 502 },
        );
      }
      validateSafeFhirUrl(endpoints.authorization_endpoint);
      validateSafeFhirUrl(endpoints.token_endpoint);
      return NextResponse.json(endpoints);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'SMART discovery failed' },
        { status: 502 },
      );
    }
  }

  if (action === 'token') {
    let tokenUrl: URL;
    try {
      tokenUrl = validateSafeFhirUrl(String(body.tokenEndpoint ?? ''));
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Invalid token endpoint' },
        { status: 400 },
      );
    }

    const grantType = String(body.grantType ?? 'authorization_code');
    const form = new URLSearchParams();
    form.set('grant_type', grantType);
    form.set('client_id', String(body.clientId ?? ''));

    if (grantType === 'authorization_code') {
      form.set('code', String(body.code ?? ''));
      form.set('redirect_uri', String(body.redirectUri ?? ''));
      form.set('code_verifier', String(body.codeVerifier ?? ''));
    } else if (grantType === 'refresh_token') {
      form.set('refresh_token', String(body.refreshToken ?? ''));
    } else {
      return NextResponse.json({ error: 'Unsupported grant_type' }, { status: 400 });
    }

    const resp = await safeFhirFetch(tokenUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return NextResponse.json(
        { error: 'OAuth token exchange failed', details: json },
        { status: resp.status },
      );
    }

    return NextResponse.json(json);
  }

  if (action === 'fetch_bundle') {
    let baseUrl: URL;
    try {
      baseUrl = validateSafeFhirUrl(String(body.fhirBaseUrl ?? ''));
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'Invalid FHIR base URL' },
        { status: 400 },
      );
    }

    const resourcePath = String(body.resourcePath ?? '').trim();
    if (
      !resourcePath ||
      resourcePath.includes('..') ||
      resourcePath.includes('://') ||
      !SAFE_RESOURCE_PATH_REGEX.test(resourcePath)
    ) {
      return NextResponse.json({ error: 'Invalid FHIR resourcePath' }, { status: 400 });
    }

    const accessToken = String(body.accessToken ?? '').trim();
    if (!accessToken) {
      return NextResponse.json({ error: 'Missing accessToken' }, { status: 400 });
    }

    const target = `${baseUrl.toString().replace(/\/+$/, '')}/${resourcePath}`;
    const resp = await safeFhirFetch(target, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/fhir+json, application/json',
      },
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const wwwAuthenticate = resp.headers.get('www-authenticate') ?? undefined;
      return NextResponse.json(
        {
          error: `FHIR request failed (${resp.status})`,
          details: data,
          ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
        },
        { status: resp.status },
      );
    }

    return NextResponse.json(data);
  }

  return NextResponse.json({ error: 'Unknown FHIR proxy action' }, { status: 400 });
}
