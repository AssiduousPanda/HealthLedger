/**
 * Global Ctrl/Cmd+K Command Palette (`docs/ada-ux-review.md` & Stitch utility header).
 * Searches live SQLite encounters, documents, and quick navigation/vault actions.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  FileText,
  Lock,
  Palette,
  Search,
  ShieldCheck,
  Stethoscope,
  X,
} from 'lucide-react';
import { DOC_TYPE_LABELS, formatCents, formatGradePillLabel, formatShortDate } from '../lib/money';
import { useVaultQuery } from '../worker/vaultClient';
import type { DesktopTabId } from './DesktopShell';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  rightText?: string;
  kind: 'action' | 'expense' | 'document';
  run: () => void;
}

interface CommandPaletteModalProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: DesktopTabId) => void;
  onOpenExpense: (expenseId: string) => void;
  onOpenNeedsProof: () => void;
  onCycleTheme: () => void;
  onLockVault: () => void;
}

export function CommandPaletteModal({
  open,
  onClose,
  onNavigate,
  onOpenExpense,
  onOpenNeedsProof,
  onCycleTheme,
  onLockVault,
}: CommandPaletteModalProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const expensesQuery = useVaultQuery<{
    id: string;
    service_start_date: string;
    payee_or_provider: string;
    description: string;
    canonical_claim_number: string | null;
    patient_name: string;
    effective_obligation_cents: number;
    substantiation_grade: string;
  }>(
    open
      ? `SELECT e.id, e.service_start_date, e.payee_or_provider, e.description,
                e.canonical_claim_number, p.display_name AS patient_name,
                v.effective_obligation_cents, v.substantiation_grade
         FROM expenses e
         JOIN persons p ON p.id = e.person_id
         JOIN v_expense_substantiation v ON v.expense_id = e.id
         WHERE e.deleted_at IS NULL
         ORDER BY e.service_start_date DESC
         LIMIT 120`
      : 'SELECT 1 WHERE 0',
  );

  const docsQuery = useVaultQuery<{
    id: string;
    standardized_filename: string;
    doc_type: string;
    created_at: string;
  }>(
    open
      ? `SELECT id, standardized_filename, doc_type, created_at
         FROM documents
         WHERE deleted_at IS NULL
         ORDER BY created_at DESC
         LIMIT 80`
      : 'SELECT 1 WHERE 0',
  );

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const actions: PaletteItem[] = [
      {
        id: 'act_dash',
        group: 'Quick actions',
        label: 'Go to Dashboard',
        kind: 'action' as const,
        run: () => onNavigate('dashboard'),
      },
      {
        id: 'act_import',
        group: 'Quick actions',
        label: 'Open Import Queue (scan bills, EOBs, receipts, CSV/XLSX)',
        kind: 'action' as const,
        run: () => onNavigate('import'),
      },
      {
        id: 'act_proof',
        group: 'Quick actions',
        label: 'Filter Encounters needing proof (Grade B / C)',
        kind: 'action' as const,
        run: () => onOpenNeedsProof(),
      },
      {
        id: 'act_analytics',
        group: 'Quick actions',
        label: 'Open Spend Analytics',
        kind: 'action' as const,
        run: () => onNavigate('analytics'),
      },
      {
        id: 'act_hsa',
        group: 'Quick actions',
        label: 'Open HSA & Audit Binder Export',
        kind: 'action' as const,
        run: () => onNavigate('hsa'),
      },
      {
        id: 'act_backup',
        group: 'Quick actions',
        label: 'Backup & Yearly Recovery Drill',
        kind: 'action' as const,
        run: () => onNavigate('backup'),
      },
      {
        id: 'act_theme',
        group: 'Quick actions',
        label: 'Switch Theme (Stone / Spruce / Editorial)',
        kind: 'action' as const,
        run: () => onCycleTheme(),
      },
      {
        id: 'act_lock',
        group: 'Quick actions',
        label: 'Lock Vault',
        kind: 'action' as const,
        run: () => onLockVault(),
      },
    ].filter((a) => !q || a.label.toLowerCase().includes(q));

    const expenses: PaletteItem[] = expensesQuery.rows
      .filter((e) => {
        if (!q) return true;
        const hay = `${e.payee_or_provider} ${e.description} ${e.patient_name} ${e.canonical_claim_number ?? ''} ${e.substantiation_grade}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, q ? 8 : 5)
      .map((e) => ({
        id: `exp_${e.id}`,
        group: 'Encounters',
        label: e.payee_or_provider,
        subtitle: `${formatShortDate(e.service_start_date)} · ${e.patient_name} · ${formatGradePillLabel(e.substantiation_grade)}`,
        rightText: formatCents(Number(e.effective_obligation_cents)),
        kind: 'expense',
        run: () => onOpenExpense(e.id),
      }));

    const docs: PaletteItem[] = docsQuery.rows
      .filter((d) => {
        if (!q) return false;
        const hay = `${d.standardized_filename} ${d.doc_type} ${DOC_TYPE_LABELS[d.doc_type] ?? ''}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 6)
      .map((d) => ({
        id: `doc_${d.id}`,
        group: 'Documents',
        label: d.standardized_filename,
        subtitle: DOC_TYPE_LABELS[d.doc_type] ?? d.doc_type,
        kind: 'document',
        run: () => onNavigate('documents'),
      }));

    return [...expenses, ...docs, ...actions];
  }, [
    query,
    expensesQuery.rows,
    docsQuery.rows,
    onNavigate,
    onOpenExpense,
    onOpenNeedsProof,
    onCycleTheme,
    onLockVault,
  ]);

  if (!open) return null;

  const safeIdx = Math.min(activeIndex, Math.max(0, items.length - 1));

  function executeItem(item: PaletteItem | undefined) {
    if (!item) return;
    setQuery('');
    setActiveIndex(0);
    onClose();
    item.run();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-4 pt-20"
      style={{ backgroundColor: 'rgba(15, 23, 42, 0.5)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Global search command palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div
          className="flex items-center gap-2.5 px-4 py-3"
          style={{ borderBottom: '1px solid var(--outline)' }}
        >
          <Search size={17} style={{ color: 'var(--on-surface-variant)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                executeItem(items[safeIdx]);
              }
            }}
            placeholder="Search providers, claims, documents, or actions..."
            className="flex-1 border-0 bg-transparent text-sm focus-visible:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="hl-transition rounded p-1"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto py-2">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              No matching encounters, documents, or actions.
            </div>
          ) : (
            items.map((item, idx) => {
              const active = idx === safeIdx;
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              return (
                <div key={item.id}>
                  {item.group !== prevGroup ? (
                    <div
                      className="px-4 pb-1 pt-2 uppercase hl-caption-xs"
                      style={{ color: 'var(--on-surface-variant)' }}
                    >
                      {item.group}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => executeItem(item)}
                    className="hl-transition flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-sm"
                    style={{
                      backgroundColor: active ? 'var(--primary-container)' : 'transparent',
                      color: active ? 'var(--on-primary-container)' : 'var(--on-surface)',
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      {item.kind === 'expense' ? (
                        <Stethoscope size={15} className="shrink-0" />
                      ) : item.kind === 'document' ? (
                        <FileText size={15} className="shrink-0" />
                      ) : item.id === 'act_lock' ? (
                        <Lock size={15} className="shrink-0" />
                      ) : item.id === 'act_theme' ? (
                        <Palette size={15} className="shrink-0" />
                      ) : item.id === 'act_hsa' ? (
                        <ShieldCheck size={15} className="shrink-0" />
                      ) : (
                        <ArrowRight size={15} className="shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-medium">{item.label}</div>
                        {item.subtitle ? (
                          <div className="truncate hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                            {item.subtitle}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    {item.rightText ? (
                      <span className="shrink-0 tabular-nums font-medium">{item.rightText}</span>
                    ) : null}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
