import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RotateCw, X } from 'lucide-react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { toArrayBuffer } from '../../../../packages/core/src/index';

interface PwaDocumentModalProps {
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  onClose: () => void;
}

export function PwaDocumentModal({ fileName, mimeType, bytes, onClose }: PwaDocumentModalProps) {
  const safeBytes = useMemo(() => toArrayBuffer(bytes), [bytes]);
  const isPdf = mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
  const isImage = mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(fileName);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [rotation, setRotation] = useState(0);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(new Blob([safeBytes], { type: mimeType }));
    const id = window.setTimeout(() => setImgUrl(url), 0);
    return () => {
      window.clearTimeout(id);
      URL.revokeObjectURL(url);
    };
  }, [isImage, safeBytes, mimeType]);

  useEffect(() => {
    if (!isPdf) return;
    let cancelled = false;
    const render = async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const doc = await pdfjs.getDocument({ data: safeBytes.slice() }).promise;
        if (cancelled) return;
        setPageCount(doc.numPages);
        const safePage = Math.min(Math.max(1, pageNumber), doc.numPages);
        const page = await doc.getPage(safePage);
        if (cancelled || !canvasRef.current) return;
        const base = page.getViewport({ scale: 1, rotation });
        const targetWidth = Math.max(280, Math.min(window.innerWidth - 32, 720));
        const viewport = page.getViewport({ scale: targetWidth / base.width, rotation });
        const canvas = canvasRef.current;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        await page.render({ canvas, viewport }).promise;
        setPdfError(null);
      } catch (err) {
        if (!cancelled) setPdfError(err instanceof Error ? err.message : String(err));
      }
    };
    void render();
    return () => {
      cancelled = true;
    };
  }, [isPdf, safeBytes, pageNumber, rotation]);

  return (
    <div
      className="pwa-safe-top pwa-safe-bottom fixed inset-0 z-50 flex flex-col"
      style={{ backgroundColor: '#0f172a', color: '#f8fafc' }}
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-700 px-4 py-3">
        <span className="truncate text-sm font-medium">{fileName}</span>
        <div className="flex items-center gap-2">
          {isPdf ? (
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              aria-label="Rotate page"
              className="rounded-lg bg-slate-800 p-2"
            >
              <RotateCw size={16} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close document"
            className="rounded-lg bg-slate-800 p-2"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="flex flex-1 items-center justify-center overflow-auto p-4">
        {isPdf ? (
          pdfError ? (
            <p className="text-sm text-red-300">{pdfError}</p>
          ) : (
            <canvas ref={canvasRef} className="max-w-full rounded bg-white shadow-lg" />
          )
        ) : isImage && imgUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- standalone Vite PWA blob URL preview
          <img src={imgUrl} alt={fileName} className="max-h-full max-w-full rounded object-contain" />
        ) : (
          <p className="text-sm text-slate-300">Preview unavailable for {mimeType}.</p>
        )}
      </div>

      {isPdf && pageCount > 1 ? (
        <div className="flex items-center justify-center gap-4 border-t border-slate-700 py-3 text-sm tabular-nums">
          <button
            type="button"
            disabled={pageNumber <= 1}
            onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
            className="rounded-lg bg-slate-800 px-3 py-1.5 disabled:opacity-40"
          >
            <ChevronLeft size={16} />
          </button>
          <span>
            Page {pageNumber} of {pageCount}
          </span>
          <button
            type="button"
            disabled={pageNumber >= pageCount}
            onClick={() => setPageNumber((p) => Math.min(pageCount, p + 1))}
            className="rounded-lg bg-slate-800 px-3 py-1.5 disabled:opacity-40"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
