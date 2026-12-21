'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut } from 'lucide-react';
import { triggerBlobDownload } from '@/lib/format';

export interface DocumentPreviewProps {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  fileName: string;
  className?: string;
}

export function DocumentPreview({
  bytes,
  mimeType,
  fileName,
  className = 'h-96',
}: DocumentPreviewProps) {
  const lower = fileName.toLowerCase();
  const isPdf = mimeType === 'application/pdf' || lower.endsWith('.pdf');
  const isImage = mimeType.startsWith('image/');
  const isText = mimeType.startsWith('text/') || mimeType === 'application/csv';

  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit');
  const [manualScale, setManualScale] = useState(1);
  const [renderedScale, setRenderedScale] = useState(1);
  const [fitSize, setFitSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);

  // Track container size for auto-fit PDF scaling
  useEffect(() => {
    if (!isPdf) return;
    const el = viewportContainerRef.current;
    if (!el) return;

    const updateSize = () => {
      const nextWidth = Math.max(0, el.clientWidth - 24);
      const nextHeight = Math.max(0, el.clientHeight - 24);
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

  // Reset page and zoom mode when file switches
  useEffect(() => {
    const id = setTimeout(() => {
      setPageNumber(1);
      setPageCount(0);
      setZoomMode('fit');
      setPdfError(null);
    }, 0);
    return () => clearTimeout(id);
  }, [bytes, fileName]);

  const blob = useMemo(
    () => new Blob([bytes], { type: mimeType || 'application/octet-stream' }),
    [bytes, mimeType],
  );

  // Object URL for image rendering
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isImage) {
      const id = setTimeout(() => setImageUrl(null), 0);
      return () => clearTimeout(id);
    }
    const url = URL.createObjectURL(blob);
    const id = setTimeout(() => setImageUrl(url), 0);
    return () => {
      clearTimeout(id);
      URL.revokeObjectURL(url);
    };
  }, [blob, isImage]);

  const decodedText = useMemo(() => {
    if (!isText) return null;
    return new TextDecoder().decode(bytes);
  }, [bytes, isText]);

  // Render PDF page onto HTMLCanvasElement via pdfjs-dist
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
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

        const loadingTask = pdfjs.getDocument({
          data: new Uint8Array(bytes),
        });
        activeLoadingTask = loadingTask;
        const doc = await loadingTask.promise;

        if (cancelled) {
          await loadingTask.destroy();
          return;
        }

        setPageCount(doc.numPages);
        const safePage = Math.max(1, Math.min(pageNumber, doc.numPages));
        if (safePage !== pageNumber) {
          setPageNumber(safePage);
        }

        const page = await doc.getPage(safePage);
        if (cancelled) return;

        const canvas = canvasRef.current;
        if (!canvas) return;

        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        let effectiveScale = manualScale;
        if (zoomMode === 'fit') {
          const container = viewportContainerRef.current;
          const availW = fitSize.width > 0 ? fitSize.width : Math.max(0, (container?.clientWidth ?? 0) - 24);
          const availH = fitSize.height > 0 ? fitSize.height : Math.max(0, (container?.clientHeight ?? 0) - 24);
          if (availW > 0 && availH > 0) {
            const baseViewport = page.getViewport({ scale: 1 });
            const computed = Math.min(availW / baseViewport.width, availH / baseViewport.height);
            effectiveScale = Math.max(0.25, Math.min(2.5, Math.round(computed * 100) / 100));
          }
        }
        setRenderedScale(effectiveScale);
        const viewport = page.getViewport({ scale: effectiveScale });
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
          if (!msg.toLowerCase().includes('cancel')) {
            setPdfError(msg);
          }
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    }

    void renderPdf();

    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {
          // ignore
        }
      }
      if (activeLoadingTask) {
        void activeLoadingTask.destroy();
      }
    };
  }, [bytes, fitSize.height, fitSize.width, isPdf, manualScale, pageNumber, zoomMode]);

  function handleDownload() {
    triggerBlobDownload(blob, fileName || 'document.bin');
  }

  if (isPdf) {
    return (
      <div className={`flex flex-col overflow-hidden bg-[#EEF1F4] ${className}`}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E6EC] bg-white px-3 py-1.5 text-xs text-[#475569]">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pageNumber <= 1 || rendering}
              onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
              aria-label="Previous page"
              className="rounded border border-[#E2E6EC] p-1 hover:bg-[#EEF1F4] disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="min-w-[85px] text-center tabular-nums">
              {pageCount > 0 ? `Page ${pageNumber} of ${pageCount}` : 'Loading PDF...'}
            </span>
            <button
              type="button"
              disabled={pageCount === 0 || pageNumber >= pageCount || rendering}
              onClick={() => setPageNumber((p) => Math.min(pageCount, p + 1))}
              aria-label="Next page"
              className="rounded border border-[#E2E6EC] p-1 hover:bg-[#EEF1F4] disabled:opacity-40"
            >
              <ChevronRight className="h-3.5 w-3.5" />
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
              className="rounded border border-[#E2E6EC] p-1 hover:bg-[#EEF1F4] disabled:opacity-40"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomMode('fit')}
              title="Reset to fit page"
              className="min-w-[48px] rounded px-1 py-0.5 text-center tabular-nums hover:bg-[#EEF1F4]"
            >
              {zoomMode === 'fit'
                ? `Fit (${Math.round(renderedScale * 100)}%)`
                : `${Math.round(renderedScale * 100)}%`}
            </button>
            <button
              type="button"
              disabled={renderedScale >= 2.5}
              onClick={() => {
                setZoomMode('manual');
                setManualScale(Math.min(2.5, Math.round((renderedScale + 0.2) * 100) / 100));
              }}
              aria-label="Zoom in"
              className="rounded border border-[#E2E6EC] p-1 hover:bg-[#EEF1F4] disabled:opacity-40"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="ml-1 inline-flex items-center gap-1 rounded border border-[#E2E6EC] px-2 py-1 font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
            >
              <Download className="h-3.5 w-3.5" />
              Download
            </button>
          </div>
        </div>

        <div ref={viewportContainerRef} className="flex-1 overflow-auto p-3">
          {pdfError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-[#B91C1C]">
              <p>Could not render PDF preview: {pdfError}</p>
              <button
                type="button"
                onClick={handleDownload}
                className="rounded-lg bg-[#0F5132] px-3 py-1.5 text-white hover:bg-[#0B3D26]"
              >
                Download PDF instead
              </button>
            </div>
          ) : (
            <div className="flex min-h-full items-start justify-center">
              <canvas
                ref={canvasRef}
                className="rounded border border-[#E2E6EC] bg-white shadow-sm"
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (isImage && imageUrl) {
    return (
      <div className={`flex flex-col overflow-hidden bg-[#EEF1F4] ${className}`}>
        <div className="flex items-center justify-end border-b border-[#E2E6EC] bg-white px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] px-2 py-1 font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
          >
            <Download className="h-3.5 w-3.5" />
            Download
          </button>
        </div>
        <div className="flex flex-1 items-center justify-center overflow-auto p-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imageUrl}
            alt={fileName}
            className="max-h-full max-w-full rounded object-contain shadow-sm"
          />
        </div>
      </div>
    );
  }

  if (decodedText !== null) {
    return (
      <div className={`flex flex-col overflow-hidden bg-white ${className}`}>
        <div className="flex items-center justify-end border-b border-[#E2E6EC] px-3 py-1.5 text-xs">
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] px-2 py-1 font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
          >
            <Download className="h-3.5 w-3.5" />
            Download
          </button>
        </div>
        <pre className="flex-1 overflow-auto whitespace-pre-wrap p-4 font-mono text-xs text-[#0F172A]">
          {decodedText}
        </pre>
      </div>
    );
  }

  return (
    <div className={`flex flex-col items-center justify-center gap-3 bg-[#EEF1F4] p-6 text-center ${className}`}>
      <p className="text-xs text-[#475569]">
        Inline preview is unavailable for this file type ({mimeType || 'binary'}).
      </p>
      <button
        type="button"
        onClick={handleDownload}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26]"
      >
        <Download className="h-3.5 w-3.5" />
        Download decrypted file
      </button>
    </div>
  );
}
