/**
 * Modular action queue & tail-log undo / batch-revert section for Dashboard (`M3b`).
 */

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import type { TailCommandSummary } from '../../../../../packages/core/src/index';
import type { VaultDocumentPreviewTarget } from '../../components/VaultDocumentModal';
import { centsToDollarsInput, formatCents, parseDollarsToCentsInput } from '../../lib/money';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

export interface UnconfirmedProofRow {
  document_id: string;
  blob_id: string;
  mime_type: string;
  standardized_filename: string;
  target_type: string;
  target_id: string;
  suggested_cents: number;
  label: string;
  [key: string]: string | number | null;
}

interface AttentionQueuesSectionProps {
  proofs: UnconfirmedProofRow[];
  onPreviewDoc: (target: VaultDocumentPreviewTarget) => void;
  onFeedback: (msg: { kind: 'ok' | 'err'; text: string }) => void;
}

export function AttentionQueuesSection({
  proofs,
  onPreviewDoc,
  onFeedback,
}: AttentionQueuesSectionProps) {
  const session = useVaultSession();
  const [proofInputs, setProofInputs] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showAuditTools, setShowAuditTools] = useState(false);
  const [tailCommands, setTailCommands] = useState<TailCommandSummary[]>([]);

  const batchesQuery = useVaultQuery<{
    id: string;
    source_type: string;
    description: string;
    item_count: number;
    created_at: string;
    reverted_at: string | null;
  }>(`
    SELECT id, source_type, description, item_count, created_at, reverted_at
    FROM import_batches
    ORDER BY created_at DESC
    LIMIT 10
  `);

  useEffect(() => {
    if (!showAuditTools) return;
    let cancelled = false;
    session
      .listTailCommands(12)
      .then((list) => {
        if (!cancelled) setTailCommands(list);
      })
      .catch(() => {
        if (!cancelled) setTailCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [showAuditTools, session, session.revisionToken]);

  async function handleConfirmProofAmount(row: UnconfirmedProofRow) {
    const raw = proofInputs[row.document_id] ?? centsToDollarsInput(Number(row.suggested_cents));
    const cents = parseDollarsToCentsInput(raw, { allowZero: false });
    if (cents === null || cents <= 0) {
      onFeedback({ kind: 'err', text: 'Enter a valid positive dollar amount to confirm proof.' });
      return;
    }
    setBusyKey(row.document_id);
    try {
      await session.commit(
        'ConfirmDocumentAmount',
        [
          {
            op: 'update',
            table: 'documents',
            pk: { id: row.document_id },
            after: { documented_amount_cents: cents },
          },
        ],
        { documentId: row.document_id, documentedAmountCents: cents },
      );
      onFeedback({
        kind: 'ok',
        text: `Confirmed ${formatCents(cents)} on ${row.standardized_filename}. Evidence grade recalculated.`,
      });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleUndoCommand(commandId: string) {
    setBusyKey(`undo_${commandId}`);
    try {
      const nextSeq = await session.undo(commandId);
      onFeedback({ kind: 'ok', text: `Command undone cleanly (new seq ${nextSeq}).` });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRevertBatch(batchId: string) {
    setBusyKey(`batch_${batchId}`);
    try {
      const res = await session.revertImportBatch(batchId);
      onFeedback({
        kind: 'ok',
        text: `Reverted import batch across ${res.partCount} command part(s).`,
      });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="space-y-4">
      {proofs.length > 0 ? (
        <section
          className="overflow-hidden rounded-lg"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
            style={{
              backgroundColor: 'var(--surface-container-low)',
              borderBottom: '1px solid var(--outline)',
            }}
          >
            <h2 className="text-sm font-semibold">
              Confirm payment proof amounts (upgrade Needs Proof to Audit-Ready)
            </h2>
            <span className="tabular-nums hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {proofs.length} awaiting confirmation
            </span>
          </div>
          <div className="divide-y" style={{ borderColor: 'var(--outline)' }}>
            {proofs.map((row) => {
              const val = proofInputs[row.document_id] ?? centsToDollarsInput(Number(row.suggested_cents));
              return (
                <div
                  key={row.document_id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{String(row.label)}</div>
                    <div className="truncate hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                      {String(row.standardized_filename)}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onPreviewDoc({
                          blobId: String(row.blob_id),
                          fileName: String(row.standardized_filename),
                          mimeType: String(row.mime_type),
                        })
                      }
                      className="hl-transition rounded px-2.5 py-1.5 hl-label-sm"
                      style={{
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--outline)',
                        color: 'var(--on-surface)',
                      }}
                    >
                      Preview
                    </button>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={`Confirmed amount for ${row.standardized_filename}`}
                      value={val}
                      onChange={(e) =>
                        setProofInputs((prev) => ({ ...prev, [row.document_id]: e.target.value }))
                      }
                      className="w-28 px-2.5 py-1.5 text-right tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={busyKey === row.document_id}
                      onClick={() => void handleConfirmProofAmount(row)}
                      className="hl-transition rounded px-3 py-1.5 hl-label-sm disabled:opacity-50"
                      style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                    >
                      Confirm
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      <section
        className="overflow-hidden rounded-lg"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <button
          type="button"
          onClick={() => setShowAuditTools((prev) => !prev)}
          className="hl-transition flex w-full items-center justify-between px-4 py-3 text-left text-sm"
          style={{ backgroundColor: 'var(--surface-container-low)' }}
        >
          <span className="flex items-center gap-2 font-medium">
            {showAuditTools ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            Recent commands and import batch history (Undo / Revert)
          </span>
          <span className="tabular-nums hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
            {batchesQuery.rows.length} batches
          </span>
        </button>

        {showAuditTools ? (
          <div
            className="grid grid-cols-1 divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0"
            style={{ borderTop: '1px solid var(--outline)', borderColor: 'var(--outline)' }}
          >
            <div>
              <div
                className="px-4 py-2 uppercase hl-caption-xs"
                style={{
                  color: 'var(--on-surface-variant)',
                  borderBottom: '1px solid var(--outline)',
                }}
              >
                Tail commands (undo log)
              </div>
              {tailCommands.length === 0 ? (
                <div className="px-4 py-5 hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  No uncheckpointed tail commands since the latest checkpoint.
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: 'var(--outline)' }}>
                  {tailCommands.map((cmd) => (
                    <div
                      key={cmd.commandId}
                      className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium">
                          Seq {cmd.seq}: {cmd.commandType}
                        </div>
                        <div
                          className="truncate tabular-nums hl-body-sm"
                          style={{ color: 'var(--on-surface-variant)' }}
                        >
                          {cmd.createdAt.slice(0, 19).replace('T', ' ')}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={
                          busyKey === `undo_${cmd.commandId}` || cmd.commandType === 'UndoCommand'
                        }
                        onClick={() => void handleUndoCommand(cmd.commandId)}
                        className="hl-transition inline-flex items-center gap-1 rounded px-2.5 py-1 hl-label-sm disabled:opacity-40"
                        style={{ border: '1px solid var(--outline)', color: 'var(--on-surface)' }}
                      >
                        <RotateCcw size={13} />
                        Undo
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div
                className="px-4 py-2 uppercase hl-caption-xs"
                style={{
                  color: 'var(--on-surface-variant)',
                  borderBottom: '1px solid var(--outline)',
                }}
              >
                Import batches
              </div>
              {batchesQuery.rows.length === 0 ? (
                <div className="px-4 py-5 hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  No import batches recorded yet.
                </div>
              ) : (
                <div className="divide-y" style={{ borderColor: 'var(--outline)' }}>
                  {batchesQuery.rows.map((batch) => (
                    <div
                      key={batch.id}
                      className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium">{batch.description}</div>
                        <div
                          className="tabular-nums hl-body-sm"
                          style={{ color: 'var(--on-surface-variant)' }}
                        >
                          {batch.source_type}, {batch.item_count} item(s)
                          {batch.reverted_at ? ' (reverted)' : ''}
                        </div>
                      </div>
                      {batch.reverted_at ? (
                        <span className="hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
                          Reverted
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={busyKey === `batch_${batch.id}`}
                          onClick={() => void handleRevertBatch(batch.id)}
                          className="hl-transition rounded px-2.5 py-1 hl-label-sm disabled:opacity-50"
                          style={{ border: '1px solid var(--outline)', color: 'var(--error)' }}
                        >
                          Revert batch
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
