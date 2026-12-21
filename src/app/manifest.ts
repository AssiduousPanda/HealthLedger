import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'HealthLedger Vault',
    short_name: 'HealthLedger',
    description:
      'Client-side encrypted healthcare ledger, IRS Pub 969 HSA substantiation vault, and ciphertext backup.',
    start_url: '/',
    display: 'standalone',
    background_color: '#F7F8F9',
    theme_color: '#0F5132',
    orientation: 'portrait-primary',
    icons: [
      {
        src: '/icons/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
      {
        src: '/icons/icon-maskable.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'maskable',
      },
    ],
  };
}
