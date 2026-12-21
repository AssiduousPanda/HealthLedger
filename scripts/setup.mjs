#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import {
  generateCronSecret,
  isPlaceholderOrEmpty,
  parseEnvFile,
  upsertEnvContent,
  validateEnvMap,
} from './setup-lib.mjs';

const ROOT_DIR = process.cwd();
const ENV_LOCAL_PATH = path.join(ROOT_DIR, '.env.local');
const ENV_EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');
const VERCEL_PROJECT_PATH = path.join(ROOT_DIR, '.vercel', 'project.json');
const MIGRATIONS = [
  'supabase/migrations/0001_phase1_schema.sql',
  'supabase/migrations/0002_harden_rpc_anon_revoke.sql',
];

function binName(base) {
  return process.platform === 'win32' ? `${base}.cmd` : base;
}

function runCommand(command, args, options = {}) {
  return spawnSync(binName(command), args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: options.stdio ?? 'pipe',
    input: options.input,
  });
}

function isCommandAvailable(command, versionArgs = ['--version']) {
  const res = runCommand(command, versionArgs);
  return !res.error && res.status === 0;
}

function extractProjectRefFromUrl(url) {
  const match = /^https:\/\/([a-z0-9-]+)\.supabase\.co/i.exec(url ?? '');
  return match ? match[1] : null;
}

function printHelp() {
  console.log(`HealthLedger Vault Setup & Provisioning CLI

Usage:
  node scripts/setup.mjs [options]

Options:
  --check           Non-interactive preflight check (Node, migrations, CLIs, .env.local keys)
  --skip-supabase   Skip interactive Supabase linking/migration steps
  --skip-vercel     Skip interactive Vercel linking and environment variable sync
  --help, -h        Show this help message
`);
}

function runCheckMode() {
  let hasError = false;
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);

  console.log('HealthLedger Vault — Preflight Check\n');

  if (nodeMajor >= 20) {
    console.log(`[OK]   Node.js v${process.versions.node} (>= 20 required)`);
  } else {
    console.log(`[FAIL] Node.js v${process.versions.node} detected; Node.js >= 20 is required.`);
    hasError = true;
  }

  for (const relPath of MIGRATIONS) {
    const absPath = path.join(ROOT_DIR, relPath);
    if (existsSync(absPath)) {
      console.log(`[OK]   Migration found: ${relPath}`);
    } else {
      console.log(`[FAIL] Missing migration: ${relPath}`);
      hasError = true;
    }
  }

  const hasSupabaseCli = isCommandAvailable('supabase') || isCommandAvailable('npx', ['supabase', '--version']);
  const hasVercelCli = isCommandAvailable('vercel');
  console.log(`[INFO] Supabase CLI: ${hasSupabaseCli ? 'available' : 'not found (install or run via npx supabase)'}`);
  console.log(`[INFO] Vercel CLI:   ${hasVercelCli ? 'available' : 'not found (optional: npm i -g vercel)'}`);
  console.log(`[INFO] Vercel link:  ${existsSync(VERCEL_PROJECT_PATH) ? 'linked (.vercel/project.json present)' : 'not linked yet'}`);

  if (!existsSync(ENV_LOCAL_PATH)) {
    console.log('[FAIL] .env.local not found. Run `npm run setup` to create and configure it.');
    process.exit(1);
  }

  const envMap = parseEnvFile(readFileSync(ENV_LOCAL_PATH, 'utf8'));
  const validation = validateEnvMap(envMap);

  console.log('\nEnvironment key status (.env.local — values redacted):');
  for (const key of validation.present) {
    console.log(`  [OK]   ${key}`);
  }
  for (const key of validation.missing) {
    console.log(`  [FAIL] ${key} (missing or invalid)`);
    hasError = true;
  }
  for (const key of validation.optionalPresent) {
    console.log(`  [OK]   ${key} (optional)`);
  }
  for (const key of validation.optionalMissing) {
    console.log(`  [INFO] ${key} (optional, unset)`);
  }

  if (validation.warnings.length > 0) {
    console.log('\nNotes:');
    for (const warning of validation.warnings) {
      console.log(`  - ${warning}`);
    }
  }

  console.log('');
  if (hasError) {
    console.log('Preflight FAILED. Run `npm run setup` to provision or update configuration.');
    process.exit(1);
  }

  console.log('Preflight PASSED. You can run `npm run dev` (or `npm.cmd run dev` on Windows PowerShell).');
  process.exit(0);
}

async function askYesNo(rl, promptText, defaultYes = true) {
  const suffix = defaultYes ? ' [Y/n]: ' : ' [y/N]: ';
  const answer = (await rl.question(`${promptText}${suffix}`)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function askValue(rl, promptText, defaultValue = '') {
  const suffix = defaultValue ? ` [${defaultValue}]: ` : ': ';
  const answer = (await rl.question(`${promptText}${suffix}`)).trim();
  return answer || defaultValue;
}

function tryFetchSupabaseApiKeys(projectRef) {
  const res = runCommand('npx', ['supabase', 'projects', 'api-keys', '--project-ref', projectRef, '-o', 'json']);
  if (res.status !== 0 || !res.stdout) return null;

  try {
    const parsed = JSON.parse(res.stdout);
    if (!Array.isArray(parsed)) return null;
    const publishable = parsed.find(
      (entry) => entry.name === 'publishable' || entry.name === 'anon',
    )?.api_key;
    const serviceRole = parsed.find(
      (entry) => entry.name === 'secret' || entry.name === 'service_role',
    )?.api_key;
    return { publishable, serviceRole };
  } catch {
    return null;
  }
}

function pushVercelEnvVar(key, value) {
  const targets = [
    ['production', 'preview'],
    ['development'],
  ];

  for (const envList of targets) {
    for (const envName of envList) {
      runCommand('vercel', ['env', 'rm', key, envName, '--yes']);
      const addRes = runCommand('vercel', ['env', 'add', key, envName], {
        input: value,
      });
      if (addRes.status !== 0) {
        return false;
      }
    }
  }
  return true;
}

async function runInteractiveSetup(options) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    console.log('============================================================');
    console.log('  HealthLedger Vault — Turnkey Setup & Backend Provisioner');
    console.log('============================================================\n');

    const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
    if (nodeMajor < 20) {
      console.error(`Node.js >= 20 is required (found v${process.versions.node}).`);
      process.exit(1);
    }

    const existingEnvText = existsSync(ENV_LOCAL_PATH)
      ? readFileSync(ENV_LOCAL_PATH, 'utf8')
      : existsSync(ENV_EXAMPLE_PATH)
        ? readFileSync(ENV_EXAMPLE_PATH, 'utf8')
        : '';
    const envMap = parseEnvFile(existingEnvText);

    let supabaseUrl = envMap.get('NEXT_PUBLIC_SUPABASE_URL')?.trim() ?? '';
    let publishableKey = envMap.get('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY')?.trim() ?? '';
    let serviceRoleKey = envMap.get('SUPABASE_SERVICE_ROLE_KEY')?.trim() ?? '';
    let cronSecret = envMap.get('CRON_SECRET')?.trim() ?? '';

    let projectRef = extractProjectRefFromUrl(supabaseUrl);
    let migrationsPushed = false;

    if (!options.skipSupabase) {
      console.log('--- Step 1: Supabase Database & Auth Provisioning ---');
      console.log('Choose how to provision your Supabase backend:');
      console.log('  1) Link an existing Supabase project (recommended if already created)');
      console.log('  2) Create a new Supabase project via Supabase CLI');
      console.log('  3) Enter Supabase URL & keys manually / keep existing .env.local\n');

      const choice = await askValue(rl, 'Select option (1/2/3)', '1');

      if (choice === '1') {
        projectRef = await askValue(rl, 'Supabase Project Reference ID', projectRef ?? '');
        if (projectRef) {
          console.log(`Linking Supabase project ${projectRef}...`);
          const linkRes = runCommand('npx', ['supabase', 'link', '--project-ref', projectRef], {
            stdio: 'inherit',
          });
          if (linkRes.status === 0) {
            if (!supabaseUrl || isPlaceholderOrEmpty(supabaseUrl)) {
              supabaseUrl = `https://${projectRef}.supabase.co`;
            }
            if (await askYesNo(rl, 'Push database schema migrations (0001 + 0002) now?', true)) {
              const pushRes = runCommand('npx', ['supabase', 'db', 'push'], { stdio: 'inherit' });
              migrationsPushed = pushRes.status === 0;
            }
            const fetched = tryFetchSupabaseApiKeys(projectRef);
            if (fetched?.publishable && isPlaceholderOrEmpty(publishableKey)) {
              publishableKey = fetched.publishable;
              console.log('[OK]   Retrieved Supabase publishable/anon key via Supabase CLI.');
            }
            if (fetched?.serviceRole && isPlaceholderOrEmpty(serviceRoleKey)) {
              serviceRoleKey = fetched.serviceRole;
              console.log('[OK]   Retrieved Supabase service role key via Supabase CLI.');
            }
          } else {
            console.log('[WARN] `supabase link` did not succeed. You can enter keys manually below or log in via `npx supabase login`.');
          }
        }
      } else if (choice === '2') {
        const projectName = await askValue(rl, 'New Supabase project name', 'HealthLedger');
        const orgId = await askValue(rl, 'Supabase organization ID (from `npx supabase orgs list`)');
        const region = await askValue(rl, 'Supabase region', 'us-west-1');
        const dbPass = await askValue(rl, 'Database password (will not be stored in .env.local)');
        if (orgId && dbPass) {
          const createRes = runCommand(
            'npx',
            [
              'supabase',
              'projects',
              'create',
              projectName,
              '--org-id',
              orgId,
              '--db-password',
              dbPass,
              '--region',
              region,
              '-o',
              'json',
            ],
          );
          if (createRes.status === 0 && createRes.stdout) {
            try {
              const created = JSON.parse(createRes.stdout);
              if (created?.id) {
                projectRef = created.id;
                supabaseUrl = `https://${projectRef}.supabase.co`;
                console.log(`[OK]   Created Supabase project (${projectRef}). Linking and pushing migrations...`);
                runCommand('npx', ['supabase', 'link', '--project-ref', projectRef], {
                  stdio: 'inherit',
                });
                const pushRes = runCommand('npx', ['supabase', 'db', 'push'], { stdio: 'inherit' });
                migrationsPushed = pushRes.status === 0;
                const fetched = tryFetchSupabaseApiKeys(projectRef);
                if (fetched?.publishable) publishableKey = fetched.publishable;
                if (fetched?.serviceRole) serviceRoleKey = fetched.serviceRole;
              }
            } catch {
              console.log('[WARN] Project created, but output could not be parsed automatically.');
            }
          } else {
            console.log('[WARN] Could not create project via CLI. Run `npx supabase login` first or create via dashboard.');
          }
        }
      }

      if (isPlaceholderOrEmpty(supabaseUrl)) {
        supabaseUrl = await askValue(rl, 'NEXT_PUBLIC_SUPABASE_URL (https://<ref>.supabase.co)');
      } else {
        console.log(`[OK]   NEXT_PUBLIC_SUPABASE_URL is configured (${supabaseUrl}).`);
      }

      if (isPlaceholderOrEmpty(publishableKey)) {
        publishableKey = await askValue(rl, 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (sb_publishable_... or anon key)');
      } else {
        console.log('[OK]   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is configured (value redacted).');
      }

      if (isPlaceholderOrEmpty(serviceRoleKey)) {
        if (await askYesNo(rl, 'Configure SUPABASE_SERVICE_ROLE_KEY now (needed for iOS Shortcut Inbox/HealthKit)?', false)) {
          serviceRoleKey = await askValue(rl, 'SUPABASE_SERVICE_ROLE_KEY (sb_secret_... or service_role JWT)');
        }
      } else {
        console.log('[OK]   SUPABASE_SERVICE_ROLE_KEY is configured (value redacted).');
      }
    }

    console.log('\n--- Step 2: Local Secrets & .env.local ---');
    if (isPlaceholderOrEmpty(cronSecret) || cronSecret.length < 16) {
      cronSecret = generateCronSecret();
      console.log('[OK]   Generated high-entropy CRON_SECRET (value redacted).');
    } else {
      console.log('[OK]   Existing CRON_SECRET preserved (value redacted).');
    }

    const updates = {};
    if (!isPlaceholderOrEmpty(supabaseUrl)) updates.NEXT_PUBLIC_SUPABASE_URL = supabaseUrl;
    if (!isPlaceholderOrEmpty(publishableKey)) updates.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = publishableKey;
    if (!isPlaceholderOrEmpty(cronSecret)) updates.CRON_SECRET = cronSecret;
    if (!isPlaceholderOrEmpty(serviceRoleKey)) updates.SUPABASE_SERVICE_ROLE_KEY = serviceRoleKey;

    const nextEnvText = upsertEnvContent(existingEnvText, updates);
    writeFileSync(ENV_LOCAL_PATH, nextEnvText, 'utf8');
    console.log('[OK]   Updated .env.local (git-ignored).');

    let vercelLinked = existsSync(VERCEL_PROJECT_PATH);
    let vercelEnvSynced = false;

    if (!options.skipVercel) {
      console.log('\n--- Step 3: Vercel Project Linking & Env Provisioning ---');
      if (await askYesNo(rl, 'Link this repo to Vercel and push environment variables?', true)) {
        const whoami = runCommand('vercel', ['whoami']);
        if (whoami.status !== 0) {
          console.log('[INFO] Vercel CLI is not logged in. Run `vercel login` in your terminal, then re-run `npm run setup`.');
        } else {
          if (!vercelLinked) {
            const linkRes = runCommand('vercel', ['link'], { stdio: 'inherit' });
            vercelLinked = linkRes.status === 0 && existsSync(VERCEL_PROJECT_PATH);
          }

          if (vercelLinked) {
            const toPush = Object.entries(updates);
            let allSynced = true;
            for (const [key, val] of toPush) {
              const ok = pushVercelEnvVar(key, val);
              console.log(`  ${ok ? '[OK]  ' : '[FAIL]'} Synced ${key} to Vercel (production, preview, development)`);
              if (!ok) allSynced = false;
            }
            vercelEnvSynced = allSynced;
            console.log('[INFO] vercel.json automatically enables the `supabase-keepalive` schedule (GET /api/health/keepalive every 3 days).');
          }
        }
      }
    }

    const finalCheck = validateEnvMap(parseEnvFile(readFileSync(ENV_LOCAL_PATH, 'utf8')));
    console.log('\n============================================================');
    console.log('  Setup Summary');
    console.log('============================================================');
    console.log(`- Required env keys valid: ${finalCheck.ok ? 'YES' : `NO (missing: ${finalCheck.missing.join(', ')})`}`);
    console.log(`- Supabase migrations:     ${migrationsPushed ? 'pushed via CLI' : 'not pushed in this run (run `npm run db:push` if needed)'}`);
    console.log(`- Vercel linked:           ${vercelLinked ? 'YES' : 'NO'}`);
    console.log(`- Vercel env synced:       ${vercelEnvSynced ? 'YES' : 'NO'}`);
    console.log('\nNext Steps:');
    console.log('  1. Start local app:  npm run dev  (or `npm.cmd run dev` in Windows PowerShell)');
    console.log('  2. Open http://localhost:3000, sign up, create your Vault Passphrase, and save your 24-word Recovery Key.');
    console.log('  3. Verify setup anytime: npm run setup:check');
  } finally {
    rl.close();
  }
}

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  printHelp();
  process.exit(0);
}

if (args.has('--check')) {
  runCheckMode();
}

await runInteractiveSetup({
  skipSupabase: args.has('--skip-supabase'),
  skipVercel: args.has('--skip-vercel'),
});
