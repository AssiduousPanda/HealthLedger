'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Calculator, Cpu, FileUp, Smartphone, Upload } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { DocumentInboxPanel } from '@/components/import/DocumentInboxPanel';
import { PlanDocumentImportPanel } from '@/components/import/PlanDocumentImportPanel';
import { SpreadsheetImportPanel } from '@/components/import/SpreadsheetImportPanel';
import { useVault } from '@/components/vault/VaultProvider';
import { extractTextFromPdfBytes } from '@/lib/ai/pdfExtract';
import { classifyUploadedFile, isLikelyPlanDocument } from '@/lib/import/fileDetector';
import { uploadDirectToPendingInbox } from '@/lib/inbox/clientInbox';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

interface ActiveSpreadsheet {
  key: string;
  file: File;
  kind: 'spreadsheet_csv' | 'spreadsheet_xlsx';
}

type ImportMode = 'auto' | 'plan';

export default function ImportFilesPage() {
  const { household, user } = useVault();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [uploadMode, setUploadMode] = useState<ImportMode>('auto');
  const [dragging, setDragging] = useState(false);
  const [uploadingDocs, setUploadingDocs] = useState(false);
  const [dropNote, setDropNote] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [savedPlanBanner, setSavedPlanBanner] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [activeSpreadsheet, setActiveSpreadsheet] = useState<ActiveSpreadsheet | null>(null);
  const [activePlanFiles, setActivePlanFiles] = useState<File[]>([]);
  const [inboxRefreshKey, setInboxRefreshKey] = useState(0);
  const [showShortcutGuide, setShowShortcutGuide] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('mode') === 'plan') {
      const id = setTimeout(() => {
        setUploadMode('plan');
      }, 0);
      return () => clearTimeout(id);
    }
  }, []);

  async function processIncomingFiles(fileList: FileList | File[] | null) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);

    setStatusMsg(null);
    setSavedPlanBanner(false);
    setErrorMsg(null);

    const spreadsheets: Array<{ file: File; kind: 'spreadsheet_csv' | 'spreadsheet_xlsx' }> = [];
    const planDocs: File[] = [];
    const documents: File[] = [];
    const unsupported: string[] = [];

    for (const file of files) {
      const kind = classifyUploadedFile(file.name, file.type);
      if (kind === 'spreadsheet_csv' || kind === 'spreadsheet_xlsx') {
        spreadsheets.push({ file, kind });
      } else if (kind === 'document') {
        if (uploadMode === 'plan') {
          planDocs.push(file);
        } else {
          let isPlan = isLikelyPlanDocument(file.name);
          if (!isPlan && (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
            try {
              const bytes = new Uint8Array(await file.arrayBuffer());
              const pdf = await extractTextFromPdfBytes(bytes, { maxPages: 12 });
              isPlan = isLikelyPlanDocument(file.name, pdf.text.slice(0, 8000));
            } catch {
              isPlan = false;
            }
          }
          if (isPlan) {
            planDocs.push(file);
          } else {
            documents.push(file);
          }
        }
      } else {
        unsupported.push(file.name);
      }
    }

    if (spreadsheets.length > 0) {
      const first = spreadsheets[0];
      setActiveSpreadsheet({
        key: `${first.file.name}-${first.file.lastModified}-${Date.now()}`,
        file: first.file,
        kind: first.kind,
      });
    }

    if (planDocs.length > 0) {
      setActivePlanFiles((prev) => [...prev, ...planDocs]);
    }

    if (documents.length > 0) {
      if (!household || !user) {
        setErrorMsg('Please unlock your vault before uploading documents.');
        return;
      }

      setUploadingDocs(true);
      try {
        const supabase = getSupabaseBrowserClient();
        const isMobile = /iPhone|iPad|Android/i.test(navigator.userAgent);
        for (const docFile of documents) {
          await uploadDirectToPendingInbox(supabase, household, user.id, docFile, {
            source: isMobile ? 'mobile_pwa' : 'desktop_drop',
            note: dropNote,
          });
        }
        setDropNote('');
        setInboxRefreshKey((k) => k + 1);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to encrypt uploaded documents.');
      } finally {
        setUploadingDocs(false);
      }
    }

    const parts: string[] = [];
    if (spreadsheets.length > 0) {
      parts.push(`Opened spreadsheet "${spreadsheets[0].file.name}" for review below.`);
      if (spreadsheets.length > 1) {
        parts.push(
          `(${spreadsheets.length - 1} extra spreadsheet(s) skipped — import one spreadsheet at a time.)`,
        );
      }
    }
    if (planDocs.length > 0) {
      parts.push(
        `Detected ${planDocs.length} medical plan document${planDocs.length === 1 ? '' : 's'} — review and save below.`,
      );
    }
    if (documents.length > 0) {
      parts.push(
        `Encrypted ${documents.length} PDF/image file${documents.length === 1 ? '' : 's'} and queued for processing below.`,
      );
    }
    if (parts.length > 0) {
      setStatusMsg(parts.join(' '));
    }

    if (unsupported.length > 0) {
      setErrorMsg(
        `Unsupported file format for: ${unsupported.join(', ')}. Supported formats: PDF, PNG, JPG, HEIC, CSV, and Excel (.xlsx).`,
      );
    }
  }

  return (
    <AppShell>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">Import Files</h1>
            <p className="text-sm text-[#475569]">
              Drop any medical bill, EOB, receipt photo, insurance plan benefit PDF (SBC) / premium
              statement, claims CSV, or Excel spreadsheet. Everything is classified and encrypted
              locally before upload.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setShowShortcutGuide((v) => !v)}
              className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
            >
              <Smartphone className="h-4 w-4 text-[#0F5132]" />
              Phone / iOS Shortcut
            </button>
            <Link
              href="/settings"
              className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
            >
              <Cpu className="h-4 w-4 text-[#0F5132]" />
              Local AI settings
            </Link>
          </div>
        </div>

        {/* Universal Dropzone */}
        <section
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void processIncomingFiles(e.dataTransfer.files);
          }}
          className={`hl-transition rounded-xl border-2 border-dashed p-6 ${
            dragging
              ? 'border-[#0F5132] bg-[#ECFDF5]/60'
              : 'border-[#CBD5E1] bg-white hover:border-[#94A3B8]'
          }`}
        >
          <div className="flex flex-col items-center text-center">
            <div className="inline-flex rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => setUploadMode('auto')}
                className={`rounded-md px-3 py-1.5 transition-colors ${
                  uploadMode === 'auto'
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                Auto-detect (Recommended)
              </button>
              <button
                type="button"
                onClick={() => setUploadMode('plan')}
                className={`rounded-md px-3 py-1.5 transition-colors ${
                  uploadMode === 'plan'
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                Plan benefit / premium doc
              </button>
            </div>

            <div className="mt-4 flex h-12 w-12 items-center justify-center rounded-full bg-[#ECFDF5] text-[#0F5132]">
              <FileUp className="h-6 w-6" />
            </div>
            <h2 className="mt-3 text-base font-semibold text-[#0F172A]">
              {uploadMode === 'plan'
                ? 'Drop a plan benefit booklet (SBC) or premium statement'
                : 'Drop files here or click to choose from your computer'}
            </h2>
            <p className="mt-1 max-w-xl text-xs leading-relaxed text-[#475569]">
              Accepts <strong>medical bills &amp; EOBs</strong>,{' '}
              <strong>plan benefit PDFs (SBC) &amp; premium statements</strong>,{' '}
              <strong>receipt photos</strong> (PNG, JPG, HEIC),{' '}
              <strong>insurance claims CSVs</strong>, and <strong>Excel spreadsheets</strong>{' '}
              (.xlsx).
            </p>

            <div className="mt-4 flex w-full max-w-xl flex-wrap items-center justify-center gap-3">
              {uploadMode === 'auto' && (
                <input
                  type="text"
                  value={dropNote}
                  onChange={(e) => setDropNote(e.target.value)}
                  placeholder="Optional note for bills/receipts (e.g. Swedish copay)"
                  className="min-w-[240px] flex-1 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-3 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:bg-white focus:outline-none"
                />
              )}
              <button
                type="button"
                disabled={uploadingDocs}
                onClick={() => fileInputRef.current?.click()}
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
              >
                <Upload className="h-4 w-4" />
                {uploadingDocs ? 'Encrypting files...' : 'Choose Files'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.csv,.tsv,.xlsx,.xls,.txt"
                onChange={(e) => {
                  void processIncomingFiles(e.target.files);
                  e.target.value = '';
                }}
                className="hidden"
              />
            </div>
          </div>
        </section>

        {errorMsg && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {errorMsg}
          </div>
        )}
        {statusMsg && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-sm text-[#0F5132]">
            <span>{statusMsg}</span>
            {savedPlanBanner && (
              <Link
                href="/simulator"
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26]"
              >
                <Calculator className="h-3.5 w-3.5" />
                Open Medical Plans →
              </Link>
            )}
          </div>
        )}

        {activePlanFiles.length > 0 && (
          <PlanDocumentImportPanel
            files={activePlanFiles}
            onAddFiles={(more) => setActivePlanFiles((prev) => [...prev, ...more])}
            onClear={() => setActivePlanFiles([])}
            onSaved={(summary) => {
              setActivePlanFiles([]);
              setSavedPlanBanner(true);
              setStatusMsg(summary);
            }}
          />
        )}

        {activeSpreadsheet && (
          <SpreadsheetImportPanel
            key={activeSpreadsheet.key}
            file={activeSpreadsheet.file}
            fileKind={activeSpreadsheet.kind}
            onClear={() => setActiveSpreadsheet(null)}
            onImported={(summary) => {
              setActiveSpreadsheet(null);
              setStatusMsg(summary);
            }}
          />
        )}

        <DocumentInboxPanel
          refreshKey={inboxRefreshKey}
          showShortcutGuide={showShortcutGuide}
        />
      </div>
    </AppShell>
  );
}
