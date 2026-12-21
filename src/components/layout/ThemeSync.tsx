'use client';

import { useEffect } from 'react';
import { applyThemeToDocument, loadTheme } from '@/lib/theme';

export function ThemeSync() {
  useEffect(() => {
    applyThemeToDocument(loadTheme());
  }, []);

  return null;
}
