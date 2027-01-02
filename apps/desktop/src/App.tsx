import { useEffect, useState } from 'react';
import { DesktopShell, type DesktopTabId } from './components/DesktopShell';
import { NeedsAttentionPanel } from './features/attention/NeedsAttentionPanel';
import { BackupSecurityPanel } from './features/backup/BackupSecurityPanel';
import { ExpensesPanel } from './features/expenses/ExpensesPanel';
import { HealthPanel } from './features/health/HealthPanel';
import { HouseholdPanel } from './features/household/HouseholdPanel';
import { HsaPanel } from './features/hsa/HsaPanel';
import { VaultOnboardingScreen } from './features/onboarding/VaultOnboardingScreen';
import { PaymentsPanel } from './features/payments/PaymentsPanel';
import { SettingsPanel } from './features/settings/SettingsPanel';
import { SimulatorPanel } from './features/simulator/SimulatorPanel';
import { applyThemeToDocument, loadTheme, saveTheme, type ThemeId } from './lib/theme';
import { useVaultQuery, useVaultSession, VaultProvider } from './worker/vaultClient';

function DesktopAppBody() {
  const session = useVaultSession();
  const [activeTab, setActiveTab] = useState<DesktopTabId>('attention');
  const [theme, setTheme] = useState<ThemeId>(() => loadTheme());
  const [focusedExpense, setFocusedExpense] = useState<{
    id: string;
    mode: 'detail' | 'why';
  } | null>(null);

  const alertCountQuery = useVaultQuery<{ cnt: number }>(`
    SELECT (
      (SELECT COUNT(*) FROM v_expense_substantiation
       WHERE derived_expense_status IN ('overpaid_credit_due', 'deleted_with_active_hsa_draw')
          OR over_reimbursed_cents > 0
          OR nonqualified_hsa_card_spend_cents > 0
          OR has_stale_cob_warning = 1)
      + (SELECT COUNT(*) FROM v_hsa_distribution_audit WHERE unsubstantiated_distribution_cents > 0)
      + (SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL AND doc_type = 'payment_proof' AND documented_amount_cents IS NULL)
    ) AS cnt
  `);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  function handleChangeTheme(next: ThemeId) {
    setTheme(saveTheme(next));
  }

  function handleInspectExpense(expenseId: string, mode: 'detail' | 'why') {
    setFocusedExpense({ id: expenseId, mode });
    setActiveTab('expenses');
  }

  if (!session.unlocked) {
    return <VaultOnboardingScreen />;
  }

  const attentionCount = Number(alertCountQuery.rows[0]?.cnt ?? 0);

  return (
    <DesktopShell
      activeTab={activeTab}
      onSelectTab={(tab) => {
        if (tab !== 'expenses') setFocusedExpense(null);
        setActiveTab(tab);
      }}
      attentionCount={attentionCount}
    >
      {activeTab === 'attention' ? (
        <NeedsAttentionPanel
          onOpenBackup={() => setActiveTab('backup')}
          onInspectExpense={handleInspectExpense}
          onNavigateTab={(tab) => setActiveTab(tab)}
        />
      ) : activeTab === 'expenses' ? (
        <ExpensesPanel
          key={focusedExpense ? `${focusedExpense.id}_${focusedExpense.mode}` : 'expenses'}
          initialExpenseId={focusedExpense?.id ?? null}
          initialDrawerMode={focusedExpense?.mode ?? null}
          onClearInitial={() => setFocusedExpense(null)}
        />
      ) : activeTab === 'payments' ? (
        <PaymentsPanel />
      ) : activeTab === 'hsa' ? (
        <HsaPanel />
      ) : activeTab === 'household' ? (
        <HouseholdPanel />
      ) : activeTab === 'simulator' ? (
        <SimulatorPanel />
      ) : activeTab === 'health' ? (
        <HealthPanel />
      ) : activeTab === 'backup' ? (
        <BackupSecurityPanel />
      ) : (
        <SettingsPanel theme={theme} onChangeTheme={handleChangeTheme} />
      )}
    </DesktopShell>
  );
}

export function App() {
  return (
    <VaultProvider>
      <DesktopAppBody />
    </VaultProvider>
  );
}
