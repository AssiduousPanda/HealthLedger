import { useState } from 'react';
import { FileText, Search } from 'lucide-react';
import { formatCents } from '../lib/pwaPlatform';
import { PwaDocumentModal } from '../components/PwaDocumentModal';
import { usePwaQuery, usePwaSession } from '../worker/pwaVaultClient';

interface EncounterRow {
  [key: string]: string | number | null;
  id: string;
  service_start_date: string;
  payee_or_provider: string;
  description: string;
  patient_name: string;
  effective_obligation_cents: number;
  available_to_reimburse_cents: number;
  substantiation_grade: string;
  derived_expense_status: string;
}

interface AttachedDocRow {
  [key: string]: string | number | null;
  id: string;
  blob_id: string;
  standardized_filename: string;
  mime_type: string;
  doc_type: string;
}

export function EncountersReadView() {
  const { readDocumentBlob } = usePwaSession();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<EncounterRow | null>(null);
  const [preview, setPreview] = useState<{
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  } | null>(null);
  const [docError, setDocError] = useState<string | null>(null);

  const encQuery = usePwaQuery<EncounterRow>(`
    SELECT
      e.id,
      e.service_start_date,
      e.payee_or_provider,
      e.description,
      p.display_name AS patient_name,
      v.effective_obligation_cents,
      v.available_to_reimburse_cents,
      v.substantiation_grade,
      v.derived_expense_status
    FROM expenses e
    JOIN persons p ON p.id = e.person_id
    JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date DESC
    LIMIT 200
  `);

  const docsQuery = usePwaQuery<AttachedDocRow>(
    selected
      ? `SELECT d.id, d.blob_id, d.standardized_filename, d.mime_type, d.doc_type
         FROM document_links dl
         JOIN documents d ON d.id = dl.document_id
         WHERE dl.target_type = 'expense' AND dl.target_id = ? AND dl.deleted_at IS NULL AND d.deleted_at IS NULL`
      : `SELECT '' AS id, '' AS blob_id, '' AS standardized_filename, '' AS mime_type, '' AS doc_type WHERE 1 = 0`,
    selected ? [selected.id] : [],
  );

  const q = search.trim().toLowerCase();
  const filtered = q
    ? encQuery.rows.filter(
        (r) =>
          r.payee_or_provider.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q) ||
          r.patient_name.toLowerCase().includes(q),
      )
    : encQuery.rows;

  async function handleOpenDoc(doc: AttachedDocRow) {
    setDocError(null);
    try {
      const bytes = await readDocumentBlob(doc.blob_id);
      setPreview({ fileName: doc.standardized_filename, mimeType: doc.mime_type, bytes });
    } catch (err) {
      setDocError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="space-y-4">
      <div className="relative">
        <Search
          size={16}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
          style={{ color: 'var(--on-surface-variant)' }}
        />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search provider, patient, or visit"
          className="w-full py-2.5 pl-9 pr-3 text-sm"
        />
      </div>

      <div className="space-y-2">
        {filtered.map((row) => (
          <button
            key={row.id}
            type="button"
            onClick={() => {
              setSelected(row);
              setDocError(null);
            }}
            className="pwa-transition w-full rounded-xl p-3.5 text-left"
            style={{
              backgroundColor: 'var(--surface)',
              border: `1px solid ${selected?.id === row.id ? 'var(--primary)' : 'var(--outline)'}`,
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{row.payee_or_provider}</div>
                <div className="truncate text-xs" style={{ color: 'var(--on-surface-variant)' }}>
                  {row.service_start_date} · {row.patient_name}
                </div>
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <div className="text-sm font-semibold">
                  {formatCents(Number(row.effective_obligation_cents))}
                </div>
                <div className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>
                  Grade {row.substantiation_grade}
                </div>
              </div>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-xs" style={{ color: 'var(--on-surface-variant)' }}>
              <span className="truncate">{row.description}</span>
              <span className="shrink-0 tabular-nums">
                HSA {formatCents(Number(row.available_to_reimburse_cents))}
              </span>
            </div>
          </button>
        ))}

        {filtered.length === 0 ? (
          <p className="py-6 text-center text-sm" style={{ color: 'var(--on-surface-variant)' }}>
            No matching encounters.
          </p>
        ) : null}
      </div>

      {selected ? (
        <section
          className="space-y-2.5 rounded-xl p-4"
          style={{
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--primary)',
          }}
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">Attached documents</h3>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-xs underline underline-offset-2"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              Close
            </button>
          </div>
          {docsQuery.rows.length > 0 ? (
            <div className="space-y-1.5">
              {docsQuery.rows.map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => void handleOpenDoc(doc)}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm"
                  style={{
                    backgroundColor: 'var(--surface-subtle)',
                    border: '1px solid var(--outline)',
                  }}
                >
                  <FileText size={15} style={{ color: 'var(--primary)' }} />
                  <span className="truncate">{doc.standardized_filename}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>
              No documents attached to this encounter.
            </p>
          )}
          {docError ? (
            <p className="text-xs" style={{ color: 'var(--on-error-container)' }}>
              {docError}
            </p>
          ) : null}
        </section>
      ) : null}

      {preview ? (
        <PwaDocumentModal
          fileName={preview.fileName}
          mimeType={preview.mimeType}
          bytes={preview.bytes}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  );
}
