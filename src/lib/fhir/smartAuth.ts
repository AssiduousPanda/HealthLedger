import { bytesToBase64Url, sha256Hex, utf8ToBytes } from '@/lib/crypto/encoding';
import type { PortalType } from '@/types/database';

export interface PortalPreset {
  id: string;
  label: string;
  portal_type: PortalType;
  organization_name: string;
  fhir_base_url: string;
  default_scopes: string;
  registrationUrl?: string;
  setupNotes: string;
}

export const PORTAL_PRESETS: ReadonlyArray<PortalPreset> = [
  {
    id: 'epic-swedish-providence',
    label: 'Swedish / Providence WA (Epic US Core R4)',
    portal_type: 'ehr_clinical',
    organization_name: 'Swedish / Providence Health',
    fhir_base_url: 'https://haikuwa.providence.org/fhirproxy/api/FHIR/R4',
    default_scopes: 'launch/patient openid fhirUser patient/Patient.read patient/Encounter.read patient/Observation.read',
    registrationUrl: 'https://fhir.epic.com/',
    setupNotes:
      'Create a free Epic on FHIR Patient-Access app (Public client with PKCE, FHIR R4), add your Redirect URI below, and paste your Production Client ID.',
  },
  {
    id: 'epic-vmfh-commonspirit',
    label: 'Virginia Mason Franciscan Health / CommonSpirit (Epic R4)',
    portal_type: 'ehr_clinical',
    organization_name: 'Virginia Mason Franciscan Health',
    fhir_base_url: 'https://epicproxy.et1482.epichosted.com/APIProxyPRD/api/FHIR/R4',
    default_scopes: 'launch/patient openid fhirUser patient/Patient.read patient/Encounter.read patient/Observation.read',
    registrationUrl: 'https://fhir.epic.com/',
    setupNotes:
      'Uses the same Epic on FHIR Patient-Access Production Client ID (Public client with PKCE, FHIR R4) as Swedish/Providence.',
  },
  {
    id: 'epic-sandbox',
    label: 'Epic FHIR Sandbox (Test Patients)',
    portal_type: 'ehr_clinical',
    organization_name: 'Epic Sandbox (TEST)',
    fhir_base_url: 'https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4',
    default_scopes: 'launch/patient openid fhirUser patient/Patient.read patient/Encounter.read patient/Observation.read',
    registrationUrl: 'https://fhir.epic.com/',
    setupNotes:
      'Use your Epic Non-Production Client ID and make sure the Redirect URI shown below (including http://localhost:34789/portals/callback for Desktop) is added to your Epic app.',
  },
  {
    id: 'regence-wa-aca',
    label: 'Regence Washington ACA (CARIN Blue Button R4)',
    portal_type: 'payer_eob',
    organization_name: 'Regence BlueShield Washington',
    fhir_base_url: 'https://fhir.regence.com/r4',
    default_scopes: 'openid fhirUser patient/Patient.read patient/ExplanationOfBenefit.read patient/Coverage.read offline_access',
    registrationUrl: 'https://developer.cambiahealth.com/',
    setupNotes:
      'Register a free Patient Access / CARIN Blue Button R4 app (Public client with PKCE) in the Cambia / Regence Developer Portal and paste your Client ID below.',
  },
  {
    id: 'premera-wa',
    label: 'Premera Blue Cross (CARIN Blue Button R4)',
    portal_type: 'payer_eob',
    organization_name: 'Premera Blue Cross',
    fhir_base_url: 'https://fhir.premera.com/r4',
    default_scopes: 'openid fhirUser patient/Patient.read patient/ExplanationOfBenefit.read patient/Coverage.read offline_access',
    registrationUrl: 'https://developer.premera.com/',
    setupNotes:
      'Register a free Patient Access / CARIN Blue Button R4 app (Public client with PKCE) in the Premera Developer Portal and paste your Client ID below.',
  },
  {
    id: 'custom-fhir',
    label: 'Custom SMART on FHIR R4',
    portal_type: 'ehr_clinical',
    organization_name: '',
    fhir_base_url: '',
    default_scopes: 'openid fhirUser patient/Patient.read patient/Encounter.read patient/Observation.read patient/ExplanationOfBenefit.read',
    setupNotes:
      'Find your clinic or insurer FHIR R4 base URL (must end in /r4 or /FHIR/R4), register a Public PKCE SMART app with their developer portal, and paste the issued Client ID below.',
  },
];

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export async function generatePkcePair(): Promise<PkcePair> {
  const bytes = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(bytes);
  const codeVerifier = bytesToBase64Url(bytes);

  const digest = await crypto.subtle.digest('SHA-256', utf8ToBytes(codeVerifier));
  const codeChallenge = bytesToBase64Url(new Uint8Array(digest));

  return { codeVerifier, codeChallenge };
}

export function buildSmartAuthorizeUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  aud: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scope);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('aud', params.aud);
  return url.toString();
}

export interface PendingSmartAuthState {
  portalId: string;
  state: string;
  codeVerifier: string;
  tokenEndpoint: string;
  redirectUri: string;
  clientId: string;
}

const STORAGE_KEY_SMART_AUTH = 'hl_pending_smart_auth';

export function savePendingSmartAuth(pending: PendingSmartAuthState): void {
  if (typeof window === 'undefined') return;
  window.sessionStorage.setItem(STORAGE_KEY_SMART_AUTH, JSON.stringify(pending));
}

export function consumePendingSmartAuth(expectedState: string): PendingSmartAuthState | null {
  if (typeof window === 'undefined') return null;
  const raw = window.sessionStorage.getItem(STORAGE_KEY_SMART_AUTH);
  window.sessionStorage.removeItem(STORAGE_KEY_SMART_AUTH);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingSmartAuthState;
    if (parsed.state !== expectedState) return null;
    return parsed;
  } catch {
    return null;
  }
}

export { sha256Hex };
