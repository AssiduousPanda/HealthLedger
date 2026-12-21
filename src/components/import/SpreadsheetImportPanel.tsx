'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Upload, X } from 'lucide-react';
import { useVault } from '@/components/vault/VaultProvider';
import { CATEGORY_LABELS, formatCurrency } from '@/lib/format';
import {
  autoDetectClaimsColumnMapping,
  mapClaimsCsvRows,
  type ClaimsColumnMapping,
} from '@/lib/import/claimsCsv';
import { parseCsv } from '@/lib/import/csv';
import { detectSpreadsheetMode, type SpreadsheetMode } from '@/lib/import/fileDetector';
import {
  autoDetectLegacyColumnMapping,
  deduplicateSaveItRowsAgainstLedger,
  mapLegacyRows,
  readSpreadsheetFile,
  type LegacyColumnMapping,
} from '@/lib/import/legacyExcel';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  createPaymentAllocation,
  listDecryptedEncounters,
  listDecryptedPayments,
  upsertEncryptedEncounter,
  upsertEncryptedPayment,
} from '@/lib/vault/records';
import type { ClinicalEncounter, PaymentTransaction } from '@/types/database';

interface SpreadsheetImportPanelProps {
  file: File;
  fileKind: 'spreadsheet_csv' | 'spreadsheet_xlsx';
  onClear: () => void;
  onImported: (summary: string) => void;
}

export function SpreadsheetImportPanel({
  file,
  fileKind,
  onClear,
  onImported,
}: SpreadsheetImportPanelProps) {
  const { household, dek, hmacKey } = useVault();
  const [parsing, setParsing] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [headers, setHeaders] = useState<string[]>([]);
  const [rawRows, setRawRows] = useState<Array<Record<string, string>>>([]);
  const [mode, setMode] = useState<SpreadsheetMode>('claims');

  const [claimsMapping, setClaimsMapping] = useState<ClaimsColumnMapping | null>(null);
  const [deselectedClaims, setDeselectedClaims] = useState<Set<number>>(new Set());
  const [legacyMapping, setLegacyMapping] = useState<LegacyColumnMapping | null>(null);
  const [deselectedSaveItRefs, setDeselectedSaveItRefs] = useState<Set<string>>(new Set());

  const [existingEncounters, setExistingEncounters] = useState<ClinicalEncounter[]>([]);
  const [existingPayments, setExistingPayments] = useState<PaymentTransaction[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const parsed =
          fileKind === 'spreadsheet_xlsx'
            ? await readSpreadsheetFile(file)
            : parseCsv(await file.text());

        let encList: ClinicalEncounter[] = [];
        let payList: PaymentTransaction[] = [];
        if (household && dek && hmacKey) {
          try {
            const supabase = getSupabaseBrowserClient();
            const ctx = { householdId: household.id, dek, hmacKey };
            [encList, payList] = await Promise.all([
              listDecryptedEncounters(supabase, ctx),
              listDecryptedPayments(supabase, ctx),
            ]);
          } catch {
            // Proceed without existing ledger dedup if locked
          }
        }

        if (cancelled) return;
        const detectedMode = detectSpreadsheetMode(parsed.headers, file.name);
        const autoLegacy = autoDetectLegacyColumnMapping(parsed.headers);
        setHeaders(parsed.headers);
        setRawRows(parsed.rows);
        setMode(detectedMode);
        setClaimsMapping(autoDetectClaimsColumnMapping(parsed.headers));
        setLegacyMapping(autoLegacy);
        setExistingEncounters(encList);
        setExistingPayments(payList);
        setDeselectedClaims(new Set());

        if (detectedMode === 'hsa_save_it') {
          const mapped = mapLegacyRows(parsed.rows, autoLegacy, { isSaveItMode: true });
          const reconciled = deduplicateSaveItRowsAgainstLedger(mapped, encList, payList);
          setDeselectedSaveItRefs(
            new Set(
              reconciled.filter((r) => r.isDuplicateOfExisting).map((r) => r.rowReference),
            ),
          );
        } else {
          setDeselectedSaveItRefs(new Set());
        }
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to parse spreadsheet file.');
      } finally {
        if (!cancelled) {
          setParsing(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [dek, file, fileKind, hmacKey, household]);

  const claimsPreview = useMemo(
    () => (claimsMapping ? mapClaimsCsvRows(rawRows, claimsMapping) : []),
    [claimsMapping, rawRows],
  );

  const legacyPreview = useMemo(() => {
    if (!legacyMapping) return [];
    const mapped = mapLegacyRows(rawRows, legacyMapping, {
      isSaveItMode: mode === 'hsa_save_it',
    });
    return deduplicateSaveItRowsAgainstLedger(mapped, existingEncounters, existingPayments);
  }, [existingEncounters, existingPayments, legacyMapping, mode, rawRows]);

  const selectedClaimsCount = claimsPreview.filter(
    (c) => !deselectedClaims.has(c.rowNumber),
  ).length;

  const selectedLegacyRows = useMemo(
    () =>
      mode === 'hsa_save_it'
        ? legacyPreview.filter((r) => !deselectedSaveItRefs.has(r.rowReference))
        : legacyPreview,
    [deselectedSaveItRefs, legacyPreview, mode],
  );

  const selectedLegacyTotal = useMemo(
    () =>
      Math.round(
        selectedLegacyRows.reduce((s, r) => s + r.encounter.patient_responsibility, 0) * 100,
      ) / 100,
    [selectedLegacyRows],
  );

  async function handleImportClaims() {
    if (!household || !dek || !hmacKey) return;
    setImporting(true);
    setError(null);

    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      let importedCount = 0;

      for (const item of claimsPreview) {
        if (deselectedClaims.has(item.rowNumber)) continue;
        await upsertEncryptedEncounter(supabase, ctx, item.encounter);
        importedCount++;
      }

      onImported(
        `Encrypted and imported ${importedCount} insurance claim(s) from ${file.name}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Claims import failed');
    } finally {
      setImporting(false);
    }
  }

  async function handleImportLegacy() {
    if (!household || !dek || !hmacKey || !legacyMapping) return;
    setImporting(true);
    setError(null);

    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      let encCount = 0;
      let payCount = 0;

      for (const item of selectedLegacyRows) {
        const encId = await upsertEncryptedEncounter(supabase, ctx, item.encounter);
        encCount++;
        if (item.payment) {
          const payId = await upsertEncryptedPayment(supabase, ctx, item.payment);
          payCount++;
          await createPaymentAllocation(supabase, household.id, {
            payment_id: payId,
            encounter_id: encId,
            allocation_type: item.payment.total_paid < 0 ? 'refund' : 'payment',
            allocated_amount: item.payment.total_paid,
          });
        }
      }

      onImported(
        `Encrypted and imported ${encCount} expense(s) (${formatCurrency(selectedLegacyTotal)}) and ${payCount} linked out-of-pocket payment(s) from ${file.name}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spreadsheet import failed');
    } finally {
      setImporting(false);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border border-[#BBF7D0] bg-[#ECFDF5]/40 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <FileSpreadsheet className="h-5 w-5 text-[#0F5132]" />
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">
              Detected spreadsheet: {file.name}
            </h2>
            <p className="text-xs text-[#475569]">
              {parsing
                ? 'Inspecting columns...'
                : mode === 'claims'
                  ? 'Auto-detected as Insurance Claims export (Premera, Regence, or any payer).'
                  : mode === 'hsa_save_it'
                    ? 'Auto-detected as HSA Save-It Historical Backlog (creates Grade B backfill visits + paired out-of-pocket payments).'
                    : 'Auto-detected as Expense / HSA spreadsheet (with optional payment columns).'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-grid grid-cols-3 rounded-lg bg-white p-1 text-xs border border-[#E2E6EC]">
            <button
              type="button"
              onClick={() => setMode('claims')}
              className={`hl-transition rounded-md px-2.5 py-1 font-medium ${
                mode === 'claims' ? 'bg-[#0F5132] text-white' : 'text-[#475569]'
              }`}
            >
              Insurance Claims
            </button>
            <button
              type="button"
              onClick={() => setMode('hsa_save_it')}
              className={`hl-transition rounded-md px-2.5 py-1 font-medium ${
                mode === 'hsa_save_it' ? 'bg-[#0F5132] text-white' : 'text-[#475569]'
              }`}
            >
              HSA Save-It
            </button>
            <button
              type="button"
              onClick={() => setMode('legacy')}
              className={`hl-transition rounded-md px-2.5 py-1 font-medium ${
                mode === 'legacy' ? 'bg-[#0F5132] text-white' : 'text-[#475569]'
              }`}
            >
              Expense Sheet
            </button>
          </div>
          <button
            type="button"
            onClick={onClear}
            aria-label="Close spreadsheet preview"
            className="rounded-lg border border-[#E2E6EC] bg-white p-1.5 text-[#475569] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
          {error}
        </div>
      )}

      {!parsing && mode === 'claims' && claimsMapping && headers.length > 0 && (
        <>
          <div className="rounded-xl border border-[#E2E6EC] bg-white p-5 space-y-3 text-sm">
            <h3 className="font-semibold text-[#0F172A]">
              Column mapping (auto-detected — adjust if needed)
            </h3>
            <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {(
                [
                  ['service_date', 'Service date *'],
                  ['provider', 'Provider'],
                  ['patient_name', 'Patient / member'],
                  ['claim_id', 'Claim ID'],
                  ['claim_type', 'Claim / service type'],
                  ['service_description', 'Description'],
                  ['billed_amount', 'Billed / charges'],
                  ['allowed_amount', 'Allowed / approved'],
                  ['insurance_paid', 'Plan / insurance paid'],
                  ['deductible_applied', 'Deductible'],
                  ['coinsurance_applied', 'Coinsurance'],
                  ['copay_applied', 'Copay'],
                  ['patient_responsibility', 'Patient responsibility'],
                ] as const
              ).map(([field, label]) => (
                <div key={field}>
                  <label className="block text-xs font-medium text-[#475569]">{label}</label>
                  <select
                    value={claimsMapping[field]}
                    onChange={(e) =>
                      setClaimsMapping((prev) =>
                        prev ? { ...prev, [field]: e.target.value } : prev,
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-sm"
                  >
                    <option value="">(Skip)</option>
                    {headers.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>

          {claimsPreview.length > 0 && (
            <div className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E6EC] px-5 py-3 text-sm">
                <span className="font-semibold text-[#0F172A]">
                  Parsed {claimsPreview.length} claims ({selectedClaimsCount} selected)
                </span>
                <button
                  type="button"
                  disabled={importing || selectedClaimsCount === 0}
                  onClick={() => void handleImportClaims()}
                  className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                >
                  <Upload className="h-4 w-4" />
                  {importing ? 'Encrypting & importing...' : 'Import selected claims'}
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-[#E2E6EC] bg-[#EEF1F4] text-xs font-medium text-[#475569]">
                    <tr>
                      <th className="px-4 py-2.5">Import</th>
                      <th className="px-4 py-2.5">Date</th>
                      <th className="px-4 py-2.5">Provider</th>
                      <th className="px-4 py-2.5">Category</th>
                      <th className="px-4 py-2.5 text-right">Allowed</th>
                      <th className="px-4 py-2.5 text-right">Resp.</th>
                      <th className="px-4 py-2.5">EOB check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E6EC]">
                    {claimsPreview.map((item) => {
                      const checked = !deselectedClaims.has(item.rowNumber);
                      return (
                        <tr key={item.rowNumber}>
                          <td className="px-4 py-2.5">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const next = new Set(deselectedClaims);
                                if (e.target.checked) next.delete(item.rowNumber);
                                else next.add(item.rowNumber);
                                setDeselectedClaims(next);
                              }}
                              className="h-4 w-4 accent-[#0F5132]"
                            />
                          </td>
                          <td className="px-4 py-2.5 tabular-nums">{item.encounter.service_date}</td>
                          <td className="px-4 py-2.5 font-medium">{item.encounter.provider}</td>
                          <td className="px-4 py-2.5 text-[#475569]">
                            {CATEGORY_LABELS[item.encounter.category]}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            {item.encounter.allowed_amount !== null
                              ? formatCurrency(item.encounter.allowed_amount)
                              : '—'}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums font-medium">
                            {formatCurrency(item.encounter.patient_responsibility)}
                          </td>
                          <td className="px-4 py-2.5">
                            {item.validation.valid ? (
                              <span className="inline-flex items-center gap-1 text-xs text-[#0F5132]">
                                <CheckCircle2 className="h-3.5 w-3.5" /> OK
                              </span>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 text-xs text-[#B91C1C]"
                                title={item.validation.issues.map((i) => i.message).join(' ')}
                              >
                                <AlertTriangle className="h-3.5 w-3.5" /> Mismatch
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {!parsing && (mode === 'legacy' || mode === 'hsa_save_it') && legacyMapping && headers.length > 0 && (
        <div className="rounded-xl border border-[#E2E6EC] bg-white p-5 space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold text-[#0F172A]">
                {mode === 'hsa_save_it'
                  ? `HSA Save-It Backlog (${selectedLegacyRows.length} of ${legacyPreview.length} rows selected · ${formatCurrency(selectedLegacyTotal)})`
                  : `Map spreadsheet columns (${selectedLegacyRows.length} valid rows · ${formatCurrency(selectedLegacyTotal)})`}
              </h3>
              {mode === 'hsa_save_it' && (
                <p className="mt-0.5 text-xs text-[#475569]">
                  Imports each row as a Grade B historical encounter paired with an out-of-pocket
                  payment so its balance enters your HSA reimbursable bank immediately. Rows already
                  covered by uploaded receipts are automatically unchecked.
                </p>
              )}
            </div>
            <button
              type="button"
              disabled={importing || selectedLegacyRows.length === 0}
              onClick={() => void handleImportLegacy()}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <Upload className="h-4 w-4" />
              {importing
                ? 'Encrypting & importing...'
                : `Import ${selectedLegacyRows.length} row${selectedLegacyRows.length === 1 ? '' : 's'}`}
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {(
              [
                ['service_date', 'Service date *'],
                ['provider', 'Vendor / provider'],
                ['claim_id', 'Claim ID'],
                ['patient_responsibility', 'Amount available / owed'],
                ['amount_paid', 'Amount paid'],
                ['patient_name', 'Patient'],
                ['service_description', 'Description'],
                ['category', 'Category'],
                ['payment_date', 'Payment date'],
                ['paid_with_hsa', 'Paid directly with HSA'],
              ] as const
            ).map(([field, label]) => (
              <div key={field}>
                <label className="block text-xs font-medium text-[#475569]">{label}</label>
                <select
                  value={legacyMapping[field] ?? ''}
                  onChange={(e) =>
                    setLegacyMapping((prev) =>
                      prev ? { ...prev, [field]: e.target.value } : prev,
                    )
                  }
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-sm"
                >
                  <option value="">(Skip)</option>
                  {headers.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>

          {mode === 'hsa_save_it' && legacyPreview.length > 0 && (
            <div className="max-h-72 overflow-y-auto rounded-lg border border-[#E2E6EC]">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-[#E2E6EC] bg-[#EEF1F4] font-medium text-[#475569]">
                  <tr>
                    <th className="px-3 py-2">Import</th>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Claim ID</th>
                    <th className="px-3 py-2">Vendor / Provider</th>
                    <th className="px-3 py-2 text-right">Amount Available</th>
                    <th className="px-3 py-2">Reconciliation</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E6EC]">
                  {legacyPreview.map((row) => {
                    const checked = !deselectedSaveItRefs.has(row.rowReference);
                    return (
                      <tr
                        key={row.rowReference}
                        className={row.isDuplicateOfExisting ? 'bg-amber-50/50 text-[#64748B]' : ''}
                      >
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = new Set(deselectedSaveItRefs);
                              if (e.target.checked) next.delete(row.rowReference);
                              else next.add(row.rowReference);
                              setDeselectedSaveItRefs(next);
                            }}
                            className="h-3.5 w-3.5 accent-[#0F5132]"
                          />
                        </td>
                        <td className="px-3 py-2 tabular-nums">{row.encounter.service_date}</td>
                        <td className="px-3 py-2 font-mono">{row.encounter.claim_id ?? '—'}</td>
                        <td className="px-3 py-2 font-medium">{row.encounter.provider}</td>
                        <td className="px-3 py-2 text-right tabular-nums font-medium">
                          {formatCurrency(row.encounter.patient_responsibility)}
                        </td>
                        <td className="px-3 py-2">
                          {row.isDuplicateOfExisting ? (
                            <span className="text-amber-700">
                              {row.duplicateReason ?? 'Duplicate skipped'}
                            </span>
                          ) : (
                            <span className="text-[#0F5132]">Ready (Grade B + OOP payment)</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
