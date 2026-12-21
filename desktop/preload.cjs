'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const publicConfig = ipcRenderer.sendSync('healthledger:get-public-config') || {};

contextBridge.exposeInMainWorld('__HEALTHLEDGER_CONFIG__', {
  supabaseUrl: publicConfig.supabaseUrl || '',
  supabasePublishableKey: publicConfig.supabasePublishableKey || '',
});

contextBridge.exposeInMainWorld('__HEALTHLEDGER_DESKTOP__', {
  isDesktop: true,
  openSetupWizard: () => ipcRenderer.invoke('healthledger:open-setup-wizard'),
  openPortalAuthWindow: (payload) => ipcRenderer.invoke('healthledger:open-portal-auth', payload),
  checkForUpdates: () => ipcRenderer.invoke('healthledger:check-for-updates'),
  getAppVersion: () => ipcRenderer.invoke('healthledger:get-app-version'),
  setupApi: {
    getInitialState: () => ipcRenderer.invoke('healthledger:setup-initial-state'),
    listSupabaseOrgs: (pat) => ipcRenderer.invoke('healthledger:supabase-orgs', pat),
    listSupabaseProjects: (pat) => ipcRenderer.invoke('healthledger:supabase-projects', pat),
    createSupabaseProject: (payload) => ipcRenderer.invoke('healthledger:supabase-create', payload),
    provisionSupabaseSchema: (payload) => ipcRenderer.invoke('healthledger:supabase-provision', payload),
    listVercelProjects: (payload) => ipcRenderer.invoke('healthledger:vercel-projects', payload),
    syncVercelEnv: (payload) => ipcRenderer.invoke('healthledger:vercel-sync', payload),
    saveAndLaunch: (payload) => ipcRenderer.invoke('healthledger:save-and-launch', payload),
    openExternal: (url) => ipcRenderer.invoke('healthledger:open-external', url),
  },
  ollamaApi: {
    getStatus: () => ipcRenderer.invoke('healthledger:ollama-status'),
    installAndPull: (payload) => ipcRenderer.invoke('healthledger:ollama-install', payload),
    onProgress: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_evt, message) => callback(message);
      ipcRenderer.on('healthledger:ollama-progress', listener);
      return () => ipcRenderer.removeListener('healthledger:ollama-progress', listener);
    },
  },
  vaultApi: {
    saveTrustedSession: (payload) => ipcRenderer.invoke('healthledger:vault-save-trusted', payload),
    getTrustedMeta: () => ipcRenderer.invoke('healthledger:vault-trusted-meta'),
    unlockTrustedSession: (payload) => ipcRenderer.invoke('healthledger:vault-unlock-trusted', payload),
    clearTrustedSession: () => ipcRenderer.invoke('healthledger:vault-clear-trusted'),
    getWindowsHelloStatus: () => ipcRenderer.invoke('healthledger:windows-hello-status'),
    onOsLocked: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_evt, payload) => callback(payload);
      ipcRenderer.on('healthledger:os-locked', listener);
      return () => ipcRenderer.removeListener('healthledger:os-locked', listener);
    },
  },
});
