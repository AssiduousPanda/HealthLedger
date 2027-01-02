import { Share, Shield, Smartphone } from 'lucide-react';

interface HomeScreenGateProps {
  isIos: boolean;
  onContinuePreview: () => void;
}

export function HomeScreenGate({ isIos, onContinuePreview }: HomeScreenGateProps) {
  return (
    <div
      className="pwa-safe-top pwa-safe-bottom flex min-h-dvh flex-col items-center justify-center px-6 py-10"
      style={{ backgroundColor: 'var(--surface-canvas)', color: 'var(--on-surface)' }}
    >
      <div
        className="w-full max-w-sm rounded-2xl p-6"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div
          className="flex h-11 w-11 items-center justify-center rounded-xl"
          style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
        >
          <Shield size={22} aria-hidden="true" />
        </div>

        <h1 className="mt-4 text-2xl font-bold tracking-tight">Add HealthLedger to Home Screen</h1>
        <p className="mt-2 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
          {isIos
            ? 'Install this companion on your iPhone Home Screen so offline encrypted caching and Face ID unlock stay reliable.'
            : 'For persistent offline storage and biometric unlock, install this web app to your Home Screen.'}
        </p>

        <ol className="mt-5 space-y-3 text-sm">
          <li className="flex items-start gap-3">
            <Share size={18} className="mt-0.5 shrink-0" style={{ color: 'var(--primary)' }} />
            <span>
              Tap <strong>Share</strong> in Safari&apos;s bottom toolbar.
            </span>
          </li>
          <li className="flex items-start gap-3">
            <Smartphone size={18} className="mt-0.5 shrink-0" style={{ color: 'var(--primary)' }} />
            <span>
              Choose <strong>Add to Home Screen</strong>, then tap <strong>Add</strong>.
            </span>
          </li>
          <li className="flex items-start gap-3">
            <Shield size={18} className="mt-0.5 shrink-0" style={{ color: 'var(--primary)' }} />
            <span>Launch HealthLedger from your Home Screen icon to pair your vault.</span>
          </li>
        </ol>

        <button
          type="button"
          onClick={onContinuePreview}
          className="pwa-transition mt-6 w-full rounded-lg py-2.5 text-sm font-medium"
          style={{
            backgroundColor: 'var(--surface-subtle)',
            color: 'var(--on-surface-variant)',
            border: '1px solid var(--outline)',
          }}
        >
          Continue in browser preview
        </button>
      </div>
    </div>
  );
}
