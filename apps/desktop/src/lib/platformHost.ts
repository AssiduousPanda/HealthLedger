/**
 * Unified Desktop platform host (`M3a`).
 * Uses Tauri v2 IPC + native dialogs when packaged, and falls back to IndexedDB +
 * browser file inputs during standalone Vite dev or browser preview.
 */

import {
  DEFAULT_LOCAL_AI_CONFIG_V2,
  type ExternalTrustStateV2,
  type ExternalTrustStore,
  type ForkResolutionIntentV2,
  type LocalAiConfigV2,
  normalizeVaultRelPath,
  type OcrWordTokenV2,
  toArrayBuffer,
  type VaultStorageAdapter,
} from '../../../../packages/core/src/index';
import {
  TauriExternalTrustStore,
  type TauriInvokeFn,
  TauriVaultStorageAdapter,
} from '../tauriVaultFs';

export interface CloudPathCheck {
  isCloudSynced: boolean;
  provider: string | null;
}

export interface WatchFolderFileEntry {
  fileName: string;
  byteSize: number;
}

export interface RecentVaultEntry {
  path: string;
  label: string;
  householdId?: string;
  lastOpenedAt: string;
}

const KEY_RECENT_VAULTS = 'hlv2_recent_vaults';
const KEY_DEVICE_ID = 'hlv2_device_id';
const KEY_AUTO_LOCK_MINUTES = 'hlv2_auto_lock_minutes';
const KEY_LAST_DRILL_AT = 'hlv2_last_drill_at';
const KEY_WATCH_FOLDER = 'hlv2_watch_folder_path';
const KEY_LOCAL_AI_CONFIG = 'hlv2_local_ai_config';

export function isTauriRuntime(): boolean {
  return Boolean(
    (globalThis as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke,
  );
}

function getTauriInvoke(): TauriInvokeFn {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: { invoke?: TauriInvokeFn } }
  ).__TAURI_INTERNALS__;
  if (!internals?.invoke) throw new Error('Tauri IPC runtime is unavailable');
  return internals.invoke;
}

export function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'win-desktop-test';
  try {
    const existing = window.localStorage.getItem(KEY_DEVICE_ID);
    if (existing) return existing;
    const generated = `win-${crypto.randomUUID().slice(0, 8)}`;
    window.localStorage.setItem(KEY_DEVICE_ID, generated);
    return generated;
  } catch {
    return `win-${crypto.randomUUID().slice(0, 8)}`;
  }
}

export function loadRecentVaults(): RecentVaultEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(KEY_RECENT_VAULTS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RecentVaultEntry[]) : [];
  } catch {
    return [];
  }
}

export function rememberRecentVault(entry: RecentVaultEntry): RecentVaultEntry[] {
  const prev = loadRecentVaults().filter((r) => r.path !== entry.path);
  const next = [entry, ...prev].slice(0, 8);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(KEY_RECENT_VAULTS, JSON.stringify(next));
    } catch {
      // ignore quota
    }
  }
  return next;
}

export function loadAutoLockMinutes(): number {
  if (typeof window === 'undefined') return 15;
  try {
    const raw = window.localStorage.getItem(KEY_AUTO_LOCK_MINUTES);
    const num = raw !== null ? Number(raw) : 15;
    return Number.isFinite(num) && num >= 0 ? num : 15;
  } catch {
    return 15;
  }
}

export function saveAutoLockMinutes(minutes: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(KEY_AUTO_LOCK_MINUTES, String(Math.max(0, minutes)));
  } catch {
    // ignore
  }
}

export function loadLastDrillAt(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KEY_LAST_DRILL_AT);
  } catch {
    return null;
  }
}

export function saveLastDrillAt(iso: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(KEY_LAST_DRILL_AT, iso);
  } catch {
    // ignore
  }
}

export function loadWatchFolderPath(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KEY_WATCH_FOLDER);
  } catch {
    return null;
  }
}

export function saveWatchFolderPath(folderPath: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (folderPath) window.localStorage.setItem(KEY_WATCH_FOLDER, folderPath);
    else window.localStorage.removeItem(KEY_WATCH_FOLDER);
  } catch {
    // ignore
  }
}

export function loadLocalAiConfig(): LocalAiConfigV2 {
  if (typeof window === 'undefined') return { ...DEFAULT_LOCAL_AI_CONFIG_V2 };
  try {
    const raw = window.localStorage.getItem(KEY_LOCAL_AI_CONFIG);
    if (!raw) return { ...DEFAULT_LOCAL_AI_CONFIG_V2 };
    const parsed = JSON.parse(raw) as Partial<LocalAiConfigV2>;
    return {
      enabled: Boolean(parsed.enabled),
      ollamaBaseUrl:
        typeof parsed.ollamaBaseUrl === 'string' && parsed.ollamaBaseUrl.trim()
          ? parsed.ollamaBaseUrl.trim()
          : DEFAULT_LOCAL_AI_CONFIG_V2.ollamaBaseUrl,
      textModel:
        typeof parsed.textModel === 'string' && parsed.textModel.trim()
          ? parsed.textModel.trim()
          : DEFAULT_LOCAL_AI_CONFIG_V2.textModel,
    };
  } catch {
    return { ...DEFAULT_LOCAL_AI_CONFIG_V2 };
  }
}

export function saveLocalAiConfig(config: LocalAiConfigV2): LocalAiConfigV2 {
  const normalized: LocalAiConfigV2 = {
    enabled: Boolean(config.enabled),
    ollamaBaseUrl: config.ollamaBaseUrl.trim() || DEFAULT_LOCAL_AI_CONFIG_V2.ollamaBaseUrl,
    textModel: config.textModel.trim() || DEFAULT_LOCAL_AI_CONFIG_V2.textModel,
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(KEY_LOCAL_AI_CONFIG, JSON.stringify(normalized));
    } catch {
      // ignore
    }
  }
  return normalized;
}

// ============================================================
// IndexedDB fallback for Vite browser dev (non-Tauri)
// ============================================================

const IDB_NAME = 'hlv2_browser_vault_fs';
const IDB_STORE = 'files';

function openBrowserFsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

class BrowserIdbVaultStorageAdapter implements VaultStorageAdapter {
  private readonly prefix: string;

  constructor(vaultId: string) {
    this.prefix = `${vaultId}::`;
  }

  private key(relPath: string): string {
    return `${this.prefix}${normalizeVaultRelPath(relPath)}`;
  }

  async readFile(relPath: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const db = await openBrowserFsDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(this.key(relPath));
        req.onsuccess = () => {
          const val = req.result as Uint8Array | ArrayBuffer | undefined;
          if (!val) return resolve(null);
          resolve(toArrayBuffer(val instanceof Uint8Array ? val : new Uint8Array(val)));
        };
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async writeFileAtomic(relPath: string, bytes: Uint8Array): Promise<void> {
    const db = await openBrowserFsDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).put(toArrayBuffer(bytes), this.key(relPath));
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async moveFile(fromRelPath: string, toRelPath: string): Promise<void> {
    const bytes = await this.readFile(fromRelPath);
    if (!bytes) return;
    await this.writeFileAtomic(toRelPath, bytes);
    await this.deleteFile(fromRelPath);
  }

  async deleteFile(relPath: string): Promise<void> {
    const db = await openBrowserFsDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const req = tx.objectStore(IDB_STORE).delete(this.key(relPath));
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const db = await openBrowserFsDb();
    const norm = prefix ? normalizeVaultRelPath(prefix) : '';
    try {
      return await new Promise<string[]>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).getAllKeys();
        req.onsuccess = () => {
          const out: string[] = [];
          for (const k of req.result) {
            if (typeof k !== 'string' || !k.startsWith(this.prefix)) continue;
            const rel = k.slice(this.prefix.length);
            if (!norm || rel === norm || rel.startsWith(norm.endsWith('/') ? norm : `${norm}/`)) {
              out.push(rel);
            }
          }
          resolve(out.sort());
        };
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.readFile(relPath)) !== null;
  }
}

class LocalStorageExternalTrustStore implements ExternalTrustStore {
  private trustKey(householdId: string): string {
    return `hlv2_trust_${householdId.toLowerCase()}`;
  }

  private intentKey(householdId: string): string {
    return `hlv2_fork_intent_${householdId.toLowerCase()}`;
  }

  async readTrustState(householdId: string): Promise<ExternalTrustStateV2 | null> {
    const raw = window.localStorage.getItem(this.trustKey(householdId));
    return raw ? (JSON.parse(raw) as ExternalTrustStateV2) : null;
  }

  async writeTrustState(state: ExternalTrustStateV2): Promise<void> {
    window.localStorage.setItem(this.trustKey(state.householdId), JSON.stringify(state));
  }

  async readForkIntent(householdId: string): Promise<ForkResolutionIntentV2 | null> {
    const raw = window.localStorage.getItem(this.intentKey(householdId));
    return raw ? (JSON.parse(raw) as ForkResolutionIntentV2) : null;
  }

  async writeForkIntent(intent: ForkResolutionIntentV2): Promise<void> {
    window.localStorage.setItem(this.intentKey(intent.householdId), JSON.stringify(intent));
  }

  async clearForkIntent(householdId: string): Promise<void> {
    window.localStorage.removeItem(this.intentKey(householdId));
  }
}

export function createStorageAdapters(vaultPath: string): {
  storage: VaultStorageAdapter;
  trustStore: ExternalTrustStore;
} {
  if (isTauriRuntime()) {
    return {
      storage: new TauriVaultStorageAdapter(vaultPath),
      trustStore: new TauriExternalTrustStore(),
    };
  }
  return {
    storage: new BrowserIdbVaultStorageAdapter(vaultPath),
    trustStore: new LocalStorageExternalTrustStore(),
  };
}

export async function pickVaultDirectory(title = 'Select Vault Folder'): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return getTauriInvoke()<string | null>('dialog_pick_directory', { title });
}

export async function pickOpenZipFile(kind: 'v1' | 'v2'): Promise<{ name: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  if (isTauriRuntime()) {
    const invoke = getTauriInvoke();
    const filePath = await invoke<string | null>('dialog_pick_open_file', {
      title: kind === 'v1' ? 'Select v1 .hlvault.zip Backup' : 'Select v2 .hlvault2.zip Backup',
      filterName: 'HealthLedger Backup Archive',
      extensions: ['zip'],
    });
    if (!filePath) return null;
    const raw = await invoke<number[]>('host_read_approved_file', { filePath });
    const parts = filePath.replaceAll('\\', '/').split('/');
    return { name: parts[parts.length - 1] ?? 'backup.zip', bytes: toArrayBuffer(new Uint8Array(raw)) };
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve({ name: file.name, bytes: toArrayBuffer(new Uint8Array(await file.arrayBuffer())) });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

export async function saveZipFile(defaultName: string, bytes: Uint8Array): Promise<string | null> {
  return saveBinaryFile({
    title: 'Save Encrypted v2 Backup Archive',
    defaultName,
    bytes,
    mimeType: 'application/zip',
    extensions: ['zip'],
  });
}

function inferMimeTypeFromName(fileName: string, fallback = 'application/octet-stream'): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.json')) return 'application/json';
  return fallback;
}

export interface HostPickedFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export async function pickImportFiles(title = 'Add Documents to Import Queue'): Promise<HostPickedFile[]> {
  if (isTauriRuntime()) {
    const invoke = getTauriInvoke();
    const paths = await invoke<string[]>('dialog_pick_open_files', {
      title,
      filterName: 'Bills, EOBs, Receipts, Plans, CSV/XLSX, Apple Health',
      extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'csv', 'xlsx', 'xml', 'zip', 'txt'],
    });
    const out: HostPickedFile[] = [];
    for (const filePath of paths) {
      const raw = await invoke<number[]>('host_read_approved_file', { filePath });
      const parts = filePath.replaceAll('\\', '/').split('/');
      const name = parts[parts.length - 1] ?? 'document.bin';
      out.push({
        name,
        mimeType: inferMimeTypeFromName(name),
        bytes: toArrayBuffer(new Uint8Array(raw)),
      });
    }
    return out;
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.xml,.zip,.txt';
    input.onchange = async () => {
      const list = Array.from(input.files ?? []);
      const out: HostPickedFile[] = [];
      for (const file of list) {
        out.push({
          name: file.name,
          mimeType: file.type || inferMimeTypeFromName(file.name),
          bytes: toArrayBuffer(new Uint8Array(await file.arrayBuffer())),
        });
      }
      resolve(out);
    };
    input.oncancel = () => resolve([]);
    input.click();
  });
}

export interface HostOcrImageResult {
  engine: 'windows_media_ocr' | 'tesseract_js';
  engineVersion: string;
  width: number;
  height: number;
  text: string;
  words: OcrWordTokenV2[];
}

export async function recognizeImageWithHostOcr(imageBytes: Uint8Array): Promise<HostOcrImageResult> {
  if (isTauriRuntime()) {
    const res = await getTauriInvoke()<{
      engine: string;
      engineVersion: string;
      width: number;
      height: number;
      text: string;
      words: OcrWordTokenV2[];
    }>('ocr_recognize_image', { imageBytes: Array.from(imageBytes) });
    return {
      engine: 'windows_media_ocr',
      engineVersion: res.engineVersion,
      width: res.width,
      height: res.height,
      text: res.text,
      words: res.words,
    };
  }

  // Standalone browser dev mode fallback using tesseract.js
  const blob = new Blob([toArrayBuffer(imageBytes)], { type: 'image/png' });
  let imgW = 1;
  let imgH = 1;
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      imgW = Math.max(1, bmp.width);
      imgH = Math.max(1, bmp.height);
      bmp.close();
    } catch {
      // keep fallback dimensions
    }
  }
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng');
  try {
    const out = await worker.recognize(blob);
    const words: OcrWordTokenV2[] = [];
    const blocks = (out.data as { blocks?: Array<{ paragraphs?: Array<{ lines?: Array<{ words?: Array<{ text?: string; bbox?: { x0: number; y0: number; x1: number; y1: number } }> }> }> }> }).blocks ?? [];
    for (const blk of blocks) {
      for (const p of blk.paragraphs ?? []) {
        for (const ln of p.lines ?? []) {
          for (const w of ln.words ?? []) {
            if (!w.text?.trim() || !w.bbox) continue;
            words.push({
              text: w.text.trim(),
              bbox: [
                Math.max(0, Math.min(1, w.bbox.x0 / imgW)),
                Math.max(0, Math.min(1, w.bbox.y0 / imgH)),
                Math.max(0, Math.min(1, w.bbox.x1 / imgW)),
                Math.max(0, Math.min(1, w.bbox.y1 / imgH)),
              ],
            });
          }
        }
      }
    }
    return {
      engine: 'tesseract_js',
      engineVersion: 'tesseract.js 7.0 (browser fallback)',
      width: imgW,
      height: imgH,
      text: (out.data.text ?? '').trim(),
      words,
    };
  } finally {
    await worker.terminate();
  }
}

export async function pickDocumentFile(
  title = 'Select Document',
): Promise<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  if (isTauriRuntime()) {
    const invoke = getTauriInvoke();
    const filePath = await invoke<string | null>('dialog_pick_open_file', {
      title,
      filterName: 'Documents & Receipts',
      extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'csv', 'txt'],
    });
    if (!filePath) return null;
    const raw = await invoke<number[]>('host_read_approved_file', { filePath });
    const parts = filePath.replaceAll('\\', '/').split('/');
    const name = parts[parts.length - 1] ?? 'document.bin';
    return {
      name,
      mimeType: inferMimeTypeFromName(name),
      bytes: toArrayBuffer(new Uint8Array(raw)),
    };
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.pdf,.png,.jpg,.jpeg,.webp,.csv,.txt';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve({
        name: file.name,
        mimeType: file.type || inferMimeTypeFromName(file.name),
        bytes: toArrayBuffer(new Uint8Array(await file.arrayBuffer())),
      });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

export async function saveBinaryFile(params: {
  title: string;
  defaultName: string;
  bytes: Uint8Array;
  mimeType?: string;
  extensions?: string[];
}): Promise<string | null> {
  if (isTauriRuntime()) {
    const invoke = getTauriInvoke();
    const savePath = await invoke<string | null>('dialog_pick_save_file', {
      title: params.title,
      defaultName: params.defaultName,
      extensions: params.extensions ?? [],
    });
    if (!savePath) return null;
    await invoke('host_write_approved_file', {
      filePath: savePath,
      bytes: Array.from(params.bytes),
    });
    return savePath;
  }
  const blob = new Blob([toArrayBuffer(params.bytes)], {
    type: params.mimeType ?? 'application/octet-stream',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = params.defaultName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return params.defaultName;
}

export async function checkWatchFolderCloudSync(folderPath: string): Promise<CloudPathCheck> {
  if (isTauriRuntime()) {
    return getTauriInvoke()<CloudPathCheck>('watch_folder_check_cloud_path', { folderPath });
  }
  const lower = folderPath.replaceAll('\\', '/').toLowerCase();
  if (lower.includes('onedrive')) return { isCloudSynced: true, provider: 'OneDrive' };
  if (lower.includes('dropbox')) return { isCloudSynced: true, provider: 'Dropbox' };
  if (lower.includes('google drive') || lower.includes('my drive')) {
    return { isCloudSynced: true, provider: 'Google Drive' };
  }
  if (lower.includes('icloud')) return { isCloudSynced: true, provider: 'iCloud Drive' };
  return { isCloudSynced: false, provider: null };
}

export async function listWatchFolderFiles(folderPath: string): Promise<WatchFolderFileEntry[]> {
  if (!isTauriRuntime()) return [];
  return getTauriInvoke()<WatchFolderFileEntry[]>('watch_folder_list_files', { folderPath });
}

export async function readWatchFolderFile(
  folderPath: string,
  fileName: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const raw = await getTauriInvoke()<number[]>('watch_folder_read_file', { folderPath, fileName });
  return toArrayBuffer(new Uint8Array(raw));
}

export async function completeWatchFolderFile(
  folderPath: string,
  fileName: string,
  action: 'archive' | 'delete',
): Promise<void> {
  await getTauriInvoke()('watch_folder_complete_file', { folderPath, fileName, action });
}
