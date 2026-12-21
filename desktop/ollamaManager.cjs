'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODEL_NAME_REGEX = /^[a-zA-Z0-9._:/-]{1,100}$/;
const OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

function isValidModelName(name) {
  return typeof name === 'string' && MODEL_NAME_REGEX.test(name.trim());
}

const ANSI_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

function stripAnsi(text) {
  return String(text || '').replace(ANSI_REGEX, '');
}

function findOllamaBinary() {
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe'));
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, 'Ollama', 'ollama.exe'));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  const lookup = spawnSync(lookupCmd, ['ollama'], { encoding: 'utf8', windowsHide: true });
  if (lookup.status === 0 && lookup.stdout) {
    const first = lookup.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first && fs.existsSync(first)) {
      return first;
    }
  }

  return null;
}

function getFreeDiskGb() {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(os.homedir());
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(freeBytes) && freeBytes > 0) {
        return Math.round((freeBytes / (1024 ** 3)) * 10) / 10;
      }
    }
  } catch {
    // Ignore statfs unavailability
  }
  return null;
}

async function probeOllamaServer() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const resp = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      method: 'GET',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) {
      return { running: false, models: [] };
    }
    const json = await resp.json();
    const models = Array.isArray(json?.models)
      ? json.models.map((m) => m?.name).filter((name) => typeof name === 'string' && name.length > 0)
      : [];
    return { running: true, models };
  } catch {
    return { running: false, models: [] };
  }
}

async function getOllamaStatus() {
  const binaryPath = findOllamaBinary();
  const probe = await probeOllamaServer();
  return {
    installed: Boolean(binaryPath) || probe.running,
    binaryPath: binaryPath || null,
    running: probe.running,
    models: probe.models,
    freeDiskGb: getFreeDiskGb(),
  };
}

function runProcess(command, args, onLine) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const handleChunk = (chunk) => {
      if (typeof onLine !== 'function') return;
      const lines = stripAnsi(chunk)
        .split(/[\r\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const last = lines[lines.length - 1];
      if (last) onLine(last);
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.on('error', (err) => resolve({ code: 1, error: err.message }));
    child.on('close', (code) => resolve({ code: code ?? 1 }));
  });
}

function hasModelMatch(installedModels, targetModel) {
  const clean = targetModel.trim().toLowerCase();
  return installedModels.some((entry) => {
    const installed = String(entry).trim().toLowerCase();
    if (installed === clean) return true;
    if (!clean.includes(':') && installed === `${clean}:latest`) return true;
    if (clean.endsWith(':latest') && installed === clean.slice(0, -':latest'.length)) return true;
    return false;
  });
}

async function ensureOllamaRunning(binaryPath, onProgress) {
  const initial = await probeOllamaServer();
  if (initial.running) return initial;

  if (!binaryPath) {
    throw new Error('Ollama executable was not found after installation.');
  }

  onProgress?.('Starting local Ollama background service...');
  const server = spawn(binaryPath, ['serve'], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  server.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    const check = await probeOllamaServer();
    if (check.running) return check;
  }

  throw new Error('Ollama installed, but the background service did not respond on port 11434.');
}

async function installOllamaAndModels({ textModel, visionModel, scannedMode, onProgress }) {
  const cleanText = String(textModel || '').trim();
  const cleanVision = String(visionModel || '').trim();

  if (!isValidModelName(cleanText)) {
    return { ok: false, error: 'Invalid text model name.' };
  }
  if (scannedMode === 'vision' && cleanVision && !isValidModelName(cleanVision)) {
    return { ok: false, error: 'Invalid vision model name.' };
  }

  let binaryPath = findOllamaBinary();
  let probe = await probeOllamaServer();

  if (!binaryPath && !probe.running) {
    const wingetCheck = spawnSync('winget', ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (wingetCheck.status !== 0) {
      return {
        ok: false,
        needsManualDownload: true,
        downloadUrl: 'https://ollama.com/download/windows',
        error:
          'Windows App Installer (winget) is not available on this PC. Download Ollama manually from ollama.com/download/windows.',
      };
    }

    onProgress?.('Installing Ollama (~0.8 GB) via Windows Package Manager...');
    const installRes = await runProcess(
      'winget',
      [
        'install',
        '--id',
        'Ollama.Ollama',
        '-e',
        '--accept-source-agreements',
        '--accept-package-agreements',
      ],
      (line) => onProgress?.(`Installing Ollama: ${line}`),
    );

    if (installRes.code !== 0) {
      return {
        ok: false,
        needsManualDownload: true,
        downloadUrl: 'https://ollama.com/download/windows',
        error: 'Automatic Ollama install did not finish. You can install it from ollama.com/download/windows.',
      };
    }

    binaryPath = findOllamaBinary();
  }

  probe = await ensureOllamaRunning(binaryPath, onProgress);

  const modelsNeeded = [];
  if (!hasModelMatch(probe.models, cleanText)) {
    modelsNeeded.push(cleanText);
  }
  if (
    scannedMode === 'vision' &&
    cleanVision &&
    cleanVision !== cleanText &&
    !hasModelMatch(probe.models, cleanVision)
  ) {
    modelsNeeded.push(cleanVision);
  }

  if (modelsNeeded.length > 0 && !binaryPath) {
    return {
      ok: false,
      error: 'Ollama is running, but `ollama.exe` was not found in PATH to download models.',
    };
  }

  for (const model of modelsNeeded) {
    onProgress?.(`Downloading AI model ${model}...`);
    const pullRes = await runProcess(binaryPath, ['pull', model], (line) =>
      onProgress?.(`${model}: ${line}`),
    );
    if (pullRes.code !== 0) {
      return {
        ok: false,
        error: `Failed to download model "${model}". Check your internet connection and free disk space.`,
      };
    }
  }

  const finalStatus = await getOllamaStatus();
  onProgress?.('Local AI setup complete.');
  return {
    ok: true,
    ...finalStatus,
  };
}

module.exports = {
  isValidModelName,
  findOllamaBinary,
  getFreeDiskGb,
  getOllamaStatus,
  installOllamaAndModels,
};
