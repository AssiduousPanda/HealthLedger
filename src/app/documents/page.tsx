'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Eye, FileUp, Trash2, X } from 'lucide-react';
import { DocumentPreview } from '@/components/documents/DocumentPreview';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { DOC_TYPE_LABELS, formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  deleteEncryptedDocument,
  downloadAndDecryptDocument,
  listDecryptedDocuments,
  listDecryptedEncounters,
  listDecryptedPayments,
  updateEncryptedDocumentType,
  uploadEncryptedDocument,
} from '@/lib/vault/records';
import type {
  ClinicalEncounter,
  DocumentType,
  EncryptedDocument,
  PaymentTransaction,
} from '@/types/database';

export default function DocumentsPage() {
  const { household, dek, hmacKey } = useVault();
  const [documents, setDocuments] = useState<EncryptedDocument[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [docType, setDocType] = useState<DocumentType>('itemized_receipt');
  const [datePrefix, setDatePrefix] = useState(() => new Date().toISOString().slice(0, 10));
  const [encounterId, setEncounterId] = useState('');
  const [paymentId, setPaymentId] = useState('');
  const [uploading, setUploading] = useState(false);
  const [updatingDocId, setUpdatingDocId] = useState<string | null>(null);

  const [viewerBytes, setViewerBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [viewerMime, setViewerMime] = useState<string>('');
  const [viewerTitle, setViewerTitle] = useState<string>('');

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [docs, encs, pays] = await Promise.all([
        listDecryptedDocuments(supabase, ctx),
        listDecryptedEncounters(supabase, ctx),
        listDecryptedPayments(supabase, ctx),
      ]);
      setDocuments(docs);
      setEncounters(encs);
      setPayments(pays);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load documents');
    } finally {
      setLoading(false);
    }
  }, [dek, hmacKey, household]);

  useEffect(() => {
    const id = setTimeout(() => {
      void loadData();
    }, 0);
    return () => clearTimeout(id);
  }, [loadData]);

  async function handleUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !selectedFile) return;
    setUploading(true);
    setError(null);
    setNotice(null);

    try {
      const supabase = getSupabaseBrowserClient();
      const result = await uploadEncryptedDocument(
        supabase,
        { householdId: household.id, dek, hmacKey },
        {
          file: selectedFile,
          doc_type: docType,
          date_prefix: datePrefix,
          encounter_id: encounterId || null,
          payment_id: paymentId || null,
        },
      );
      setSelectedFile(null);
      setNotice(
        result.duplicateWarning
          ? 'Document encrypted & uploaded. Note: an identical file HMAC already exists in your vault.'
          : 'Document encrypted with AES-256-GCM and uploaded directly to phi-vault.',
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function handleView(doc: EncryptedDocument) {
    if (!dek) return;
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { bytes, mimeType } = await downloadAndDecryptDocument(supabase, dek, doc);
      setViewerMime(mimeType);
      setViewerTitle(doc.original_filename || doc.standardized_filename);
      setViewerBytes(bytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to decrypt document');
    }
  }

  async function handleUpdateDocType(doc: EncryptedDocument, newType: DocumentType) {
    if (!household || doc.doc_type === newType) return;
    setUpdatingDocId(doc.id);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await updateEncryptedDocumentType(supabase, household.id, doc, newType);
      setNotice(`Updated document type to ${DOC_TYPE_LABELS[newType]}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update document type');
    } finally {
      setUpdatingDocId(null);
    }
  }

  function closeViewer() {
    setViewerBytes(null);
    setViewerMime('');
    setViewerTitle('');
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A]">Encrypted document vault</h1>
          <p className="text-sm text-[#475569]">
            Files are encrypted in your browser with AES-256-GCM before direct signed upload to
            Supabase Storage.
          </p>
        </div>

        {/* Upload Form */}
        <form
          onSubmit={handleUpload}
          className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
        >
          <h2 className="text-base font-semibold text-[#0F172A]">Upload proof document</h2>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="block font-medium text-[#0F172A]">File (PDF / image)</label>
              <input
                type="file"
                required
                accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.txt,.csv"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                className="mt-1.5 block w-full text-xs text-[#475569] file:mr-3 file:rounded-md file:border file:border-[#E2E6EC] file:bg-[#EEF1F4] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-[#0F172A]"
              />
            </div>

            <div>
              <label className="block font-medium text-[#0F172A]">Document type</label>
              <select
                value={docType}
                onChange={(e) => setDocType(e.target.value as DocumentType)}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-medium text-[#0F172A]">Document date</label>
              <input
                type="date"
                value={datePrefix}
                onChange={(e) => setDatePrefix(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
              />
            </div>

            <div>
              <label className="block font-medium text-[#0F172A]">Link to encounter</label>
              <select
                value={encounterId}
                onChange={(e) => setEncounterId(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="">None (or payment-level)</option>
                {encounters.map((enc) => (
                  <option key={enc.id} value={enc.id}>
                    {enc.service_date} — {enc.provider}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 items-end">
            <div>
              <label className="block font-medium text-[#0F172A]">
                Link to payment (optional — applies to all allocated encounters)
              </label>
              <select
                value={paymentId}
                onChange={(e) => setPaymentId(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
              >
                <option value="">None</option>
                {payments.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.payment_date} — {p.payee}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={uploading || !selectedFile}
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
              >
                <FileUp className="h-4 w-4" />
                {uploading ? 'Encrypting & uploading...' : 'Encrypt & upload'}
              </button>
            </div>
          </div>
        </form>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
            {notice}
          </div>
        )}

        <div className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
          {loading ? (
            <div className="p-6 text-sm text-[#475569]">Decrypting document index...</div>
          ) : documents.length === 0 ? (
            <div className="p-6 text-sm text-[#475569]">No encrypted documents uploaded yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E2E6EC] bg-[#EEF1F4] text-xs font-medium text-[#475569]">
                  <tr>
                    <th className="px-4 py-3">Uploaded</th>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">Original filename</th>
                    <th className="px-4 py-3">Standardized name</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E6EC]">
                  {documents.map((doc) => (
                    <tr key={doc.id} className="hover:bg-[#F7F8F9]">
                      <td className="px-4 py-3 tabular-nums">{formatDate(doc.created_at)}</td>
                      <td className="px-4 py-3 text-[#475569]">
                        <select
                          value={doc.doc_type}
                          disabled={updatingDocId === doc.id}
                          onChange={(e) =>
                            void handleUpdateDocType(doc, e.target.value as DocumentType)
                          }
                          aria-label={`Document type for ${doc.original_filename || doc.standardized_filename}`}
                          className="rounded border border-[#E2E6EC] bg-white px-2 py-1 text-xs text-[#0F172A] disabled:opacity-50"
                        >
                          {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                            <option key={k} value={k}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3 font-medium text-[#0F172A]">
                        {doc.original_filename}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-[#475569]">
                        {doc.standardized_filename}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => void handleView(doc)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[#0F5132] hover:underline"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            Decrypt & view
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              if (!household || !window.confirm('Delete this encrypted document?'))
                                return;
                              const supabase = getSupabaseBrowserClient();
                              await deleteEncryptedDocument(supabase, household.id, doc);
                              await loadData();
                            }}
                            aria-label="Delete document"
                            className="text-[#475569] hover:text-[#B91C1C]"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Inline Decrypted Viewer Modal */}
      {viewerBytes && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black/70 p-4">
          <div className="mx-auto flex w-full max-w-5xl items-center justify-between rounded-t-xl border border-[#E2E6EC] bg-white px-5 py-3">
            <span className="truncate text-sm font-semibold text-[#0F172A]">{viewerTitle}</span>
            <button
              type="button"
              onClick={closeViewer}
              className="rounded-lg border border-[#E2E6EC] p-1.5 text-[#475569] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mx-auto w-full max-w-5xl flex-1 overflow-hidden rounded-b-xl bg-white">
            <DocumentPreview
              bytes={viewerBytes}
              mimeType={viewerMime}
              fileName={viewerTitle}
              className="h-full"
            />
          </div>
        </div>
      )}
    </AppShell>
  );
}
