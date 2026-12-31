import { useMemo, useState } from 'react';
import { Check, Copy, Printer, ShieldAlert } from 'lucide-react';
import {
  pickRecoveryQuizChallenge,
  splitRecoveryKeyGroups,
  verifyRecoveryQuizAnswers,
} from '../../lib/recoveryQuiz';

interface RecoveryKeyQuizModalProps {
  recoveryKey: string;
  householdName?: string;
  onConfirmed: () => void;
}

export function RecoveryKeyQuizModal({
  recoveryKey,
  householdName,
  onConfirmed,
}: RecoveryKeyQuizModalProps) {
  const groups = useMemo(() => splitRecoveryKeyGroups(recoveryKey), [recoveryKey]);
  const challenge = useMemo(() => pickRecoveryQuizChallenge(), []);
  const [ansA, setAnsA] = useState('');
  const [ansB, setAnsB] = useState('');
  const [storedCheck, setStoredCheck] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [idxA, idxB] = challenge.groupIndices;

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Clipboard copy failed. Write down the 8 groups manually.');
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!verifyRecoveryQuizAnswers(recoveryKey, challenge, [ansA, ansB])) {
      setError(`Check groups ${idxA + 1} and ${idxB + 1}. Each group has 8 hex characters.`);
      return;
    }
    if (!storedCheck) {
      setError('Confirm that you saved this recovery key offline before continuing.');
      return;
    }
    setError(null);
    onConfirmed();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(9, 19, 22, 0.72)' }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="recovery-quiz-title"
    >
      <div
        className="w-full max-w-2xl rounded-xl p-6"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-hairline)',
          color: 'var(--text-ink)',
        }}
      >
        <h2 id="recovery-quiz-title" className="text-xl font-semibold">
          Save your 64-character recovery key
        </h2>
        <p className="mt-2 max-w-[62ch] text-sm" style={{ color: 'var(--text-muted)' }}>
          {householdName ? `${householdName} cannot be unlocked without your passphrase or this key. ` : ''}
          Store a printed copy somewhere safe offline. This key is shown only once.
        </p>

        <div
          className="mt-5 grid grid-cols-2 gap-2.5 rounded-lg p-4 sm:grid-cols-4"
          style={{
            backgroundColor: 'var(--bg-subtle)',
            border: '1px solid var(--border-hairline)',
          }}
        >
          {groups.map((grp, idx) => (
            <div key={idx} className="tabular-nums">
              <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                Group {idx + 1}
              </div>
              <div className="font-semibold tracking-wider">{grp}</div>
            </div>
          ))}
        </div>

        <div className="no-print mt-3 flex flex-wrap gap-3 text-sm">
          <button
            type="button"
            onClick={handleCopy}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
              color: 'var(--text-ink)',
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Copied' : 'Copy key'}
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              border: '1px solid var(--border-hairline)',
              color: 'var(--text-ink)',
            }}
          >
            <Printer size={14} />
            Print sheet
          </button>
        </div>

        <form onSubmit={handleSubmit} className="no-print mt-6 space-y-4">
          <div
            className="pt-4"
            style={{ borderTop: '1px solid var(--border-hairline)' }}
          >
            <p className="text-sm font-medium">
              Confirm two groups from your saved copy to continue:
            </p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block text-sm">
                <span style={{ color: 'var(--text-muted)' }}>Group {idxA + 1}</span>
                <input
                  type="text"
                  value={ansA}
                  onChange={(e) => setAnsA(e.target.value)}
                  placeholder="8 hex characters"
                  className="mt-1 w-full px-3 py-2 tabular-nums tracking-wider uppercase"
                  autoComplete="off"
                />
              </label>
              <label className="block text-sm">
                <span style={{ color: 'var(--text-muted)' }}>Group {idxB + 1}</span>
                <input
                  type="text"
                  value={ansB}
                  onChange={(e) => setAnsB(e.target.value)}
                  placeholder="8 hex characters"
                  className="mt-1 w-full px-3 py-2 tabular-nums tracking-wider uppercase"
                  autoComplete="off"
                />
              </label>
            </div>
          </div>

          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={storedCheck}
              onChange={(e) => setStoredCheck(e.target.checked)}
              className="mt-0.5 h-4 w-4"
            />
            <span>I saved this recovery key offline outside this computer.</span>
          </label>

          {error ? (
            <div
              className="flex items-center gap-2 rounded-md px-3 py-2 text-sm"
              style={{
                backgroundColor: 'var(--status-crimson-bg)',
                border: '1px solid var(--status-crimson-border)',
                color: 'var(--status-crimson)',
              }}
              role="alert"
            >
              <ShieldAlert size={16} />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="flex justify-end">
            <button
              type="submit"
              className="hl-transition rounded-md px-5 py-2 text-sm font-semibold"
              style={{
                backgroundColor: 'var(--accent-primary)',
                color: 'var(--accent-ink)',
              }}
            >
              Confirm and open vault
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
