import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import { useVaultSession } from '../worker/vaultClient';

export type DesktopTabId =
  | 'attention'
  | 'expenses'
  | 'payments'
  | 'hsa'
  | 'household'
  | 'simulator'
  | 'health'
  | 'backup'
  | 'settings';

interface DesktopShellProps {
  activeTab: DesktopTabId;
  onSelectTab: (tab: DesktopTabId) => void;
  attentionCount?: number;
  children: ReactNode;
}

const NAV_ITEMS: Array<{ id: DesktopTabId; label: string }> = [
  { id: 'attention', label: 'Attention' },
  { id: 'expenses', label: 'Expenses' },
  { id: 'payments', label: 'Payments' },
  { id: 'hsa', label: 'HSA' },
  { id: 'household', label: 'Household' },
  { id: 'simulator', label: 'Plans' },
  { id: 'health', label: 'Health' },
  { id: 'backup', label: 'Backup' },
  { id: 'settings', label: 'Settings' },
];

export function DesktopShell({
  activeTab,
  onSelectTab,
  attentionCount = 0,
  children,
}: DesktopShellProps) {
  const session = useVaultSession();

  const statusLabel =
    session.status === 'writable'
      ? 'Writable'
      : session.status === 'read_only_fork_detected'
        ? 'Read only (fork)'
        : session.status === 'read_only_rollback_detected'
          ? 'Read only (rollback)'
          : 'Waiting for sync';

  return (
    <div
      className="min-h-dvh"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-ink)' }}
    >
      <header
        className="sticky top-0 z-20"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-hairline)',
        }}
      >
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-5">
          <div className="flex min-w-0 items-center gap-5">
            <span className="text-base font-bold tracking-tight whitespace-nowrap">
              HealthLedger Vault
            </span>
            <nav aria-label="Primary" className="flex items-center gap-0.5 overflow-x-auto">
              {NAV_ITEMS.map((item) => {
                const active = activeTab === item.id;
                const showCount = item.id === 'attention' && attentionCount > 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className="hl-transition rounded-md px-2.5 py-1.5 text-sm font-medium whitespace-nowrap"
                    style={{
                      backgroundColor: active ? 'var(--bg-subtle)' : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                    }}
                  >
                    {showCount ? `${item.label} (${attentionCount})` : item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-3 text-sm">
            <span className="hidden tabular-nums xl:inline" style={{ color: 'var(--text-muted)' }}>
              Seq {session.seq}, {statusLabel}
            </span>
            <button
              type="button"
              onClick={() => void session.lockVault()}
              className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium whitespace-nowrap"
              style={{
                backgroundColor: 'var(--bg-subtle)',
                border: '1px solid var(--border-hairline)',
                color: 'var(--text-ink)',
              }}
            >
              <Lock size={14} />
              Lock
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-5 py-6">{children}</main>
    </div>
  );
}
