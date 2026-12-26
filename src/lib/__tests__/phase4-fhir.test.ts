import { describe, expect, it, vi } from 'vitest';
import { POST as fhirProxyPost } from '@/app/api/fhir/proxy/route';
import { bytesToBase64Url, utf8ToBytes } from '@/lib/crypto/encoding';
import {
  extractBundleEntries,
  mapFhirEncounterToDraft,
  mapFhirEobToEncounter,
  mapFhirObservationToMetric,
} from '@/lib/fhir/mappers';
import { buildSmartAuthorizeUrl, generatePkcePair } from '@/lib/fhir/smartAuth';
import { assertSafeFhirDns, validateSafeFhirUrl } from '@/lib/fhir/ssrf';
import { decodePortalTokenPayload, encodePortalTokenPayload } from '@/lib/vault/phase4Records';

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user: null } }),
    },
  })),
}));

describe('FHIR SSRF Protection', () => {
  it('allows public HTTPS FHIR endpoints and blocks HTTP, localhost, RFC1918, metadata, and IPv6 loopback', () => {
    expect(validateSafeFhirUrl('https://fhir.providence.org/api/FHIR/R4').hostname).toBe(
      'fhir.providence.org',
    );
    expect(() => validateSafeFhirUrl('http://fhir.providence.org/api/FHIR/R4')).toThrow();
    expect(() => validateSafeFhirUrl('https://localhost:8443/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://127.0.0.1/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://10.0.0.5/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://172.16.0.1/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://192.168.1.1/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => validateSafeFhirUrl('https://[::1]/fhir')).toThrow();
    expect(() => validateSafeFhirUrl('https://user:pass@fhir.example.com/r4')).toThrow();
  });

  it('rejects private/loopback IP literals and unresolvable hostnames in assertSafeFhirDns', async () => {
    await expect(assertSafeFhirDns(new URL('https://127.0.0.1/fhir'))).rejects.toThrow(/blocked/i);
    await expect(assertSafeFhirDns(new URL('https://169.254.169.254/fhir'))).rejects.toThrow(/blocked/i);
    await expect(
      assertSafeFhirDns(new URL('https://nonexistent.invalid.healthledger.test/fhir')),
    ).rejects.toThrow();
  });
});

describe('SMART on FHIR PKCE & Authorize URL', () => {
  it('generates valid S256 PKCE code challenge matching SHA-256 of verifier', async () => {
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const digest = await crypto.subtle.digest('SHA-256', utf8ToBytes(codeVerifier));
    expect(codeChallenge).toBe(bytesToBase64Url(new Uint8Array(digest)));

    const authUrl = new URL(
      buildSmartAuthorizeUrl({
        authorizationEndpoint: 'https://fhir.regence.com/oauth2/authorize',
        clientId: 'hl-client-1',
        redirectUri: 'https://vault.example.com/portals/callback',
        scope: 'openid patient/ExplanationOfBenefit.read',
        state: 'state-xyz',
        codeChallenge,
        aud: 'https://fhir.regence.com/r4',
      }),
    );

    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBe(codeChallenge);
    expect(authUrl.searchParams.get('aud')).toBe('https://fhir.regence.com/r4');
  });
});

describe('FHIR R4 Mappers (CARIN Blue Button & US Core)', () => {
  it('maps CARIN Blue Button R4 ExplanationOfBenefit into encounter draft', () => {
    const draft = mapFhirEobToEncounter(
      {
        resourceType: 'ExplanationOfBenefit',
        id: 'eob-999',
        patient: { display: 'Alex' },
        provider: { display: 'Swedish Medical Center' },
        billablePeriod: { start: '2026-05-11' },
        type: { coding: [{ code: 'professional', display: 'Professional' }] },
        diagnosis: [{ diagnosisCodeableConcept: { coding: [{ code: 'M54.5' }] } }],
        item: [
          {
            servicedDate: '2026-05-11',
            productOrService: { text: 'Office visit', coding: [{ code: '99214' }] },
          },
        ],
        total: [
          { category: { coding: [{ code: 'submitted' }] }, amount: { value: 300 } },
          { category: { coding: [{ code: 'eligible' }] }, amount: { value: 220 } },
          { category: { coding: [{ code: 'benefit' }] }, amount: { value: 180 } },
          { category: { coding: [{ code: 'patientpay' }] }, amount: { value: 40 } },
        ],
      },
      'portal-regence',
    );

    expect(draft.payer_eob_fhir_id).toBe('eob-999');
    expect(draft.payer_portal_id).toBe('portal-regence');
    expect(draft.provider).toBe('Swedish Medical Center');
    expect(draft.cpt_codes).toBe('99214');
    expect(draft.diagnosis_codes).toBe('M54.5');
    expect(draft.billed_amount).toBe(300);
    expect(draft.allowed_amount).toBe(220);
    expect(draft.insurance_paid).toBe(180);
    expect(draft.patient_responsibility).toBe(40);
  });

  it('maps US Core Encounter & Laboratory Observation into encounter and metric drafts', () => {
    const encDraft = mapFhirEncounterToDraft(
      {
        resourceType: 'Encounter',
        id: 'enc-epic-1',
        serviceProvider: { display: 'Providence Swedish Primary Care' },
        subject: { display: 'Alex' },
        period: { start: '2026-03-01T14:30:00Z' },
        type: [{ text: 'Annual Preventive Wellness Visit' }],
      },
      'portal-epic',
    );
    expect(encDraft.fhir_encounter_id).toBe('enc-epic-1');
    expect(encDraft.is_preventive).toBe(true);
    expect(encDraft.service_date).toBe('2026-03-01');

    const metric = mapFhirObservationToMetric({
      resourceType: 'Observation',
      id: 'obs-1',
      code: { text: 'Hemoglobin A1c', coding: [{ code: '4548-4' }] },
      effectiveDateTime: '2026-03-02T09:00:00Z',
      valueQuantity: { value: 5.3, unit: '%' },
      referenceRange: [{ low: { value: 4.0 }, high: { value: 5.6 } }],
    });

    expect(metric).not.toBeNull();
    expect(metric?.source).toBe('epic_fhir_lab');
    expect(metric?.metric_name).toBe('Hemoglobin A1c');
    expect(metric?.metric_value).toBe(5.3);
    expect(metric?.ref_low).toBe(4.0);
    expect(metric?.ref_high).toBe(5.6);

    const entries = extractBundleEntries({
      resourceType: 'Bundle',
      entry: [{ resource: { resourceType: 'Observation', id: 'obs-1' } }],
    });
    expect(entries).toHaveLength(1);
  });
});

describe('/api/fhir/proxy Auth Gate', () => {
  it('encodes and decodes encrypted portal token payloads with Epic patient ID while remaining backwards-compatible with plain tokens', () => {
    const encodedWithPatient = encodePortalTokenPayload('tok-abc', 'eAb3mDIBBcyUKslxEuWWtaA3');
    expect(decodePortalTokenPayload(encodedWithPatient)).toEqual({
      accessToken: 'tok-abc',
      fhirPatientId: 'eAb3mDIBBcyUKslxEuWWtaA3',
    });

    const encodedWithoutPatient = encodePortalTokenPayload('tok-legacy', undefined);
    expect(encodedWithoutPatient).toBe('tok-legacy');
    expect(decodePortalTokenPayload('tok-legacy')).toEqual({
      accessToken: 'tok-legacy',
      fhirPatientId: null,
    });
  });

  it('rejects unauthenticated callers with 401', async () => {
    const res = await fhirProxyPost(
      new Request('https://vault.example.com/api/fhir/proxy', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'discover', fhirBaseUrl: 'https://fhir.regence.com/r4' }),
      }),
    );
    expect(res.status).toBe(401);
  });
});
