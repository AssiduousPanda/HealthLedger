/**
 * Stitch humanized status pills and 3-dimension ledger cells (`components/badge.html`).
 * Pairs semantic hues with an icon and explicit plain-English text (never color or letter alone).
 */

import { AlertTriangle, CheckCircle2, Link2 } from 'lucide-react';
import { formatCents, formatGradePillLabel, formatStatusLabel } from '../lib/money';

export function SubstantiationBadge({
  grade,
  onClick,
  title = 'Evidence completeness indicator (non-legal). Click for breakdown.',
}: {
  grade: string;
  onClick?: () => void;
  title?: string;
}) {
  const isReady = grade === 'A';
  const isPartial = grade === 'B' || grade === 'B_AUTO';
  const bg = isReady
    ? 'var(--success-container)'
    : isPartial
      ? 'var(--warning-container)'
      : 'var(--error-container)';
  const color = isReady
    ? 'var(--on-success-container)'
    : isPartial
      ? 'var(--on-warning-container)'
      : 'var(--on-error-container)';

  const inner = (
    <span
      role="status"
      className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 whitespace-nowrap shrink-0 hl-label-sm"
      style={{ backgroundColor: bg, color }}
    >
      {isReady ? (
        <CheckCircle2 size={13} aria-hidden="true" />
      ) : isPartial ? (
        <Link2 size={13} aria-hidden="true" />
      ) : (
        <AlertTriangle size={13} aria-hidden="true" />
      )}
      <span>{formatGradePillLabel(grade)}</span>
    </span>
  );

  if (!onClick) return inner;
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="hl-transition rounded-full hover:opacity-90"
    >
      {inner}
    </button>
  );
}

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
      ? 'var(--error)'
      : status === 'awaiting_eob' || status === 'balance_due' || status === 'disputed'
        ? 'var(--warning)'
        : status === 'paid_in_full'
          ? 'var(--primary)'
          : 'var(--on-surface-variant)';

  const content = (
    <span className="inline-flex flex-col items-start text-left">
      <span className="font-medium whitespace-nowrap" style={{ color: tone }}>
        {formatStatusLabel(status)}
      </span>
      {hasStaleCob === 1 ? (
        <span className="text-xs whitespace-nowrap" style={{ color: 'var(--warning)' }}>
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
  return <SubstantiationBadge grade={grade} onClick={onClick} />;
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
  let color = 'var(--on-surface-variant)';

  if (overReimbursedCents > 0) {
    label = `Over-reimb. ${formatCents(overReimbursedCents)}`;
    color = 'var(--error)';
  } else if (nonqualifiedCardCents > 0) {
    label = `Nonqual. card ${formatCents(nonqualifiedCardCents)}`;
    color = 'var(--error)';
  } else if (availableCents > 0) {
    label = `Held in HSA Bank`;
    color = 'var(--primary)';
  } else if (netHsaReimbursedCents > 0 || paidWithHsaCents > 0) {
    label = `HSA Paid ${formatCents(netHsaReimbursedCents + paidWithHsaCents)}`;
    color = 'var(--on-surface)';
  }

  const content = (
    <span className="tabular-nums font-medium whitespace-nowrap" style={{ color }}>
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
