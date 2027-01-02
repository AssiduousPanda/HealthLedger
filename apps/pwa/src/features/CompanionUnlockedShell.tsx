import { useState } from 'react';
import { Camera, FileText, Lock, RefreshCw, Shield, Smartphone } from 'lucide-react';
import { computeSnapshotDataAgeBadgeV2 } from '../../../../packages/core/src/index';
import { LockedCaptureScreen } from '../components/LockedCaptureScreen';
import { formatCents, type PwaThemeId } from '../lib/pwaPlatform';
import { usePwaQuery, usePwaSession } from '../worker/pwaVaultClient';
import { DeviceSecurityView } from './DeviceSecurityView';
import { EncountersReadView } from './EncountersReadView';

type PwaTabId = 'summary' | 'capture' | 'encounters' | 'device';

interface CompanionUnlockedShellProps {
  theme: PwaThemeId;
  onChangeTheme: (theme: PwaThemeId) => void;
}

export function CompanionUnlockedShell({ theme, onChangeTheme }: CompanionUnlockedShellProps) {
  const { latestSeq, fetchedAt, usedOfflineCache, outboxCount, refreshLedger, lockLedger } =
    usePwaSession();
  const [tab, setTab] = useState<PwaTabId>('summary');
  const [refreshing, setRefreshing] = useState(false);

  const badge = computeSnapshotDataAgeBadgeV2(fetchedAt, latestSeq, usedOfflineCache || !navigator.onLine);

  const summary = usePwaQuery<{
    [key: string]: string | number | null;
    total_available_to_reimburse_cents: number;
    total_actionable_hsa_alert_cents: number;
    total_expenses: number;
    need_proof: number;
  }>(`
    SELECT
      s.total_available_to_reimburse_cents,
      s.total_actionable_hsa_alert_cents,
      (SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL) AS total_expenses,
      (SELECT COUNT(*) FROM v_expense_substantiation WHERE substantiation_grade <> 'A') AS need_proof
    FROM v_household_hsa_summary s
  `);

  const plan = usePwaQuery<{
    [key: string]: string | number | null;
    plan_name: string;
    carrier_name: string;
    plan_year: number;
    deductible_ind_cents: number;
    oop_max_ind_cents: number;
  }>(`
    SELECT plan_name, carrier_name, plan_year, deductible_ind_cents, oop_max_ind_cents
    FROM insurance_plans
    WHERE deleted_at IS NULL
    ORDER BY plan_year DESC
    LIMIT 1
  `);

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await refreshLedger();
    } finally {
      setRefreshing(false);
    }
  }

  const s = summary.rows[0];
  const p = plan.rows[0];

  return (
    <div
      className="flex min-h-dvh flex-col"
      style={{ backgroundColor: 'var(--surface-canvas)', color: 'var(--on-surface)' }}
    >
      <header
        className="pwa-safe-top sticky top-0 z-20 flex items-center justify-between gap-2 px-4 pb-3"
        style={{ backgroundColor: 'var(--surface)', borderBottom: '1px solid var(--outline)' }}
      >
        <div className="min-w-0">
          <h1 className="truncate text-base font-bold">HealthLedger</h1>
          <div
            className="truncate text-xs tabular-nums"
            style={{
              color: badge.isStale ? 'var(--on-warning-container)' : 'var(--on-surface-variant)',
            }}
          >
            {badge.label}
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            aria-label="Refresh from cloud"
            className="rounded-lg p-2"
            style={{ backgroundColor: 'var(--surface-subtle)', border: '1px solid var(--outline)' }}
          >
            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => void lockLedger()}
            aria-label="Lock ledger"
            className="rounded-lg p-2"
            style={{ backgroundColor: 'var(--surface-subtle)', border: '1px solid var(--outline)' }}
          >
            <Lock size={16} />
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-lg flex-1 px-4 py-4 pb-24">
        {tab === 'summary' ? (
          <div className="space-y-4">
            <section
              className="rounded-2xl p-5"
              style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
            >
              <div className="text-xs font-medium" style={{ color: 'var(--on-surface-variant)' }}>
                HSA reimbursable balance
              </div>
              <div className="mt-1 text-3xl font-bold tracking-tight tabular-nums">
                {formatCents(Number(s?.total_available_to_reimburse_cents ?? 0))}
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 border-t pt-3 text-xs" style={{ borderColor: 'var(--outline)' }}>
                <div>
                  <div style={{ color: 'var(--on-surface-variant)' }}>Visits</div>
                  <div className="font-semibold tabular-nums">{Number(s?.total_expenses ?? 0)}</div>
                </div>
                <div>
                  <div style={{ color: 'var(--on-surface-variant)' }}>Need proof</div>
                  <div className="font-semibold tabular-nums">{Number(s?.need_proof ?? 0)}</div>
                </div>
                <div>
                  <div style={{ color: 'var(--on-surface-variant)' }}>Alerts</div>
                  <div className="font-semibold tabular-nums">
                    {formatCents(Number(s?.total_actionable_hsa_alert_cents ?? 0))}
                  </div>
                </div>
              </div>
            </section>

            {p ? (
              <section
                className="rounded-2xl p-4"
                style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
              >
                <div className="text-xs font-medium" style={{ color: 'var(--on-surface-variant)' }}>
                  Active plan ({p.plan_year})
                </div>
                <div className="mt-0.5 text-sm font-semibold">{p.plan_name}</div>
                <div className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>
                  {p.carrier_name} · Deductible {formatCents(Number(p.deductible_ind_cents))} · OOP max{' '}
                  {formatCents(Number(p.oop_max_ind_cents))}
                </div>
              </section>
            ) : null}

            <button
              type="button"
              onClick={() => setTab('capture')}
              className="pwa-transition flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold"
              style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
            >
              <Camera size={17} />
              Capture receipt to outbox{outboxCount > 0 ? ` (${outboxCount})` : ''}
            </button>
          </div>
        ) : null}

        {tab === 'capture' ? <LockedCaptureScreen compact /> : null}
        {tab === 'encounters' ? <EncountersReadView /> : null}
        {tab === 'device' ? <DeviceSecurityView theme={theme} onChangeTheme={onChangeTheme} /> : null}
      </main>

      <nav
        aria-label="Companion navigation"
        className="pwa-safe-bottom fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 px-2 pt-2"
        style={{ backgroundColor: 'var(--surface)', borderTop: '1px solid var(--outline)' }}
      >
        {([
          ['summary', 'Summary', Shield],
          ['capture', 'Capture', Camera],
          ['encounters', 'Visits', FileText],
          ['device', 'Device', Smartphone],
        ] as const).map(([id, label, Icon]) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className="flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-xs font-medium"
              style={{ color: active ? 'var(--primary)' : 'var(--on-surface-variant)' }}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
