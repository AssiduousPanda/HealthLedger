'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Activity,
  Archive,
  BarChart3,
  Calculator,
  CreditCard,
  FileText,
  FileUp,
  Globe,
  Landmark,
  LayoutDashboard,
  Lock,
  Menu,
  Settings,
  Shield,
  Stethoscope,
  X,
} from 'lucide-react';
import { computeBackupAgeStatus } from '@/lib/hsa/substantiation';
import { useVault } from '@/components/vault/VaultProvider';
import { VaultUnlockView } from '@/components/vault/VaultUnlockView';

const NAV_ITEMS = [
  { href: '/', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/import', label: 'Import Files', icon: FileUp },
  { href: '/encounters', label: 'Encounters', icon: Stethoscope },
  { href: '/payments', label: 'Payments', icon: CreditCard },
  { href: '/hsa', label: 'HSA distributions', icon: Landmark },
  { href: '/analytics', label: 'Analytics', icon: BarChart3 },
  { href: '/documents', label: 'Documents', icon: FileText },
  { href: '/simulator', label: 'Medical plans', icon: Calculator },
  { href: '/health', label: 'Health & insights', icon: Activity },
  { href: '/portals', label: 'FHIR portals', icon: Globe },
  { href: '/backup', label: 'Backup & audit', icon: Archive },
  { href: '/settings', label: 'Settings', icon: Settings },
];

export function AppShell({
  children,
  flush = false,
}: {
  children: React.ReactNode;
  flush?: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { status, household, lockVault } = useVault();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (status === 'unauthenticated' && pathname !== '/login') {
      router.replace('/login');
    } else if (status === 'needs_onboarding' && pathname !== '/onboarding') {
      router.replace('/onboarding');
    }
  }, [pathname, router, status]);

  if (status === 'unconfigured') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#F7F8F9] px-4">
        <div className="max-w-lg rounded-xl border border-[#E2E6EC] bg-white p-7">
          <h1 className="text-xl font-semibold text-[#0F172A]">
            Supabase configuration required
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-[#475569]">
            Create a <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">.env.local</code> file
            from <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">.env.example</code> with your
            Supabase project URL and publishable key, then apply{' '}
            <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">
              supabase/migrations/0001_phase1_schema.sql
            </code>
            .
          </p>
        </div>
      </div>
    );
  }

  if (status === 'loading' || status === 'unauthenticated' || status === 'needs_onboarding') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#F7F8F9] px-4">
        <div className="text-sm text-[#475569]">Checking vault session...</div>
      </div>
    );
  }

  if (status === 'locked') {
    return <VaultUnlockView />;
  }

  const backupAge = computeBackupAgeStatus(household?.last_backup_at ?? null);
  const backupPillClasses =
    backupAge.level === 'ok'
      ? 'bg-[#ECFDF5] text-[#0F5132]'
      : backupAge.level === 'warn'
        ? 'bg-[#FFFBEB] text-[#B45309]'
        : 'bg-[#FEF2F2] text-[#B91C1C]';

  return (
    <div className="min-h-dvh bg-[#F7F8F9] pb-20 md:flex md:pb-0">
      {/* Desktop Sidebar */}
      <aside className="no-print hidden w-64 shrink-0 flex-col border-r border-[#E2E6EC] bg-white md:flex">
        <div className="flex h-16 items-center gap-2.5 border-b border-[#E2E6EC] px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#0F5132] text-white">
            <Shield className="h-4 w-4" />
          </div>
          <span className="font-[var(--font-display)] text-base font-bold tracking-tight text-[#0F172A]">
            HealthLedger Vault
          </span>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-4" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active =
              item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`hl-transition flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium ${
                  active
                    ? 'bg-[#ECFDF5] text-[#0F5132]'
                    : 'text-[#475569] hover:bg-[#EEF1F4] hover:text-[#0F172A]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="space-y-3 border-t border-[#E2E6EC] p-4">
          <Link
            href="/backup"
            className={`block rounded-lg px-3 py-2 text-xs font-medium tabular-nums ${backupPillClasses}`}
          >
            Backup: {backupAge.label}
          </Link>
          <button
            type="button"
            onClick={lockVault}
            className="hl-transition flex w-full items-center justify-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
          >
            <Lock className="h-4 w-4" />
            Lock vault
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile Header */}
        <header className="no-print sticky top-0 z-20 flex h-14 items-center justify-between border-b border-[#E2E6EC] bg-white px-4 md:hidden">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-lg border border-[#E2E6EC] p-1.5 text-[#0F172A] hover:bg-[#EEF1F4]"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#0F5132] text-white">
              <Shield className="h-4 w-4" />
            </div>
            <span className="font-[var(--font-display)] text-base font-bold text-[#0F172A]">
              HealthLedger
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href="/backup"
              className={`rounded-md px-2 py-1 text-xs font-medium tabular-nums ${backupPillClasses}`}
            >
              {backupAge.label}
            </Link>
            <button
              type="button"
              onClick={lockVault}
              aria-label="Lock vault"
              className="rounded-lg border border-[#E2E6EC] p-1.5 text-[#0F172A]"
            >
              <Lock className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Mobile Full Navigation Drawer */}
        {mobileMenuOpen && (
          <div className="no-print fixed inset-0 z-50 flex md:hidden">
            <div
              className="fixed inset-0 bg-black/40"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <div className="relative z-10 flex w-72 max-w-[85vw] flex-col bg-white shadow-xl">
              <div className="flex h-14 items-center justify-between border-b border-[#E2E6EC] px-4">
                <div className="flex items-center gap-2">
                  <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#0F5132] text-white">
                    <Shield className="h-4 w-4" />
                  </div>
                  <span className="font-[var(--font-display)] text-sm font-bold text-[#0F172A]">
                    HealthLedger Vault
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Close navigation menu"
                  className="rounded-lg p-1.5 text-[#475569] hover:text-[#0F172A]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-3" aria-label="Mobile drawer navigation">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active =
                    item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={() => setMobileMenuOpen(false)}
                      className={`hl-transition flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
                        active
                          ? 'bg-[#ECFDF5] text-[#0F5132]'
                          : 'text-[#475569] hover:bg-[#EEF1F4] hover:text-[#0F172A]'
                      }`}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span>{item.label}</span>
                    </Link>
                  );
                })}
              </nav>
            </div>
          </div>
        )}

        <main
          className={
            flush
              ? 'flex w-full flex-1 flex-col bg-white'
              : 'w-full flex-1 px-4 py-6 sm:px-6 lg:px-8'
          }
        >
          {children}
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <nav
        className="no-print fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-[#E2E6EC] bg-white md:hidden"
        aria-label="Mobile navigation"
      >
        {NAV_ITEMS.filter((item) =>
          ['/', '/import', '/encounters', '/analytics', '/settings'].includes(item.href),
        ).map((item) => {
          const Icon = item.icon;
          const active =
            item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`flex flex-col items-center justify-center gap-1 py-2 text-xs font-medium ${
                active ? 'text-[#0F5132]' : 'text-[#475569]'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="truncate max-w-[64px]">{item.label.split(' ')[0]}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
