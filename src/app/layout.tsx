import type { Metadata, Viewport } from 'next';
import { Inter, Plus_Jakarta_Sans } from 'next/font/google';
import { headers } from 'next/headers';
import { ThemeSync } from '@/components/layout/ThemeSync';
import { VaultProvider } from '@/components/vault/VaultProvider';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-sans',
  display: 'swap',
});

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-display',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'HealthLedger Vault',
  description:
    'Client-side encrypted healthcare financial ledger, IRS Pub 969 HSA substantiation vault, and ciphertext backup.',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'HealthLedger',
  },
};

export const viewport: Viewport = {
  themeColor: '#0F5132',
  width: 'device-width',
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Read x-nonce so Next.js dynamically renders with the per-request CSP nonce without exposing it in DOM attributes.
  await headers();
  const configured = isSupabaseConfigured();

  return (
    <html lang="en" className={`${inter.variable} ${plusJakarta.variable}`}>
      <body className="min-h-dvh bg-[var(--bg-canvas)] text-[var(--text-ink)]">
        <ThemeSync />
        <VaultProvider supabaseConfigured={configured}>{children}</VaultProvider>
      </body>
    </html>
  );
}
