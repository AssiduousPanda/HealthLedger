import { useEffect, useState } from 'react';
import { DesktopShell, type DesktopTabId } from './components/DesktopShell';
import { BackupSecurityPanel } from './features/backup/BackupSecurityPanel';
import { VaultOnboardingScreen } from './features/onboarding/VaultOnboardingScreen';
import { OverviewSnapshotPanel } from './features/overview/OverviewSnapshotPanel';
import { SettingsPanel } from './features/settings/SettingsPanel';
import { applyThemeToDocument, loadTheme, saveTheme, type ThemeId } from './lib/theme';
import { useVaultSession, VaultProvider } from './worker/vaultClient';

function DesktopAppBody() {
  const session = useVaultSession();
  const [activeTab, setActiveTab] = useState<DesktopTabId>('overview');
  const [theme, setTheme] = useState<ThemeId>(() => loadTheme());

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  function handleChangeTheme(next: ThemeId) {
    setTheme(saveTheme(next));
  }

  if (!session.unlocked) {
    return <VaultOnboardingScreen />;
  }

  return (
    <DesktopShell activeTab={activeTab} onSelectTab={setActiveTab}>
      {activeTab === 'overview' ? (
        <OverviewSnapshotPanel onOpenBackup={() => setActiveTab('backup')} />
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
