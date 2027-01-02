import { useCallback, useEffect, useState } from 'react';
import { CommandPaletteModal } from './components/CommandPaletteModal';
import { DesktopShell, type DesktopTabId } from './components/DesktopShell';
import { AnalyticsPanel } from './features/analytics/AnalyticsPanel';
import { NeedsAttentionPanel } from './features/attention/NeedsAttentionPanel';
import { BackupSecurityPanel } from './features/backup/BackupSecurityPanel';
import { DocumentsPanel } from './features/documents/DocumentsPanel';
import { ExpensesPanel } from './features/expenses/ExpensesPanel';
import { HealthPanel } from './features/health/HealthPanel';
import { HouseholdPanel } from './features/household/HouseholdPanel';
import { HsaPanel } from './features/hsa/HsaPanel';
import { ImportQueuePanel } from './features/import/ImportQueuePanel';
import { VaultOnboardingScreen } from './features/onboarding/VaultOnboardingScreen';
import { PaymentsPanel } from './features/payments/PaymentsPanel';
import { SettingsPanel } from './features/settings/SettingsPanel';
import { SimulatorPanel } from './features/simulator/SimulatorPanel';
import { formatShortDate } from './lib/money';
import { applyThemeToDocument, loadTheme, saveTheme, type ThemeId } from './lib/theme';
import { IngestQueueProvider, useIngestQueue } from './worker/ingestClient';
import { useVaultQuery, useVaultSession, VaultProvider } from './worker/vaultClient';

const THEME_CYCLE: ThemeId[] = ['stone', 'spruce', 'editorial'];

const TAB_TITLES: Record<DesktopTabId, string> = {
  dashboard: 'Dashboard',
  import: 'Import Queue',
  expenses: 'Encounters',
  payments: 'Payments',
  hsa: 'HSA & Audit',
  analytics: 'Analytics',
  simulator: 'Medical Plans',
  documents: 'Documents',
  household: 'Household',
  health: 'Health & Vitals',
  backup: 'Backup & Drill',
  settings: 'Settings',
};

function DesktopAppBody() {
  const session = useVaultSession();
  const ingest = useIngestQueue();
  const [activeTab, setActiveTab] = useState<DesktopTabId>('dashboard');
  const [theme, setTheme] = useState<ThemeId>(() => loadTheme());
  const [searchOpen, setSearchOpen] = useState(false);
  const [inEncounterDetail, setInEncounterDetail] = useState(false);
  const [nowMs] = useState(() => Date.now());
  const [encounterLaunch, setEncounterLaunch] = useState<{
    key: string;
    expenseId?: string | null;
    mode?: 'detail' | 'why' | null;
    gradeFilter?: 'all' | 'ready' | 'needs_proof';
    search?: string;
  } | null>(null);

  const shellQuery = useVaultQuery<{
    household_name: string | null;
    last_backup_at: string | null;
    earliest_hsa_date: string | null;
    total_expenses: number;
    ready_expenses: number;
    need_proof_expenses: number;
    hsa_alerts: number;
    self_count: number;
  }>(`
    SELECT
      (SELECT name FROM household_config LIMIT 1) AS household_name,
      (SELECT last_backup_at FROM household_config LIMIT 1) AS last_backup_at,
      (SELECT MIN(effective_established_date) FROM hsa_accounts WHERE deleted_at IS NULL) AS earliest_hsa_date,
      (SELECT COUNT(*) FROM expenses WHERE deleted_at IS NULL) AS total_expenses,
      (SELECT COUNT(*) FROM v_expense_substantiation WHERE substantiation_grade = 'A') AS ready_expenses,
      (SELECT COUNT(*) FROM v_expense_substantiation WHERE substantiation_grade <> 'A') AS need_proof_expenses,
      (
        (SELECT COUNT(*) FROM v_hsa_distribution_audit WHERE unsubstantiated_distribution_cents > 0)
        + (SELECT COUNT(*) FROM v_expense_substantiation WHERE over_reimbursed_cents > 0 OR nonqualified_hsa_card_spend_cents > 0)
      ) AS hsa_alerts,
      (SELECT COUNT(*) FROM persons WHERE deleted_at IS NULL AND relationship = 'self') AS self_count
  `);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  const handleCycleTheme = useCallback(() => {
    setTheme((prev) => {
      const idx = THEME_CYCLE.indexOf(prev);
      const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
      return saveTheme(next);
    });
  }, []);

  useEffect(() => {
    if (!session.unlocked) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        void session.lockVault();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [session]);

  if (!session.unlocked) {
    return <VaultOnboardingScreen />;
  }

  const s = shellQuery.rows[0];
  const daysSinceBackup = s?.last_backup_at
    ? Math.max(0, Math.floor((nowMs - Date.parse(s.last_backup_at)) / 86_400_000))
    : null;
  const totalExp = Number(s?.total_expenses ?? 0);
  const readyExp = Number(s?.ready_expenses ?? 0);
  const needProofExp = Number(s?.need_proof_expenses ?? 0);

  let headerSubtitle: string | undefined;
  if (activeTab === 'dashboard') {
    headerSubtitle = s?.earliest_hsa_date
      ? `HSA Established ${formatShortDate(s.earliest_hsa_date)}`
      : `Local encrypted vault · Seq ${session.seq}`;
  } else if (activeTab === 'import') {
    headerSubtitle = ingest.aiConfig.enabled
      ? `Local OCR active · Ollama (${ingest.aiConfig.textModel})`
      : 'Local OCR active · Ollama off';
  } else if (activeTab === 'expenses') {
    headerSubtitle = `${totalExp} total · ${readyExp} Audit-Ready · ${needProofExp} Need Proof`;
  } else if (activeTab === 'analytics') {
    headerSubtitle = 'Household Spend & Deductible Tracking';
  }

  function openEncounter(expenseId: string, mode: 'detail' | 'why' = 'detail') {
    setEncounterLaunch({
      key: `${expenseId}_${mode}_${Date.now()}`,
      expenseId,
      mode,
    });
    setInEncounterDetail(mode === 'detail');
    setActiveTab('expenses');
  }

  function openNeedsProofLedger() {
    setEncounterLaunch({
      key: `proof_${Date.now()}`,
      gradeFilter: 'needs_proof',
    });
    setInEncounterDetail(false);
    setActiveTab('expenses');
  }

  function openProviderLedger(provider: string) {
    setEncounterLaunch({
      key: `prov_${provider}_${Date.now()}`,
      search: provider,
    });
    setInEncounterDetail(false);
    setActiveTab('expenses');
  }

  return (
    <>
      <DesktopShell
        activeTab={activeTab}
        headerTitle={TAB_TITLES[activeTab]}
        headerSubtitle={headerSubtitle}
        hideHeaderBar={activeTab === 'expenses' && inEncounterDetail}
        theme={theme}
        onCycleTheme={handleCycleTheme}
        onOpenSearch={() => setSearchOpen(true)}
        onSelectTab={(tab) => {
          if (tab !== 'expenses') {
            setEncounterLaunch(null);
            setInEncounterDetail(false);
          }
          setActiveTab(tab);
        }}
        counts={{
          householdName: s?.household_name ?? 'My Household',
          importQueueCount: ingest.items.filter((i) => !i.saved).length,
          encountersNeedProof: needProofExp,
          hsaAlerts: Number(s?.hsa_alerts ?? 0),
          duplicateSelfCount: Number(s?.self_count ?? 0),
          daysSinceBackup,
        }}
      >
        {activeTab === 'dashboard' ? (
          <NeedsAttentionPanel
            onOpenBackup={() => setActiveTab('backup')}
            onInspectExpense={openEncounter}
            onOpenNeedsProofLedger={openNeedsProofLedger}
            onNavigateTab={(tab) => setActiveTab(tab)}
          />
        ) : activeTab === 'import' ? (
          <ImportQueuePanel />
        ) : activeTab === 'expenses' ? (
          <ExpensesPanel
            key={encounterLaunch?.key ?? 'expenses_default'}
            initialExpenseId={encounterLaunch?.expenseId ?? null}
            initialDrawerMode={encounterLaunch?.mode ?? null}
            initialGradeFilter={encounterLaunch?.gradeFilter ?? 'all'}
            initialSearch={encounterLaunch?.search ?? ''}
            onClearInitial={() => setEncounterLaunch(null)}
            onDetailOpenChange={setInEncounterDetail}
            onNavigateTab={(tab) => setActiveTab(tab)}
          />
        ) : activeTab === 'payments' ? (
          <PaymentsPanel />
        ) : activeTab === 'hsa' ? (
          <HsaPanel />
        ) : activeTab === 'analytics' ? (
          <AnalyticsPanel onFilterProvider={openProviderLedger} />
        ) : activeTab === 'simulator' ? (
          <SimulatorPanel />
        ) : activeTab === 'documents' ? (
          <DocumentsPanel />
        ) : activeTab === 'household' ? (
          <HouseholdPanel />
        ) : activeTab === 'health' ? (
          <HealthPanel />
        ) : activeTab === 'backup' ? (
          <BackupSecurityPanel />
        ) : (
          <SettingsPanel
            theme={theme}
            onChangeTheme={(next) => setTheme(saveTheme(next))}
            onOpenImportQueue={() => setActiveTab('import')}
          />
        )}
      </DesktopShell>

      <CommandPaletteModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={(tab) => {
          setInEncounterDetail(false);
          setActiveTab(tab);
        }}
        onOpenExpense={(id) => openEncounter(id, 'detail')}
        onOpenNeedsProof={openNeedsProofLedger}
        onCycleTheme={handleCycleTheme}
        onLockVault={() => void session.lockVault()}
      />
    </>
  );
}

export function App() {
  return (
    <VaultProvider>
      <IngestQueueProvider>
        <DesktopAppBody />
      </IngestQueueProvider>
    </VaultProvider>
  );
}
