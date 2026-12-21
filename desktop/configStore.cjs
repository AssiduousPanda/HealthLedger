'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const CONFIG_FILENAME = 'healthledger-config.json';
const SECRET_KEYS = ['cronSecret', 'serviceRoleKey', 'githubUpdateToken'];

function encryptValue(value, safeStorage) {
  if (!value) return '';
  if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(value).toString('base64')}`;
  }
  return `plain:${value}`;
}

function decryptValue(stored, safeStorage) {
  if (!stored || typeof stored !== 'string') return '';
  if (stored.startsWith('enc:')) {
    if (!safeStorage || typeof safeStorage.decryptString !== 'function') {
      return '';
    }
    try {
      const buf = Buffer.from(stored.slice(4), 'base64');
      return safeStorage.decryptString(buf);
    } catch {
      return '';
    }
  }
  if (stored.startsWith('plain:')) {
    return stored.slice(6);
  }
  return stored;
}

function generateCronSecret() {
  return randomBytes(32).toString('base64url');
}

function getConfigPath(userDataDir) {
  return path.join(userDataDir, CONFIG_FILENAME);
}

function loadConfig(userDataDir, safeStorage) {
  const filePath = getConfigPath(userDataDir);
  if (!fs.existsSync(filePath)) {
    return {
      supabaseUrl: '',
      supabasePublishableKey: '',
      cronSecret: '',
      serviceRoleKey: '',
      githubUpdateToken: '',
      vercelProjectName: '',
      port: 34789,
    };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const secrets = raw.secrets || {};
    return {
      supabaseUrl: typeof raw.supabaseUrl === 'string' ? raw.supabaseUrl.trim() : '',
      supabasePublishableKey:
        typeof raw.supabasePublishableKey === 'string' ? raw.supabasePublishableKey.trim() : '',
      vercelProjectName: typeof raw.vercelProjectName === 'string' ? raw.vercelProjectName.trim() : '',
      port: Number.isInteger(raw.port) && raw.port > 0 ? raw.port : 34789,
      cronSecret: decryptValue(secrets.cronSecret, safeStorage),
      serviceRoleKey: decryptValue(secrets.serviceRoleKey, safeStorage),
      githubUpdateToken: decryptValue(secrets.githubUpdateToken, safeStorage),
    };
  } catch {
    return {
      supabaseUrl: '',
      supabasePublishableKey: '',
      cronSecret: '',
      serviceRoleKey: '',
      githubUpdateToken: '',
      vercelProjectName: '',
      port: 34789,
    };
  }
}

function saveConfig(userDataDir, incoming, safeStorage) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const existing = loadConfig(userDataDir, safeStorage);

  const merged = {
    supabaseUrl: (incoming.supabaseUrl ?? existing.supabaseUrl ?? '').trim(),
    supabasePublishableKey: (incoming.supabasePublishableKey ?? existing.supabasePublishableKey ?? '').trim(),
    vercelProjectName: (incoming.vercelProjectName ?? existing.vercelProjectName ?? '').trim(),
    port: Number.isInteger(incoming.port) && incoming.port > 0 ? incoming.port : existing.port || 34789,
    cronSecret: (incoming.cronSecret ?? existing.cronSecret ?? '').trim() || generateCronSecret(),
    serviceRoleKey:
      incoming.serviceRoleKey !== undefined
        ? String(incoming.serviceRoleKey).trim()
        : existing.serviceRoleKey || '',
    githubUpdateToken:
      incoming.githubUpdateToken !== undefined
        ? String(incoming.githubUpdateToken).trim()
        : existing.githubUpdateToken || '',
  };

  const payload = {
    version: 1,
    supabaseUrl: merged.supabaseUrl,
    supabasePublishableKey: merged.supabasePublishableKey,
    vercelProjectName: merged.vercelProjectName,
    port: merged.port,
    secrets: {},
  };

  for (const key of SECRET_KEYS) {
    if (merged[key]) {
      payload.secrets[key] = encryptValue(merged[key], safeStorage);
    }
  }

  fs.writeFileSync(getConfigPath(userDataDir), JSON.stringify(payload, null, 2), 'utf8');
  return merged;
}

function hasRequiredConfig(config) {
  if (!config) return false;
  const url = (config.supabaseUrl || '').trim();
  const key = (config.supabasePublishableKey || '').trim();
  return /^https?:\/\/.+/i.test(url) && key.length > 10;
}

module.exports = {
  getConfigPath,
  loadConfig,
  saveConfig,
  hasRequiredConfig,
  generateCronSecret,
};
