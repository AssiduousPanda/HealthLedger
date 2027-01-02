/**
 * Stitch App Shell: persistent collapsible 256px left sidebar grouped into 4 semantic
 * sections with live numeric badges, pinned backup-age footer, and top utility bar (`DESIGN.md`).
 */

import { type ReactNode, useState } from 'react';
import {
  Activity,
  BarChart3,
  CloudOff,
  CreditCard,
  FileUp,
  FolderOpen,
  GitCompareArrows,
  LayoutDashboard,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  ShieldCheck,
  Shield,
  Stethoscope,
  Users,
} from 'lucide-react';
import type { ThemeId } from '../lib/theme';
import { useVaultSession } from '../worker/vaultClient';

export type DesktopTabId =
  | 'dashboard'
  | 'import'
  | 'expenses'
  | 'payments'
  | 'hsa'
  | 'analytics'
  | 'simulator'
  | 'documents'
  | 'household'
  | 'health'
  | 'backup'
  | 'settings';

export interface ShellCounts {
  householdName: string;
  importQueueCount?: number;
  encountersNeedProof: number;
  hsaAlerts: number;
  duplicateSelfCount: number;
  daysSinceBackup: number | null;
}

interface DesktopShellProps {
  activeTab: DesktopTabId;
  headerTitle: string;
  headerSubtitle?: string;
  hideHeaderBar?: boolean;
  theme: ThemeId;
  onCycleTheme: () => void;
  onOpenSearch: () => void;
  onSelectTab: (tab: DesktopTabId) => void;
  counts: ShellCounts;
  children: ReactNode;
}

interface NavGroupItem {
  id: DesktopTabId;
  label: string;
  icon: typeof LayoutDashboard;
  badge?: number;
}

const THEME_LABELS: Record<ThemeId, string> = {
  stone: 'Stone',
  spruce: 'Spruce',
  editorial: 'Editorial',
};

export function DesktopShell({
  activeTab,
  headerTitle,
  headerSubtitle,
  hideHeaderBar = false,
  theme,
  onCycleTheme,
  onOpenSearch,
  onSelectTab,
  counts,
  children,
}: DesktopShellProps) {
  const session = useVaultSession();
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const navGroups: Array<{ label: string; items: NavGroupItem[] }> = [
    {
      label: 'Overview',
      items: [{ id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard }],
    },
    {
      label: 'Ledger & Tax',
      items: [
        {
          id: 'import',
          label: 'Import Queue',
          icon: FileUp,
          badge:
            counts.importQueueCount && counts.importQueueCount > 0
              ? counts.importQueueCount
              : undefined,
        },
        {
          id: 'expenses',
          label: 'Encounters',
          icon: Stethoscope,
          badge: counts.encountersNeedProof > 0 ? counts.encountersNeedProof : undefined,
        },
        { id: 'payments', label: 'Payments', icon: CreditCard },
        {
          id: 'hsa',
          label: 'HSA & Audit',
          icon: ShieldCheck,
          badge: counts.hsaAlerts > 0 ? counts.hsaAlerts : undefined,
        },
      ],
    },
    {
      label: 'Plans & Analytics',
      items: [
        { id: 'analytics', label: 'Analytics', icon: BarChart3 },
        { id: 'simulator', label: 'Medical Plans', icon: GitCompareArrows },
      ],
    },
    {
      label: 'Records & Household',
      items: [
        { id: 'documents', label: 'Documents', icon: FolderOpen },
        {
          id: 'household',
          label: 'Household',
          icon: Users,
          badge: counts.duplicateSelfCount > 1 ? counts.duplicateSelfCount : undefined,
        },
        { id: 'health', label: 'Health & Vitals', icon: Activity },
      ],
    },
  ];

  const backupIsOverdue = counts.daysSinceBackup === null || counts.daysSinceBackup > 60;
  const backupIsWarn = !backupIsOverdue && (counts.daysSinceBackup ?? 0) > 14;
  const backupBg = backupIsOverdue
    ? 'var(--error-container)'
    : backupIsWarn
      ? 'var(--warning-container)'
      : 'var(--surface)';
  const backupColor = backupIsOverdue
    ? 'var(--on-error-container)'
    : backupIsWarn
      ? 'var(--on-warning-container)'
      : 'var(--on-surface-variant)';
  const backupLabel =
    counts.daysSinceBackup === null ? 'Backup: Not yet' : `Backup: ${counts.daysSinceBackup}d ago`;

  return (
    <div
      className="flex min-h-dvh"
      style={{ backgroundColor: 'var(--surface-canvas)', color: 'var(--on-surface)' }}
    >
      {sidebarOpen ? (
        <aside
          className="sticky top-0 flex h-dvh w-64 shrink-0 flex-col justify-between overflow-y-auto"
          style={{
            backgroundColor: 'var(--surface)',
            borderRight: '1px solid var(--outline)',
          }}
        >
          <div>
            <div
              className="flex h-14 items-center justify-between px-4"
              style={{ borderBottom: '1px solid var(--outline)' }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="flex h-7 w-7 items-center justify-center rounded"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                >
                  <Shield size={15} aria-hidden="true" />
                </span>
                <span className="hl-title-md whitespace-nowrap">HealthLedger</span>
              </div>
              <div className="flex items-center gap-1">
                <span
                  className="rounded-full px-2 py-0.5 hl-caption-xs"
                  style={{
                    backgroundColor: 'var(--primary-container)',
                    color: 'var(--primary)',
                  }}
                >
                  ZK
                </span>
                <button
                  type="button"
                  onClick={() => setSidebarOpen(false)}
                  aria-label="Collapse sidebar"
                  title="Collapse sidebar"
                  className="hl-transition rounded p-1"
                  style={{ color: 'var(--on-surface-variant)' }}
                >
                  <PanelLeftClose size={16} />
                </button>
              </div>
            </div>

            <div
              className="px-4 py-3"
              style={{
                backgroundColor: 'var(--surface-container-low)',
                borderBottom: '1px solid var(--outline)',
              }}
            >
              <div className="uppercase hl-caption-xs" style={{ color: 'var(--on-surface-variant)' }}>
                Household Vault
              </div>
              <div className="mt-0.5 truncate text-sm font-medium">
                {counts.householdName || 'My Household'}
              </div>
            </div>

            <nav aria-label="Primary" className="flex flex-col gap-5 p-2.5">
              {navGroups.map((group) => (
                <div key={group.label}>
                  <div
                    className="mb-1 px-2.5 uppercase hl-caption-xs"
                    style={{ color: 'var(--on-surface-variant)' }}
                  >
                    {group.label}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onSelectTab(item.id)}
                          aria-current={active ? 'page' : undefined}
                          className="hl-transition flex w-full items-center justify-between rounded px-2.5 py-2 text-left text-sm font-medium"
                          style={{
                            backgroundColor: active ? 'var(--primary-container)' : 'transparent',
                            color: active
                              ? 'var(--on-primary-container)'
                              : 'var(--on-surface-variant)',
                          }}
                        >
                          <span className="flex items-center gap-2.5 whitespace-nowrap">
                            <Icon size={16} aria-hidden="true" />
                            <span>{item.label}</span>
                          </span>
                          {item.badge !== undefined ? (
                            <span
                              role="status"
                              className="inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 tabular-nums hl-label-sm"
                              style={{
                                backgroundColor: active
                                  ? 'var(--surface)'
                                  : 'var(--surface-container)',
                                color: 'var(--on-surface)',
                              }}
                            >
                              {item.badge}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>
          </div>

          <div
            className="flex flex-col gap-2 p-2.5"
            style={{
              backgroundColor: 'var(--surface-container-low)',
              borderTop: '1px solid var(--outline)',
            }}
          >
            <button
              type="button"
              onClick={() => onSelectTab('backup')}
              className="hl-transition flex w-full items-center justify-between rounded px-2.5 py-2 text-left hover:opacity-90"
              style={{
                backgroundColor: backupBg,
                color: backupColor,
                border: backupIsWarn || backupIsOverdue ? 'none' : '1px solid var(--outline)',
              }}
            >
              <span className="flex items-center gap-2 tabular-nums hl-label-sm">
                <CloudOff size={15} aria-hidden="true" />
                <span>{backupLabel}</span>
              </span>
              <span className="uppercase hl-caption-xs">Export</span>
            </button>

            <div className="flex items-center justify-between gap-1">
              <button
                type="button"
                onClick={() => onSelectTab('settings')}
                aria-current={activeTab === 'settings' ? 'page' : undefined}
                className="hl-transition flex flex-1 items-center gap-2 rounded px-2.5 py-2 text-left hl-label-sm"
                style={{
                  backgroundColor:
                    activeTab === 'settings' ? 'var(--primary-container)' : 'transparent',
                  color:
                    activeTab === 'settings'
                      ? 'var(--on-primary-container)'
                      : 'var(--on-surface-variant)',
                }}
              >
                <Settings size={15} aria-hidden="true" />
                <span>Settings</span>
              </button>
              <button
                type="button"
                onClick={() => void session.lockVault()}
                className="hl-transition flex items-center gap-1 rounded px-2.5 py-2 hl-label-sm"
                style={{ color: 'var(--on-surface-variant)' }}
                title={`Seq ${session.seq}`}
              >
                <Lock size={15} aria-hidden="true" />
                <span>Lock</span>
              </button>
            </div>
          </div>
        </aside>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        {!hideHeaderBar ? (
          <header
            className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 px-6"
            style={{
              backgroundColor: 'var(--surface)',
              borderBottom: '1px solid var(--outline)',
            }}
          >
            <div className="flex min-w-0 items-center gap-3">
              {!sidebarOpen ? (
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  aria-label="Expand sidebar"
                  title="Expand sidebar"
                  className="hl-transition rounded p-1.5"
                  style={{
                    backgroundColor: 'var(--surface-container-low)',
                    border: '1px solid var(--outline)',
                    color: 'var(--on-surface)',
                  }}
                >
                  <PanelLeftOpen size={16} />
                </button>
              ) : null}
              <h1 className="truncate hl-headline-md">{headerTitle}</h1>
              {headerSubtitle ? (
                <span
                  className="hidden truncate tabular-nums md:inline hl-body-sm"
                  style={{ color: 'var(--on-surface-variant)' }}
                >
                  {headerSubtitle}
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={onOpenSearch}
                className="hl-transition inline-flex items-center gap-2 rounded px-3 py-1.5 hl-body-sm"
                style={{
                  backgroundColor: 'var(--surface-container-low)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface-variant)',
                }}
              >
                <Search size={14} aria-hidden="true" />
                <span className="hidden sm:inline">Search providers, claims...</span>
                <span
                  className="ml-1 hidden rounded px-1.5 py-0.5 sm:inline hl-caption-xs"
                  style={{
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--outline)',
                  }}
                >
                  Ctrl+K
                </span>
              </button>

              <button
                type="button"
                onClick={onCycleTheme}
                title="Click to switch theme"
                className="hl-transition inline-flex items-center gap-1.5 rounded px-3 py-1.5 hl-label-sm"
                style={{
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface)',
                }}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: 'var(--primary)' }}
                  aria-hidden="true"
                />
                <span>{THEME_LABELS[theme]}</span>
              </button>
            </div>
          </header>
        ) : null}

        <main className="mx-auto w-full max-w-7xl flex-1 p-6">
          {!sidebarOpen && hideHeaderBar ? (
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Expand sidebar"
              className="hl-transition mb-4 inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 hl-label-sm"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <PanelLeftOpen size={14} />
              Show menu
            </button>
          ) : null}
          {children}
        </main>
      </div>
    </div>
  );
}
