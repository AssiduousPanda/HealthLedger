/**
 * Three-dimension status table cells (`M3b`, SPEC-v2 §8).
 * Keeps Financial Status, Evidence Completeness Grade, and HSA Status distinct.
 */

import { formatCents, formatGradeLabel, formatStatusLabel } from '../lib/money';

export function FinancialStatusCell({
  status,
  hasStaleCob,
  onClick,
}: {
  status: string;
  hasStaleCob?: number;
  onClick?: () => void;
}) {
  const tone =
    status === 'overpaid_credit_due' || status === 'deleted_with_active_hsa_draw'
      ? 'var(--status-crimson)'
      : status === 'awaiting_eob' || status === 'balance_due' || status === 'disputed'
        ? 'var(--status-amber)'
        : status === 'paid_in_full'
          ? 'var(--accent-primary)'
          : 'var(--text-muted)';

  const content = (
    <span className="inline-flex flex-col items-start text-left">
      <span className="font-medium" style={{ color: tone }}>
        {formatStatusLabel(status)}
      </span>
      {hasStaleCob === 1 ? (
        <span className="text-xs" style={{ color: 'var(--status-amber)' }}>
          Stale secondary COB
        </span>
      ) : null}
    </span>
  );

  if (!onClick) return content;
  return (
    <button
      type="button"
      onClick={onClick}
      className="hl-transition rounded px-1 py-0.5 text-left hover:underline"
    >
      {content}
    </button>
  );
}

export function EvidenceGradeCell({
  grade,
  onClick,
}: {
  grade: string;
  onClick?: () => void;
}) {
  const color =
    grade === 'A'
      ? 'var(--accent-primary)'
      : grade === 'B' || grade === 'B_AUTO'
        ? 'var(--status-amber)'
        : 'var(--status-crimson)';

  const label = (
    <span className="font-medium" style={{ color }}>
      {formatGradeLabel(grade)}
    </span>
  );

  if (!onClick) return label;
  return (
    <button
      type="button"
      onClick={onClick}
      className="hl-transition rounded px-1 py-0.5 hover:underline"
      title="Evidence completeness indicator (non-legal). Click for breakdown."
    >
      {label}
    </button>
  );
}

export function HsaStatusCell({
  availableCents,
  overReimbursedCents,
  nonqualifiedCardCents,
  netHsaReimbursedCents,
  paidWithHsaCents,
  onClick,
}: {
  availableCents: number;
  overReimbursedCents: number;
  nonqualifiedCardCents: number;
  netHsaReimbursedCents: number;
  paidWithHsaCents: number;
  onClick?: () => void;
}) {
  let label = 'Not HSA eligible';
  let color = 'var(--text-muted)';

  if (overReimbursedCents > 0) {
    label = `Over-reimb. ${formatCents(overReimbursedCents)}`;
    color = 'var(--status-crimson)';
  } else if (nonqualifiedCardCents > 0) {
    label = `Nonqual. card ${formatCents(nonqualifiedCardCents)}`;
    color = 'var(--status-crimson)';
  } else if (availableCents > 0) {
    label = `Available ${formatCents(availableCents)}`;
    color = 'var(--accent-primary)';
  } else if (netHsaReimbursedCents > 0 || paidWithHsaCents > 0) {
    label = `Covered ${formatCents(netHsaReimbursedCents + paidWithHsaCents)}`;
    color = 'var(--text-ink)';
  }

  const content = (
    <span className="tabular-nums font-medium" style={{ color }}>
      {label}
    </span>
  );

  if (!onClick) return content;
  return (
    <button
      type="button"
      onClick={onClick}
      className="hl-transition rounded px-1 py-0.5 text-right hover:underline"
    >
      {content}
    </button>
  );
}
