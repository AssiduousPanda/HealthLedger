export type ThemeId = 'stone' | 'spruce' | 'editorial';

export interface ThemeOption {
  id: ThemeId;
  label: string;
  summary: string;
  swatches: [string, string, string];
}

export const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    id: 'stone',
    label: 'Swiss Clinical Stone',
    summary: 'Cool architectural stone canvas, crisp white cards, and deep pine green accents.',
    swatches: ['#f4f5f6', '#ffffff', '#0b4f3a'],
  },
  {
    id: 'spruce',
    label: 'Pacific Spruce Dark',
    summary: 'Deep ink-spruce dark mode with slate surfaces and high-contrast sea-emerald accents.',
    swatches: ['#091316', '#101e23', '#2dd4a8'],
  },
  {
    id: 'editorial',
    label: 'Editorial Ink',
    summary: 'Warm archival linen background, pure white ledger sheets, and cobalt blue accents.',
    swatches: ['#f7f5f0', '#ffffff', '#1d4ed8'],
  },
];

const STORAGE_KEY_THEME = 'hl_ui_theme';

export function isValidThemeId(val: unknown): val is ThemeId {
  return val === 'stone' || val === 'spruce' || val === 'editorial';
}

export function loadTheme(): ThemeId {
  if (typeof window === 'undefined') return 'stone';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_THEME);
    return isValidThemeId(raw) ? raw : 'stone';
  } catch {
    return 'stone';
  }
}

export function applyThemeToDocument(theme: ThemeId): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
}

export function saveTheme(theme: ThemeId): ThemeId {
  const safeTheme: ThemeId = isValidThemeId(theme) ? theme : 'stone';
  applyThemeToDocument(safeTheme);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY_THEME, safeTheme);
    } catch {
      // Ignore storage quota errors
    }
  }
  return safeTheme;
}
