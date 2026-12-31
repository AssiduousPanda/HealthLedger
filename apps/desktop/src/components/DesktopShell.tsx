import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import { useVaultSession } from '../worker/vaultClient';

export type DesktopTabId = 'overview' | 'backup' | 'settings';

interface DesktopShellProps {
  activeTab: DesktopTabId;
  onSelectTab: (tab: DesktopTabId) => void;
  children: ReactNode;
}

const NAV_ITEMS: Array<{ id: DesktopTabId; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'backup', label: 'Backup and drill' },
  { id: 'settings', label: 'Settings' },
];

export function DesktopShell({ activeTab, onSelectTab, children }: DesktopShellProps) {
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
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-6 px-5">
          <div className="flex items-center gap-6">
            <span className="text-base font-bold tracking-tight whitespace-nowrap">
              HealthLedger Vault
            </span>
            <nav aria-label="Primary" className="flex items-center gap-1">
              {NAV_ITEMS.map((item) => {
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectTab(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className="hl-transition rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap"
                    style={{
                      backgroundColor: active ? 'var(--bg-subtle)' : 'transparent',
                      color: active ? 'var(--text-ink)' : 'var(--text-muted)',
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-4 text-sm">
            <span className="hidden tabular-nums sm:inline" style={{ color: 'var(--text-muted)' }}>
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
              Lock vault
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-7">{children}</main>
    </div>
  );
}
