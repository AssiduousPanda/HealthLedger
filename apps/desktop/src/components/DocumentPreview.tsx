/**
 * Canvas-based DocumentPreview component styled with Stitch dark-mat framing (`EncounterDetail.html`).
 * Renders PDFs via `pdfjs-dist` `<canvas>` (never `<iframe sandbox>`) with 90-degree rotation
 * and normalized [0..1] `SourceSpan.bbox` visual provenance overlays.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, RotateCw, ZoomIn, ZoomOut } from 'lucide-react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { rotateNormalizedBbox, toArrayBuffer } from '../../../../packages/core/src/index';
import { saveBinaryFile } from '../lib/platformHost';

export interface PreviewHighlightBox {
  page: number;
  bbox: [number, number, number, number];
  label?: string;
}

export interface DocumentPreviewProps {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  className?: string;
  highlights?: ReadonlyArray<PreviewHighlightBox>;
}

export function DocumentPreview({
  bytes,
  mimeType,
  fileName,
  className = 'h-[540px]',
  highlights = [],
}: DocumentPreviewProps) {
  const safeBytes = useMemo(() => toArrayBuffer(bytes), [bytes]);
  const lower = fileName.toLowerCase();
  const isPdf = mimeType === 'application/pdf' || lower.endsWith('.pdf');
  const isImage = mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/.test(lower);
  const isText =
    mimeType.startsWith('text/') || mimeType === 'application/csv' || /\.(csv|txt|json)$/.test(lower);

  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const firstHighlightPage = highlights[0]?.page ?? null;

  useEffect(() => {
    if (!firstHighlightPage || firstHighlightPage < 1) return;
    if (pageCount > 0 && firstHighlightPage > pageCount) return;
    const id = window.setTimeout(() => setPageNumber(firstHighlightPage), 0);
    return () => window.clearTimeout(id);
  }, [firstHighlightPage, pageCount]);
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit');
  const [manualScale, setManualScale] = useState(1);
  const [renderedScale, setRenderedScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [fitSize, setFitSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isPdf) return;
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const nextWidth = Math.max(0, el.clientWidth - 32);
      const nextHeight = Math.max(0, el.clientHeight - 32);
      setFitSize((prev) =>
        Math.abs(prev.width - nextWidth) < 2 && Math.abs(prev.height - nextHeight) < 2
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isPdf]);

  const blob = useMemo(
    () => new Blob([safeBytes], { type: mimeType || 'application/octet-stream' }),
    [safeBytes, mimeType],
  );

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(blob);
    const id = window.setTimeout(() => setImageUrl(url), 0);
    return () => {
      window.clearTimeout(id);
      URL.revokeObjectURL(url);
    };
  }, [blob, isImage]);

  const decodedText = useMemo(() => {
    if (!isText) return null;
    return new TextDecoder().decode(safeBytes);
  }, [safeBytes, isText]);

  useEffect(() => {
    if (!isPdf) return;
    let cancelled = false;
    let activeRenderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    let activeLoadingTask: { destroy: () => Promise<void> } | null = null;

    async function renderPdf() {
      setRendering(true);
      setPdfError(null);
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

        const loadingTask = pdfjs.getDocument({ data: new Uint8Array(safeBytes) });
        activeLoadingTask = loadingTask;
        const doc = await loadingTask.promise;
        if (cancelled) {
          await loadingTask.destroy();
          return;
        }
        setPageCount(doc.numPages);
        const safePage = Math.max(1, Math.min(pageNumber, doc.numPages));
        if (safePage !== pageNumber) setPageNumber(safePage);

        const page = await doc.getPage(safePage);
        if (cancelled) return;
        const canvas = canvasRef.current;
        if (!canvas) return;

        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        let effectiveScale = manualScale;
        if (zoomMode === 'fit') {
          const container = containerRef.current;
          const availW = fitSize.width > 0 ? fitSize.width : Math.max(0, (container?.clientWidth ?? 0) - 32);
          const availH = fitSize.height > 0 ? fitSize.height : Math.max(0, (container?.clientHeight ?? 0) - 32);
          if (availW > 0 && availH > 0) {
            const baseViewport = page.getViewport({ scale: 1, rotation });
            const computed = Math.min(availW / baseViewport.width, availH / baseViewport.height);
            effectiveScale = Math.max(0.25, Math.min(2.5, Math.round(computed * 100) / 100));
          }
        }
        setRenderedScale(effectiveScale);
        const viewport = page.getViewport({ scale: effectiveScale, rotation });
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const renderTask = page.render({
          canvas,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        activeRenderTask = renderTask;
        await renderTask.promise;
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : 'Unable to render PDF preview.';
          if (!msg.toLowerCase().includes('cancel')) setPdfError(msg);
        }
      } finally {
        if (!cancelled) setRendering(false);
      }
    }

    void renderPdf();
    return () => {
      cancelled = true;
      try {
        activeRenderTask?.cancel();
      } catch {
        // ignore cancel errors
      }
      if (activeLoadingTask) void activeLoadingTask.destroy();
    };
  }, [safeBytes, fitSize.height, fitSize.width, isPdf, manualScale, pageNumber, rotation, zoomMode]);

  const pageHighlights = highlights.filter((h) => h.page === pageNumber);

  async function handleSave() {
    const ext = fileName.includes('.') ? fileName.split('.').pop() : undefined;
    await saveBinaryFile({
      title: 'Save decrypted document',
      defaultName: fileName || 'document.bin',
      bytes: safeBytes,
      mimeType,
      extensions: ext ? [ext] : undefined,
    });
  }

  const toolbarStyle = {
    backgroundColor: 'var(--surface-container-low)',
    borderBottom: '1px solid var(--outline)',
    color: 'var(--on-surface-variant)',
  };

  if (isPdf) {
    return (
      <div
        className={`flex flex-col overflow-hidden rounded-lg ${className}`}
        style={{ backgroundColor: 'var(--mat-dark)', border: '1px solid var(--outline)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm" style={toolbarStyle}>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pageNumber <= 1 || rendering}
              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
              aria-label="Previous page"
              className="hl-transition rounded p-1 disabled:opacity-40"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <ChevronLeft size={14} />
            </button>
            <span className="min-w-[92px] text-center tabular-nums hl-label-sm">
              {pageCount > 0 ? `Page ${pageNumber} of ${pageCount}` : 'Loading PDF...'}
            </span>
            <button
              type="button"
              disabled={pageCount === 0 || pageNumber >= pageCount || rendering}
              onClick={() => setPageNumber((p) => Math.min(pageCount, p + 1))}
              aria-label="Next page"
              className="hl-transition rounded p-1 disabled:opacity-40"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <ChevronRight size={14} />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={renderedScale <= 0.3}
              onClick={() => {
                setZoomMode('manual');
                setManualScale(Math.max(0.3, Math.round((renderedScale - 0.2) * 100) / 100));
              }}
              aria-label="Zoom out"
              className="hl-transition rounded p-1 disabled:opacity-40"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <ZoomOut size={14} />
            </button>
            <button
              type="button"
              onClick={() => setZoomMode('fit')}
              className="hl-transition min-w-[58px] rounded px-1.5 py-0.5 text-center tabular-nums hl-label-sm"
              style={{ color: 'var(--on-surface)' }}
            >
              {zoomMode === 'fit' ? `Fit ${Math.round(renderedScale * 100)}%` : `${Math.round(renderedScale * 100)}%`}
            </button>
            <button
              type="button"
              disabled={renderedScale >= 2.5}
              onClick={() => {
                setZoomMode('manual');
                setManualScale(Math.min(2.5, Math.round((renderedScale + 0.2) * 100) / 100));
              }}
              aria-label="Zoom in"
              className="hl-transition rounded p-1 disabled:opacity-40"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              aria-label="Rotate page 90 degrees"
              title="Rotate page"
              className="hl-transition rounded p-1"
              style={{
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--outline)',
                color: 'var(--on-surface)',
              }}
            >
              <RotateCw size={14} />
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              className="hl-transition ml-0.5 inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium hl-label-sm"
              style={{
                border: '1px solid var(--outline)',
                backgroundColor: 'var(--surface)',
                color: 'var(--on-surface)',
              }}
            >
              <Download size={13} />
              Save
            </button>
          </div>
        </div>
        <div
          ref={containerRef}
          className="flex-1 overflow-auto p-4"
          style={{ backgroundColor: 'var(--mat-dark)' }}
        >
          {pdfError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
              <p style={{ color: '#fecaca' }}>Could not render PDF preview: {pdfError}</p>
              <button
                type="button"
                onClick={() => void handleSave()}
                className="hl-transition rounded-md px-3 py-1.5 font-medium"
                style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
              >
                Save PDF instead
              </button>
            </div>
          ) : (
            <div className="flex min-h-full items-start justify-center">
              <div className="relative inline-block">
                <canvas
                  ref={canvasRef}
                  className="block rounded bg-white"
                  style={{ border: '1px solid var(--outline)' }}
                />
                {pageHighlights.map((hl, idx) => {
                  const [x0, y0, x1, y1] = rotateNormalizedBbox(hl.bbox, rotation);
                  return (
                    <div
                      key={`${idx}-${x0}-${y0}`}
                      title={hl.label}
                      className="pointer-events-none absolute rounded-sm"
                      style={{
                        left: `${x0 * 100}%`,
                        top: `${y0 * 100}%`,
                        width: `${Math.max(0.01, x1 - x0) * 100}%`,
                        height: `${Math.max(0.01, y1 - y0) * 100}%`,
                        backgroundColor: 'rgba(251, 191, 36, 0.25)',
                        border: '2px solid rgba(180, 83, 9, 0.85)',
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (isImage && imageUrl) {
    return (
      <div
        className={`flex flex-col overflow-hidden rounded-lg ${className}`}
        style={{ backgroundColor: 'var(--mat-dark)', border: '1px solid var(--outline)' }}
      >
        <div className="flex items-center justify-between px-3 py-2 text-sm" style={toolbarStyle}>
          <span className="truncate font-medium" style={{ color: 'var(--on-surface)' }}>
            {fileName}
          </span>
          <button
            type="button"
            onClick={() => void handleSave()}
            className="hl-transition inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium hl-label-sm"
            style={{
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--outline)',
              color: 'var(--on-surface)',
            }}
          >
            <Download size={13} />
            Save
          </button>
        </div>
        <div
          className="flex flex-1 items-center justify-center overflow-auto p-4"
          style={{ backgroundColor: 'var(--mat-dark)' }}
        >
          <div className="relative inline-block max-h-full max-w-full">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imageUrl} alt={fileName} className="block max-h-full max-w-full rounded bg-white object-contain" />
            {highlights
              .filter((h) => h.page === 1)
              .map((hl, idx) => {
                const [x0, y0, x1, y1] = hl.bbox;
                return (
                  <div
                    key={`${idx}-${x0}-${y0}`}
                    title={hl.label}
                    className="pointer-events-none absolute rounded-sm"
                    style={{
                      left: `${x0 * 100}%`,
                      top: `${y0 * 100}%`,
                      width: `${Math.max(0.01, x1 - x0) * 100}%`,
                      height: `${Math.max(0.01, y1 - y0) * 100}%`,
                      backgroundColor: 'rgba(251, 191, 36, 0.25)',
                      border: '2px solid rgba(180, 83, 9, 0.85)',
                    }}
                  />
                );
              })}
          </div>
        </div>
      </div>
    );
  }

  if (decodedText !== null) {
    return (
      <div
        className={`flex flex-col overflow-hidden rounded-lg ${className}`}
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex items-center justify-between px-3 py-2 text-sm" style={toolbarStyle}>
          <span className="truncate font-medium" style={{ color: 'var(--on-surface)' }}>
            {fileName}
          </span>
          <button
            type="button"
            onClick={() => void handleSave()}
            className="hl-transition inline-flex items-center gap-1 rounded px-2.5 py-1 font-medium hl-label-sm"
            style={{ border: '1px solid var(--outline)', color: 'var(--on-surface)' }}
          >
            <Download size={13} />
            Save
          </button>
        </div>
        <pre className="flex-1 overflow-auto whitespace-pre-wrap p-4 text-sm">{decodedText}</pre>
      </div>
    );
  }

  return (
    <div
      className={`flex flex-col items-center justify-center gap-3 rounded-lg p-6 text-center ${className}`}
      style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
    >
      <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
        Inline preview is unavailable for this file type ({mimeType || 'binary'}).
      </p>
      <button
        type="button"
        onClick={() => void handleSave()}
        className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium"
        style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
      >
        <Download size={14} />
        Save decrypted file
      </button>
    </div>
  );
}
