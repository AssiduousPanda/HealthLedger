/**
 * Stitch `Import Queue` screen (`screens/import-queue/ImportQueue.html`, `M4`).
 * Features a compact dashed dropzone strip, collapsible vertical Scan Queue rail with
 * live worker status pills ("Queued for processing"), and the 12-col Review Workbench.
 */

import { type DragEvent, useState } from 'react';
import {
  CloudUpload,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import { toArrayBuffer } from '../../../../../packages/core/src/index';
import { pickImportFiles } from '../../lib/platformHost';
import { type IngestQueueItem, useIngestQueue } from '../../worker/ingestClient';
import { ImportReviewWorkbench } from './ImportReviewWorkbench';

function stagePill(item: IngestQueueItem): { label: string; bg: string; color: string } {
  if (item.saved) {
    return {
      label: 'Saved',
      bg: 'var(--success-container)',
      color: 'var(--on-success-container)',
    };
  }
  switch (item.stage) {
    case 'scanned':
      return {
        label: 'Scanned',
        bg: 'var(--success-container)',
        color: 'var(--on-success-container)',
      };
    case 'extracting_pdf':
    case 'ocr_running':
      return {
        label: 'OCR running',
        bg: 'var(--warning-container)',
        color: 'var(--on-warning-container)',
      };
    case 'scanning_ai':
      return {
        label: 'Scanning AI',
        bg: 'var(--primary-container)',
        color: 'var(--on-primary-container)',
      };
    case 'failed':
      return {
        label: 'Failed',
        bg: 'var(--error-container)',
        color: 'var(--on-error-container)',
      };
    default:
      return {
        label: 'Queued',
        bg: 'var(--surface-container)',
        color: 'var(--on-surface-variant)',
      };
  }
}

export function ImportQueuePanel() {
  const queue = useIngestQueue();
  const [railOpen, setRailOpen] = useState(true);
  const [dragActive, setDragActive] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const visibleItems = queue.items;
  const activeItem =
    visibleItems.find((i) => i.id === queue.activeItemId) ??
    visibleItems.find((i) => !i.saved) ??
    visibleItems[0] ??
    null;
  const activeIdx = activeItem ? visibleItems.findIndex((i) => i.id === activeItem.id) : -1;
  const pendingCount = visibleItems.filter((i) => !i.saved && (i.stage === 'queued' || i.stage === 'failed')).length;
  const savedCount = visibleItems.filter((i) => i.saved).length;

  async function handleAddFiles() {
    setBanner(null);
    const picked = await pickImportFiles('Add medical bills, EOBs, receipts, CSV/XLSX, or SBC PDFs');
    if (picked.length > 0) {
      queue.enqueueFiles(picked, true);
    }
  }

  async function handleDrop(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    setDragActive(false);
    setBanner(null);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;
    const loaded: Array<{ name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }> = [];
    for (const f of files) {
      loaded.push({
        name: f.name,
        mimeType: f.type || 'application/octet-stream',
        bytes: toArrayBuffer(new Uint8Array(await f.arrayBuffer())),
      });
    }
    queue.enqueueFiles(loaded, true);
  }

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4">
      <section
        aria-label="Upload Files"
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => void handleDrop(e)}
        className="flex flex-wrap items-center justify-between gap-4 rounded-lg px-4 py-3"
        style={{
          backgroundColor: dragActive ? 'var(--primary-container)' : 'var(--surface)',
          border: `1px dashed ${dragActive ? 'var(--primary)' : 'var(--outline-strong)'}`,
        }}
      >
        <div className="flex items-center gap-3">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded"
            style={{ backgroundColor: 'var(--primary-container)', color: 'var(--primary)' }}
          >
            <CloudUpload size={20} aria-hidden="true" />
          </div>
          <div>
            <p className="hl-title-md">Drop medical bills, EOBs, receipts, CSV/XLSX, or SBC PDFs</p>
            <p className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Files are parsed off the UI thread and encrypted locally before storage. Auto-detection sorts claims from plan documents.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pendingCount > 0 ? (
            <button
              type="button"
              disabled={queue.scanning}
              onClick={() => queue.scanAllPending()}
              className="hl-transition inline-flex items-center gap-1.5 rounded px-3 py-2 hl-label-sm disabled:opacity-50"
              style={{
                backgroundColor: 'var(--surface-container-low)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <Play size={14} />
              Scan Queue ({pendingCount})
            </button>
          ) : null}
          {savedCount > 0 ? (
            <button
              type="button"
              onClick={() => queue.clearSaved()}
              className="hl-transition inline-flex items-center gap-1.5 rounded px-3 py-2 hl-label-sm"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface-variant)',
              }}
            >
              Clear Saved ({savedCount})
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleAddFiles()}
            className="hl-transition inline-flex items-center gap-1.5 rounded px-4 py-2 hl-label-sm"
            style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
          >
            <Plus size={15} />
            Add Files
          </button>
        </div>
      </section>

      {banner ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: 'var(--success-container)',
            color: 'var(--on-success-container)',
          }}
        >
          {banner}
        </div>
      ) : null}

      {visibleItems.length === 0 ? (
        <section
          className="flex flex-col items-center justify-center gap-3 rounded-lg p-12 text-center"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <CloudUpload size={28} style={{ color: 'var(--on-surface-variant)' }} />
          <h2 className="hl-headline-md">Import Queue is empty</h2>
          <p className="max-w-md hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
            Add one or more bills, EOBs, payment receipts, plan SBC PDFs, Save-It spreadsheets, or Apple Health exports. Documents are queued for processing locally in a background worker.
          </p>
        </section>
      ) : (
        <div className="flex flex-col items-start gap-4 lg:flex-row">
          {railOpen ? (
            <aside
              aria-label="Scan Queue"
              className="flex w-full shrink-0 flex-col overflow-hidden rounded-lg lg:w-60"
              style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
            >
              <div
                className="flex items-center justify-between gap-2 px-3 py-2.5"
                style={{
                  backgroundColor: 'var(--surface-container-low)',
                  borderBottom: '1px solid var(--outline)',
                }}
              >
                <div className="flex items-center gap-1.5">
                  <span className="uppercase hl-label-sm">Scan Queue</span>
                  <span
                    className="inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 tabular-nums hl-label-sm"
                    style={{ backgroundColor: 'var(--surface-container)' }}
                  >
                    {visibleItems.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setRailOpen(false)}
                  aria-label="Collapse scan queue"
                  title="Collapse queue to maximize scan"
                  className="rounded p-1"
                  style={{ color: 'var(--on-surface-variant)' }}
                >
                  <PanelLeftClose size={15} />
                </button>
              </div>
              <div>
                {visibleItems.map((it, idx) => {
                  const selected = activeItem?.id === it.id;
                  const pill = stagePill(it);
                  return (
                    <div
                      key={it.id}
                      style={{
                        borderTop: idx > 0 ? '1px solid var(--outline)' : undefined,
                        backgroundColor: selected ? 'var(--primary-container)' : 'var(--surface)',
                        color: selected ? 'var(--on-primary-container)' : 'var(--on-surface)',
                      }}
                      className="flex flex-col gap-1.5 p-3"
                    >
                      <button
                        type="button"
                        onClick={() => queue.setActiveItemId(it.id)}
                        className="flex w-full flex-col gap-1 text-left"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="uppercase tabular-nums hl-caption-xs">
                            {idx + 1} · {it.saved ? 'Done' : it.stage === 'scanned' ? 'Ready' : 'Waiting'}
                          </span>
                          <span
                            className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 hl-label-sm"
                            style={{ backgroundColor: pill.bg, color: pill.color }}
                          >
                            {pill.label}
                          </span>
                        </div>
                        <p className="truncate hl-label-sm font-semibold">{it.fileName}</p>
                        <p
                          className="truncate hl-caption-xs"
                          style={{ opacity: selected ? 0.9 : 0.75 }}
                        >
                          {it.statusDetail || 'Queued for processing'}
                        </p>
                      </button>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => queue.removeItem(it.id)}
                          aria-label={`Remove ${it.fileName}`}
                          className="rounded p-0.5 opacity-70 hover:opacity-100"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>
          ) : null}

          <div className="flex w-full min-w-0 flex-1 flex-col gap-3">
            {!railOpen ? (
              <div
                className="flex items-center justify-between gap-3 rounded-lg px-4 py-2"
                style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
              >
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setRailOpen(true)}
                    className="hl-transition inline-flex items-center gap-1.5 rounded px-2.5 py-1 hl-label-sm"
                    style={{
                      backgroundColor: 'var(--surface-container-low)',
                      border: '1px solid var(--outline)',
                    }}
                  >
                    <PanelLeftOpen size={14} />
                    Show Queue ({visibleItems.length})
                  </button>
                  <span className="truncate tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                    {activeIdx + 1} of {visibleItems.length} · {activeItem?.fileName ?? ''}
                  </span>
                </div>
                <span className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  {Math.max(0, visibleItems.length - 1)} more in queue
                </span>
              </div>
            ) : null}

            {activeItem ? (
              <ImportReviewWorkbench
                key={activeItem.id}
                item={activeItem}
                onUpdateArtifact={(next) => queue.updateItemArtifact(activeItem.id, next)}
                onSaved={(msg) => {
                  setBanner(msg);
                  queue.markItemSaved(activeItem.id);
                }}
                onSkip={() => {
                  const next = visibleItems.find((i) => !i.saved && i.id !== activeItem.id);
                  if (next) queue.setActiveItemId(next.id);
                }}
                onRetry={() => queue.retryItem(activeItem.id)}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
