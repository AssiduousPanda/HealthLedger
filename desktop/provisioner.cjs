'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SUPABASE_API = 'https://api.supabase.com/v1';
const VERCEL_API = 'https://api.vercel.com';

async function apiRequest(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const message =
      (json && (json.message || json.error?.message || json.error)) ||
      `HTTP ${res.status} ${res.statusText}`;
    throw new Error(String(message));
  }

  return json;
}

function supabaseHeaders(pat) {
  return {
    Authorization: `Bearer ${pat.trim()}`,
    'Content-Type': 'application/json',
  };
}

async function listSupabaseOrgs(pat) {
  return apiRequest(`${SUPABASE_API}/organizations`, {
    method: 'GET',
    headers: supabaseHeaders(pat),
  });
}

async function listSupabaseProjects(pat) {
  return apiRequest(`${SUPABASE_API}/projects`, {
    method: 'GET',
    headers: supabaseHeaders(pat),
  });
}

async function createSupabaseProject(pat, { name, organizationId, region, dbPass }) {
  return apiRequest(`${SUPABASE_API}/projects`, {
    method: 'POST',
    headers: supabaseHeaders(pat),
    body: JSON.stringify({
      name: name || 'HealthLedger',
      organization_id: organizationId,
      region: region || 'us-west-1',
      db_pass: dbPass,
    }),
  });
}

async function runSupabaseSql(pat, projectRef, sql) {
  return apiRequest(`${SUPABASE_API}/projects/${encodeURIComponent(projectRef)}/database/query`, {
    method: 'POST',
    headers: supabaseHeaders(pat),
    body: JSON.stringify({ query: sql }),
  });
}

async function getSupabaseApiKeys(pat, projectRef) {
  const keys = await apiRequest(
    `${SUPABASE_API}/projects/${encodeURIComponent(projectRef)}/api-keys?reveal=true`,
    {
      method: 'GET',
      headers: supabaseHeaders(pat),
    },
  );
  const list = Array.isArray(keys) ? keys : [];
  const publishable =
    list.find((k) => k.name === 'publishable')?.api_key ||
    list.find((k) => k.name === 'anon')?.api_key ||
    '';
  const serviceRole =
    list.find((k) => k.name === 'secret')?.api_key ||
    list.find((k) => k.name === 'service_role')?.api_key ||
    '';

  return {
    url: `https://${projectRef}.supabase.co`,
    publishableKey: publishable,
    serviceRoleKey: serviceRole,
  };
}

async function provisionSupabaseSchema(pat, projectRef, migrationsDir) {
  const migrationFiles = [
    '0001_phase1_schema.sql',
    '0002_harden_rpc_anon_revoke.sql',
  ];

  for (const fileName of migrationFiles) {
    const filePath = path.join(migrationsDir, fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing migration file: ${fileName}`);
    }
    const sql = fs.readFileSync(filePath, 'utf8');
    await runSupabaseSql(pat, projectRef, sql);
  }

  return getSupabaseApiKeys(pat, projectRef);
}

async function listVercelProjects(token, teamId) {
  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
  const data = await apiRequest(`${VERCEL_API}/v9/projects${query}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token.trim()}`,
    },
  });
  return Array.isArray(data?.projects) ? data.projects : [];
}

async function upsertVercelEnvVars(token, projectIdOrName, envVars, teamId) {
  const query = teamId ? `?upsert=true&teamId=${encodeURIComponent(teamId)}` : '?upsert=true';
  const payload = Object.entries(envVars)
    .filter(([, val]) => typeof val === 'string' && val.trim().length > 0)
    .map(([key, value]) => ({
      key,
      value: value.trim(),
      type: key.startsWith('NEXT_PUBLIC_') ? 'plain' : 'encrypted',
      target: ['production', 'preview', 'development'],
    }));

  if (payload.length === 0) return [];

  return apiRequest(
    `${VERCEL_API}/v10/projects/${encodeURIComponent(projectIdOrName)}/env${query}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  );
}

module.exports = {
  listSupabaseOrgs,
  listSupabaseProjects,
  createSupabaseProject,
  runSupabaseSql,
  getSupabaseApiKeys,
  provisionSupabaseSchema,
  listVercelProjects,
  upsertVercelEnvVars,
};
