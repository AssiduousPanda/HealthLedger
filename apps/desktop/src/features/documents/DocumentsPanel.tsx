/**
 * Encrypted Documents Vault browser (`M3b` + Stitch sidebar route).
 * Lists encrypted files with type pills and inline dark-mat `<DocumentPreview>`.
 */

import { useEffect, useMemo, useState } from 'react';
import { FilePlus2, Search } from 'lucide-react';
import { DocumentPreview } from '../../components/DocumentPreview';
import { DOC_TYPE_LABELS, formatCents, formatShortDate } from '../../lib/money';
import { pickDocumentFile } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

const DOC_FILTERS = [
  ['all', 'All'],
  ['eob', 'EOB'],
  ['itemized_receipt', 'Receipts'],
  ['payment_proof', 'Payment Proof'],
  ['lmn', 'LMN'],
  ['sbc', 'Plan Docs'],
] as const;

export function DocumentsPanel() {
  const session = useVaultSession();
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [loadedBlobId, setLoadedBlobId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const docsQuery = useVaultQuery<{
    id: string;
    blob_id: string;
    doc_type: string;
    standardized_filename: string;
    mime_type: string;
    documented_amount_cents: number | null;
    byte_size: number;
    created_at: string;
    link_count: number;
  }>(`
    SELECT
      d.id, d.blob_id, d.doc_type, d.standardized_filename, d.mime_type,
      d.documented_amount_cents, d.byte_size, d.created_at,
      (SELECT COUNT(*) FROM document_links dl WHERE dl.document_id = d.id AND dl.deleted_at IS NULL) AS link_count
    FROM documents d
    WHERE d.deleted_at IS NULL
    ORDER BY d.created_at DESC
  `);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return docsQuery.rows.filter((d) => {
      if (typeFilter === 'sbc') {
        if (d.doc_type !== 'sbc' && d.doc_type !== 'benefit_booklet' && d.doc_type !== 'premium_notice') {
          return false;
        }
      } else if (typeFilter !== 'all' && d.doc_type !== typeFilter) {
        return false;
      }
      if (q && !d.standardized_filename.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [docsQuery.rows, typeFilter, search]);

  const activeDoc = filtered.find((d) => d.id === selectedId) ?? filtered[0] ?? null;
  const activeBlobId = activeDoc?.blob_id ?? null;

  useEffect(() => {
    if (!activeBlobId) return;
    let cancelled = false;
    session
      .readBlob(activeBlobId)
      .then((data) => {
        if (cancelled) return;
        setBytes(data);
        setLoadedBlobId(activeBlobId);
      })
      .catch(() => {
        if (cancelled) return;
        setBytes(null);
        setLoadedBlobId(activeBlobId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBlobId, session]);

  async function handleUpload() {
    const picked = await pickDocumentFile('Encrypt and store document in vault');
    if (!picked) return;
    setNotice(null);
    try {
      const res = await session.writeBlobAndCommit({
        bytes: picked.bytes,
        docType: 'other',
        filename: picked.name,
        mimeType: picked.mimeType,
      });
      setSelectedId(res.documentId);
      setNotice({ kind: 'ok', text: `Encrypted and stored ${picked.name}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-1.5 rounded px-2.5 py-1"
            style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
          >
            <Search size={14} style={{ color: 'var(--on-surface-variant)' }} />
            <input
              type="search"
              placeholder="Search filenames..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-48 border-0 bg-transparent text-sm focus-visible:outline-none"
            />
          </div>

          <div
            role="tablist"
            aria-label="Document type"
            className="inline-flex flex-wrap items-center rounded-full p-0.5"
            style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
          >
            {DOC_FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={typeFilter === key}
                onClick={() => setTypeFilter(key)}
                className="hl-transition rounded-full px-2.5 py-1 whitespace-nowrap hl-label-sm"
                style={{
                  backgroundColor: typeFilter === key ? 'var(--surface)' : 'transparent',
                  border: typeFilter === key ? '1px solid var(--outline)' : '1px solid transparent',
                  color: typeFilter === key ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleUpload()}
          className="hl-transition inline-flex items-center gap-1.5 rounded px-3.5 py-1.5 text-sm font-medium"
          style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
        >
          <FilePlus2 size={15} />
          Upload File
        </button>
      </div>

      {notice ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: notice.kind === 'ok' ? 'var(--success-container)' : 'var(--error-container)',
            color: notice.kind === 'ok' ? 'var(--on-success-container)' : 'var(--on-error-container)',
          }}
        >
          {notice.text}
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <section
          className="overflow-hidden rounded-lg lg:col-span-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div
            className="flex items-center justify-between px-4 py-2.5"
            style={{
              backgroundColor: 'var(--surface-container-low)',
              borderBottom: '1px solid var(--outline)',
              color: 'var(--on-surface-variant)',
            }}
          >
            <span className="uppercase tracking-wide hl-label-sm">Encrypted Files</span>
            <span className="tabular-nums hl-label-sm">{filtered.length}</span>
          </div>

          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              No documents match this filter.
            </div>
          ) : (
            <div className="max-h-[600px] divide-y overflow-y-auto" style={{ borderColor: 'var(--outline)' }}>
              {filtered.map((doc) => {
                const selected = activeDoc?.id === doc.id;
                const kb = Math.max(1, Math.round(Number(doc.byte_size) / 1024));
                return (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => setSelectedId(doc.id)}
                    className="hl-transition flex w-full flex-col gap-0.5 px-4 py-3 text-left"
                    style={{
                      backgroundColor: selected ? 'var(--primary-container)' : 'var(--surface)',
                      color: selected ? 'var(--on-primary-container)' : 'var(--on-surface)',
                    }}
                  >
                    <div className="truncate text-sm font-medium">{doc.standardized_filename}</div>
                    <div
                      className="flex items-center justify-between gap-2 tabular-nums hl-body-sm"
                      style={{ color: selected ? 'var(--on-primary-container)' : 'var(--on-surface-variant)' }}
                    >
                      <span>
                        {DOC_TYPE_LABELS[doc.doc_type] ?? doc.doc_type} · {formatShortDate(doc.created_at)}
                      </span>
                      <span>
                        {kb} KB{doc.documented_amount_cents !== null ? ` · ${formatCents(Number(doc.documented_amount_cents))}` : ''}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="lg:col-span-7">
          {activeDoc && loadedBlobId === activeDoc.blob_id && bytes ? (
            <DocumentPreview
              key={activeDoc.blob_id}
              bytes={bytes}
              mimeType={activeDoc.mime_type}
              fileName={activeDoc.standardized_filename}
              className="h-[640px]"
            />
          ) : (
            <div
              className="flex h-[420px] items-center justify-center rounded-lg text-sm"
              style={{
                backgroundColor: 'var(--mat-dark)',
                color: 'var(--on-mat-dark)',
                border: '1px solid var(--outline)',
              }}
            >
              {activeDoc ? 'Decrypting preview inside Worker...' : 'Select a file to preview'}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
