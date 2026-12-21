export type ScannedExtractionMode = 'vision' | 'ocr_then_text';

export interface LocalAiSettings {
  ollamaBaseUrl: string;
  textModel: string;
  visionModel: string;
  scannedMode: ScannedExtractionMode;
}

export interface AiModelOption {
  id: string;
  label: string;
  sizeHint: string;
  sizeGb: number;
  description: string;
}

export const OLLAMA_RUNTIME_SIZE_GB = 0.8;

export interface AiPreset {
  id: 'lightweight' | 'balanced' | 'cpu_only';
  label: string;
  recommendedFor: string;
  summary: string;
  settings: Omit<LocalAiSettings, 'ollamaBaseUrl'>;
}

export const DEFAULT_LOCAL_AI_SETTINGS: LocalAiSettings = {
  ollamaBaseUrl: 'http://localhost:11434',
  textModel: 'gemma3:4b',
  visionModel: 'qwen2.5vl:3b',
  scannedMode: 'vision',
};

export const AI_PRESETS: readonly AiPreset[] = [
  {
    id: 'lightweight',
    label: 'Lightweight (Recommended)',
    recommendedFor: 'Most laptops & desktops (4 GB+ VRAM or 8 GB RAM)',
    summary:
      'Best everyday balance of speed and accuracy for bills, receipts, and EOBs using local vision.',
    settings: {
      textModel: 'gemma3:4b',
      visionModel: 'qwen2.5vl:3b',
      scannedMode: 'vision',
    },
  },
  {
    id: 'balanced',
    label: 'Higher Accuracy (Modern PC)',
    recommendedFor: 'Desktops with 8 GB+ VRAM or 16 GB+ RAM',
    summary:
      'Better at dense multi-column EOB tables, CPT codes, and tiny itemized receipt print.',
    settings: {
      textModel: 'qwen2.5:7b',
      visionModel: 'qwen2.5vl:7b',
      scannedMode: 'vision',
    },
  },
  {
    id: 'cpu_only',
    label: 'CPU-Only / Older PC',
    recommendedFor: 'Laptops without a dedicated GPU',
    summary:
      'Reads scanned pages with lightweight in-browser OCR first so your PC avoids heavy vision models.',
    settings: {
      textModel: 'gemma3:4b',
      visionModel: 'qwen2.5vl:3b',
      scannedMode: 'ocr_then_text',
    },
  },
];

export const RECOMMENDED_TEXT_MODELS: readonly AiModelOption[] = [
  {
    id: 'gemma3:4b',
    label: 'gemma3:4b (Default — Fast & Light)',
    sizeHint: '~3.3 GB',
    sizeGb: 3.3,
    description:
      'Fast Google Gemma 3 model; plenty for digital PDFs, OCR cleanup, and health summaries.',
  },
  {
    id: 'qwen2.5:7b',
    label: 'qwen2.5:7b (More Accurate Tables)',
    sizeHint: '~4.7 GB',
    sizeGb: 4.7,
    description:
      'Stronger at structured EOB dollar amounts, CPT/ICD codes, and multi-line itemized statements.',
  },
  {
    id: 'llama3.2:3b',
    label: 'llama3.2:3b (Ultra-Light)',
    sizeHint: '~2.0 GB',
    sizeGb: 2.0,
    description:
      'Smallest download if disk space or memory is tight; good for simple receipts.',
  },
  {
    id: 'qwen2.5:14b',
    label: 'qwen2.5:14b (Maximum Accuracy)',
    sizeHint: '~9.0 GB',
    sizeGb: 9.0,
    description:
      'Highest local precision for long hospital itemized bills if your PC has 12 GB+ VRAM / 24 GB+ RAM.',
  },
];

export const RECOMMENDED_VISION_MODELS: readonly AiModelOption[] = [
  {
    id: 'qwen2.5vl:3b',
    label: 'qwen2.5vl:3b (Default — Fast Vision)',
    sizeHint: '~3.2 GB',
    sizeGb: 3.2,
    description:
      'Reads phone photos and scanned paper bills directly without overflowing 4 GB GPUs.',
  },
  {
    id: 'qwen2.5vl:7b',
    label: 'qwen2.5vl:7b (Sharpest Photo Reading)',
    sizeHint: '~6.0 GB',
    sizeGb: 6.0,
    description:
      'Sharper on blurry smartphone photos, skewed scans, and small multi-column EOB tables.',
  },
  {
    id: 'llama3.2-vision:11b',
    label: 'llama3.2-vision:11b (High Memory)',
    sizeHint: '~7.9 GB',
    sizeGb: 7.9,
    description:
      'Strong general document vision model for workstations with 10 GB+ VRAM / 16 GB+ RAM.',
  },
];

export function isModelInstalled(installedModels: readonly string[], modelName: string): boolean {
  const target = modelName.trim().toLowerCase();
  if (!target) return false;
  return installedModels.some((entry) => {
    const installed = entry.trim().toLowerCase();
    if (installed === target) return true;
    if (!target.includes(':') && installed === `${target}:latest`) return true;
    if (target.endsWith(':latest') && installed === target.slice(0, -':latest'.length)) return true;
    return false;
  });
}

export function findMatchingPresetId(settings: LocalAiSettings): AiPreset['id'] | null {
  const match = AI_PRESETS.find(
    (p) =>
      p.settings.textModel === settings.textModel &&
      p.settings.visionModel === settings.visionModel &&
      p.settings.scannedMode === settings.scannedMode,
  );
  return match?.id ?? null;
}

export interface LocalAiDiskEstimate {
  runtimeGb: number;
  textModelGb: number;
  visionModelGb: number;
  modelsToPull: string[];
  totalGb: number;
}

export function estimateLocalAiDiskUsage(params: {
  settings: LocalAiSettings;
  ollamaInstalled: boolean;
  installedModels: readonly string[];
}): LocalAiDiskEstimate {
  const { settings, ollamaInstalled, installedModels } = params;
  const runtimeGb = ollamaInstalled ? 0 : OLLAMA_RUNTIME_SIZE_GB;
  const modelsToPull: string[] = [];

  const lookupSize = (modelId: string, list: readonly AiModelOption[], fallbackGb: number) => {
    const clean = modelId.trim().toLowerCase();
    return list.find((m) => m.id.toLowerCase() === clean)?.sizeGb ?? fallbackGb;
  };

  let textModelGb = 0;
  if (settings.textModel.trim() && !isModelInstalled(installedModels, settings.textModel)) {
    textModelGb = lookupSize(settings.textModel, RECOMMENDED_TEXT_MODELS, 4.0);
    modelsToPull.push(settings.textModel.trim());
  }

  let visionModelGb = 0;
  const needsVision =
    settings.scannedMode === 'vision' &&
    settings.visionModel.trim() !== '' &&
    settings.visionModel.trim() !== settings.textModel.trim();

  if (needsVision && !isModelInstalled(installedModels, settings.visionModel)) {
    visionModelGb = lookupSize(settings.visionModel, RECOMMENDED_VISION_MODELS, 4.5);
    modelsToPull.push(settings.visionModel.trim());
  }

  return {
    runtimeGb,
    textModelGb,
    visionModelGb,
    modelsToPull,
    totalGb: Math.round((runtimeGb + textModelGb + visionModelGb) * 10) / 10,
  };
}

const STORAGE_KEY_LOCAL_AI = 'hl_local_ai_settings';
const STORAGE_KEY_LOCAL_AI_OPT_OUT = 'hl_local_ai_opt_out';

export function loadLocalAiOptOut(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY_LOCAL_AI_OPT_OUT) === '1';
  } catch {
    return false;
  }
}

export function saveLocalAiOptOut(optedOut: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (optedOut) {
      window.localStorage.setItem(STORAGE_KEY_LOCAL_AI_OPT_OUT, '1');
    } else {
      window.localStorage.removeItem(STORAGE_KEY_LOCAL_AI_OPT_OUT);
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function validateLocalOllamaUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Ollama URL must be a valid http://localhost or http://127.0.0.1 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Ollama URL must use http:// or https://');
  }
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      '100% Local AI Policy: Ollama URL must point strictly to localhost or 127.0.0.1.',
    );
  }
  return parsed.origin;
}

export function loadLocalAiSettings(): LocalAiSettings {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_LOCAL_AI_SETTINGS };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_LOCAL_AI);
    if (!raw) return { ...DEFAULT_LOCAL_AI_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<LocalAiSettings>;
    return {
      ollamaBaseUrl: parsed.ollamaBaseUrl
        ? validateLocalOllamaUrl(parsed.ollamaBaseUrl)
        : DEFAULT_LOCAL_AI_SETTINGS.ollamaBaseUrl,
      textModel: parsed.textModel?.trim() || DEFAULT_LOCAL_AI_SETTINGS.textModel,
      visionModel: parsed.visionModel?.trim() || DEFAULT_LOCAL_AI_SETTINGS.visionModel,
      scannedMode:
        parsed.scannedMode === 'ocr_then_text' ? 'ocr_then_text' : 'vision',
    };
  } catch {
    return { ...DEFAULT_LOCAL_AI_SETTINGS };
  }
}

export function saveLocalAiSettings(next: LocalAiSettings): LocalAiSettings {
  const validated: LocalAiSettings = {
    ollamaBaseUrl: validateLocalOllamaUrl(next.ollamaBaseUrl),
    textModel: next.textModel.trim() || DEFAULT_LOCAL_AI_SETTINGS.textModel,
    visionModel: next.visionModel.trim() || DEFAULT_LOCAL_AI_SETTINGS.visionModel,
    scannedMode: next.scannedMode === 'ocr_then_text' ? 'ocr_then_text' : 'vision',
  };
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(STORAGE_KEY_LOCAL_AI, JSON.stringify(validated));
  }
  return validated;
}
