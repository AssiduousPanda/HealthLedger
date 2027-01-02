import { useEffect, useState } from 'react';
import { evaluateHomeScreenGate } from '../../../packages/core/src/index';
import { HomeScreenGate } from './components/HomeScreenGate';
import { LockedCaptureScreen } from './components/LockedCaptureScreen';
import { PairingSetupScreen } from './components/PairingSetupScreen';
import { CompanionUnlockedShell } from './features/CompanionUnlockedShell';
import { loadPwaTheme, type PwaThemeId, savePwaTheme } from './lib/pwaPlatform';
import { PwaProvider, usePwaSession } from './worker/pwaVaultClient';

function PwaBody() {
  const { ready, profile, unlocked } = usePwaSession();
  const [theme, setTheme] = useState<PwaThemeId>(() => loadPwaTheme());
  const [previewBypass, setPreviewBypass] = useState(false);

  useEffect(() => {
    savePwaTheme(theme);
  }, [theme]);

  const gate = evaluateHomeScreenGate({
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    isStandaloneDisplayMode:
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(display-mode: standalone)').matches),
    navigatorStandalone:
      typeof navigator !== 'undefined' &&
      Boolean((navigator as unknown as { standalone?: boolean }).standalone),
    hostname: typeof window !== 'undefined' ? window.location.hostname : 'localhost',
    allowPreviewBypass: previewBypass,
  });

  if (!gate.allowed) {
    return (
      <HomeScreenGate
        isIos={gate.reason === 'ios_install_required'}
        onContinuePreview={() => setPreviewBypass(true)}
      />
    );
  }

  if (!ready) {
    return (
      <div
        className="flex min-h-dvh items-center justify-center text-sm"
        style={{ backgroundColor: 'var(--surface-canvas)', color: 'var(--on-surface-variant)' }}
      >
        Loading encrypted companion…
      </div>
    );
  }

  if (!profile) {
    return <PairingSetupScreen />;
  }

  if (!unlocked) {
    return <LockedCaptureScreen />;
  }

  return <CompanionUnlockedShell theme={theme} onChangeTheme={setTheme} />;
}

export function App() {
  return (
    <PwaProvider>
      <PwaBody />
    </PwaProvider>
  );
}
