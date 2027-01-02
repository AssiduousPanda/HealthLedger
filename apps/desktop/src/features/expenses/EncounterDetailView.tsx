/**
 * Stitch 2-Column Encounter Detail view (`screens/encounter-detail/EncounterDetail.html`).
 * Left: inline dark-mat `<DocumentPreview>`. Right: status callout, 3-step IRS Pub 969
 * Audit-Ready Checklist with 1-click Suggested Payment Match, and Financial Breakdown.
 */

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FilePlus2,
  FolderArchive,
  Info,
  Trash2,
  Wallet,
} from 'lucide-react';
import { parseExpenseProvenanceJson } from '../../../../../packages/core/src/index';
import { DocumentPreview, type PreviewHighlightBox } from '../../components/DocumentPreview';
import { SubstantiationBadge } from '../../components/StatusCells';
import {
  centsToDollarsInput,
  DOC_TYPE_LABELS,
  EXPENSE_CATEGORY_LABELS,
  formatCents,
  formatShortDate,
  parseDollarsToCentsInput,
} from '../../lib/money';
import { pickDocumentFile, saveZipFile } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';
import { ExpenseSubrecordsSection } from './ExpenseSubrecordsSection';

interface EncounterDetailViewProps {
  expenseId: string;
  onBack: () => void;
  onEdit: () => void;
  onOpenWhy: (expenseId: string) => void;
  onOpenPayments: () => void;
  onOpenHsa: () => void;
}

export function EncounterDetailView({
  expenseId,
  onBack,
  onEdit,
  onOpenWhy,
  onOpenPayments,
  onOpenHsa,
}: EncounterDetailViewProps) {
  const session = useVaultSession();
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [docBytes, setDocBytes] = useState<Uint8Array | null>(null);
  const [loadedBlobId, setLoadedBlobId] = useState<string | null>(null);
  const [docType, setDocType] = useState<'eob' | 'itemized_receipt' | 'payment_proof' | 'lmn'>('itemized_receipt');
  const [confirmAmt, setConfirmAmt] = useState('');
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [hoveredField, setHoveredField] = useState<string | null>(null);

  const expQuery = useVaultQuery<{
    id: string;
    plan_year: number;
    service_start_date: string;
    payee_or_provider: string;
    patient_name: string;
    category: string;
    description: string;
    canonical_claim_number: string | null;
    billed_cents: number | null;
    allowed_cents: number | null;
    insurance_paid_cents: number | null;
    base_obligation_cents: number;
    hsa_eligibility: string;
    effective_obligation_cents: number;
    net_paid_cents: number;
    paid_with_hsa_cents: number;
    net_hsa_reimbursed_cents: number;
    available_to_reimburse_cents: number;
    over_reimbursed_cents: number;
    has_eob: number;
    has_itemized_receipt: number;
    has_payment_proof: number;
    has_stale_cob_warning: number;
    substantiation_grade: string;
    derived_expense_status: string;
    provenance_json: string | null;
  }>(
    `SELECT e.id, e.plan_year, e.service_start_date, e.payee_or_provider,
            p.display_name AS patient_name, e.category, e.description,
            e.canonical_claim_number, e.billed_cents, e.allowed_cents,
            e.insurance_paid_cents, e.base_obligation_cents, e.hsa_eligibility,
            e.provenance_json,
            v.effective_obligation_cents, v.net_paid_cents, v.paid_with_hsa_cents,
            v.net_hsa_reimbursed_cents, v.available_to_reimburse_cents,
            v.over_reimbursed_cents, v.has_eob, v.has_itemized_receipt,
            v.has_payment_proof, v.has_stale_cob_warning,
            v.substantiation_grade, v.derived_expense_status
     FROM expenses e
     JOIN persons p ON p.id = e.person_id
     JOIN v_expense_substantiation v ON v.expense_id = e.id
     WHERE e.id = ?`,
    [expenseId],
  );

  const docsQuery = useVaultQuery<{
    link_id: string;
    document_id: string;
    blob_id: string;
    mime_type: string;
    doc_type: string;
    standardized_filename: string;
    documented_amount_cents: number | null;
  }>(
    `SELECT dl.id AS link_id, d.id AS document_id, d.blob_id, d.mime_type, d.doc_type,
            d.standardized_filename, d.documented_amount_cents
     FROM document_links dl JOIN documents d ON d.id = dl.document_id
     WHERE dl.target_type = 'expense' AND dl.target_id = ? AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
     ORDER BY d.created_at DESC`,
    [expenseId],
  );

  const linkedPaymentsQuery = useVaultQuery<{
    allocation_id: string;
    payment_id: string;
    payment_date: string;
    payee: string;
    card_last4: string | null;
    allocated_cents: number;
    paid_directly_with_hsa: number;
  }>(
    `SELECT pa.id AS allocation_id, pt.id AS payment_id, pt.payment_date, pt.payee,
            pt.card_last4, pa.allocated_cents, pt.paid_directly_with_hsa
     FROM payment_allocations pa
     JOIN payment_transactions pt ON pt.id = pa.payment_id
     WHERE pa.expense_id = ? AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
     ORDER BY pt.payment_date DESC`,
    [expenseId],
  );

  const candidatePaymentsQuery = useVaultQuery<{
    payment_id: string;
    payment_date: string;
    payee: string;
    card_last4: string | null;
    unallocated_cents: number;
  }>(`
    SELECT pt.id AS payment_id, pt.payment_date, pt.payee, pt.card_last4,
           pt.total_paid_cents - COALESCE((
             SELECT SUM(pa.allocated_cents) FROM payment_allocations pa
             WHERE pa.payment_id = pt.id AND pa.deleted_at IS NULL
           ), 0) AS unallocated_cents
    FROM payment_transactions pt
    WHERE pt.deleted_at IS NULL AND pt.payment_status = 'paid'
      AND pt.total_paid_cents > 0 AND pt.refund_of_payment_id IS NULL
      AND pt.total_paid_cents - COALESCE((
        SELECT SUM(pa.allocated_cents) FROM payment_allocations pa
        WHERE pa.payment_id = pt.id AND pa.deleted_at IS NULL
      ), 0) > 0
    ORDER BY pt.payment_date DESC
    LIMIT 30
  `);

  const exp = expQuery.rows[0];
  const activeDoc =
    docsQuery.rows.find((d) => d.document_id === selectedDocId) ?? docsQuery.rows[0] ?? null;
  const activeBlobId = activeDoc?.blob_id ?? null;

  useEffect(() => {
    if (!activeBlobId) return;
    let cancelled = false;
    session
      .readBlob(activeBlobId)
      .then((bytes) => {
        if (cancelled) return;
        setDocBytes(bytes);
        setLoadedBlobId(activeBlobId);
      })
      .catch(() => {
        if (cancelled) return;
        setDocBytes(null);
        setLoadedBlobId(activeBlobId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeBlobId, session]);

  const unpaidBalance = exp
    ? Math.max(0, Number(exp.effective_obligation_cents) - Number(exp.net_paid_cents))
    : 0;
  const suggestedMatch =
    exp && unpaidBalance > 0
      ? (candidatePaymentsQuery.rows.find(
          (p) =>
            Number(p.unallocated_cents) === unpaidBalance ||
            p.payee.toLowerCase().includes(exp.payee_or_provider.toLowerCase().slice(0, 6)),
        ) ?? null)
      : null;

  async function handleAttachDoc(overrideType?: typeof docType) {
    const picked = await pickDocumentFile('Attach document to encounter');
    if (!picked) return;
    setFeedback(null);
    setBusy(true);
    try {
      const targetType = overrideType ?? docType;
      const amtCents =
        targetType === 'payment_proof' && exp ? Number(exp.effective_obligation_cents) : null;
      const res = await session.writeBlobAndCommit({
        bytes: picked.bytes,
        docType: targetType,
        filename: picked.name,
        mimeType: picked.mimeType,
        documentedAmountCents: amtCents && amtCents > 0 ? amtCents : null,
        linkTarget: { targetType: 'expense', targetId: expenseId },
      });
      setSelectedDocId(res.documentId);
      setFeedback({ kind: 'ok', text: `Attached ${picked.name}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDocAmount() {
    if (!activeDoc || !exp) return;
    const raw = confirmAmt.trim() || centsToDollarsInput(Number(exp.effective_obligation_cents));
    const cents = parseDollarsToCentsInput(raw, { allowZero: false });
    if (cents === null || cents <= 0) {
      setFeedback({ kind: 'err', text: 'Enter a valid positive proof amount.' });
      return;
    }
    setBusy(true);
    try {
      await session.commit('ConfirmDocumentAmount', [
        {
          op: 'update',
          table: 'documents',
          pk: { id: activeDoc.document_id },
          after: { documented_amount_cents: cents },
        },
      ]);
      setConfirmAmt('');
      setFeedback({ kind: 'ok', text: `Confirmed ${formatCents(cents)} on ${activeDoc.standardized_filename}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleLinkSuggestedPayment() {
    if (!suggestedMatch || !exp || unpaidBalance <= 0) return;
    const allocCents = Math.min(Number(suggestedMatch.unallocated_cents), unpaidBalance);
    setBusy(true);
    try {
      const allocId = `alloc_${crypto.randomUUID()}`;
      await session.commit('LinkSuggestedPayment', [
        {
          op: 'insert',
          table: 'payment_allocations',
          pk: { id: allocId },
          after: {
            id: allocId,
            payment_id: suggestedMatch.payment_id,
            expense_id: expenseId,
            allocation_type: 'payment',
            allocated_cents: allocCents,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setFeedback({
        kind: 'ok',
        text: `Linked ${formatCents(allocCents)} from ${suggestedMatch.payee}.`,
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleExportPacket() {
    if (!exp) return;
    setBusy(true);
    try {
      const built = await session.exportIrsAuditZip({
        taxYear: exp.plan_year,
        label: `${exp.plan_year}_${exp.payee_or_provider}`,
      });
      await saveZipFile(built.filename, built.zipBytes);
      setFeedback({ kind: 'ok', text: `Exported ${built.filename}.` });
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  if (!exp) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="hl-transition inline-flex items-center gap-1.5 rounded px-3 py-1.5 hl-label-sm"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <ArrowLeft size={14} />
          Back to Encounters
        </button>
        <p className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
          Loading encounter record...
        </p>
      </div>
    );
  }

  const hasItemizedProof = Number(exp.has_eob) === 1 || Number(exp.has_itemized_receipt) === 1;
  const hasPaymentProof = Number(exp.has_payment_proof) === 1;
  const isReady = exp.substantiation_grade === 'A';
  const calloutBg = isReady
    ? 'var(--success-container)'
    : exp.substantiation_grade === 'C'
      ? 'var(--error-container)'
      : 'var(--warning-container)';
  const calloutColor = isReady
    ? 'var(--on-success-container)'
    : exp.substantiation_grade === 'C'
      ? 'var(--on-error-container)'
      : 'var(--on-warning-container)';

  const parsedProvenance = parseExpenseProvenanceJson(exp.provenance_json);
  const activeSpan = hoveredField && parsedProvenance?.fieldSpans[hoveredField];
  const previewHighlights: PreviewHighlightBox[] = activeSpan
    ? [{ page: activeSpan.page, bbox: activeSpan.bbox, label: hoveredField ?? undefined }]
    : [];

  return (
    <div className="space-y-5">
      <div
        className="-mx-6 -mt-6 flex flex-wrap items-center justify-between gap-3 px-6 py-3"
        style={{ backgroundColor: 'var(--surface)', borderBottom: '1px solid var(--outline)' }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="hl-transition inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 whitespace-nowrap hl-label-sm"
            style={{
              backgroundColor: 'var(--surface-container-low)',
              border: '1px solid var(--outline)',
              color: 'var(--on-surface)',
            }}
          >
            <ArrowLeft size={14} />
            Back to Encounters
          </button>
          <div className="hidden h-5 w-px sm:block" style={{ backgroundColor: 'var(--outline)' }} />
          <div className="min-w-0">
            <h1 className="truncate hl-headline-md">{exp.payee_or_provider}</h1>
            <p className="truncate tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {formatShortDate(exp.service_start_date)} · {exp.patient_name}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SubstantiationBadge grade={exp.substantiation_grade} onClick={() => onOpenWhy(exp.id)} />
          <button
            type="button"
            onClick={() => onOpenWhy(exp.id)}
            className="hl-transition rounded px-2.5 py-1.5 hl-label-sm"
            style={{ border: '1px solid var(--outline)', backgroundColor: 'var(--surface)' }}
          >
            Why this number
          </button>
          <button
            type="button"
            onClick={onEdit}
            className="hl-transition rounded px-2.5 py-1.5 hl-label-sm"
            style={{ border: '1px solid var(--outline)', backgroundColor: 'var(--surface)' }}
          >
            Edit
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleExportPacket()}
            className="hl-transition inline-flex items-center gap-1.5 rounded px-3 py-1.5 hl-label-sm disabled:opacity-50"
            style={{ border: '1px solid var(--outline)', backgroundColor: 'var(--surface)' }}
          >
            <FolderArchive size={14} />
            Export IRS Packet
          </button>
        </div>
      </div>

      {feedback ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: feedback.kind === 'ok' ? 'var(--success-container)' : 'var(--error-container)',
            color: feedback.kind === 'ok' ? 'var(--on-success-container)' : 'var(--on-error-container)',
          }}
        >
          {feedback.text}
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
        <section
          aria-label="Document proof viewer"
          className="overflow-hidden rounded-lg lg:col-span-6"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          {activeDoc && loadedBlobId === activeDoc.blob_id && docBytes ? (
            <DocumentPreview
              key={activeDoc.blob_id}
              bytes={docBytes}
              mimeType={activeDoc.mime_type}
              fileName={activeDoc.standardized_filename}
              className="h-[520px] rounded-none border-0"
              highlights={previewHighlights}
            />
          ) : (
            <div
              className="flex h-[360px] flex-col items-center justify-center gap-3 p-6 text-center"
              style={{ backgroundColor: 'var(--mat-dark)', color: 'var(--on-mat-dark)' }}
            >
              <p className="text-sm opacity-90">
                {activeDoc
                  ? 'Decrypting document inside Worker...'
                  : 'No proof documents attached to this encounter yet.'}
              </p>
              {!activeDoc ? (
                <button
                  type="button"
                  onClick={() => void handleAttachDoc('eob')}
                  className="hl-transition inline-flex items-center gap-1.5 rounded px-3.5 py-2 text-sm font-medium"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                >
                  <FilePlus2 size={15} />
                  Attach EOB or Receipt
                </button>
              ) : null}
            </div>
          )}

          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
            style={{ borderTop: '1px solid var(--outline)', backgroundColor: 'var(--surface)' }}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {docsQuery.rows.map((d) => {
                const selected = activeDoc?.document_id === d.document_id;
                return (
                  <button
                    key={d.document_id}
                    type="button"
                    onClick={() => setSelectedDocId(d.document_id)}
                    className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                    style={{
                      backgroundColor: selected ? 'var(--primary-container)' : 'var(--surface-container-low)',
                      color: selected ? 'var(--on-primary-container)' : 'var(--on-surface-variant)',
                      border: `1px solid ${selected ? 'var(--primary)' : 'var(--outline)'}`,
                    }}
                  >
                    {DOC_TYPE_LABELS[d.doc_type] ?? d.doc_type}
                  </button>
                );
              })}
              {activeDoc ? (
                <button
                  type="button"
                  onClick={() =>
                    void session
                      .commit('UnlinkDocument', [
                        {
                          op: 'update',
                          table: 'document_links',
                          pk: { id: activeDoc.link_id },
                          after: { deleted_at: new Date().toISOString() },
                        },
                      ])
                      .then(() => {
                        setSelectedDocId(null);
                        setFeedback({ kind: 'ok', text: 'Unlinked document.' });
                      })
                  }
                  title="Unlink active document"
                  className="p-1"
                  style={{ color: 'var(--error)' }}
                >
                  <Trash2 size={14} />
                </button>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5">
              <select
                value={docType}
                onChange={(e) => setDocType(e.target.value as typeof docType)}
                className="px-2 py-1 hl-label-sm"
              >
                <option value="eob">EOB</option>
                <option value="itemized_receipt">Receipt</option>
                <option value="payment_proof">Payment proof</option>
                <option value="lmn">LMN</option>
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleAttachDoc()}
                className="hl-transition inline-flex items-center gap-1 rounded px-2.5 py-1 hl-label-sm"
                style={{
                  backgroundColor: 'var(--surface-container-low)',
                  border: '1px solid var(--outline)',
                  color: 'var(--on-surface)',
                }}
              >
                <FilePlus2 size={13} />
                Attach
              </button>
            </div>
          </div>

          {activeDoc && activeDoc.doc_type === 'payment_proof' && activeDoc.documented_amount_cents === null ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
              style={{
                backgroundColor: 'var(--warning-container)',
                color: 'var(--on-warning-container)',
                borderTop: '1px solid var(--outline)',
              }}
            >
              <span>Confirm documented dollar amount on this payment proof:</span>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  inputMode="decimal"
                  value={confirmAmt || centsToDollarsInput(Number(exp.effective_obligation_cents))}
                  onChange={(e) => setConfirmAmt(e.target.value)}
                  className="w-24 px-2 py-1 text-right tabular-nums"
                />
                <button
                  type="button"
                  onClick={() => void handleConfirmDocAmount()}
                  className="hl-transition rounded px-2.5 py-1 hl-label-sm"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                >
                  Confirm
                </button>
              </div>
            </div>
          ) : null}
        </section>

        <div className="flex flex-col gap-4 lg:col-span-6">
          <div
            className="flex items-start gap-2.5 rounded-lg p-4 text-sm"
            style={{ backgroundColor: calloutBg, color: calloutColor, border: '1px solid var(--outline)' }}
          >
            {isReady ? (
              <CheckCircle2 size={18} className="mt-0.5 shrink-0" />
            ) : exp.substantiation_grade === 'C' ? (
              <AlertTriangle size={18} className="mt-0.5 shrink-0" />
            ) : (
              <Info size={18} className="mt-0.5 shrink-0" />
            )}
            <div>
              <div className="font-semibold">
                {isReady
                  ? 'Audit-Ready (Grade A)'
                  : exp.substantiation_grade === 'C'
                    ? 'Missing required documentation (Grade C)'
                    : 'Needs proof or confirmation (Grade B)'}
              </div>
              <p className="mt-0.5 hl-body-sm">
                {isReady
                  ? 'Itemized documentation and confirmed payment proof are attached for IRS Pub 969 export.'
                  : !hasItemizedProof
                    ? 'Attach an itemized EOB or receipt showing service date, provider, and charge.'
                    : 'Attach or confirm a payment proof matching your out-of-pocket responsibility to upgrade to Audit-Ready.'}
              </p>
            </div>
          </div>

          <section
            className="flex flex-col gap-3 rounded-lg p-5"
            style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="hl-headline-md">Audit-Ready Checklist</h2>
              <span className="hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
                IRS Pub 969
              </span>
            </div>

            <div
              className="flex items-center justify-between gap-3 rounded-lg p-3.5"
              style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {hasItemizedProof ? (
                  <CheckCircle2 size={18} style={{ color: 'var(--success)' }} className="shrink-0" />
                ) : (
                  <Clock size={18} style={{ color: 'var(--warning)' }} className="shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="text-sm font-medium">1. Itemized EOB or Receipt</div>
                  <div className="truncate hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                    {hasItemizedProof
                      ? docsQuery.rows.find((d) => d.doc_type === 'eob' || d.doc_type === 'itemized_receipt')
                          ?.standardized_filename ?? 'Attached'
                      : 'Upload itemized proof to substantiate medical necessity'}
                  </div>
                </div>
              </div>
              {hasItemizedProof ? (
                <span className="hl-label-sm whitespace-nowrap" style={{ color: 'var(--success)' }}>
                  Complete
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleAttachDoc('itemized_receipt')}
                  className="hl-transition rounded px-2.5 py-1 hl-label-sm whitespace-nowrap"
                  style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                >
                  Attach
                </button>
              )}
            </div>

            <div
              className="flex flex-col gap-2.5 rounded-lg p-3.5"
              style={{
                backgroundColor: 'var(--surface)',
                border: `1px solid ${suggestedMatch ? 'var(--primary)' : 'var(--outline)'}`,
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  {hasPaymentProof && unpaidBalance === 0 ? (
                    <CheckCircle2 size={18} style={{ color: 'var(--success)' }} />
                  ) : (
                    <Clock size={18} style={{ color: 'var(--warning)' }} />
                  )}
                  <span className="text-sm font-medium tabular-nums">
                    2. Payment Proof ({formatCents(Number(exp.effective_obligation_cents))})
                  </span>
                </div>
                <span
                  className="hl-label-sm"
                  style={{
                    color: hasPaymentProof && unpaidBalance === 0 ? 'var(--success)' : 'var(--warning)',
                  }}
                >
                  {hasPaymentProof && unpaidBalance === 0 ? 'Complete' : 'Action needed'}
                </span>
              </div>

              {linkedPaymentsQuery.rows.map((p) => (
                <div key={p.allocation_id} className="flex items-center justify-between pl-7 hl-body-sm">
                  <span style={{ color: 'var(--on-surface-variant)' }}>
                    {p.payee} {p.card_last4 ? `··${p.card_last4}` : ''} · {formatShortDate(p.payment_date)}
                  </span>
                  <span className="tabular-nums font-medium">{formatCents(Number(p.allocated_cents))}</span>
                </div>
              ))}

              {suggestedMatch ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded p-3"
                  style={{
                    backgroundColor: 'var(--primary-container)',
                    color: 'var(--on-primary-container)',
                  }}
                >
                  <div className="min-w-0">
                    <div className="hl-label-sm font-semibold">Suggested Match</div>
                    <div className="tabular-nums hl-body-sm">
                      {suggestedMatch.payee} {suggestedMatch.card_last4 ? `··${suggestedMatch.card_last4}` : ''} ·{' '}
                      {formatShortDate(suggestedMatch.payment_date)} ·{' '}
                      {formatCents(Math.min(Number(suggestedMatch.unallocated_cents), unpaidBalance))}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleLinkSuggestedPayment()}
                    className="hl-transition rounded px-3 py-1.5 hl-label-sm whitespace-nowrap"
                    style={{ backgroundColor: 'var(--primary)', color: 'var(--on-primary)' }}
                  >
                    Link Payment
                  </button>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pl-7 hl-body-sm">
                <button
                  type="button"
                  onClick={onOpenPayments}
                  className="underline underline-offset-2"
                  style={{ color: 'var(--on-surface-variant)' }}
                >
                  Record or manage payment
                </button>
                {!hasPaymentProof ? (
                  <button
                    type="button"
                    onClick={() => void handleAttachDoc('payment_proof')}
                    className="underline underline-offset-2"
                    style={{ color: 'var(--primary)' }}
                  >
                    Attach proof receipt
                  </button>
                ) : null}
              </div>
            </div>

            <div
              className="flex flex-col gap-2.5 rounded-lg p-3.5"
              style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
            >
              <div className="flex items-center gap-2.5">
                <Wallet size={17} style={{ color: 'var(--on-surface-variant)' }} />
                <span className="text-sm font-medium">3. HSA Reimbursement Status</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div
                  className="rounded p-3"
                  style={{
                    backgroundColor: 'var(--primary-container)',
                    border: '1px solid var(--primary)',
                    color: 'var(--on-primary-container)',
                  }}
                >
                  <div className="hl-label-sm font-semibold">Hold in HSA Bank</div>
                  <div className="mt-0.5 tabular-nums hl-body-sm">
                    {formatCents(Number(exp.available_to_reimburse_cents))} available
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onOpenHsa}
                  className="hl-transition rounded p-3 text-left"
                  style={{
                    backgroundColor: 'var(--surface-container-low)',
                    border: '1px solid var(--outline)',
                    color: 'var(--on-surface)',
                  }}
                >
                  <div className="hl-label-sm font-semibold">Link Distribution</div>
                  <div className="mt-0.5 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                    {formatCents(Number(exp.net_hsa_reimbursed_cents) + Number(exp.paid_with_hsa_cents))} reimbursed
                  </div>
                </button>
              </div>
            </div>
          </section>

          <section
            className="flex flex-col gap-4 rounded-lg p-5"
            style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
          >
            <div className="flex items-center justify-between">
              <h2 className="hl-headline-md">Financial & Claim Breakdown</h2>
              {exp.canonical_claim_number ? (
                <span
                  className="tabular-nums hl-label-sm"
                  style={{ color: 'var(--on-surface-variant)' }}
                  onMouseEnter={() => setHoveredField('claimId')}
                  onMouseLeave={() => setHoveredField(null)}
                >
                  Claim #{exp.canonical_claim_number}
                </span>
              ) : null}
            </div>

            <div
              className="grid grid-cols-2 gap-3 rounded-lg p-3.5 tabular-nums sm:grid-cols-4"
              style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
            >
              <div
                onMouseEnter={() => setHoveredField('billedCents')}
                onMouseLeave={() => setHoveredField(null)}
                className="rounded p-1"
              >
                <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>Billed</div>
                <div className="mt-0.5 hl-title-md">
                  {exp.billed_cents !== null ? formatCents(Number(exp.billed_cents)) : 'n/a'}
                </div>
              </div>
              <div
                onMouseEnter={() => setHoveredField('allowedCents')}
                onMouseLeave={() => setHoveredField(null)}
                className="rounded p-1"
              >
                <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>Allowed</div>
                <div className="mt-0.5 hl-title-md">
                  {exp.allowed_cents !== null ? formatCents(Number(exp.allowed_cents)) : 'n/a'}
                </div>
              </div>
              <div
                onMouseEnter={() => setHoveredField('insurancePaidCents')}
                onMouseLeave={() => setHoveredField(null)}
                className="rounded p-1"
              >
                <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>Plan Paid</div>
                <div className="mt-0.5 hl-title-md">
                  {exp.insurance_paid_cents !== null
                    ? formatCents(Number(exp.insurance_paid_cents))
                    : 'n/a'}
                </div>
              </div>
              <div
                onMouseEnter={() => setHoveredField('patientResponsibilityCents')}
                onMouseLeave={() => setHoveredField(null)}
                className="rounded p-1"
              >
                <div className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>Patient Resp.</div>
                <div className="mt-0.5 hl-title-md" style={{ color: 'var(--primary)' }}>
                  {formatCents(Number(exp.effective_obligation_cents))}
                </div>
              </div>
            </div>
            {parsedProvenance ? (
              <p className="hl-caption-xs" style={{ color: 'var(--on-surface-variant)' }}>
                Hover a breakdown field to highlight its source span · {parsedProvenance.ocrEngineVersion} ·{' '}
                {parsedProvenance.parserVersion}
              </p>
            ) : null}

            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <div className="hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  Service & Category
                </div>
                <div className="mt-0.5">
                  {exp.description || (EXPENSE_CATEGORY_LABELS[exp.category] ?? exp.category)}
                </div>
              </div>
              <div>
                <div className="hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
                  HSA Eligibility
                </div>
                <div className="mt-0.5">{exp.hsa_eligibility.replaceAll('_', ' ')}</div>
              </div>
            </div>
          </section>

          <ExpenseSubrecordsSection
            expenseId={exp.id}
            baseObligationCents={Number(exp.base_obligation_cents)}
            onArchived={onBack}
            onFeedback={setFeedback}
          />
        </div>
      </div>
    </div>
  );
}
