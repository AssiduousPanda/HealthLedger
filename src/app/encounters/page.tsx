'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileUp,
  Link2,
  Plus,
  Search,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { DocumentPreview } from '@/components/documents/DocumentPreview';
import {
  EncounterLedgerHeader,
  EncounterLedgerRow,
  deriveEncounterHsaStatus,
} from '@/components/encounters/EncounterLedgerRow';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { parsePaymentReceiptText } from '@/lib/ai/eobParser';
import { extractTextFromPdfBytes } from '@/lib/ai/pdfExtract';
import {
  CATEGORY_LABELS,
  DOC_TYPE_LABELS,
  STATUS_LABELS,
  formatCurrency,
  formatDate,
  triggerBlobDownload,
} from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  createPaymentAllocation,
  deleteEncounter,
  deletePaymentAllocation,
  downloadAndDecryptDocument,
  listDecryptedDocuments,
  listDecryptedEncounters,
  listDecryptedPayments,
  listPaymentAllocations,
  markEncounterPaidStandingRule,
  updateEncryptedDocumentEncounterLink,
  updateEncryptedDocumentPaymentLink,
  updateEncryptedDocumentType,
  uploadEncryptedDocument,
  upsertEncryptedEncounter,
  upsertEncryptedPayment,
  type UpsertEncounterInput,
} from '@/lib/vault/records';
import { providerSimilarityScore } from '@/lib/vault/visitMatcher';
import type {
  ClinicalEncounter,
  DocumentType,
  EncounterCategory,
  EncryptedDocument,
  LmnRequired,
  ManualStatusOverride,
  PaymentAllocationRow,
  PaymentTransaction,
  RelationshipType,
} from '@/types/database';

const DEFAULT_FORM = (): UpsertEncounterInput => {
  const today = new Date().toISOString().slice(0, 10);
  return {
    plan_year: Number(today.slice(0, 4)),
    service_date: today,
    patient_name: '',
    relationship: 'self',
    provider: '',
    provider_address: '',
    category: 'doctor_clinic',
    is_preventive: false,
    cpt_codes: '',
    diagnosis_codes: '',
    service_description: '',
    visit_summary: '',
    claim_id: '',
    billed_amount: null,
    allowed_amount: null,
    insurance_paid: null,
    deductible_applied: null,
    coinsurance_applied: null,
    copay_applied: null,
    patient_responsibility: 0,
    hsa_eligible: true,
    reimbursed_elsewhere: 0,
    other_reimbursement_source: '',
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    manual_status_override: null,
    is_historical_backfill: false,
    include_in_plan_simulator: true,
  };
};

export default function EncountersPage() {
  const router = useRouter();
  const { household, dek, hmacKey } = useVault();
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [documents, setDocuments] = useState<EncryptedDocument[]>([]);
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [allocations, setAllocations] = useState<PaymentAllocationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [gradeFilter, setGradeFilter] = useState<string>('all');

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [form, setForm] = useState<UpsertEncounterInput>(DEFAULT_FORM);
  const [saving, setSaving] = useState(false);

  // Encounter Detail View state
  const [detailEncounter, setDetailEncounter] = useState<ClinicalEncounter | null>(null);
  const [linkPaymentId, setLinkPaymentId] = useState('');
  const [linkAmount, setLinkAmount] = useState('');
  const [linkingBusy, setLinkingBusy] = useState(false);
  const [detailActiveDocId, setDetailActiveDocId] = useState<string | null>(null);
  const [detailPreviewBytes, setDetailPreviewBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [detailPreviewMime, setDetailPreviewMime] = useState('');
  const [detailPreviewTitle, setDetailPreviewTitle] = useState('');
  const [detailPreviewLoading, setDetailPreviewLoading] = useState(false);
  const [detailReturnTo, setDetailReturnTo] = useState<'encounters' | 'dashboard'>('encounters');
  const detailAttachInputRef = useRef<HTMLInputElement | null>(null);
  const detailQueryHandledRef = useRef(false);

  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const [attachDocType, setAttachDocType] = useState<DocumentType>('eob');
  const [attachingDoc, setAttachingDoc] = useState(false);
  const [updatingDocId, setUpdatingDocId] = useState<string | null>(null);
  const [moveTargetEncounterId, setMoveTargetEncounterId] = useState('');

  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerBytes, setViewerBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [viewerMime, setViewerMime] = useState('');
  const [viewerTitle, setViewerTitle] = useState('');

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [encList, docList, payList, allocList] = await Promise.all([
        listDecryptedEncounters(supabase, ctx),
        listDecryptedDocuments(supabase, ctx),
        listDecryptedPayments(supabase, ctx),
        listPaymentAllocations(supabase, household.id),
      ]);
      setEncounters(encList);
      setDocuments(docList);
      setPayments(payList);
      setAllocations(allocList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load encounters');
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

  const paymentsById = useMemo(() => {
    const map = new Map<string, PaymentTransaction>();
    for (const p of payments) map.set(p.id, p);
    return map;
  }, [payments]);

  const allocatedByPaymentId = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of allocations) {
      map.set(a.payment_id, (map.get(a.payment_id) ?? 0) + a.allocated_amount);
    }
    return map;
  }, [allocations]);

  const allocationsByEncounterId = useMemo(() => {
    const map = new Map<string, Array<PaymentAllocationRow & { payment?: PaymentTransaction }>>();
    for (const a of allocations) {
      const entry = { ...a, payment: paymentsById.get(a.payment_id) };
      const list = map.get(a.encounter_id);
      if (list) list.push(entry);
      else map.set(a.encounter_id, [entry]);
    }
    return map;
  }, [allocations, paymentsById]);

  const docsByEncounterId = useMemo(() => {
    const map = new Map<string, EncryptedDocument[]>();
    for (const doc of documents) {
      if (!doc.encounter_id) continue;
      const existing = map.get(doc.encounter_id);
      if (existing) existing.push(doc);
      else map.set(doc.encounter_id, [doc]);
    }
    return map;
  }, [documents]);

  const docsByPaymentId = useMemo(() => {
    const map = new Map<string, EncryptedDocument[]>();
    for (const doc of documents) {
      if (!doc.payment_id) continue;
      const existing = map.get(doc.payment_id);
      if (existing) existing.push(doc);
      else map.set(doc.payment_id, [doc]);
    }
    return map;
  }, [documents]);

  const allDocsByEncounterId = useMemo(() => {
    const map = new Map<string, EncryptedDocument[]>();
    for (const enc of encounters) {
      const combined = new Map<string, EncryptedDocument>();
      for (const d of docsByEncounterId.get(enc.id) ?? []) {
        combined.set(d.id, d);
      }
      for (const alloc of allocationsByEncounterId.get(enc.id) ?? []) {
        for (const pd of docsByPaymentId.get(alloc.payment_id) ?? []) {
          combined.set(pd.id, pd);
        }
      }
      map.set(enc.id, Array.from(combined.values()));
    }
    return map;
  }, [allocationsByEncounterId, docsByEncounterId, docsByPaymentId, encounters]);

  const attachedDocsForModal = useMemo(() => {
    if (!form.id) return [];
    return docsByEncounterId.get(form.id) ?? [];
  }, [docsByEncounterId, form.id]);

  async function handlePreviewDocument(doc: EncryptedDocument) {
    if (!dek) return;
    setViewerLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { bytes, mimeType } = await downloadAndDecryptDocument(supabase, dek, doc);
      setViewerMime(mimeType);
      setViewerTitle(doc.original_filename || doc.standardized_filename);
      setViewerBytes(bytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to decrypt attached document');
    } finally {
      setViewerLoading(false);
    }
  }

  async function handleDownloadDocument(doc: EncryptedDocument) {
    if (!dek) return;
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { bytes, mimeType } = await downloadAndDecryptDocument(supabase, dek, doc);
      triggerBlobDownload(
        new Blob([bytes], { type: mimeType }),
        doc.original_filename || doc.standardized_filename,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download attached document');
    }
  }

  async function selectDetailDocument(doc: EncryptedDocument) {
    if (!dek) return;
    setDetailActiveDocId(doc.id);
    setMoveTargetEncounterId('');
    setDetailPreviewLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { bytes, mimeType } = await downloadAndDecryptDocument(supabase, dek, doc);
      setDetailPreviewBytes(bytes);
      setDetailPreviewMime(mimeType);
      setDetailPreviewTitle(doc.original_filename || doc.standardized_filename);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to decrypt encounter document');
    } finally {
      setDetailPreviewLoading(false);
    }
  }

  function openDetail(enc: ClinicalEncounter, origin?: 'encounters' | 'dashboard') {
    const nextOrigin = origin ?? (detailEncounter ? detailReturnTo : 'encounters');
    setDetailReturnTo(nextOrigin);
    setDetailEncounter(enc);
    setLinkPaymentId('');
    setLinkAmount(
      enc.substantiation.hsa_reimbursable_remaining > 0
        ? String(enc.substantiation.hsa_reimbursable_remaining)
        : String(enc.patient_responsibility || ''),
    );
    const linked = allDocsByEncounterId.get(enc.id) ?? [];
    setDetailPreviewBytes(null);
    setDetailPreviewMime('');
    setDetailPreviewTitle('');
    setDetailActiveDocId(null);
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams();
      params.set('detail', enc.id);
      if (nextOrigin === 'dashboard') {
        params.set('from', 'dashboard');
      }
      window.history.replaceState(null, '', `/encounters?${params.toString()}`);
    }
    if (linked.length > 0) {
      void selectDetailDocument(linked[0]);
    }
  }

  useEffect(() => {
    if (loading || encounters.length === 0 || detailQueryHandledRef.current) return;
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const detailId = params.get('detail');
    if (!detailId) return;
    const origin = params.get('from') === 'dashboard' ? 'dashboard' : 'encounters';
    const target = encounters.find((e) => e.id === detailId);
    if (!target) return;
    detailQueryHandledRef.current = true;
    const timer = setTimeout(() => {
      openDetail(target, origin);
    }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [encounters, loading]);

  async function handleLinkPaymentToVisit(e: React.FormEvent, enc: ClinicalEncounter) {
    e.preventDefault();
    if (!household || !linkPaymentId) return;
    const amt = Number(linkAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setError('Enter a positive dollar amount to allocate.');
      return;
    }

    const pay = paymentsById.get(linkPaymentId);
    if (!pay) return;
    const alreadyAllocated = allocatedByPaymentId.get(pay.id) ?? 0;
    const remaining = Math.max(0, Math.round((pay.total_paid - alreadyAllocated) * 100) / 100);
    if (amt > remaining + 0.01) {
      setError(`Only $${remaining.toFixed(2)} remains unallocated on this payment.`);
      return;
    }

    setLinkingBusy(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await createPaymentAllocation(supabase, household.id, {
        payment_id: pay.id,
        encounter_id: enc.id,
        allocation_type: 'payment',
        allocated_amount: Math.round(amt * 100) / 100,
      });
      setLinkPaymentId('');
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to link payment to visit');
    } finally {
      setLinkingBusy(false);
    }
  }

  async function handleUnlinkDocumentFromEncounter(
    doc: EncryptedDocument,
    currentEncounterId: string,
  ) {
    if (!household) return;
    setUpdatingDocId(doc.id);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await updateEncryptedDocumentEncounterLink(supabase, household.id, doc.id, null);
      const remaining = (allDocsByEncounterId.get(currentEncounterId) ?? []).filter(
        (d) => d.id !== doc.id,
      );
      setDocuments((prev) =>
        prev.map((d) => (d.id === doc.id ? { ...d, encounter_id: null } : d)),
      );
      if (detailActiveDocId === doc.id) {
        if (remaining.length > 0) {
          void selectDetailDocument(remaining[0]);
        } else {
          setDetailActiveDocId(null);
          setDetailPreviewBytes(null);
          setDetailPreviewMime('');
          setDetailPreviewTitle('');
        }
      }
      setNotice(
        `Unlinked "${doc.original_filename || doc.standardized_filename}" from this encounter. The encrypted file remains safe in Documents.`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlink document');
    } finally {
      setUpdatingDocId(null);
    }
  }

  async function handleMoveDocumentToEncounter(
    doc: EncryptedDocument,
    currentEncounterId: string,
    targetEncounterId: string,
  ) {
    if (!household || !targetEncounterId || targetEncounterId === currentEncounterId) return;
    const targetEnc = encounters.find((e) => e.id === targetEncounterId);
    setUpdatingDocId(doc.id);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await updateEncryptedDocumentEncounterLink(
        supabase,
        household.id,
        doc.id,
        targetEncounterId,
      );
      const remaining = (allDocsByEncounterId.get(currentEncounterId) ?? []).filter(
        (d) => d.id !== doc.id,
      );
      setDocuments((prev) =>
        prev.map((d) => (d.id === doc.id ? { ...d, encounter_id: targetEncounterId } : d)),
      );
      setMoveTargetEncounterId('');
      if (detailActiveDocId === doc.id) {
        if (remaining.length > 0) {
          void selectDetailDocument(remaining[0]);
        } else {
          setDetailActiveDocId(null);
          setDetailPreviewBytes(null);
          setDetailPreviewMime('');
          setDetailPreviewTitle('');
        }
      }
      setNotice(
        targetEnc
          ? `Moved "${doc.original_filename || doc.standardized_filename}" to ${targetEnc.provider} (${formatDate(targetEnc.service_date)}).`
          : `Moved "${doc.original_filename || doc.standardized_filename}" to the selected encounter.`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to move document');
    } finally {
      setUpdatingDocId(null);
    }
  }

  async function handleUnlinkPayment(allocationId: string) {
    if (!household) return;
    setLinkingBusy(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await deletePaymentAllocation(supabase, household.id, allocationId);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlink payment');
    } finally {
      setLinkingBusy(false);
    }
  }

  async function handleMarkPaidStandingRule(enc: ClinicalEncounter) {
    if (!household || !dek || !hmacKey) return;
    setLinkingBusy(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await markEncounterPaidStandingRule(
        supabase,
        { householdId: household.id, dek, hmacKey },
        enc,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark encounter paid');
    } finally {
      setLinkingBusy(false);
    }
  }

  function closeDetail() {
    setDetailEncounter(null);
    setDetailActiveDocId(null);
    setDetailPreviewBytes(null);
    setDetailPreviewMime('');
    setDetailPreviewTitle('');
    setDetailReturnTo('encounters');
    if (typeof window !== 'undefined' && window.location.search.includes('detail=')) {
      window.history.replaceState(null, '', '/encounters');
    }
  }

  function handleBackFromDetail() {
    if (detailReturnTo === 'dashboard') {
      router.push('/');
      return;
    }
    closeDetail();
  }

  async function handleChangeDocumentType(doc: EncryptedDocument, newType: DocumentType) {
    if (!household || doc.doc_type === newType) return;
    setUpdatingDocId(doc.id);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await updateEncryptedDocumentType(supabase, household.id, doc, newType);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update document type');
    } finally {
      setUpdatingDocId(null);
    }
  }

  async function extractAndLinkPaymentFromProof(args: {
    documentId: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    encounter: ClinicalEncounter;
  }): Promise<{
    status: 'created' | 'linked_existing' | 'not_receipt' | 'no_text';
    totalPaid?: number;
    allocAmount?: number;
    paymentDate?: string;
    payee?: string;
  }> {
    if (!household || !dek || !hmacKey) return { status: 'no_text' };

    const lowerName = args.fileName.toLowerCase();
    let rawText = '';
    if (args.mimeType === 'application/pdf' || lowerName.endsWith('.pdf')) {
      const extracted = await extractTextFromPdfBytes(args.bytes);
      rawText = extracted.text ?? '';
    } else if (args.mimeType.startsWith('text/') || lowerName.endsWith('.txt')) {
      rawText = new TextDecoder().decode(args.bytes);
    }
    if (!rawText.trim()) return { status: 'no_text' };

    const receipt = parsePaymentReceiptText(rawText, args.fileName);
    if (!receipt.isPaymentReceipt || !receipt.totalAmount || receipt.totalAmount <= 0) {
      return { status: 'not_receipt' };
    }

    const totalPaid = Math.round(receipt.totalAmount * 100) / 100;
    const paymentDate = receipt.paymentDate || args.encounter.service_date;
    const payee = receipt.payee?.trim() || args.encounter.provider;
    const serial =
      receipt.transactionNumber || receipt.traceNumber || receipt.recordNumber || null;
    const paidWithHsa = /\bhsa\b/i.test(receipt.paymentMethodSummary ?? '');
    const paymentMethod =
      receipt.paymentMethodSummary ||
      (receipt.cardBrand && receipt.cardLast4
        ? `${receipt.cardBrand} ending in ${receipt.cardLast4}`
        : null);

    // Deduplicate against existing payments (exact serial, or same date + amount + payee)
    const existingPayment = payments.find((p) => {
      if (serial && p.receipt_serial && p.receipt_serial.trim() === serial.trim()) {
        return true;
      }
      return (
        p.payment_date === paymentDate &&
        Math.abs(p.total_paid - totalPaid) <= 0.02 &&
        providerSimilarityScore(p.payee, payee) >= 0.45
      );
    });

    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };
    const paymentId = existingPayment
      ? existingPayment.id
      : await upsertEncryptedPayment(supabase, ctx, {
          payment_date: paymentDate,
          payee,
          total_paid: totalPaid,
          payment_method: paymentMethod,
          paid_directly_with_hsa: paidWithHsa,
          receipt_serial: serial,
          payment_status: 'paid',
          import_source: 'inbox_ai',
          notes: receipt.notesSummary || undefined,
        });

    await updateEncryptedDocumentPaymentLink(supabase, household.id, args.documentId, paymentId);

    const alreadyLinkedToThisEnc = allocations.some(
      (a) => a.payment_id === paymentId && a.encounter_id === args.encounter.id,
    );
    let allocAmount = 0;
    if (!alreadyLinkedToThisEnc) {
      const alreadyAllocated = existingPayment ? (allocatedByPaymentId.get(paymentId) ?? 0) : 0;
      const available = Math.max(0, Math.round((totalPaid - alreadyAllocated) * 100) / 100);
      if (available > 0) {
        const unpaid = Math.max(
          0,
          Math.round((args.encounter.patient_responsibility - args.encounter.substantiation.net_paid) * 100) /
            100,
        );
        allocAmount =
          args.encounter.patient_responsibility > 0 && unpaid > 0
            ? Math.min(available, unpaid)
            : available;
        await createPaymentAllocation(supabase, household.id, {
          payment_id: paymentId,
          encounter_id: args.encounter.id,
          allocation_type: 'payment',
          allocated_amount: Math.round(allocAmount * 100) / 100,
        });
      }
    }

    return {
      status: existingPayment ? 'linked_existing' : 'created',
      totalPaid,
      allocAmount,
      paymentDate,
      payee,
    };
  }

  async function handleRecordPaymentFromAttachedDoc(
    doc: EncryptedDocument,
    encounter: ClinicalEncounter,
  ) {
    if (!household || !dek || !hmacKey) return;
    setUpdatingDocId(doc.id);
    setError(null);
    setNotice(null);
    try {
      const bytesToParse =
        detailActiveDocId === doc.id && detailPreviewBytes
          ? detailPreviewBytes
          : (await downloadAndDecryptDocument(getSupabaseBrowserClient(), dek, doc)).bytes;
      const result = await extractAndLinkPaymentFromProof({
        documentId: doc.id,
        fileName: doc.original_filename || doc.standardized_filename,
        mimeType: doc.standardized_filename.toLowerCase().endsWith('.pdf')
          ? 'application/pdf'
          : 'application/octet-stream',
        bytes: bytesToParse,
        encounter,
      });
      await loadData();
      if (result.status === 'created') {
        setNotice(
          `Recorded payment of ${formatCurrency(result.totalPaid ?? 0)} to ${result.payee} (${formatDate(result.paymentDate ?? '')})${
            result.allocAmount ? ` and linked ${formatCurrency(result.allocAmount)} to this visit` : ''
          }.`,
        );
      } else if (result.status === 'linked_existing') {
        setNotice(
          `Matched existing payment of ${formatCurrency(result.totalPaid ?? 0)} to ${result.payee} (${formatDate(result.paymentDate ?? '')})${
            result.allocAmount ? ` and linked ${formatCurrency(result.allocAmount)} to this visit` : ''
          }.`,
        );
      } else {
        setError(
          'Could not automatically detect a payment total in this file. Record or link the payment manually on the left.',
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to extract payment from receipt');
    } finally {
      setUpdatingDocId(null);
    }
  }

  async function handleAttachFileToEncounter(file: File | null, targetEncounter?: ClinicalEncounter) {
    const encId = targetEncounter?.id ?? form.id;
    const svcDate = targetEncounter?.service_date ?? form.service_date;
    if (!file || !encId || !household || !dek || !hmacKey) return;
    setAttachingDoc(true);
    setError(null);
    setNotice(null);
    try {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      const supabase = getSupabaseBrowserClient();
      const uploaded = await uploadEncryptedDocument(
        supabase,
        { householdId: household.id, dek, hmacKey },
        {
          file,
          doc_type: attachDocType,
          date_prefix: svcDate || new Date().toISOString().slice(0, 10),
          encounter_id: encId,
        },
      );

      let receiptSummary: string | null = null;
      if (attachDocType === 'payment_proof' && targetEncounter) {
        try {
          const result = await extractAndLinkPaymentFromProof({
            documentId: uploaded.documentId,
            fileName: file.name,
            mimeType: file.type,
            bytes: rawBytes,
            encounter: targetEncounter,
          });
          if (result.status === 'created') {
            receiptSummary = `Attached receipt, recorded payment of ${formatCurrency(result.totalPaid ?? 0)} to ${result.payee} (${formatDate(result.paymentDate ?? '')})${
              result.allocAmount ? `, and linked ${formatCurrency(result.allocAmount)} to this visit.` : '.'
            }`;
          } else if (result.status === 'linked_existing') {
            receiptSummary = `Attached receipt and linked existing payment of ${formatCurrency(result.totalPaid ?? 0)} to ${result.payee} (${formatDate(result.paymentDate ?? '')}).`;
          } else {
            receiptSummary =
              'Attached payment proof, but could not auto-detect a payment amount. Link or record the payment manually on the left.';
          }
        } catch {
          receiptSummary =
            'Attached payment proof, but automatic receipt parsing failed. Link or record the payment manually on the left.';
        }
      }

      await loadData();
      if (receiptSummary) setNotice(receiptSummary);
      if (detailEncounter && detailEncounter.id === encId) {
        const freshDocs = await listDecryptedDocuments(supabase, {
          householdId: household.id,
          dek,
          hmacKey,
        });
        const newDoc = freshDocs.find((d) => d.id === uploaded.documentId);
        if (newDoc) {
          void selectDetailDocument(newDoc);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to attach document to encounter');
    } finally {
      setAttachingDoc(false);
    }
  }

  const years = useMemo(() => {
    const set = new Set(encounters.map((e) => e.plan_year));
    return Array.from(set).sort((a, b) => b - a);
  }, [encounters]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return encounters.filter((e) => {
      if (yearFilter !== 'all' && String(e.plan_year) !== yearFilter) return false;
      if (gradeFilter !== 'all' && e.substantiation.substantiation_grade !== gradeFilter)
        return false;
      if (!q) return true;
      return (
        e.provider.toLowerCase().includes(q) ||
        e.patient_name.toLowerCase().includes(q) ||
        e.service_description.toLowerCase().includes(q) ||
        (e.claim_id ?? '').toLowerCase().includes(q)
      );
    });
  }, [encounters, gradeFilter, search, yearFilter]);

  function openNew() {
    setForm(DEFAULT_FORM());
    setDrawerOpen(true);
  }

  function openEdit(enc: ClinicalEncounter) {
    setForm({
      id: enc.id,
      plan_year: enc.plan_year,
      service_date: enc.service_date,
      patient_name: enc.patient_name,
      relationship: enc.relationship,
      provider: enc.provider,
      provider_address: enc.provider_address,
      category: enc.category,
      is_preventive: enc.is_preventive,
      cpt_codes: enc.cpt_codes,
      diagnosis_codes: enc.diagnosis_codes,
      service_description: enc.service_description,
      visit_summary: enc.visit_summary,
      claim_id: enc.claim_id ?? '',
      billed_amount: enc.billed_amount,
      allowed_amount: enc.allowed_amount,
      insurance_paid: enc.insurance_paid,
      deductible_applied: enc.deductible_applied,
      coinsurance_applied: enc.coinsurance_applied,
      copay_applied: enc.copay_applied,
      patient_responsibility: enc.patient_responsibility,
      hsa_eligible: enc.hsa_eligible,
      reimbursed_elsewhere: enc.reimbursed_elsewhere,
      other_reimbursement_source: enc.other_reimbursement_source ?? '',
      taken_as_itemized_deduction: enc.taken_as_itemized_deduction,
      lmn_required: enc.lmn_required,
      manual_status_override: enc.manual_status_override,
      is_historical_backfill: enc.is_historical_backfill,
      include_in_plan_simulator: enc.include_in_plan_simulator,
    });
    setDrawerOpen(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) return;
    setSaving(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await upsertEncryptedEncounter(supabase, { householdId: household.id, dek, hmacKey }, form);
      setDrawerOpen(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save encounter');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    if (!household || !window.confirm('Delete this clinical encounter and its allocations?')) return;
    try {
      const supabase = getSupabaseBrowserClient();
      await deleteEncounter(supabase, household.id, id);
      if (detailEncounter?.id === id) {
        closeDetail();
      }
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete encounter');
    }
  }

  const detailList = useMemo(() => {
    if (detailReturnTo === 'dashboard') return encounters;
    if (detailEncounter && filtered.some((e) => e.id === detailEncounter.id)) {
      return filtered;
    }
    return encounters;
  }, [detailEncounter, detailReturnTo, encounters, filtered]);

  const detailIndex = useMemo(() => {
    if (!detailEncounter) return -1;
    return detailList.findIndex((e) => e.id === detailEncounter.id);
  }, [detailEncounter, detailList]);

  const prevDetailEncounter = detailIndex > 0 ? detailList[detailIndex - 1] : null;
  const nextDetailEncounter =
    detailIndex >= 0 && detailIndex < detailList.length - 1 ? detailList[detailIndex + 1] : null;

  useEffect(() => {
    if (!detailEncounter || drawerOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (e.key === 'ArrowLeft' && prevDetailEncounter) {
        e.preventDefault();
        openDetail(prevDetailEncounter, detailReturnTo);
      } else if (e.key === 'ArrowRight' && nextDetailEncounter) {
        e.preventDefault();
        openDetail(nextDetailEncounter, detailReturnTo);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleBackFromDetail();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailEncounter, drawerOpen, detailReturnTo, prevDetailEncounter, nextDetailEncounter]);

  return (
    <AppShell flush>
      {!detailEncounter ? (
        <div className="flex flex-1 flex-col bg-white">
          <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] px-4 py-5 sm:px-7">
            <div>
              <h1 className="text-2xl font-bold text-[#0F172A]">Clinical encounters</h1>
              <p className="mt-0.5 text-sm text-[#475569]">
                Client-side encrypted encounters with derived HSA substantiation grades.
              </p>
            </div>
            <button
              type="button"
              onClick={openNew}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
            >
              <Plus className="h-4 w-4" />
              New encounter
            </button>
          </header>

          {/* Flush Filter Bar */}
          <div className="flex flex-wrap items-center gap-3 border-b border-[#E2E6EC] bg-[#EEF1F4] px-4 py-3 sm:px-7">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#475569]" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search decrypted provider, patient, service, claim..."
                className="w-full rounded-lg border border-[#E2E6EC] bg-white py-2 pl-9 pr-3 text-sm focus:border-[#0F5132] focus:outline-none"
              />
            </div>
            <select
              value={yearFilter}
              onChange={(e) => setYearFilter(e.target.value)}
              className="rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
            >
              <option value="all">All plan years</option>
              {years.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
            </select>
            <select
              value={gradeFilter}
              onChange={(e) => setGradeFilter(e.target.value)}
              className="rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
            >
              <option value="all">All grades</option>
              <option value="A">Grade A</option>
              <option value="B">Grade B</option>
              <option value="C">Grade C</option>
            </select>
          </div>

          {error && (
            <div className="border-b border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C] sm:px-7">
              {error}
            </div>
          )}

          {notice && (
            <div className="flex items-center justify-between gap-3 border-b border-[#BBF7D0] bg-[#ECFDF5] px-4 py-2.5 text-sm text-[#0F5132] sm:px-7">
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="text-[#0F5132] hover:opacity-75"
                aria-label="Dismiss notice"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          <div className="flex-1">
            {loading ? (
              <div className="px-4 py-6 text-sm text-[#475569] sm:px-7">
                Decrypting encounters...
              </div>
            ) : filtered.length === 0 ? (
              <div className="px-4 py-6 text-sm text-[#475569] sm:px-7">
                No encounters match the current filters.
              </div>
            ) : (
              <div>
                <EncounterLedgerHeader />
                {filtered.map((enc) => (
                  <EncounterLedgerRow
                    key={enc.id}
                    encounter={enc}
                    onSelect={() => openDetail(enc)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (() => {
        const liveEncounter =
          encounters.find((e) => e.id === detailEncounter.id) ?? detailEncounter;
        const hsaStatus = deriveEncounterHsaStatus(liveEncounter);
        const linked = allDocsByEncounterId.get(liveEncounter.id) ?? [];
        const activeDetailDoc = linked.find((d) => d.id === detailActiveDocId) ?? null;
        const linkedPayments = allocationsByEncounterId.get(liveEncounter.id) ?? [];
        const candidatePayments = payments
          .map((p) => {
            const used = allocatedByPaymentId.get(p.id) ?? 0;
            const remaining = Math.round((p.total_paid - used) * 100) / 100;
            const sameOrCloseDate = p.payment_date >= liveEncounter.service_date ? 1 : 0;
            const provScore = providerSimilarityScore(p.payee, liveEncounter.provider);
            return { payment: p, remaining, affinity: provScore * 2 + sameOrCloseDate };
          })
          .filter((x) => x.remaining > 0.009)
          .sort((a, b) => b.affinity - a.affinity || b.payment.payment_date.localeCompare(a.payment.payment_date));
        return (
          <div className="flex min-h-dvh flex-1 flex-col bg-white">
            {/* Sticky flush detail toolbar with Back button + Prev/Next stepper */}
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E6EC] bg-[#EEF1F4] px-4 py-3 sm:px-7">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleBackFromDetail}
                  className="hl-transition inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F7F8F9]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {detailReturnTo === 'dashboard' ? 'Back to Dashboard' : 'Back to Encounters'}
                </button>

                {detailList.length > 1 && detailIndex >= 0 && (
                  <div className="inline-flex items-center overflow-hidden rounded-lg border border-[#E2E6EC] bg-white">
                    <button
                      type="button"
                      disabled={!prevDetailEncounter}
                      onClick={() =>
                        prevDetailEncounter && openDetail(prevDetailEncounter, detailReturnTo)
                      }
                      title="Previous encounter (Left arrow)"
                      aria-label="Previous encounter"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Prev
                    </button>
                    <span className="border-x border-[#E2E6EC] px-2.5 py-1.5 text-xs tabular-nums text-[#475569]">
                      {detailIndex + 1} of {detailList.length}
                    </span>
                    <button
                      type="button"
                      disabled={!nextDetailEncounter}
                      onClick={() =>
                        nextDetailEncounter && openDetail(nextDetailEncounter, detailReturnTo)
                      }
                      title="Next encounter (Right arrow)"
                      aria-label="Next encounter"
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openEdit(liveEncounter)}
                  className="hl-transition rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F7F8F9]"
                >
                  Edit encounter
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(liveEncounter.id)}
                  aria-label="Delete encounter"
                  title="Delete encounter"
                  className="hl-transition inline-flex items-center gap-1 rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#B91C1C]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </button>
              </div>
            </div>

            {error && (
              <div className="border-b border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C] sm:px-7">
                {error}
              </div>
            )}

            {notice && (
              <div className="flex items-center justify-between gap-3 border-b border-[#BBF7D0] bg-[#ECFDF5] px-4 py-2.5 text-sm text-[#0F5132] sm:px-7">
                <span>{notice}</span>
                <button
                  type="button"
                  onClick={() => setNotice(null)}
                  className="text-[#0F5132] hover:opacity-75"
                  aria-label="Dismiss notice"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] px-4 py-4 sm:px-7">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-xl font-bold text-[#0F172A]">
                    {liveEncounter.provider}
                  </h1>
                  <span className="rounded-full bg-[#EEF1F4] px-2.5 py-0.5 text-xs font-medium text-[#0F172A]">
                    {CATEGORY_LABELS[liveEncounter.category]}
                  </span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      liveEncounter.substantiation.substantiation_grade === 'A'
                        ? 'bg-[#D1FAE5] text-[#065F46]'
                        : liveEncounter.substantiation.substantiation_grade === 'B'
                          ? 'bg-[#FEF3C7] text-[#92400E]'
                          : 'bg-[#FEE2E2] text-[#B91C1C]'
                    }`}
                  >
                    Grade {liveEncounter.substantiation.substantiation_grade}
                  </span>
                  {liveEncounter.claim_id && (
                    <span className="rounded bg-[#F7F8F9] px-2 py-0.5 text-xs tabular-nums text-[#475569]">
                      Claim #{liveEncounter.claim_id}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-[#475569]">
                  Service date: {formatDate(liveEncounter.service_date)} · Patient:{' '}
                  {liveEncounter.patient_name || 'Household member'} ({liveEncounter.relationship}) · Status:{' '}
                  {STATUS_LABELS[liveEncounter.substantiation.derived_encounter_status]} ·{' '}
                  {linked.length} {linked.length === 1 ? 'doc' : 'docs'}
                </p>
              </div>
              <span
                className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ${hsaStatus.className}`}
              >
                {hsaStatus.label}
              </span>
            </div>

            <div className="grid flex-1 gap-6 px-4 py-6 sm:px-7 lg:grid-cols-12">
                {/* Left: Summary, Financials & Line Items */}
                <div className="space-y-5 lg:col-span-6">
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Service &amp; Codes
                    </h3>
                    <p className="mt-1 text-sm font-medium text-[#0F172A]">
                      {liveEncounter.service_description}
                    </p>
                    {(liveEncounter.cpt_codes || liveEncounter.diagnosis_codes) && (
                      <p className="mt-1 font-mono text-xs text-[#475569]">
                        {liveEncounter.cpt_codes ? `CPT: ${liveEncounter.cpt_codes} ` : ''}
                        {liveEncounter.diagnosis_codes
                          ? `ICD: ${liveEncounter.diagnosis_codes}`
                          : ''}
                      </p>
                    )}
                  </div>

                  <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Financial Breakdown
                    </h3>
                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Billed</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {liveEncounter.billed_amount !== null
                            ? formatCurrency(liveEncounter.billed_amount)
                            : '—'}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Allowed</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {liveEncounter.allowed_amount !== null
                            ? formatCurrency(liveEncounter.allowed_amount)
                            : '—'}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Insurance paid</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {liveEncounter.insurance_paid !== null
                            ? formatCurrency(liveEncounter.insurance_paid)
                            : '—'}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Patient resp.</dt>
                        <dd className="font-mono font-semibold text-[#0F172A]">
                          {formatCurrency(liveEncounter.patient_responsibility)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Deductible</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {liveEncounter.deductible_applied !== null
                            ? formatCurrency(liveEncounter.deductible_applied)
                            : '—'}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-[#475569]">Coinsurance / Copay</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {formatCurrency(
                            (liveEncounter.coinsurance_applied ?? 0) +
                              (liveEncounter.copay_applied ?? 0),
                          )}
                        </dd>
                      </div>
                      <div className="flex justify-between border-t border-[#E2E6EC] pt-2">
                        <dt className="text-[#475569]">Net paid</dt>
                        <dd className="font-mono text-[#0F172A]">
                          {formatCurrency(liveEncounter.substantiation.net_paid)}
                        </dd>
                      </div>
                      <div className="flex justify-between border-t border-[#E2E6EC] pt-2">
                        <dt className="font-medium text-[#0F5132]">HSA remaining</dt>
                        <dd className="font-mono font-semibold text-[#0F5132]">
                          {formatCurrency(liveEncounter.substantiation.hsa_reimbursable_remaining)}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {/* Linked Payments & Receipts */}
                  <div className="rounded-lg border border-[#E2E6EC] bg-white p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                        Linked Payments &amp; Receipts ({linkedPayments.length})
                      </h3>
                      {liveEncounter.patient_responsibility -
                        liveEncounter.substantiation.net_paid >
                        0.01 && (
                        <button
                          type="button"
                          disabled={linkingBusy}
                          onClick={() => void handleMarkPaidStandingRule(liveEncounter)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#BBF7D0] bg-[#ECFDF5] px-2.5 py-1 text-xs font-medium text-[#0F5132] hover:bg-[#D1FAE5] disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Mark Paid (No Receipt Saved)
                        </button>
                      )}
                    </div>

                    {linkedPayments.length === 0 ? (
                      <p className="text-xs text-[#475569]">
                        No payments linked to this visit yet.
                      </p>
                    ) : (
                      <ul className="space-y-1.5 text-xs">
                        {linkedPayments.map((alloc) => (
                          <li
                            key={alloc.id}
                            className="flex items-center justify-between gap-2 rounded border border-[#E2E6EC] bg-[#F7F8F9] px-3 py-2"
                          >
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[#0F172A]">
                                {alloc.payment?.payee ?? 'Payment'}
                              </p>
                              <p className="text-[11px] text-[#475569]">
                                {alloc.payment ? formatDate(alloc.payment.payment_date) : '—'}
                                {alloc.payment?.payment_method
                                  ? ` · ${alloc.payment.payment_method}`
                                  : ''}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-[#0F5132]">
                                {formatCurrency(alloc.allocated_amount)}
                              </span>
                              <button
                                type="button"
                                disabled={linkingBusy}
                                onClick={() => void handleUnlinkPayment(alloc.id)}
                                title="Unlink payment from this visit"
                                className="rounded border border-[#E2E6EC] p-1 text-[#475569] hover:text-[#B91C1C]"
                              >
                                <Unlink className="h-3 w-3" />
                              </button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}

                    {candidatePayments.length > 0 && (
                      <form
                        onSubmit={(e) => void handleLinkPaymentToVisit(e, liveEncounter)}
                        className="flex flex-wrap items-center gap-2 border-t border-[#E2E6EC] pt-3 text-xs"
                      >
                        <select
                          value={linkPaymentId}
                          onChange={(e) => {
                            const pid = e.target.value;
                            setLinkPaymentId(pid);
                            const chosen = candidatePayments.find((c) => c.payment.id === pid);
                            if (chosen) {
                              const suggested =
                                liveEncounter.substantiation.hsa_reimbursable_remaining > 0
                                  ? Math.min(
                                      chosen.remaining,
                                      liveEncounter.substantiation.hsa_reimbursable_remaining,
                                    )
                                  : chosen.remaining;
                              setLinkAmount(String(Math.round(suggested * 100) / 100));
                            }
                          }}
                          className="min-w-[180px] flex-1 rounded border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
                        >
                          <option value="">Link existing payment...</option>
                          {candidatePayments.map(({ payment, remaining }) => (
                            <option key={payment.id} value={payment.id}>
                              {payment.payment_date} · {payment.payee} (${remaining.toFixed(2)} avail)
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          step="0.01"
                          value={linkAmount}
                          onChange={(e) => setLinkAmount(e.target.value)}
                          placeholder="$"
                          className="w-24 rounded border border-[#E2E6EC] px-2 py-1.5 text-xs tabular-nums"
                        />
                        <button
                          type="submit"
                          disabled={linkingBusy || !linkPaymentId}
                          className="inline-flex items-center gap-1 rounded bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-45"
                        >
                          <Link2 className="h-3.5 w-3.5" />
                          Link
                        </button>
                      </form>
                    )}
                  </div>

                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Line Items &amp; Claim Remarks
                    </h3>
                    {liveEncounter.visit_summary ? (
                      <pre className="mt-1.5 whitespace-pre-wrap rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3 font-mono text-xs leading-relaxed text-[#0F172A]">
                        {liveEncounter.visit_summary}
                      </pre>
                    ) : (
                      <p className="mt-1 text-xs text-[#475569]">
                        No itemized line details recorded. Click Edit encounter to add notes.
                      </p>
                    )}
                  </div>
                </div>

                {/* Right: Attached PDFs & Live Preview */}
                <div className="flex flex-col space-y-3 lg:col-span-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Attached PDFs &amp; Receipts ({linked.length})
                    </h3>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] text-[#475569]">New file:</span>
                      <select
                        value={attachDocType}
                        onChange={(e) => setAttachDocType(e.target.value as DocumentType)}
                        aria-label="Document type for new upload"
                        title="Document type for newly attached file"
                        className="rounded border border-[#E2E6EC] bg-white px-2 py-1 text-xs text-[#0F172A]"
                      >
                        {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                          <option key={k} value={k}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={attachingDoc}
                        onClick={() => detailAttachInputRef.current?.click()}
                        className="inline-flex items-center gap-1 rounded border border-[#E2E6EC] bg-white px-2.5 py-1 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                      >
                        <FileUp className="h-3.5 w-3.5 text-[#0F5132]" />
                        {attachingDoc ? 'Encrypting...' : 'Attach PDF'}
                      </button>
                      <input
                        ref={detailAttachInputRef}
                        type="file"
                        accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.txt"
                        onChange={(e) => {
                          void handleAttachFileToEncounter(
                            e.target.files?.[0] ?? null,
                            liveEncounter,
                          );
                          e.target.value = '';
                        }}
                        className="hidden"
                      />
                    </div>
                  </div>

                  {linked.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {linked.map((doc) => {
                        const active = doc.id === detailActiveDocId;
                        const isDirectEncounterLink = doc.encounter_id === liveEncounter.id;
                        return (
                          <div key={doc.id} className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void selectDetailDocument(doc)}
                              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                                active
                                  ? 'border-[#0F5132] bg-[#0F5132] text-white'
                                  : 'border-[#E2E6EC] bg-[#F7F8F9] text-[#0F172A] hover:bg-[#EEF1F4]'
                              }`}
                            >
                              {doc.original_filename || doc.standardized_filename}
                              {doc.payment_id && !doc.encounter_id ? ' (Receipt)' : ''}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDownloadDocument(doc)}
                              title="Download decrypted file"
                              className="rounded border border-[#E2E6EC] p-1 text-[#475569] hover:text-[#0F172A]"
                            >
                              <Download className="h-3 w-3" />
                            </button>
                            {isDirectEncounterLink && (
                              <button
                                type="button"
                                disabled={updatingDocId === doc.id}
                                onClick={() =>
                                  void handleUnlinkDocumentFromEncounter(doc, liveEncounter.id)
                                }
                                title="Unlink from this encounter (keeps encrypted file in Documents)"
                                aria-label={`Unlink ${doc.original_filename || doc.standardized_filename}`}
                                className="rounded border border-[#E2E6EC] p-1 text-[#475569] hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#B91C1C] disabled:opacity-50"
                              >
                                <Unlink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {activeDetailDoc && (
                    <div className="space-y-2 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-[#0F172A]">
                            {activeDetailDoc.original_filename ||
                              activeDetailDoc.standardized_filename}
                          </p>
                          {activeDetailDoc.payment_id && !activeDetailDoc.encounter_id && (
                            <p className="mt-0.5 text-[11px] text-[#475569]">
                              Attached via a linked payment on the left. Unlink that payment to
                              remove this receipt from this visit.
                            </p>
                          )}
                          {activeDetailDoc.doc_type === 'payment_proof' &&
                            !activeDetailDoc.payment_id && (
                              <div className="mt-1 flex flex-wrap items-center gap-2">
                                <p className="text-[11px] text-[#92400E]">
                                  No payment record linked to this receipt yet.
                                </p>
                                <button
                                  type="button"
                                  disabled={updatingDocId === activeDetailDoc.id}
                                  onClick={() =>
                                    void handleRecordPaymentFromAttachedDoc(
                                      activeDetailDoc,
                                      liveEncounter,
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded border border-[#0F5132] bg-[#0F5132] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#0B3E26] disabled:opacity-50"
                                >
                                  {updatingDocId === activeDetailDoc.id
                                    ? 'Scanning receipt...'
                                    : 'Record & link payment'}
                                </button>
                              </div>
                            )}
                        </div>
                        <label className="flex items-center gap-1.5 whitespace-nowrap text-[#475569]">
                          <span>Document type:</span>
                          <select
                            value={activeDetailDoc.doc_type}
                            disabled={updatingDocId === activeDetailDoc.id}
                            onChange={(e) =>
                              void handleChangeDocumentType(
                                activeDetailDoc,
                                e.target.value as DocumentType,
                              )
                            }
                            aria-label="Document type for selected file"
                            className="rounded border border-[#E2E6EC] bg-white px-2 py-1 text-xs font-medium text-[#0F172A] disabled:opacity-50"
                          >
                            {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                              <option key={k} value={k}>
                                {label}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      {activeDetailDoc.encounter_id === liveEncounter.id && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E6EC] pt-2">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="whitespace-nowrap text-[#475569]">
                              Move to visit:
                            </span>
                            <select
                              value={moveTargetEncounterId}
                              disabled={updatingDocId === activeDetailDoc.id}
                              onChange={(e) => setMoveTargetEncounterId(e.target.value)}
                              aria-label="Move selected document to another encounter"
                              className="min-w-0 flex-1 rounded border border-[#E2E6EC] bg-white px-2 py-1 text-xs text-[#0F172A] disabled:opacity-50"
                            >
                              <option value="">Choose encounter...</option>
                              {encounters
                                .filter((enc) => enc.id !== liveEncounter.id)
                                .map((enc) => (
                                  <option key={enc.id} value={enc.id}>
                                    {enc.service_date} · {enc.provider}
                                    {enc.claim_id ? ` · #${enc.claim_id}` : ''} (
                                    {formatCurrency(enc.patient_responsibility)})
                                  </option>
                                ))}
                            </select>
                            <button
                              type="button"
                              disabled={
                                !moveTargetEncounterId || updatingDocId === activeDetailDoc.id
                              }
                              onClick={() =>
                                void handleMoveDocumentToEncounter(
                                  activeDetailDoc,
                                  liveEncounter.id,
                                  moveTargetEncounterId,
                                )
                              }
                              className="whitespace-nowrap rounded border border-[#E2E6EC] bg-white px-2.5 py-1 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              Move
                            </button>
                          </div>
                          <button
                            type="button"
                            disabled={updatingDocId === activeDetailDoc.id}
                            onClick={() =>
                              void handleUnlinkDocumentFromEncounter(
                                activeDetailDoc,
                                liveEncounter.id,
                              )
                            }
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-[#FECACA] bg-white px-2.5 py-1 text-xs font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50"
                          >
                            <Unlink className="h-3 w-3" />
                            Unlink
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {detailPreviewLoading ? (
                    <div className="flex h-96 items-center justify-center rounded-xl border border-[#E2E6EC] bg-[#F7F8F9] text-xs text-[#475569]">
                      Decrypting attached document...
                    </div>
                  ) : detailPreviewBytes ? (
                    <div className="overflow-hidden rounded-xl border border-[#E2E6EC]">
                      <DocumentPreview
                        bytes={detailPreviewBytes}
                        mimeType={detailPreviewMime}
                        fileName={detailPreviewTitle}
                        className="h-[calc(100dvh-280px)] min-h-[480px]"
                      />
                    </div>
                  ) : (
                    <div className="flex h-64 items-center justify-center rounded-xl border border-dashed border-[#CBD5E1] bg-[#F7F8F9] p-6 text-center text-xs text-[#475569]">
                      No PDF or receipt attached to this encounter yet. Use &ldquo;Attach
                      PDF&rdquo; above to link an EOB or receipt.
                    </div>
                  )}
                </div>
              </div>
            </div>
        );
      })()}

      {/* Create / Edit Modal */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-4">
              <h2 className="text-lg font-semibold text-[#0F172A]">
                {form.id ? 'Edit clinical encounter' : 'New clinical encounter'}
              </h2>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSave} className="mt-5 space-y-4 text-sm">
              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium text-[#0F172A]">Service date</label>
                  <input
                    type="date"
                    required
                    value={form.service_date}
                    onChange={(e) => {
                      const d = e.target.value;
                      setForm((prev) => ({
                        ...prev,
                        service_date: d,
                        plan_year: d ? Number(d.slice(0, 4)) : prev.plan_year,
                      }));
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Plan year</label>
                  <input
                    type="number"
                    required
                    value={form.plan_year}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, plan_year: Number(e.target.value) }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Relationship</label>
                  <select
                    value={form.relationship}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        relationship: e.target.value as RelationshipType,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    <option value="self">Self</option>
                    <option value="spouse">Spouse</option>
                    <option value="dependent">Dependent</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium text-[#0F172A]">Patient name (encrypted)</label>
                  <input
                    type="text"
                    required
                    value={form.patient_name}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, patient_name: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Provider (encrypted)</label>
                  <input
                    type="text"
                    required
                    value={form.provider}
                    onChange={(e) => setForm((prev) => ({ ...prev, provider: e.target.value }))}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block font-medium text-[#0F172A]">Category</label>
                  <select
                    value={form.category}
                    onChange={(e) => {
                      const cat = e.target.value as EncounterCategory;
                      setForm((prev) => ({
                        ...prev,
                        category: cat,
                        hsa_eligible: cat === 'premium' ? false : prev.hsa_eligible,
                      }));
                    }}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    {Object.entries(CATEGORY_LABELS).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Claim ID (optional)</label>
                  <input
                    type="text"
                    value={form.claim_id ?? ''}
                    onChange={(e) => setForm((prev) => ({ ...prev, claim_id: e.target.value }))}
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-[#0F172A]">
                  Service description (encrypted)
                </label>
                <input
                  type="text"
                  required
                  value={form.service_description}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, service_description: e.target.value }))
                  }
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                />
              </div>

              <div>
                <label className="block font-medium text-[#0F172A]">
                  Line items &amp; claim remarks (encrypted)
                </label>
                <textarea
                  rows={3}
                  value={form.visit_summary ?? ''}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, visit_summary: e.target.value }))
                  }
                  placeholder="Itemized service lines and remark codes..."
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 font-mono text-xs"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium text-[#0F172A]">CPT codes (encrypted)</label>
                  <input
                    type="text"
                    value={form.cpt_codes ?? ''}
                    onChange={(e) => setForm((prev) => ({ ...prev, cpt_codes: e.target.value }))}
                    placeholder="99213, 80050"
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Diagnosis (encrypted)</label>
                  <input
                    type="text"
                    value={form.diagnosis_codes ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, diagnosis_codes: e.target.value }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">
                    Patient responsibility ($)
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={form.patient_responsibility}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        patient_responsibility: Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium text-[#0F172A]">Billed ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.billed_amount ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        billed_amount: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Allowed ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.allowed_amount ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        allowed_amount: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Insurance paid ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.insurance_paid ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        insurance_paid: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium text-[#0F172A]">Deductible ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.deductible_applied ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        deductible_applied: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Coinsurance ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.coinsurance_applied ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        coinsurance_applied: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Copay ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    value={form.copay_applied ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        copay_applied: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block font-medium text-[#0F172A]">LMN required</label>
                  <select
                    value={form.lmn_required}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        lmn_required: e.target.value as LmnRequired,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    <option value="no">No</option>
                    <option value="yes">Yes</option>
                    <option value="unknown">Unknown</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Reimbursed elsewhere ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={form.reimbursed_elsewhere ?? 0}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        reimbursed_elsewhere: Number(e.target.value),
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-[#0F172A]">Status override</label>
                  <select
                    value={form.manual_status_override ?? ''}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        manual_status_override: (e.target.value || null) as ManualStatusOverride,
                      }))
                    }
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                  >
                    <option value="">Derived automatically</option>
                    <option value="scheduled">Scheduled</option>
                    <option value="disputed">Disputed</option>
                  </select>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3 rounded-lg bg-[#F7F8F9] p-3">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.is_preventive}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, is_preventive: e.target.checked }))
                    }
                    className="h-4 w-4 accent-[#0F5132]"
                  />
                  <span>Preventive care</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.hsa_eligible}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, hsa_eligible: e.target.checked }))
                    }
                    className="h-4 w-4 accent-[#0F5132]"
                  />
                  <span>HSA eligible</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.taken_as_itemized_deduction}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        taken_as_itemized_deduction: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[#0F5132]"
                  />
                  <span>Itemized deduction</span>
                </label>
              </div>

              {form.id && (
                <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-[#0F172A]">
                        Attached PDFs &amp; Artifacts ({attachedDocsForModal.length})
                      </h3>
                      <p className="text-[11px] text-[#475569]">
                        EOBs, receipts, and proofs encrypted in your vault for this encounter.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={attachDocType}
                        onChange={(e) => setAttachDocType(e.target.value as DocumentType)}
                        className="rounded-lg border border-[#E2E6EC] bg-white px-2 py-1 text-xs text-[#0F172A]"
                      >
                        {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                          <option key={k} value={k}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={attachingDoc}
                        onClick={() => attachInputRef.current?.click()}
                        className="inline-flex items-center gap-1 rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:opacity-50"
                      >
                        <FileUp className="h-3.5 w-3.5 text-[#0F5132]" />
                        {attachingDoc ? 'Encrypting...' : 'Attach PDF / file'}
                      </button>
                      <input
                        ref={attachInputRef}
                        type="file"
                        accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.txt"
                        onChange={(e) => {
                          void handleAttachFileToEncounter(e.target.files?.[0] ?? null);
                          e.target.value = '';
                        }}
                        className="hidden"
                      />
                    </div>
                  </div>

                  {attachedDocsForModal.length === 0 ? (
                    <p className="text-xs text-[#475569]">
                      No documents linked to this encounter yet.
                    </p>
                  ) : (
                    <ul className="divide-y divide-[#E2E6EC] rounded-lg border border-[#E2E6EC] bg-white">
                      {attachedDocsForModal.map((doc) => (
                        <li
                          key={doc.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-[#0F172A]">
                              {doc.original_filename || doc.standardized_filename}
                              {doc.payment_id && !doc.encounter_id ? ' (Receipt)' : ''}
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#475569]">
                              <select
                                value={doc.doc_type}
                                disabled={updatingDocId === doc.id}
                                onChange={(e) =>
                                  void handleChangeDocumentType(doc, e.target.value as DocumentType)
                                }
                                aria-label={`Document type for ${doc.original_filename || doc.standardized_filename}`}
                                className="rounded border border-[#E2E6EC] bg-white px-2 py-0.5 text-[11px] text-[#0F172A] disabled:opacity-50"
                              >
                                {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                                  <option key={k} value={k}>
                                    {label}
                                  </option>
                                ))}
                              </select>
                              <span>{formatDate(doc.created_at)}</span>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={viewerLoading}
                              onClick={() => void handlePreviewDocument(doc)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#0F5132] hover:bg-[#ECFDF5]"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              Preview
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDownloadDocument(doc)}
                              className="inline-flex items-center gap-1 rounded-md border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Download
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-3 border-t border-[#E2E6EC] pt-4">
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="rounded-lg border border-[#E2E6EC] px-4 py-2 font-medium text-[#475569] hover:bg-[#EEF1F4]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                >
                  {saving ? 'Encrypting & saving...' : 'Save encounter'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Decrypted PDF / Artifact Preview Modal */}
      {viewerBytes && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black/70 p-4">
          <div className="mx-auto flex w-full max-w-5xl items-center justify-between rounded-t-xl border border-[#E2E6EC] bg-white px-5 py-3">
            <span className="truncate text-sm font-semibold text-[#0F172A]">{viewerTitle}</span>
            <button
              type="button"
              onClick={() => {
                setViewerBytes(null);
                setViewerMime('');
                setViewerTitle('');
              }}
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
