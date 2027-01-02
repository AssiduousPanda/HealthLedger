import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useVaultSession } from '../worker/vaultClient';
import { DocumentPreview, type PreviewHighlightBox } from './DocumentPreview';

export interface VaultDocumentPreviewTarget {
  blobId: string;
  fileName: string;
  mimeType: string;
  highlights?: ReadonlyArray<PreviewHighlightBox>;
}

interface VaultDocumentModalProps {
  target: VaultDocumentPreviewTarget | null;
  onClose: () => void;
}

export function VaultDocumentModal({ target, onClose }: VaultDocumentModalProps) {
  const session = useVaultSession();
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedBlobId, setLoadedBlobId] = useState<string | null>(null);

  const activeBlobId = target?.blobId ?? null;

  useEffect(() => {
    if (!activeBlobId) return;
    let cancelled = false;
    session
      .readBlob(activeBlobId)
      .then((data) => {
        if (cancelled) return;
        setBytes(data);
        setError(null);
        setLoadedBlobId(activeBlobId);
      })
      .catch((err) => {
        if (cancelled) return;
        setBytes(null);
        setError(err instanceof Error ? err.message : String(err));
        setLoadedBlobId(activeBlobId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBlobId, session]);

  if (!target) return null;
  const loading = loadedBlobId !== target.blobId;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(15, 23, 42, 0.52)' }}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${target.fileName}`}
    >
      <div
        className="flex max-h-[90dvh] w-full max-w-4xl flex-col overflow-hidden rounded-xl"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <div
          className="flex items-center justify-between gap-4 px-5 py-3"
          style={{ borderBottom: '1px solid var(--border-hairline)' }}
        >
          <h2 className="truncate text-base font-semibold">{target.fileName}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close document preview"
            className="hl-transition rounded-md p-1.5"
            style={{ color: 'var(--text-muted)' }}
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-auto p-4">
          {loading ? (
            <div className="flex h-80 items-center justify-center text-sm" style={{ color: 'var(--text-muted)' }}>
              Decrypting document inside Worker...
            </div>
          ) : error ? (
            <div
              className="rounded-lg p-4 text-sm"
              style={{
                backgroundColor: 'var(--status-crimson-bg)',
                border: '1px solid var(--status-crimson-border)',
                color: 'var(--status-crimson)',
              }}
            >
              Failed to decrypt document: {error}
            </div>
          ) : bytes ? (
            <DocumentPreview
              key={target.blobId}
              bytes={bytes}
              mimeType={target.mimeType}
              fileName={target.fileName}
              highlights={target.highlights}
              className="h-[68dvh]"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
