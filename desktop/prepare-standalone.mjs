#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ROOT_DIR = process.cwd();
const STANDALONE_DIR = path.join(ROOT_DIR, '.next', 'standalone');
const NEXT_BIN = path.join(ROOT_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');

console.log('Building Next.js standalone server for desktop packaging...');
const buildResult = spawnSync(process.execPath, [NEXT_BIN, 'build'], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
  env: {
    ...process.env,
    HEALTHLEDGER_BUILD_STANDALONE: '1',
  },
});

if (buildResult.error) {
  console.error('Failed to invoke Next.js build:', buildResult.error);
  process.exit(1);
}

if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

if (!existsSync(STANDALONE_DIR)) {
  console.error('Expected .next/standalone output directory was not generated.');
  process.exit(1);
}

// Strip any local developer env files so secrets never ship inside an installer
for (const envFile of ['.env', '.env.local', '.env.development.local', '.env.production.local']) {
  const target = path.join(STANDALONE_DIR, envFile);
  if (existsSync(target)) {
    rmSync(target, { force: true });
    console.log(`Stripped ${envFile} from standalone bundle.`);
  }
}

const staticSrc = path.join(ROOT_DIR, '.next', 'static');
const staticDst = path.join(STANDALONE_DIR, '.next', 'static');
if (existsSync(staticSrc)) {
  mkdirSync(path.dirname(staticDst), { recursive: true });
  cpSync(staticSrc, staticDst, { recursive: true, force: true });
}

const publicSrc = path.join(ROOT_DIR, 'public');
const publicDst = path.join(STANDALONE_DIR, 'public');
if (existsSync(publicSrc)) {
  cpSync(publicSrc, publicDst, { recursive: true, force: true });
}

console.log('Prepared .next/standalone successfully.');
