import nextCoreWebVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';

const eslintConfig = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'out/**',
      'build/**',
      'dist-desktop/**',
      'dist-recovery/**',
      'apps/desktop/src-tauri/target/**',
      'apps/desktop/dist/**',
      'apps/pwa/dist/**',
      'apps/pwa/public/sw.js',
      'public/pdf.worker.min.mjs',
      'public/tesseract/**',
    ],
  },
  {
    files: ['desktop/**/*.cjs'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
];

export default eslintConfig;
