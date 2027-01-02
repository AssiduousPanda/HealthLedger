/**
 * Stitch 12-column Split-Pane Review & Reconciliation Workbench (`ImportQueue.html`, `M4`).
 * Left 5 cols: dark-mat `<DocumentPreview>` `<canvas>` with hover/focus `[0..1]` `SourceSpan.bbox` overlays.
 * Right 7 cols: structured verification form, Suggested Match card, and `Save & Reconcile`.
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Sparkles } from 'lucide-react';
import {
  buildIngestWriteSetV2,
  type IngestParsedArtifactV2,
  previewIngestReconciliationV2,
  type SuggestedMatchPreview,
  utf8ToBytes,
} from '../../../../../packages/core/src/index';
import { DocumentPreview, type PreviewHighlightBox } from '../../components/DocumentPreview';
import type { IngestQueueItem } from '../../worker/ingestClient';
import { useVaultSession } from '../../worker/vaultClient';
import { ImportArtifactFormFields } from './ImportArtifactFormFields';

const ACTIVE_EXPENSES_SQL = `
  SELECT e.id, e.person_id, e.service_start_date, e.payee_or_provider,
         e.canonical_claim_number, e.allowed_cents, e.base_obligation_cents,
         v.effective_obligation_cents, v.net_paid_cents,
         CASE WHEN EXISTS (
           SELECT 1 FROM payment_allocations pa
           JOIN payment_transactions pt ON pt.id = pa.payment_id
           WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL
             AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.is_auto_copay = 1
         ) THEN 1 ELSE 0 END AS has_auto_copay_payment
  FROM expenses e
  JOIN v_expense_substantiation v ON v.expense_id = e.id
  WHERE e.deleted_at IS NULL
`;

interface ImportReviewWorkbenchProps {
  item: IngestQueueItem;
  onUpdateArtifact: (next: IngestParsedArtifactV2) => void;
  onSaved: (summaryText: string) => void;
  onSkip: () => void;
  onRetry: () => void;
}

export function ImportReviewWorkbench({
  item,
  onUpdateArtifact,
  onSaved,
  onSkip,
  onRetry,
}: ImportReviewWorkbenchProps) {
  const session = useVaultSession();
  const [activeFieldKey, setActiveFieldKey] = useState<string | null>(null);
  const [linkMatch, setLinkMatch] = useState(true);
  const [matchPreview, setMatchPreview] = useState<SuggestedMatchPreview | null>(null);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const artifact = item.artifact;

  useEffect(() => {
    if (!artifact || !session.unlocked) return;
    let cancelled = false;
    const loadPreview = async () => {
      try {
        const [expenses, plans, autos] = await Promise.all([
          session.querySql<Record<string, string | number | null>>(ACTIVE_EXPENSES_SQL),
          session.querySql<{ id: string; plan_year: number; carrier_name: string; plan_name: string }>(
            `SELECT id, plan_year, carrier_name, plan_name FROM insurance_plans WHERE deleted_at IS NULL`,
          ),
          session.querySql<{
            expense_id: string;
            payment_id: string;
            allocation_id: string;
            allocated_cents: number;
          }>(`
            SELECT pa.expense_id, pt.id AS payment_id, pa.id AS allocation_id, pa.allocated_cents
            FROM payment_allocations pa
            JOIN payment_transactions pt ON pt.id = pa.payment_id
            WHERE pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.is_auto_copay = 1
          `),
        ]);
        const reader = {
          queryAll: <T,>(sql: string, params?: unknown[]) => {
            const lower = sql.toLowerCase();
            if (lower.includes('from expenses')) return expenses as unknown as T[];
            if (lower.includes('from insurance_plans')) {
              const yr = params?.[0];
              return (yr ? plans.filter((p) => p.plan_year === yr) : plans) as unknown as T[];
            }
            if (lower.includes('is_auto_copay = 1')) {
              const expId = params?.[0];
              return autos.filter((a) => a.expense_id === expId) as unknown as T[];
            }
            return [] as T[];
          },
        };
        const preview = previewIngestReconciliationV2(reader, artifact);
        if (!cancelled) setMatchPreview(preview);
      } catch {
        if (!cancelled) setMatchPreview(null);
      }
    };
    void loadPreview();
    return () => {
      cancelled = true;
    };
  }, [artifact, session]);

  const activeProvenance =
    artifact?.kind === 'eob'
      ? (artifact.claims.find((c) => !c.isSuperseded) ?? artifact.claims[0])?.provenance
      : artifact && 'provenance' in artifact
        ? artifact.provenance
        : null;

  const activeSpan = activeFieldKey && activeProvenance?.fieldSpans[activeFieldKey];
  const highlights: PreviewHighlightBox[] = activeSpan
    ? [{ page: activeSpan.page, bbox: activeSpan.bbox, label: activeFieldKey ?? undefined }]
    : [];

  async function handleSaveAndReconcile() {
    if (!artifact) return;
    setSaving(true);
    setErrMsg(null);
    try {
      const [expenses, persons, plans, autos, payments] = await Promise.all([
        session.querySql<Record<string, string | number | null>>(ACTIVE_EXPENSES_SQL),
        session.querySql<Record<string, string | number | null>>(
          `SELECT id, display_name, relationship, aliases_json FROM persons WHERE deleted_at IS NULL`,
        ),
        session.querySql<Record<string, string | number | null>>(
          `SELECT id, plan_year, carrier_name, plan_name FROM insurance_plans WHERE deleted_at IS NULL`,
        ),
        session.querySql<Record<string, string | number | null>>(`
          SELECT pa.expense_id, pt.id AS payment_id, pa.id AS allocation_id, pa.allocated_cents
          FROM payment_allocations pa
          JOIN payment_transactions pt ON pt.id = pa.payment_id
          WHERE pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.is_auto_copay = 1
        `),
        session.querySql<Record<string, string | number | null>>(`
          SELECT payment_date, payee, total_paid_cents, receipt_serial
          FROM payment_transactions WHERE deleted_at IS NULL AND total_paid_cents > 0
        `),
      ]);
      const revisions =
        artifact.kind === 'eob'
          ? await session.querySql<Record<string, string | number | null>>(`
              SELECT id, expense_id, revision_number FROM claim_revisions
              WHERE payer_rank = 'primary' AND deleted_at IS NULL
              ORDER BY revision_number DESC
            `)
          : [];

      const reader = {
        queryAll: <T,>(sql: string, params?: unknown[]) => {
          const lower = sql.toLowerCase();
          if (lower.includes('from expenses')) return expenses as unknown as T[];
          if (lower.includes('from persons')) return persons as unknown as T[];
          if (lower.includes('from insurance_plans')) {
            const yr = params?.[0];
            return (yr ? plans.filter((p) => p.plan_year === yr) : plans) as unknown as T[];
          }
          if (lower.includes('from claim_revisions')) {
            const expId = params?.[0];
            return revisions.filter((r) => r.expense_id === expId) as unknown as T[];
          }
          if (lower.includes('is_auto_copay = 1')) {
            const expId = params?.[0];
            return autos.filter((a) => a.expense_id === expId) as unknown as T[];
          }
          if (lower.includes('from payment_transactions')) return payments as unknown as T[];
          return [] as T[];
        },
      };

      const sourceBlob = await session.stageBlob(item.bytes);
      const tokenBytes = utf8ToBytes(JSON.stringify(artifact.ocrTokens));
      const ocrTokensBlob =
        artifact.ocrTokens.pages.length > 0 ? await session.stageBlob(tokenBytes) : null;

      const built = buildIngestWriteSetV2({
        db: reader,
        artifact,
        fileName: item.fileName,
        mimeType: item.mimeType,
        sourceBlob,
        ocrTokensBlob,
        linkMatches: linkMatch,
      });

      await session.commitChunked({
        commandType: built.commandType,
        writeSet: built.writeSet,
        batchId: built.importBatchId,
      });

      const upgradeTxt =
        built.summary.upgradedAutoCopayCount > 0
          ? ` · upgraded ${built.summary.upgradedAutoCopayCount} AUTO-COPAY → Grade A`
          : '';
      onSaved(
        `Saved ${item.fileName} (${built.summary.insertedExpenses} encounter(s), ${built.summary.insertedPayments} payment(s)${upgradeTxt}).`,
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const fieldHandlers = (key: string) => ({
    onMouseEnter: () => setActiveFieldKey(key),
    onMouseLeave: () => setActiveFieldKey((cur) => (cur === key ? null : cur)),
    onFocus: () => setActiveFieldKey(key),
    onBlur: () => setActiveFieldKey((cur) => (cur === key ? null : cur)),
  });

  const badgeLabel =
    artifact?.kind === 'eob'
      ? 'EOB'
      : artifact?.kind === 'payment_receipt'
        ? 'Receipt'
        : artifact?.kind === 'provider_statement'
          ? 'Statement'
          : artifact?.kind === 'premium_or_dpc'
            ? artifact.expenseKind === 'dpc_membership'
              ? 'DPC'
              : 'Premium'
            : artifact?.kind === 'plan_document'
              ? artifact.docRole.toUpperCase()
              : artifact?.kind === 'spreadsheet'
                ? artifact.mode
                : artifact?.kind === 'apple_health'
                  ? 'Apple Health'
                  : 'Queued';

  return (
    <section
      aria-label="Document Review Workbench"
      className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12"
    >
      <div className="flex flex-col gap-2 lg:col-span-5">
        <DocumentPreview
          key={item.id}
          bytes={item.bytes}
          mimeType={item.mimeType}
          fileName={item.fileName}
          className="h-[520px]"
          highlights={highlights}
        />
        {artifact ? (
          <p className="truncate hl-caption-xs" style={{ color: 'var(--on-surface-variant)' }}>
            {artifact.ocrTokens.ocrEngineVersion} · {artifact.ocrTokens.parserVersion}
            {item.pagesOcred > 0 ? ` · OCR ${item.pagesOcred}/${item.pageCount} pg` : ''}
          </p>
        ) : null}
      </div>

      <div
        className="flex flex-col justify-between gap-4 rounded-lg p-5 lg:col-span-7"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex flex-col gap-4">
          <div
            className="flex items-center justify-between gap-3 pb-3"
            style={{ borderBottom: '1px solid var(--outline)' }}
          >
            <div className="min-w-0">
              <h2 className="truncate hl-headline-md">
                {artifact ? 'Verify Extracted Record' : item.fileName}
              </h2>
              <p className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                {item.stage === 'failed'
                  ? item.error ?? 'Extraction failed'
                  : item.stage === 'scanned'
                    ? 'Pre-filled deterministically · hover a field to highlight source'
                    : item.statusDetail || 'Queued for processing'}
              </p>
            </div>
            <span
              className="shrink-0 rounded-full px-2.5 py-0.5 hl-label-sm"
              style={{
                backgroundColor: 'var(--primary-container)',
                color: 'var(--on-primary-container)',
              }}
            >
              {badgeLabel}
            </span>
          </div>

          {!artifact ? (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-lg p-8 text-center"
              style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
            >
              {item.stage === 'failed' ? (
                <>
                  <AlertTriangle size={22} style={{ color: 'var(--error)' }} />
                  <p className="text-sm">{item.error}</p>
                  <button
                    type="button"
                    onClick={onRetry}
                    className="hl-transition rounded px-4 py-2 hl-label-sm"
                    style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                  >
                    Retry scan
                  </button>
                </>
              ) : (
                <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  {item.statusDetail || 'Queued for processing inside background worker...'}
                </p>
              )}
            </div>
          ) : (
            <ImportArtifactFormFields
              artifact={artifact}
              onUpdateArtifact={onUpdateArtifact}
              fieldHandlers={fieldHandlers}
            />
          )}

          {matchPreview && matchPreview.mode !== 'new_record' ? (
            <article
              className="flex items-center justify-between gap-4 rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--surface-container-low)',
                border: '1px solid var(--outline)',
              }}
            >
              <div>
                <div className="flex items-center gap-1.5">
                  <Sparkles size={15} style={{ color: 'var(--primary)' }} aria-hidden="true" />
                  <h3 className="hl-title-md">Suggested Match</h3>
                </div>
                <p className="mt-0.5 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  {matchPreview.label}
                  {matchPreview.autoCopayPaymentIdsToUpgrade.length > 0
                    ? ` · Upgrades ${matchPreview.autoCopayPaymentIdsToUpgrade.length} AUTO-COPAY → Grade A`
                    : ''}
                </p>
                {matchPreview.overpaymentNote ? (
                  <p className="mt-1 hl-body-sm" style={{ color: 'var(--on-warning-container)' }}>
                    {matchPreview.overpaymentNote}
                  </p>
                ) : null}
              </div>
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 hl-label-sm">
                <input
                  type="checkbox"
                  checked={linkMatch}
                  onChange={(e) => setLinkMatch(e.target.checked)}
                />
                <span>Link</span>
              </label>
            </article>
          ) : null}

          {errMsg ? (
            <p
              className="rounded px-3 py-2 text-sm"
              style={{
                backgroundColor: 'var(--error-container)',
                color: 'var(--on-error-container)',
              }}
              role="alert"
            >
              {errMsg}
            </p>
          ) : null}
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-2 pt-3"
          style={{ borderTop: '1px solid var(--outline)' }}
        >
          <span className="inline-flex items-center gap-1.5 hl-body-sm" style={{ color: 'var(--success)' }}>
            {item.stage === 'scanned' ? (
              <>
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>Ready to commit</span>
              </>
            ) : null}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onSkip}
              className="hl-transition rounded px-4 py-2 hl-label-sm"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              Skip
            </button>
            <button
              type="button"
              disabled={!artifact || saving}
              onClick={() => void handleSaveAndReconcile()}
              className="hl-transition rounded px-4 py-2 hl-label-sm disabled:opacity-50"
              style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
            >
              {saving ? 'Saving...' : 'Save & Reconcile'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
