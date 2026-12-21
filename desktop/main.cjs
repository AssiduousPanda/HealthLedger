'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  safeStorage,
  session,
  shell,
  utilityProcess,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const { hasRequiredConfig, loadConfig, saveConfig } = require('./configStore.cjs');
const ollamaManager = require('./ollamaManager.cjs');
const provisioner = require('./provisioner.cjs');
const vaultSessionStore = require('./vaultSessionStore.cjs');

let mainWindow = null;
let serverProcess = null;
let activeServerUrl = '';
let activePublicConfig = { supabaseUrl: '', supabasePublishableKey: '' };
let isQuitting = false;
let manualUpdateCheck = false;

function getMigrationsDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'migrations');
  }
  return path.join(app.getAppPath(), 'supabase', 'migrations');
}

function getStandaloneServerPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'standalone', 'server.js');
  }
  return path.join(app.getAppPath(), '.next', 'standalone', 'server.js');
}

function checkPortFree(port) {
  return new Promise((resolve) => {
    const tester = net
      .createServer()
      .once('error', () => resolve(false))
      .once('listening', () => {
        tester.close(() => resolve(true));
      })
      .listen(port, '127.0.0.1');
  });
}

async function resolvePort(preferredPort) {
  if (await checkPortFree(preferredPort)) {
    return preferredPort;
  }
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 34789;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServerReady(url, getExitState, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exitState = getExitState();
    if (exitState.exited) {
      const logTail = exitState.logs.slice(-10).join(' | ');
      throw new Error(
        `Local HealthLedger server exited early (code ${exitState.code})${logTail ? `: ${logTail}` : '.'}`,
      );
    }
    try {
      const res = await fetch(`${url}/login`, { method: 'GET' });
      if (res.ok || res.status < 500) {
        return;
      }
    } catch {
      // Server still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Timed out waiting for local HealthLedger server to start.');
}

function stopNextServer() {
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch {
      // Ignore if already exited
    }
    serverProcess = null;
  }
  activeServerUrl = '';
}

async function startNextServer(config) {
  stopNextServer();

  const serverPath = getStandaloneServerPath();
  if (!fs.existsSync(serverPath)) {
    throw new Error(
      `Standalone Next.js bundle not found at ${serverPath}. Run "npm run desktop:prepare" first.`,
    );
  }

  const port = await resolvePort(config.port || 34789);
  const serverCwd = path.dirname(serverPath);

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    HEALTHLEDGER_DESKTOP: '1',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    NEXT_PUBLIC_SUPABASE_URL: config.supabaseUrl,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: config.supabasePublishableKey,
    CRON_SECRET: config.cronSecret,
    ...(config.serviceRoleKey ? { SUPABASE_SERVICE_ROLE_KEY: config.serviceRoleKey } : {}),
  };

  const recentLogs = [];
  let exited = false;
  let exitCode = null;
  const pushLog = (chunk) => {
    const lines = String(chunk)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      recentLogs.push(line);
      if (recentLogs.length > 20) recentLogs.shift();
    }
  };

  serverProcess = utilityProcess.fork(serverPath, [], {
    cwd: serverCwd,
    env,
    stdio: 'pipe',
    serviceName: 'HealthLedger Next Server',
  });

  serverProcess.stdout?.on('data', pushLog);
  serverProcess.stderr?.on('data', pushLog);

  serverProcess.on('exit', (code) => {
    exited = true;
    exitCode = code;
    if (!isQuitting && code !== 0 && code !== null) {
      console.error(`Local server exited unexpectedly with code ${code}`, recentLogs.join('\n'));
    }
  });

  const pollUrl = `http://127.0.0.1:${port}`;
  await waitForServerReady(pollUrl, () => ({ exited, code: exitCode, logs: recentLogs }));
  // Use localhost (not 127.0.0.1) for the BrowserWindow URL so WebAuthn / Windows Hello accepts rp.id
  const url = `http://localhost:${port}`;
  activeServerUrl = url;
  activePublicConfig = {
    supabaseUrl: config.supabaseUrl,
    supabasePublishableKey: config.supabasePublishableKey,
  };
  return url;
}

function buildAppMenu() {
  const template = [
    {
      label: 'HealthLedger Vault',
      submenu: [
        {
          label: 'Backend Setup Wizard...',
          click: () => {
            if (mainWindow) {
              void mainWindow.loadFile(path.join(__dirname, 'setup.html'));
            }
          },
        },
        {
          label: 'Check for Updates...',
          click: () => triggerUpdateCheck(true),
        },
        { type: 'separator' },
        {
          label: 'Back to HealthLedger Vault',
          accelerator: 'Alt+Left',
          click: () => {
            if (mainWindow && mainWindow.webContents.navigationHistory.canGoBack()) {
              mainWindow.webContents.navigationHistory.goBack();
            } else if (mainWindow && activeServerUrl) {
              void mainWindow.loadURL(activeServerUrl);
            }
          },
        },
        {
          label: 'Reload Vault',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow && activeServerUrl) {
              void mainWindow.loadURL(activeServerUrl);
            } else if (mainWindow) {
              mainWindow.reload();
            }
          },
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit HealthLedger Vault' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function applyGithubUpdaterFeed(token) {
  if (!token) return;
  process.env.GH_TOKEN = token;
  autoUpdater.setFeedURL({
    provider: 'github',
    owner: 'AssiduousPanda',
    repo: 'HealthLedger',
    private: true,
    token,
  });
}

function setupAutoUpdater(config) {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  applyGithubUpdaterFeed(config.githubUpdateToken);

  autoUpdater.on('update-not-available', () => {
    if (manualUpdateCheck && mainWindow) {
      manualUpdateCheck = false;
      void dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'No Updates Available',
        message: `You are running the latest version (v${app.getVersion()}).`,
      });
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    manualUpdateCheck = false;
    if (!mainWindow) return;
    void dialog
      .showMessageBox(mainWindow, {
        type: 'info',
        buttons: ['Restart & Install Now', 'Later'],
        defaultId: 0,
        title: 'Update Ready',
        message: `HealthLedger Vault v${info.version} has been downloaded.`,
        detail: 'Restart the application now to install the update.',
      })
      .then((result) => {
        if (result.response === 0) {
          isQuitting = true;
          stopNextServer();
          autoUpdater.quitAndInstall();
        }
      });
  });

  autoUpdater.on('error', (err) => {
    if (manualUpdateCheck && mainWindow) {
      manualUpdateCheck = false;
      const rawMessage = String(err?.message || err || 'Unknown updater error');
      const isPrivateRepoAuthError =
        rawMessage.includes('404') ||
        rawMessage.includes('releases.atom') ||
        rawMessage.toLowerCase().includes('authentication token');

      if (isPrivateRepoAuthError) {
        void dialog
          .showMessageBox(mainWindow, {
            type: 'info',
            buttons: ['Open Setup Wizard', 'Open GitHub Releases', 'Close'],
            defaultId: 0,
            cancelId: 2,
            title: 'Private Repository Auto-Update Setup',
            message: 'Auto-updates require a read-only GitHub token while HealthLedger is a private repository.',
            detail:
              'You can either:\n1. Open the Backend Setup Wizard and paste a fine-grained GitHub Personal Access Token (Contents: Read-only), OR\n2. Download new releases directly from GitHub Releases (or make the repo public).',
          })
          .then((result) => {
            if (result.response === 0 && mainWindow) {
              void mainWindow.loadFile(path.join(__dirname, 'setup.html'));
            } else if (result.response === 1) {
              void shell.openExternal('https://github.com/AssiduousPanda/HealthLedger/releases');
            }
          });
        return;
      }

      const firstLine = rawMessage.split(/\r?\n/)[0] || 'Could not check for updates.';
      void dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Update Check Failed',
        message: 'Could not check GitHub Releases for updates.',
        detail: firstLine,
      });
    }
  });
}

function triggerUpdateCheck(isManual = false) {
  if (!app.isPackaged) {
    if (isManual && mainWindow) {
      void dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Development Mode',
        message: 'Auto-updates are enabled in installed production builds (.exe).',
      });
    }
    return;
  }
  manualUpdateCheck = isManual;
  void autoUpdater.checkForUpdates().catch(() => {});
}

function registerIpcHandlers() {
  ipcMain.on('healthledger:get-public-config', (event) => {
    event.returnValue = activePublicConfig;
  });

  ipcMain.handle('healthledger:get-app-version', () => app.getVersion());

  ipcMain.handle('healthledger:open-setup-wizard', async () => {
    if (mainWindow) {
      await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
    }
  });

  ipcMain.handle('healthledger:check-for-updates', () => {
    triggerUpdateCheck(true);
  });

  ipcMain.handle('healthledger:open-external', (_evt, url) => {
    if (typeof url === 'string' && /^https:\/\//i.test(url)) {
      return shell.openExternal(url);
    }
    return undefined;
  });

  ipcMain.handle('healthledger:open-portal-auth', (_evt, payload) => {
    const authUrl = typeof payload?.authUrl === 'string' ? payload.authUrl.trim() : '';
    const callbackUrl = typeof payload?.callbackUrl === 'string' ? payload.callbackUrl.trim() : '';
    if (!/^https:\/\//i.test(authUrl) || !callbackUrl.includes('/portals/callback')) {
      return { ok: false, error: 'Invalid portal authorization URL.' };
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const authWin = new BrowserWindow({
        width: 980,
        height: 780,
        parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
        title: 'Connect Health Portal — Close window to return to HealthLedger Vault',
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });

      const handlePossibleCallback = (evt, targetUrl) => {
        if (typeof targetUrl === 'string' && targetUrl.startsWith(callbackUrl)) {
          evt.preventDefault();
          let localTarget = targetUrl;
          if (activeServerUrl) {
            try {
              const parsed = new URL(targetUrl);
              localTarget = `${activeServerUrl}/portals/callback${parsed.search}`;
            } catch {
              // Fallback to raw targetUrl if parsing fails
            }
          }
          finish({ ok: true, callbackUrl: targetUrl });
          if (!authWin.isDestroyed()) {
            authWin.close();
          }
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.focus();
            void mainWindow.loadURL(localTarget);
          }
        }
      };

      authWin.webContents.on('will-redirect', handlePossibleCallback);
      authWin.webContents.on('will-navigate', handlePossibleCallback);
      authWin.on('closed', () => {
        finish({ ok: false, cancelled: true });
      });

      void authWin.loadURL(authUrl).catch((err) => {
        finish({ ok: false, error: err instanceof Error ? err.message : 'Failed to load portal login page.' });
        if (!authWin.isDestroyed()) {
          authWin.close();
        }
      });
    });
  });

  ipcMain.handle('healthledger:ollama-status', () => ollamaManager.getOllamaStatus());
  ipcMain.handle('healthledger:ollama-install', (_evt, payload) =>
    ollamaManager.installOllamaAndModels({
      ...payload,
      onProgress: (msg) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('healthledger:ollama-progress', msg);
        }
      },
    }),
  );

  ipcMain.handle('healthledger:setup-initial-state', () => {
    const cfg = loadConfig(app.getPath('userData'), safeStorage);
    return {
      appVersion: app.getVersion(),
      supabaseUrl: cfg.supabaseUrl,
      supabasePublishableKey: cfg.supabasePublishableKey,
      serviceRoleKey: cfg.serviceRoleKey,
      vercelProjectName: cfg.vercelProjectName,
      hasGithubUpdateToken: Boolean(cfg.githubUpdateToken),
    };
  });

  ipcMain.handle('healthledger:supabase-orgs', (_evt, pat) => provisioner.listSupabaseOrgs(pat));
  ipcMain.handle('healthledger:supabase-projects', (_evt, pat) => provisioner.listSupabaseProjects(pat));
  ipcMain.handle('healthledger:supabase-create', (_evt, payload) =>
    provisioner.createSupabaseProject(payload.pat, payload),
  );
  ipcMain.handle('healthledger:supabase-provision', (_evt, payload) =>
    provisioner.provisionSupabaseSchema(payload.pat, payload.projectRef, getMigrationsDir()),
  );
  ipcMain.handle('healthledger:vercel-projects', (_evt, payload) =>
    provisioner.listVercelProjects(payload.token, payload.teamId),
  );
  ipcMain.handle('healthledger:vercel-sync', (_evt, payload) => {
    const existing = loadConfig(app.getPath('userData'), safeStorage);
    const saved = saveConfig(
      app.getPath('userData'),
      {
        supabaseUrl: payload.supabaseUrl,
        supabasePublishableKey: payload.supabasePublishableKey,
        serviceRoleKey: payload.serviceRoleKey,
        vercelProjectName: payload.projectName,
      },
      safeStorage,
    );
    return provisioner.upsertVercelEnvVars(
      payload.token,
      payload.projectName,
      {
        NEXT_PUBLIC_SUPABASE_URL: saved.supabaseUrl,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: saved.supabasePublishableKey,
        CRON_SECRET: saved.cronSecret || existing.cronSecret,
        ...(saved.serviceRoleKey ? { SUPABASE_SERVICE_ROLE_KEY: saved.serviceRoleKey } : {}),
      },
      payload.teamId,
    );
  });

  ipcMain.handle('healthledger:save-and-launch', async (_evt, payload) => {
    const saved = saveConfig(app.getPath('userData'), payload, safeStorage);
    applyGithubUpdaterFeed(saved.githubUpdateToken);
    const url = await startNextServer(saved);
    if (mainWindow) {
      await mainWindow.loadURL(url);
    }
    return { ok: true, url };
  });

  ipcMain.handle('healthledger:vault-save-trusted', (_evt, payload) => {
    return vaultSessionStore.saveTrustedSession(app.getPath('userData'), safeStorage, payload);
  });

  ipcMain.handle('healthledger:vault-trusted-meta', () => {
    return vaultSessionStore.getTrustedSessionMeta(app.getPath('userData'), safeStorage);
  });

  ipcMain.handle('healthledger:vault-unlock-trusted', async (_evt, payload) => {
    if (payload && payload.requireHello) {
      const helloRes = await vaultSessionStore.verifyWindowsHello(
        payload.promptMessage || 'Unlock HealthLedger Vault',
      );
      if (!helloRes.verified) {
        return {
          ok: false,
          error: `Windows Hello verification ${helloRes.status === 'Canceled' ? 'was canceled' : `failed (${helloRes.status})`}.`,
        };
      }
    }
    return vaultSessionStore.loadTrustedSessionDek(app.getPath('userData'), safeStorage, payload);
  });

  ipcMain.handle('healthledger:vault-clear-trusted', () => {
    return vaultSessionStore.clearTrustedSession(app.getPath('userData'));
  });

  ipcMain.handle('healthledger:windows-hello-status', async () => {
    return vaultSessionStore.checkWindowsHelloAvailability();
  });
}

async function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 680,
    title: 'HealthLedger Vault',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#081217',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const config = loadConfig(app.getPath('userData'), safeStorage);
  activePublicConfig = {
    supabaseUrl: config.supabaseUrl,
    supabasePublishableKey: config.supabasePublishableKey,
  };

  if (hasRequiredConfig(config)) {
    try {
      const url = await startNextServer(config);
      await mainWindow.loadURL(url);
    } catch (err) {
      console.error('Failed to start HealthLedger Vault server:', err);
      await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
    }
  } else {
    await mainWindow.loadFile(path.join(__dirname, 'setup.html'));
  }

  setupAutoUpdater(config);
  triggerUpdateCheck(false);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    const ollamaFilter = {
      urls: ['http://localhost:11434/*', 'http://127.0.0.1:11434/*'],
    };
    session.defaultSession.webRequest.onBeforeSendHeaders(ollamaFilter, (details, callback) => {
      const headers = { ...details.requestHeaders };
      const reqOrigin = headers.Origin || headers.origin || details.initiator || '';
      if (!reqOrigin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)) {
        delete headers.Origin;
        delete headers.origin;
      }
      callback({ requestHeaders: headers });
    });
    session.defaultSession.webRequest.onHeadersReceived(ollamaFilter, (details, callback) => {
      const headers = { ...details.responseHeaders };
      const allowOrigin = activeServerUrl || 'http://localhost:34789';
      headers['Access-Control-Allow-Origin'] = [allowOrigin];
      headers['Access-Control-Allow-Methods'] = ['GET, POST, OPTIONS'];
      headers['Access-Control-Allow-Headers'] = ['Content-Type, Authorization'];
      callback({ responseHeaders: headers });
    });

    buildAppMenu();
    registerIpcHandlers();

    const notifyOsLocked = (reason) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('healthledger:os-locked', { reason });
      }
    };
    powerMonitor.on('lock-screen', () => notifyOsLocked('lock-screen'));
    powerMonitor.on('suspend', () => notifyOsLocked('suspend'));

    void createMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopNextServer();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
