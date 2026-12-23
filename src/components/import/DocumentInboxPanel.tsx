'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Play,
  Settings,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { DocumentPreview } from '@/components/documents/DocumentPreview';
import { useVault } from '@/components/vault/VaultProvider';
import {
  inferCategoryFromText,
  isDeterministicEobComplete,
  mergeExtractedDrafts,
  parseEobOrBillText,
  parseHsaSaveItSummaryText,
  parseMultiClaimDocument,
  parsePaymentReceiptText,
  parsePremiumStatementText,
  parseProviderLedgerText,
  parseProviderStatementText,
  type DeterministicEobResult,
  type MultiClaimControlTotals,
  type ParsedClaimEntry,
  type ParsedHsaSaveItSummary,
  type ParsedPaymentReceipt,
  type ParsedProviderLedger,
} from '@/lib/ai/eobParser';
import { validateEobArithmetic } from '@/lib/ai/eobValidation';
import { extractDocumentWithOllama, type ExtractedEncounterDraft } from '@/lib/ai/ollama';
import {
  extractMultiPageOcrFromPdfBytes,
  extractTextFromPdfBytes,
  extractTextWithOcr,
  renderPdfPageToPngBlob,
} from '@/lib/ai/pdfExtract';
import { loadLocalAiOptOut, loadLocalAiSettings } from '@/lib/ai/settings';
import { bytesToBase64 } from '@/lib/crypto/encoding';
import { generateInboxApiToken } from '@/lib/crypto/rsa';
import { CATEGORY_LABELS, DOC_TYPE_LABELS, formatDate } from '@/lib/format';
import { computeSubstantiationSummary } from '@/lib/hsa/substantiation';
import { classifyDocumentIntent } from '@/lib/import/fileDetector';
import { finalizePendingInboxItem, listDecryptedPendingInbox } from '@/lib/inbox/clientInbox';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  createPaymentAllocation,
  deletePayment,
  deletePaymentAllocation,
  listDecryptedEncounters,
  listDecryptedPayments,
  listPaymentAllocations,
  uploadEncryptedDocument,
  upsertEncryptedEncounter,
  upsertEncryptedPayment,
  type UpsertEncounterInput,
} from '@/lib/vault/records';
import {
  INFERRED_RECEIPT_DESCRIPTION_PREFIX,
  computeAutoCopaySpec,
  computeReceiptOverpaymentNote,
  evaluateEncounterForAutoCommit,
  evaluateMultiClaimForAutoCommit,
  evaluatePaymentReceiptForAutoCommit,
  findAutoCopayPaymentToUpgrade,
  findMatchingEncounter,
  findSubsetSumEncounterMatches,
  mergeEobIntoExistingEncounter,
} from '@/lib/vault/visitMatcher';
import type {
  ClinicalEncounter,
  DecryptedInboxItem,
  DocumentType,
  EncounterCategory,
  PaymentAllocationRow,
  PaymentTransaction,
  RelationshipType,
} from '@/types/database';

interface CompletedStatementPaymentDraft {
  paymentDate: string;
  amount: number;
  paymentMethod?: string;
  paymentSerial?: string;
  notes?: string;
}

type EncounterDraft = UpsertEncounterInput & {
  doc_type: DocumentType;
  original_claim_id?: string;
  requiresManualReview?: boolean;
  reviewReason?: string;
  candidatePlanYears?: number[];
  completedStatementPayment?: CompletedStatementPaymentDraft;
  custodianSaveItSummary?: ParsedHsaSaveItSummary;
};
type ScanStatus =
  | 'queued'
  | 'scanning_ocr'
  | 'scanning_ai'
  | 'scanned'
  | 'needs_review'
  | 'committed'
  | 'error';

interface ItemScanState {
  status: ScanStatus;
  detail?: string;
  error?: string;
}

interface MultiClaimQueueDraft {
  format?: string;
  controlTotals?: MultiClaimControlTotals;
  claims: Array<ParsedClaimEntry & { included: boolean }>;
}

interface PaymentReceiptDraft {
  paymentDate: string;
  filenameServiceDateHint?: string;
  payee: string;
  totalPaid: number;
  paymentMethod: string;
  paidWithHsa: boolean;
  receiptSerial: string;
  notes: string;
  allocations: ParsedPaymentReceipt['allocations'];
  targetOverrides: Record<number, string>;
}

interface ProviderLedgerQueueDraft {
  provider: string;
  patientName: string;
  diagnosisCodes: string;
  category: EncounterCategory;
  paidWithHsa: boolean;
  controlTotals?: ParsedProviderLedger['controlTotals'];
  visits: Array<ParsedProviderLedger['visits'][number] & { included: boolean }>;
  notesSummary: string;
}

function toPoolEncounter(
  householdId: string,
  encId: string,
  input: UpsertEncounterInput,
  options?: {
    docTypes?: ReadonlyArray<DocumentType>;
    netPaid?: number;
    paidWithHsaAmount?: number;
  },
): ClinicalEncounter {
  const docTypes = options?.docTypes ?? [];
  const netPaid = options?.netPaid ?? 0;
  const paidWithHsaAmount = options?.paidWithHsaAmount ?? 0;
  const sub = computeSubstantiationSummary({
    allowedAmount: input.allowed_amount ?? null,
    patientResponsibility: input.patient_responsibility,
    hsaEligible: input.hsa_eligible,
    reimbursedElsewhere: input.reimbursed_elsewhere ?? 0,
    takenAsItemizedDeduction: input.taken_as_itemized_deduction,
    lmnRequired: input.lmn_required,
    manualStatusOverride: input.manual_status_override ?? null,
    netPaid,
    paidWithHsaAmount,
    hsaReimbursedAmount: 0,
    docTypes,
    isHistoricalBackfill: input.is_historical_backfill,
  });

  return {
    id: encId,
    household_id: householdId,
    plan_year: input.plan_year,
    service_date: input.service_date,
    patient_name: input.patient_name,
    relationship: input.relationship,
    provider: input.provider,
    provider_address: input.provider_address ?? '',
    category: input.category,
    is_preventive: input.is_preventive,
    cpt_codes: input.cpt_codes ?? '',
    diagnosis_codes: input.diagnosis_codes ?? '',
    service_description: input.service_description,
    visit_summary: input.visit_summary ?? '',
    claim_id: input.claim_id ?? null,
    billed_amount: input.billed_amount ?? null,
    allowed_amount: input.allowed_amount ?? null,
    insurance_paid: input.insurance_paid ?? null,
    deductible_applied: input.deductible_applied ?? null,
    coinsurance_applied: input.coinsurance_applied ?? null,
    copay_applied: input.copay_applied ?? null,
    patient_responsibility: input.patient_responsibility,
    hsa_eligible: input.hsa_eligible,
    reimbursed_elsewhere: input.reimbursed_elsewhere ?? 0,
    other_reimbursement_source: input.other_reimbursement_source ?? null,
    taken_as_itemized_deduction: input.taken_as_itemized_deduction,
    lmn_required: input.lmn_required,
    manual_status_override: input.manual_status_override ?? null,
    is_historical_backfill: input.is_historical_backfill ?? false,
    include_in_plan_simulator: input.include_in_plan_simulator ?? true,
    created_at: new Date().toISOString(),
    substantiation: {
      encounter_id: encId,
      household_id: householdId,
      plan_year: input.plan_year,
      service_date: input.service_date,
      patient_responsibility: input.patient_responsibility,
      hsa_eligible: input.hsa_eligible,
      taken_as_itemized_deduction: input.taken_as_itemized_deduction,
      ...sub,
    },
  };
}

function emptyDraft(note = ''): EncounterDraft {
  const today = new Date().toISOString().slice(0, 10);
  return {
    plan_year: Number(today.slice(0, 4)),
    service_date: today,
    patient_name: '',
    relationship: 'self',
    provider: '',
    category: 'doctor_clinic',
    is_preventive: false,
    cpt_codes: '',
    diagnosis_codes: '',
    service_description: note,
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
    taken_as_itemized_deduction: false,
    lmn_required: 'no',
    doc_type: 'eob',
  };
}

interface DocumentInboxPanelProps {
  refreshKey: number;
  showShortcutGuide: boolean;
}

export function DocumentInboxPanel({
  refreshKey,
  showShortcutGuide,
}: DocumentInboxPanelProps) {
  const { household, user, profile, dek, hmacKey, refreshAccountState } = useVault();

  const [items, setItems] = useState<DecryptedInboxItem[]>([]);
  const [existingEncounters, setExistingEncounters] = useState<ClinicalEncounter[]>([]);
  const [existingPayments, setExistingPayments] = useState<PaymentTransaction[]>([]);
  const [existingAllocations, setExistingAllocations] = useState<PaymentAllocationRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [draftsById, setDraftsById] = useState<Record<string, EncounterDraft>>({});
  const [multiClaimsById, setMultiClaimsById] = useState<Record<string, MultiClaimQueueDraft>>({});
  const [receiptsById, setReceiptsById] = useState<Record<string, PaymentReceiptDraft>>({});
  const [ledgersById, setLedgersById] = useState<Record<string, ProviderLedgerQueueDraft>>({});
  const [scanStates, setScanStates] = useState<Record<string, ItemScanState>>({});
  const [autoCommitClean, setAutoCommitClean] = useState(true);
  const [batchRunning, setBatchRunning] = useState(false);
  const cancelBatchRef = useRef(false);

  const [aiOptedOut, setAiOptedOut] = useState(false);
  const [saving, setSaving] = useState(false);

  const [newApiToken, setNewApiToken] = useState<string | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [originUrl, setOriginUrl] = useState('https://your-vercel-domain.vercel.app');

  const loadInbox = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const decrypted = await listDecryptedPendingInbox(supabase, household, dek);
      setItems(decrypted);
      setSelectedId((prev) =>
        prev && decrypted.some((i) => i.id === prev) ? prev : decrypted[0]?.id ?? null,
      );

      try {
        const [encList, payList, allocList] = await Promise.all([
          listDecryptedEncounters(supabase, ctx),
          listDecryptedPayments(supabase, ctx),
          listPaymentAllocations(supabase, household.id),
        ]);
        setExistingEncounters(encList);
        setExistingPayments(payList);
        setExistingAllocations(allocList);
      } catch {
        setExistingEncounters([]);
        setExistingPayments([]);
        setExistingAllocations([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to decrypt pending files');
    } finally {
      setLoading(false);
    }
  }, [dek, hmacKey, household]);

  useEffect(() => {
    const id = setTimeout(() => {
      setOriginUrl(window.location.origin);
      setAiOptedOut(loadLocalAiOptOut());
      void loadInbox();
    }, 0);
    return () => clearTimeout(id);
  }, [loadInbox, refreshKey]);

  const selectedItem = items.find((i) => i.id === selectedId) ?? null;

  const draft = useMemo(() => {
    if (!selectedItem) return emptyDraft();
    return draftsById[selectedItem.id] ?? emptyDraft(selectedItem.metadata.note || '');
  }, [draftsById, selectedItem]);

  const selectedScanState: ItemScanState = selectedItem
    ? scanStates[selectedItem.id] ?? { status: 'queued' }
    : { status: 'queued' };

  const selectedMultiClaim = selectedItem ? multiClaimsById[selectedItem.id] ?? null : null;
  const selectedReceipt = selectedItem ? receiptsById[selectedItem.id] ?? null : null;
  const selectedLedger = selectedItem ? ledgersById[selectedItem.id] ?? null : null;

  function clearItemDraftState(itemId: string) {
    setDraftsById((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setMultiClaimsById((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setReceiptsById((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setLedgersById((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setScanStates((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  }

  function updateDraft(updater: (prev: EncounterDraft) => EncounterDraft) {
    if (!selectedItem) return;
    setDraftsById((prev) => {
      const current = prev[selectedItem.id] ?? emptyDraft(selectedItem.metadata.note || '');
      return {
        ...prev,
        [selectedItem.id]: updater(current),
      };
    });
  }

  const queueStats = useMemo(() => {
    let scanned = 0;
    let inProgress = 0;
    let failed = 0;
    let remaining = 0;

    for (const item of items) {
      const st = scanStates[item.id]?.status ?? 'queued';
      if (st === 'scanned' || st === 'committed') scanned += 1;
      else if (st === 'scanning_ocr' || st === 'scanning_ai') inProgress += 1;
      else if (st === 'error' || st === 'needs_review') {
        failed += 1;
        remaining += 1;
      } else {
        remaining += 1;
      }
    }

    const total = items.length;
    const pct = total > 0 ? Math.round((scanned / total) * 100) : 0;
    return { total, scanned, inProgress, failed, remaining, pct };
  }, [items, scanStates]);

  interface ScanOutcome {
    ok: boolean;
    kind?: 'single' | 'multi' | 'receipt' | 'ledger';
    singleDraft?: EncounterDraft;
    multiDraft?: MultiClaimQueueDraft;
    receiptDraft?: PaymentReceiptDraft;
    ledgerDraft?: ProviderLedgerQueueDraft;
    error?: string;
  }

  async function maybeAutoBankCounterCopay(
    encounterId: string,
    payload: UpsertEncounterInput,
    priorNetPaid: number,
    paymentsPool: PaymentTransaction[],
    allocationsPool: PaymentAllocationRow[],
  ): Promise<number> {
    if (!household || !dek || !hmacKey) return priorNetPaid;
    const spec = computeAutoCopaySpec(payload);
    if (!spec || priorNetPaid >= spec.amount - 0.01) {
      return priorNetPaid;
    }

    const existingAuto = findAutoCopayPaymentToUpgrade(encounterId, paymentsPool, allocationsPool);
    if (existingAuto) {
      return priorNetPaid;
    }

    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };
    const payAmt = Math.round((spec.amount - priorNetPaid) * 100) / 100;
    if (payAmt <= 0) return priorNetPaid;

    const payId = await upsertEncryptedPayment(supabase, ctx, {
      payment_date: payload.service_date,
      payee: payload.provider,
      total_paid: payAmt,
      payment_method:
        spec.reason === 'pharmacy_rx'
          ? 'Pharmacy counter payment (auto-banked)'
          : 'Front-desk check-in copay (auto-banked)',
      paid_directly_with_hsa: false,
      receipt_serial: spec.receiptSerial,
      payment_status: 'paid',
      import_source: 'inbox_ai',
      notes: spec.notes,
    });

    await createPaymentAllocation(supabase, household.id, {
      payment_id: payId,
      encounter_id: encounterId,
      allocation_type: 'payment',
      allocated_amount: payAmt,
    });

    paymentsPool.push({
      id: payId,
      household_id: household.id,
      payment_date: payload.service_date,
      payee: payload.provider,
      total_paid: payAmt,
      payment_method:
        spec.reason === 'pharmacy_rx'
          ? 'Pharmacy counter payment (auto-banked)'
          : 'Front-desk check-in copay (auto-banked)',
      paid_directly_with_hsa: false,
      receipt_serial: spec.receiptSerial,
      payment_status: 'paid',
      refund_of_payment_id: null,
      import_source: 'inbox_ai',
      legacy_row_reference: null,
      notes: spec.notes,
      created_at: new Date().toISOString(),
    });
    allocationsPool.push({
      id: crypto.randomUUID(),
      household_id: household.id,
      payment_id: payId,
      encounter_id: encounterId,
      allocation_type: 'payment',
      allocated_amount: payAmt,
      created_at: new Date().toISOString(),
    });

    return Math.round((priorNetPaid + payAmt) * 100) / 100;
  }

  async function commitCustodianSaveItArchiveItem(item: DecryptedInboxItem): Promise<void> {
    if (!household || !dek || !hmacKey) {
      throw new Error('Vault locked');
    }
    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };
    const fileForVault = new File(
      [item.fileBytes],
      item.metadata.originalFilename || 'hsa-save-it.pdf',
      { type: item.mime_type },
    );
    await uploadEncryptedDocument(supabase, ctx, {
      file: fileForVault,
      doc_type: 'other',
      date_prefix: item.created_at.slice(0, 10),
    });
    await finalizePendingInboxItem(supabase, household.id, item, 'processed');
    clearItemDraftState(item.id);
  }

  async function commitSingleEncounterItem(
    item: DecryptedInboxItem,
    draftToSave: EncounterDraft,
    encountersPool: ClinicalEncounter[],
    paymentsPool: PaymentTransaction[],
    allocationsPool: PaymentAllocationRow[],
  ): Promise<{ encounterId: string; mergedExisting: boolean }> {
    if (!household || !dek || !hmacKey) {
      throw new Error('Vault locked');
    }
    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };

    const matched = findMatchingEncounter(encountersPool, {
      serviceDate: draftToSave.service_date,
      provider: draftToSave.provider,
      amount: draftToSave.patient_responsibility,
      claimId: draftToSave.claim_id,
      originalClaimId: draftToSave.original_claim_id,
    });

    const payload = matched
      ? mergeEobIntoExistingEncounter(matched.encounter, draftToSave)
      : draftToSave;

    const encounterId = await upsertEncryptedEncounter(supabase, ctx, payload);
    let liveNetPaid = matched?.encounter.substantiation.net_paid ?? 0;

    // If an arriving EOB matches an encounter that already had a real check-in copay receipt exceeding final EOB responsibility, record discrepancy
    const fileForVault = new File(
      [item.fileBytes],
      item.metadata.originalFilename || 'capture.pdf',
      { type: item.mime_type },
    );

    let linkedPayId: string | null = null;
    if (draftToSave.completedStatementPayment && draftToSave.completedStatementPayment.amount > 0) {
      const cp = draftToSave.completedStatementPayment;
      const existingAuto = findAutoCopayPaymentToUpgrade(encounterId, paymentsPool, allocationsPool);
      if (existingAuto) {
        await deletePayment(supabase, household.id, existingAuto.payment.id);
        liveNetPaid = Math.max(0, Math.round((liveNetPaid - existingAuto.allocation.allocated_amount) * 100) / 100);
      }
      if (liveNetPaid < cp.amount - 0.01) {
        const payAmt = Math.round((cp.amount - liveNetPaid) * 100) / 100;
        linkedPayId = await upsertEncryptedPayment(supabase, ctx, {
          payment_date: cp.paymentDate,
          payee: payload.provider,
          total_paid: payAmt,
          payment_method: cp.paymentMethod ?? null,
          paid_directly_with_hsa: false,
          receipt_serial: cp.paymentSerial ?? null,
          payment_status: 'paid',
          import_source: 'inbox_ai',
          notes: cp.notes ?? '',
        });
        await createPaymentAllocation(supabase, household.id, {
          payment_id: linkedPayId,
          encounter_id: encounterId,
          allocation_type: 'payment',
          allocated_amount: payAmt,
        });
        liveNetPaid = Math.round((liveNetPaid + payAmt) * 100) / 100;
      }
    } else if (draftToSave.doc_type === 'eob') {
      liveNetPaid = await maybeAutoBankCounterCopay(
        encounterId,
        payload,
        liveNetPaid,
        paymentsPool,
        allocationsPool,
      );
    }

    await uploadEncryptedDocument(supabase, ctx, {
      file: fileForVault,
      doc_type: draftToSave.doc_type,
      date_prefix: draftToSave.service_date,
      encounter_id: encounterId,
      payment_id: linkedPayId,
    });

    const prevDocs: DocumentType[] = [];
    if (matched?.encounter.substantiation.has_eob) prevDocs.push('eob');
    if (matched?.encounter.substantiation.has_itemized_receipt) prevDocs.push('itemized_receipt');
    if (matched?.encounter.substantiation.has_payment_proof || linkedPayId) prevDocs.push('payment_proof');
    if (matched?.encounter.substantiation.has_lmn) prevDocs.push('lmn');
    if (!prevDocs.includes(draftToSave.doc_type)) prevDocs.push(draftToSave.doc_type);

    const updatedEnc = toPoolEncounter(household.id, encounterId, payload, {
      docTypes: prevDocs,
      netPaid: liveNetPaid,
    });
    const existingIdx = encountersPool.findIndex((e) => e.id === encounterId);
    if (existingIdx >= 0) encountersPool[existingIdx] = updatedEnc;
    else encountersPool.push(updatedEnc);

    await finalizePendingInboxItem(supabase, household.id, item, 'processed');
    clearItemDraftState(item.id);
    return { encounterId, mergedExisting: Boolean(matched) };
  }

  async function commitMultiClaimItem(
    item: DecryptedInboxItem,
    multiToSave: MultiClaimQueueDraft,
    encountersPool: ClinicalEncounter[],
    paymentsPool: PaymentTransaction[],
    allocationsPool: PaymentAllocationRow[],
  ): Promise<{ importedCount: number; mergedCount: number }> {
    if (!household || !dek || !hmacKey) {
      throw new Error('Vault locked');
    }
    const toImport = multiToSave.claims.filter((c) => c.included);
    if (toImport.length === 0) {
      throw new Error('Select at least one claim to import.');
    }

    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };

    let firstEncounterId: string | null = null;
    let mergedCount = 0;

    for (const entry of toImport) {
      const baseInput: UpsertEncounterInput = {
        plan_year: Number(entry.draft.service_date.slice(0, 4)) || new Date().getFullYear(),
        service_date: entry.draft.service_date,
        patient_name: entry.draft.patient_name,
        relationship: 'self',
        provider: entry.draft.provider,
        category: entry.draft.category,
        is_preventive: entry.draft.is_preventive,
        cpt_codes: entry.draft.cpt_codes,
        diagnosis_codes: entry.draft.diagnosis_codes,
        service_description: entry.draft.service_description,
        visit_summary: entry.draft.visit_summary,
        claim_id: entry.draft.claim_id,
        billed_amount: entry.draft.billed_amount,
        allowed_amount: entry.draft.allowed_amount,
        insurance_paid: entry.draft.insurance_paid,
        deductible_applied: entry.draft.deductible_applied,
        coinsurance_applied: entry.draft.coinsurance_applied,
        copay_applied: entry.draft.copay_applied,
        patient_responsibility: entry.draft.patient_responsibility,
        hsa_eligible: entry.draft.category !== 'premium',
        taken_as_itemized_deduction: false,
        lmn_required: 'no',
      };

      const matched = findMatchingEncounter(encountersPool, {
        serviceDate: baseInput.service_date,
        provider: baseInput.provider,
        amount: baseInput.patient_responsibility,
        claimId: baseInput.claim_id,
        originalClaimId: entry.originalClaimId,
      });

      const payload = matched
        ? mergeEobIntoExistingEncounter(matched.encounter, baseInput)
        : baseInput;
      if (matched) mergedCount += 1;

      const createdId = await upsertEncryptedEncounter(supabase, ctx, payload);
      let liveNetPaid = matched?.encounter.substantiation.net_paid ?? 0;
      liveNetPaid = await maybeAutoBankCounterCopay(
        createdId,
        payload,
        liveNetPaid,
        paymentsPool,
        allocationsPool,
      );

      const prevDocs: DocumentType[] = ['eob'];
      if (matched?.encounter.substantiation.has_itemized_receipt) prevDocs.push('itemized_receipt');
      if (matched?.encounter.substantiation.has_payment_proof) prevDocs.push('payment_proof');
      if (matched?.encounter.substantiation.has_lmn) prevDocs.push('lmn');

      const updatedEnc = toPoolEncounter(household.id, createdId, payload, {
        docTypes: prevDocs,
        netPaid: liveNetPaid,
      });
      const existingIdx = encountersPool.findIndex((e) => e.id === createdId);
      if (existingIdx >= 0) encountersPool[existingIdx] = updatedEnc;
      else encountersPool.push(updatedEnc);

      if (!firstEncounterId) firstEncounterId = createdId;
    }

    const fileForVault = new File(
      [item.fileBytes],
      item.metadata.originalFilename || 'claims.pdf',
      { type: item.mime_type },
    );

    await uploadEncryptedDocument(supabase, ctx, {
      file: fileForVault,
      doc_type: 'eob',
      date_prefix: toImport[0].draft.service_date,
      encounter_id: firstEncounterId,
    });

    await finalizePendingInboxItem(supabase, household.id, item, 'processed');
    clearItemDraftState(item.id);
    return { importedCount: toImport.length, mergedCount };
  }

  async function commitPaymentReceiptItem(
    item: DecryptedInboxItem,
    receiptToSave: PaymentReceiptDraft,
    encountersPool: ClinicalEncounter[],
    paymentsPool: PaymentTransaction[],
    allocationsPool: PaymentAllocationRow[],
  ): Promise<{ matchedCount: number; inferredCount: number; upgradedAutoCopayCount: number }> {
    if (!household || !dek || !hmacKey) {
      throw new Error('Vault locked');
    }
    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };

    // Build set of encounter IDs currently holding only an AUTO-COPAY placeholder
    const autoCopayEncIds = new Set<string>();
    for (const enc of encountersPool) {
      if (findAutoCopayPaymentToUpgrade(enc.id, paymentsPool, allocationsPool)) {
        autoCopayEncIds.add(enc.id);
      }
    }

    // Resolve target encounters & allocation splits (including bounded subset-sum for un-itemized bundled receipts!)
    interface ResolvedReceiptTarget {
      targetEncounterId: string | null;
      matchedEncounter: ClinicalEncounter | null;
      amount: number;
      inferredFromAlloc?: PaymentReceiptDraft['allocations'][number];
    }

    const resolvedTargets: ResolvedReceiptTarget[] = [];
    let matchedCount = 0;
    let inferredCount = 0;
    let upgradedAutoCopayCount = 0;

    if (receiptToSave.allocations.length === 0) {
      const override = receiptToSave.targetOverrides[0];
      if (override === '__unallocated__') {
        // Leave unallocated
      } else if (override && override !== '__auto__') {
        const enc = encountersPool.find((e) => e.id === override) ?? null;
        resolvedTargets.push({
          targetEncounterId: override,
          matchedEncounter: enc,
          amount: receiptToSave.totalPaid,
        });
        matchedCount += 1;
      } else {
        // 1) Try bounded subset-sum bundle matching first (e.g. $257.50 -> $100.00 + $145.00 + $12.50)
        const subset = findSubsetSumEncounterMatches(encountersPool, {
          paymentDate: receiptToSave.paymentDate,
          payee: receiptToSave.payee,
          totalPaid: receiptToSave.totalPaid,
          autoCopayEncounterIds: autoCopayEncIds,
        });

        if (subset && subset.encounters.length >= 2) {
          for (let i = 0; i < subset.encounters.length; i++) {
            resolvedTargets.push({
              targetEncounterId: subset.encounters[i].id,
              matchedEncounter: subset.encounters[i],
              amount: subset.allocatedAmounts[i],
            });
            matchedCount += 1;
          }
        } else {
          // 2) Single-visit match (using filenameServiceDateHint or prior unpaid amount correlation)
          const matched = findMatchingEncounter(encountersPool, {
            serviceDate: receiptToSave.filenameServiceDateHint ?? receiptToSave.paymentDate,
            paymentDate: receiptToSave.paymentDate,
            provider: receiptToSave.payee,
            amount: receiptToSave.totalPaid,
          });
          if (matched) {
            resolvedTargets.push({
              targetEncounterId: matched.encounter.id,
              matchedEncounter: matched.encounter,
              amount: receiptToSave.totalPaid,
            });
            matchedCount += 1;
          }
        }
      }
    } else {
      // Itemized receipt allocations: track distinct encounters when multiple same-day lines target distinct visits
      const usedDistinctEncIds = new Set<string>();
      for (let idx = 0; idx < receiptToSave.allocations.length; idx++) {
        const alloc = receiptToSave.allocations[idx];
        const override = receiptToSave.targetOverrides[idx];
        if (override === '__unallocated__') continue;

        if (override && override !== '__auto__') {
          const enc = encountersPool.find((e) => e.id === override) ?? null;
          resolvedTargets.push({
            targetEncounterId: override,
            matchedEncounter: enc,
            amount: alloc.amount,
          });
          matchedCount += 1;
        } else {
          // Try excluding already-matched encounters first when an exact match exists on another visit (e.g. two same-day visits: $145.00 and $12.50),
          // falling back to allowing multiple lines onto the same visit (e.g. PT $37.07 + $54.60 = $91.67 on one EOB)
          const distinctMatch = findMatchingEncounter(encountersPool, {
            serviceDate: alloc.serviceDate,
            paymentDate: receiptToSave.paymentDate,
            provider: alloc.provider || receiptToSave.payee,
            amount: alloc.amount,
            excludeEncounterIds: usedDistinctEncIds,
          });
          const fallbackMatch =
            distinctMatch ??
            findMatchingEncounter(encountersPool, {
              serviceDate: alloc.serviceDate,
              paymentDate: receiptToSave.paymentDate,
              provider: alloc.provider || receiptToSave.payee,
              amount: alloc.amount,
            });

          if (fallbackMatch) {
            if (Math.abs(fallbackMatch.encounter.patient_responsibility - alloc.amount) <= 0.02) {
              usedDistinctEncIds.add(fallbackMatch.encounter.id);
            }
            resolvedTargets.push({
              targetEncounterId: fallbackMatch.encounter.id,
              matchedEncounter: fallbackMatch.encounter,
              amount: alloc.amount,
            });
            matchedCount += 1;
          } else if (alloc.serviceDate) {
            resolvedTargets.push({
              targetEncounterId: null,
              matchedEncounter: null,
              amount: alloc.amount,
              inferredFromAlloc: alloc,
            });
          }
        }
      }
    }

    // Collect overpayment discrepancy notes (e.g. $30.00 check-in copay on 3/27/25 vs. $1.00 final EOB -> +$29.00)
    const discrepancyNotes: string[] = [];
    for (const rt of resolvedTargets) {
      if (rt.matchedEncounter) {
        const note = computeReceiptOverpaymentNote(rt.amount, rt.matchedEncounter);
        if (note && !discrepancyNotes.includes(note)) {
          discrepancyNotes.push(note);
        }
      }
    }

    // Upgrade AUTO-COPAY placeholders in-place (single visit reuses paymentId; multi-visit bundle removes standalone placeholder before linking real payment)
    let inPlaceUpgradePaymentId: string | undefined;
    if (resolvedTargets.length === 1 && resolvedTargets[0].targetEncounterId) {
      const auto = findAutoCopayPaymentToUpgrade(
        resolvedTargets[0].targetEncounterId,
        paymentsPool,
        allocationsPool,
      );
      if (auto) {
        inPlaceUpgradePaymentId = auto.payment.id;
        await deletePaymentAllocation(supabase, household.id, auto.allocation.id);
        const allocIdx = allocationsPool.findIndex((a) => a.id === auto.allocation.id);
        if (allocIdx >= 0) allocationsPool.splice(allocIdx, 1);
        upgradedAutoCopayCount += 1;
      }
    } else if (resolvedTargets.length > 1) {
      for (const rt of resolvedTargets) {
        if (!rt.targetEncounterId) continue;
        const auto = findAutoCopayPaymentToUpgrade(
          rt.targetEncounterId,
          paymentsPool,
          allocationsPool,
        );
        if (auto) {
          await deletePayment(supabase, household.id, auto.payment.id);
          const pIdx = paymentsPool.findIndex((p) => p.id === auto.payment.id);
          if (pIdx >= 0) paymentsPool.splice(pIdx, 1);
          const aIdx = allocationsPool.findIndex((a) => a.id === auto.allocation.id);
          if (aIdx >= 0) allocationsPool.splice(aIdx, 1);
          upgradedAutoCopayCount += 1;
        }
      }
    }

    const combinedNotes = [
      receiptToSave.notes.trim(),
      ...discrepancyNotes,
      upgradedAutoCopayCount > 0
        ? `Upgraded ${upgradedAutoCopayCount} provisional AUTO-COPAY entry in-place to Grade A receipt proof.`
        : null,
    ]
      .filter(Boolean)
      .join('\n');

    const paymentId = await upsertEncryptedPayment(supabase, ctx, {
      id: inPlaceUpgradePaymentId,
      payment_date: receiptToSave.paymentDate,
      payee: receiptToSave.payee,
      total_paid: receiptToSave.totalPaid,
      payment_method: receiptToSave.paymentMethod || null,
      paid_directly_with_hsa: receiptToSave.paidWithHsa,
      receipt_serial: receiptToSave.receiptSerial || null,
      payment_status: 'paid',
      import_source: 'inbox_ai',
      notes: combinedNotes,
    });

    const fileForVault = new File(
      [item.fileBytes],
      item.metadata.originalFilename || 'receipt.pdf',
      { type: item.mime_type },
    );

    await uploadEncryptedDocument(supabase, ctx, {
      file: fileForVault,
      doc_type: 'payment_proof',
      date_prefix: receiptToSave.paymentDate,
      payment_id: paymentId,
    });

    for (const rt of resolvedTargets) {
      let targetEncounterId = rt.targetEncounterId;
      if (!targetEncounterId && rt.inferredFromAlloc?.serviceDate) {
        const alloc = rt.inferredFromAlloc;
        const provName = (alloc.provider || receiptToSave.payee).trim() || 'Medical Provider';
        const inferredInput: UpsertEncounterInput = {
          plan_year: Number(alloc.serviceDate!.slice(0, 4)) || new Date().getFullYear(),
          service_date: alloc.serviceDate!,
          patient_name: '',
          relationship: 'self',
          provider: provName,
          category: inferCategoryFromText(`${provName} ${alloc.description}`) ?? 'other',
          is_preventive: false,
          service_description: `${INFERRED_RECEIPT_DESCRIPTION_PREFIX} (awaiting EOB)`,
          visit_summary: `Created automatically from payment receipt (${receiptToSave.payee}, $${alloc.amount.toFixed(2)}).`,
          patient_responsibility: alloc.amount,
          hsa_eligible: true,
          taken_as_itemized_deduction: false,
          lmn_required: 'no',
        };
        const newEncId = await upsertEncryptedEncounter(supabase, ctx, inferredInput);
        encountersPool.push(
          toPoolEncounter(household.id, newEncId, inferredInput, {
            docTypes: ['payment_proof'],
            netPaid: alloc.amount,
            paidWithHsaAmount: receiptToSave.paidWithHsa ? alloc.amount : 0,
          }),
        );
        targetEncounterId = newEncId;
        inferredCount += 1;
      }

      if (targetEncounterId && rt.amount > 0) {
        await createPaymentAllocation(supabase, household.id, {
          payment_id: paymentId,
          encounter_id: targetEncounterId,
          allocation_type: 'payment',
          allocated_amount: rt.amount,
        });

        // Update live encountersPool net_paid & payment_proof flag so subsequent batch items see accurate state
        const poolIdx = encountersPool.findIndex((e) => e.id === targetEncounterId);
        if (poolIdx >= 0 && !rt.inferredFromAlloc) {
          const cur = encountersPool[poolIdx];
          const wasAutoUpgraded = autoCopayEncIds.has(cur.id);
          const nextNetPaid = wasAutoUpgraded
            ? rt.amount
            : Math.round((cur.substantiation.net_paid + rt.amount) * 100) / 100;
          const docs: DocumentType[] = ['payment_proof'];
          if (cur.substantiation.has_eob) docs.push('eob');
          if (cur.substantiation.has_itemized_receipt) docs.push('itemized_receipt');
          if (cur.substantiation.has_lmn) docs.push('lmn');
          const nextSub = computeSubstantiationSummary({
            allowedAmount: cur.allowed_amount,
            patientResponsibility: cur.patient_responsibility,
            hsaEligible: cur.hsa_eligible,
            reimbursedElsewhere: cur.reimbursed_elsewhere,
            takenAsItemizedDeduction: cur.taken_as_itemized_deduction,
            lmnRequired: cur.lmn_required,
            manualStatusOverride: cur.manual_status_override,
            netPaid: nextNetPaid,
            paidWithHsaAmount:
              cur.substantiation.paid_with_hsa_amount +
              (receiptToSave.paidWithHsa ? rt.amount : 0),
            hsaReimbursedAmount: cur.substantiation.hsa_reimbursed_amount,
            docTypes: docs,
            isHistoricalBackfill: cur.is_historical_backfill,
          });
          encountersPool[poolIdx] = {
            ...cur,
            substantiation: {
              ...cur.substantiation,
              ...nextSub,
            },
          };
        }
      }
    }

    await finalizePendingInboxItem(supabase, household.id, item, 'processed');
    clearItemDraftState(item.id);
    return { matchedCount, inferredCount, upgradedAutoCopayCount };
  }

  async function commitProviderLedgerItem(
    item: DecryptedInboxItem,
    ledgerToSave: ProviderLedgerQueueDraft,
    encountersPool: ClinicalEncounter[],
    paymentsPool: PaymentTransaction[],
    allocationsPool: PaymentAllocationRow[],
  ): Promise<{
    matchedVisits: number;
    createdVisits: number;
    createdPayments: number;
    skippedAlreadyPaid: number;
  }> {
    if (!household || !dek || !hmacKey) {
      throw new Error('Vault locked');
    }
    const includedVisits = ledgerToSave.visits.filter((v) => v.included);
    if (includedVisits.length === 0) {
      throw new Error('Select at least one ledger visit to reconcile.');
    }

    const supabase = getSupabaseBrowserClient();
    const ctx = { householdId: household.id, dek, hmacKey };
    const round2 = (n: number) => Math.round(n * 100) / 100;

    let matchedVisits = 0;
    let createdVisits = 0;
    let createdPayments = 0;
    let skippedAlreadyPaid = 0;

    const paymentsByDate = new Map<
      string,
      Array<{ encounterId: string; amount: number; serviceDate: string }>
    >();
    const alreadyPaidEncountersMissingProof: ClinicalEncounter[] = [];

    for (const visit of includedVisits) {
      const allowedCandidate =
        visit.billed !== null && visit.adjustment !== null
          ? round2(visit.billed - visit.adjustment)
          : null;
      const matchAmount = visit.patientPaid > 0 ? visit.patientPaid : allowedCandidate;
      const matched = findMatchingEncounter(encountersPool, {
        serviceDate: visit.serviceDate,
        provider: ledgerToSave.provider,
        amount: matchAmount,
      });

      let targetEncounter: ClinicalEncounter;

      if (matched) {
        matchedVisits += 1;
        targetEncounter = matched.encounter;

        // Only backfill missing diagnosis_codes without overwriting EOB financials or line items
        if (!targetEncounter.diagnosis_codes && ledgerToSave.diagnosisCodes) {
          await upsertEncryptedEncounter(supabase, ctx, {
            id: targetEncounter.id,
            plan_year: targetEncounter.plan_year,
            service_date: targetEncounter.service_date,
            patient_name: targetEncounter.patient_name,
            relationship: targetEncounter.relationship,
            provider: targetEncounter.provider,
            provider_address: targetEncounter.provider_address,
            category: targetEncounter.category,
            is_preventive: targetEncounter.is_preventive,
            cpt_codes: targetEncounter.cpt_codes,
            diagnosis_codes: ledgerToSave.diagnosisCodes,
            service_description: targetEncounter.service_description,
            visit_summary: targetEncounter.visit_summary,
            claim_id: targetEncounter.claim_id,
            billed_amount: targetEncounter.billed_amount,
            allowed_amount: targetEncounter.allowed_amount,
            insurance_paid: targetEncounter.insurance_paid,
            deductible_applied: targetEncounter.deductible_applied,
            coinsurance_applied: targetEncounter.coinsurance_applied,
            copay_applied: targetEncounter.copay_applied,
            patient_responsibility: targetEncounter.patient_responsibility,
            hsa_eligible: targetEncounter.hsa_eligible,
            reimbursed_elsewhere: targetEncounter.reimbursed_elsewhere,
            other_reimbursement_source: targetEncounter.other_reimbursement_source,
            taken_as_itemized_deduction: targetEncounter.taken_as_itemized_deduction,
            lmn_required: targetEncounter.lmn_required,
            manual_status_override: targetEncounter.manual_status_override,
            is_historical_backfill: targetEncounter.is_historical_backfill,
            include_in_plan_simulator: targetEncounter.include_in_plan_simulator,
          });
          targetEncounter = {
            ...targetEncounter,
            diagnosis_codes: ledgerToSave.diagnosisCodes,
          };
          const eIdx = encountersPool.findIndex((e) => e.id === targetEncounter.id);
          if (eIdx >= 0) encountersPool[eIdx] = targetEncounter;
        }

        const existingAllocSum = round2(
          allocationsPool
            .filter((a) => a.encounter_id === targetEncounter.id)
            .reduce((s, a) => s + a.allocated_amount, 0),
        );
        const existingNetPaid = Math.max(existingAllocSum, targetEncounter.substantiation.net_paid);
        if (visit.patientPaid > 0 && existingNetPaid >= visit.patientPaid - 0.02) {
          skippedAlreadyPaid += 1;
          if (!targetEncounter.substantiation.has_payment_proof) {
            alreadyPaidEncountersMissingProof.push(targetEncounter);
          }
          continue;
        }
      } else {
        createdVisits += 1;
        const patientResp = round2(visit.patientPaid + (visit.patientBalance ?? 0));
        const newInput: UpsertEncounterInput = {
          plan_year: Number(visit.serviceDate.slice(0, 4)) || new Date().getFullYear(),
          service_date: visit.serviceDate,
          patient_name: ledgerToSave.patientName || '',
          relationship: 'self',
          provider: ledgerToSave.provider || 'Medical Provider',
          category: ledgerToSave.category,
          is_preventive: false,
          diagnosis_codes: ledgerToSave.diagnosisCodes || '',
          service_description: visit.description || 'Provider ledger visit',
          visit_summary: `Imported from provider payment ledger (${ledgerToSave.provider}): Billed $${(visit.billed ?? 0).toFixed(2)}, Adj $${(visit.adjustment ?? 0).toFixed(2)}, Patient paid $${visit.patientPaid.toFixed(2)}.`,
          billed_amount: visit.billed,
          allowed_amount: allowedCandidate,
          insurance_paid: visit.insurancePaid,
          patient_responsibility: patientResp,
          hsa_eligible: ledgerToSave.category !== 'premium',
          taken_as_itemized_deduction: false,
          lmn_required: 'no',
        };
        const newEncId = await upsertEncryptedEncounter(supabase, ctx, newInput);
        targetEncounter = toPoolEncounter(household.id, newEncId, newInput, {
          docTypes: [],
          netPaid: 0,
        });
        encountersPool.push(targetEncounter);
      }

      const visitPayments =
        visit.payments.length > 0
          ? visit.payments
          : visit.patientPaid > 0
            ? [{ paymentDate: visit.serviceDate, amount: visit.patientPaid }]
            : [];

      for (const p of visitPayments) {
        if (p.amount <= 0) continue;
        const group = paymentsByDate.get(p.paymentDate) ?? [];
        group.push({
          encounterId: targetEncounter.id,
          amount: round2(p.amount),
          serviceDate: visit.serviceDate,
        });
        paymentsByDate.set(p.paymentDate, group);
      }
    }

    const fileForVault = new File(
      [item.fileBytes],
      item.metadata.originalFilename || 'provider-ledger.pdf',
      { type: item.mime_type },
    );

    const paymentEntries = Array.from(paymentsByDate.entries()).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [paymentDate, entries] of paymentEntries) {
      const groupTotal = round2(entries.reduce((s, e) => s + e.amount, 0));
      if (groupTotal <= 0) continue;

      // Merge duplicate encounter IDs within the same payment date
      const mergedByEnc = new Map<string, { encounterId: string; amount: number; serviceDate: string }>();
      for (const e of entries) {
        const prev = mergedByEnc.get(e.encounterId);
        if (prev) {
          prev.amount = round2(prev.amount + e.amount);
        } else {
          mergedByEnc.set(e.encounterId, { ...e });
        }
      }
      const mergedEntries = Array.from(mergedByEnc.values());

      // Upgrade any provisional AUTO-COPAY placeholder on targeted encounters
      let inPlaceUpgradePaymentId: string | undefined;
      if (mergedEntries.length === 1) {
        const auto = findAutoCopayPaymentToUpgrade(
          mergedEntries[0].encounterId,
          paymentsPool,
          allocationsPool,
        );
        if (auto) {
          inPlaceUpgradePaymentId = auto.payment.id;
          await deletePaymentAllocation(supabase, household.id, auto.allocation.id);
          const allocIdx = allocationsPool.findIndex((a) => a.id === auto.allocation.id);
          if (allocIdx >= 0) allocationsPool.splice(allocIdx, 1);
        }
      } else {
        for (const e of mergedEntries) {
          const auto = findAutoCopayPaymentToUpgrade(e.encounterId, paymentsPool, allocationsPool);
          if (auto) {
            await deletePayment(supabase, household.id, auto.payment.id);
            const pIdx = paymentsPool.findIndex((p) => p.id === auto.payment.id);
            if (pIdx >= 0) paymentsPool.splice(pIdx, 1);
            const aIdx = allocationsPool.findIndex((a) => a.id === auto.allocation.id);
            if (aIdx >= 0) allocationsPool.splice(aIdx, 1);
          }
        }
      }

      const paymentId = await upsertEncryptedPayment(supabase, ctx, {
        id: inPlaceUpgradePaymentId,
        payment_date: paymentDate,
        payee: ledgerToSave.provider || 'Medical Provider',
        total_paid: groupTotal,
        payment_method: ledgerToSave.paidWithHsa
          ? 'HSA (Provider Payment Ledger)'
          : 'Out-of-pocket (Provider Payment Ledger)',
        paid_directly_with_hsa: ledgerToSave.paidWithHsa,
        receipt_serial: `LEDGER:${paymentDate}:${groupTotal.toFixed(2)}`,
        payment_status: 'paid',
        import_source: 'inbox_ai',
        notes: [
          `From provider payment ledger (${item.metadata.originalFilename || 'ledger.pdf'})`,
          ...mergedEntries.map((e) => `- Service ${e.serviceDate}: $${e.amount.toFixed(2)}`),
        ].join('\n'),
      });
      createdPayments += 1;

      await uploadEncryptedDocument(supabase, ctx, {
        file: fileForVault,
        doc_type: 'payment_proof',
        date_prefix: paymentDate,
        payment_id: paymentId,
      });

      paymentsPool.push({
        id: paymentId,
        household_id: household.id,
        payment_date: paymentDate,
        payee: ledgerToSave.provider || 'Medical Provider',
        total_paid: groupTotal,
        payment_method: ledgerToSave.paidWithHsa
          ? 'HSA (Provider Payment Ledger)'
          : 'Out-of-pocket (Provider Payment Ledger)',
        paid_directly_with_hsa: ledgerToSave.paidWithHsa,
        receipt_serial: `LEDGER:${paymentDate}:${groupTotal.toFixed(2)}`,
        payment_status: 'paid',
        refund_of_payment_id: null,
        import_source: 'inbox_ai',
        legacy_row_reference: null,
        notes: '',
        created_at: new Date().toISOString(),
      });

      for (const e of mergedEntries) {
        await createPaymentAllocation(supabase, household.id, {
          payment_id: paymentId,
          encounter_id: e.encounterId,
          allocation_type: 'payment',
          allocated_amount: e.amount,
        });
        allocationsPool.push({
          id: crypto.randomUUID(),
          household_id: household.id,
          payment_id: paymentId,
          encounter_id: e.encounterId,
          allocation_type: 'payment',
          allocated_amount: e.amount,
          created_at: new Date().toISOString(),
        });

        const poolIdx = encountersPool.findIndex((enc) => enc.id === e.encounterId);
        if (poolIdx >= 0) {
          const cur = encountersPool[poolIdx];
          const nextNetPaid = round2(
            allocationsPool
              .filter((a) => a.encounter_id === cur.id)
              .reduce((s, a) => s + a.allocated_amount, 0),
          );
          const docs: DocumentType[] = ['payment_proof'];
          if (cur.substantiation.has_eob) docs.push('eob');
          if (cur.substantiation.has_itemized_receipt) docs.push('itemized_receipt');
          if (cur.substantiation.has_lmn) docs.push('lmn');
          const nextSub = computeSubstantiationSummary({
            allowedAmount: cur.allowed_amount,
            patientResponsibility: cur.patient_responsibility,
            hsaEligible: cur.hsa_eligible,
            reimbursedElsewhere: cur.reimbursed_elsewhere,
            takenAsItemizedDeduction: cur.taken_as_itemized_deduction,
            lmnRequired: cur.lmn_required,
            manualStatusOverride: cur.manual_status_override,
            netPaid: Math.max(nextNetPaid, cur.substantiation.net_paid),
            paidWithHsaAmount:
              cur.substantiation.paid_with_hsa_amount +
              (ledgerToSave.paidWithHsa ? e.amount : 0),
            hsaReimbursedAmount: cur.substantiation.hsa_reimbursed_amount,
            docTypes: docs,
            isHistoricalBackfill: cur.is_historical_backfill,
          });
          encountersPool[poolIdx] = {
            ...cur,
            substantiation: {
              ...cur.substantiation,
              ...nextSub,
            },
          };
        }
      }
    }

    for (const enc of alreadyPaidEncountersMissingProof) {
      await uploadEncryptedDocument(supabase, ctx, {
        file: fileForVault,
        doc_type: 'payment_proof',
        date_prefix: enc.service_date,
        encounter_id: enc.id,
      });
    }

    await finalizePendingInboxItem(supabase, household.id, item, 'processed');
    clearItemDraftState(item.id);
    return { matchedVisits, createdVisits, createdPayments, skippedAlreadyPaid };
  }

  async function scanSingleItem(item: DecryptedInboxItem): Promise<ScanOutcome> {
    const settings = loadLocalAiSettings();
    const aiEnabled = !loadLocalAiOptOut();

    const setItemStatus = (next: ItemScanState) => {
      setScanStates((prev) => ({
        ...prev,
        [item.id]: next,
      }));
    };

    try {
      let det: DeterministicEobResult = { lineItems: [], remarks: [], confidentFields: [] };
      let aiRes: ExtractedEncounterDraft | null = null;
      let sourceDetail = '';

      const isPdf =
        item.mime_type === 'application/pdf' ||
        item.metadata.originalFilename.toLowerCase().endsWith('.pdf');

      const fileName = item.metadata.originalFilename || '';
      let routedReceipt: PaymentReceiptDraft | null = null;
      let routedMulti: MultiClaimQueueDraft | null = null;
      let routedLedger: ProviderLedgerQueueDraft | null = null;
      let routedSpecialSingle: EncounterDraft | null = null;

      const tryRouteSpecialIntents = (rawText: string): boolean => {
        // 1. Custodian HSA Save-It Printout Summary (5-page Optum report)
        const saveItSummary = parseHsaSaveItSummaryText(rawText);
        if (saveItSummary.isHsaSaveItSummary) {
          const base = draftsById[item.id] ?? emptyDraft(item.metadata.note || '');
          const saveItDraft: EncounterDraft = {
            ...base,
            provider: saveItSummary.custodianName ?? 'HSA Custodian',
            service_description: `Custodian HSA Save-It! Printout (${saveItSummary.claimIds.length} records · $${(saveItSummary.saveItAmount ?? 0).toFixed(2)})`,
            patient_responsibility: 0,
            doc_type: 'other',
            requiresManualReview: true,
            reviewReason: `Custodian HSA Save-It! summary ($${(saveItSummary.saveItAmount ?? 0).toFixed(2)} across ${saveItSummary.claimIds.length} records${saveItSummary.hasZeroWithdrawals ? ', zero withdrawals' : ''}). Archive as vault proof so rows from HSA - Save It.xlsx are not double-counted.`,
            custodianSaveItSummary: saveItSummary,
          };
          routedSpecialSingle = saveItDraft;
          setDraftsById((prev) => ({ ...prev, [item.id]: saveItDraft }));
          setMultiClaimsById((prev) => {
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
          setReceiptsById((prev) => {
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
          setItemStatus({
            status: 'scanned',
            detail: `Detected ${saveItSummary.custodianName} HSA Save-It! printout ($${(saveItSummary.saveItAmount ?? 0).toFixed(2)}).`,
          });
          return true;
        }

        const intent = classifyDocumentIntent(fileName, rawText);

        // 2. Insurance Carrier Premium Notice / Payment Receipt (hsa_eligible = false)
        if (intent === 'premium_statement') {
          const prem = parsePremiumStatementText(rawText, fileName);
          if (prem.isPremiumStatement) {
            const today = new Date().toISOString().slice(0, 10);
            const svcDate = prem.paymentDate ?? today;
            const base = draftsById[item.id] ?? emptyDraft(item.metadata.note || '');
            const premDraft: EncounterDraft = {
              ...base,
              service_date: svcDate,
              plan_year: prem.planYear ?? Number(svcDate.slice(0, 4)),
              provider: prem.carrierName ?? 'Health Insurance Carrier',
              category: 'premium',
              is_preventive: false,
              service_description: `Health insurance premium — ${prem.carrierName ?? 'Carrier'}`,
              visit_summary: prem.notesSummary,
              billed_amount: prem.amount,
              allowed_amount: prem.amount,
              insurance_paid: 0,
              patient_responsibility: prem.amount ?? 0,
              hsa_eligible: false,
              include_in_plan_simulator: false,
              doc_type: 'payment_proof',
              requiresManualReview: prem.ambiguousCoverageYear,
              reviewReason: prem.reviewReason,
              candidatePlanYears: prem.candidatePlanYears,
              completedStatementPayment:
                prem.amount && prem.amount > 0
                  ? {
                      paymentDate: svcDate,
                      amount: prem.amount,
                      paymentMethod: prem.paymentMethodSummary,
                      paymentSerial: prem.serialNumber,
                      notes: prem.notesSummary,
                    }
                  : undefined,
            };
            routedSpecialSingle = premDraft;
            setDraftsById((prev) => ({ ...prev, [item.id]: premDraft }));
            setMultiClaimsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setReceiptsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setItemStatus({
              status: 'scanned',
              detail: `Detected insurance premium (${prem.carrierName}${prem.amount !== null ? `, $${prem.amount.toFixed(2)}` : ''}) — marked HSA-ineligible.`,
            });
            return true;
          }
        }

        // 3. Payment Receipt (all 8 clinical/portal/POS templates)
        if (intent === 'payment_receipt') {
          const receipt = parsePaymentReceiptText(rawText, fileName);
          if (receipt.isPaymentReceipt) {
            const today = new Date().toISOString().slice(0, 10);
            const serial =
              receipt.transactionNumber ?? receipt.traceNumber ?? receipt.recordNumber ?? '';
            const paidWithHsa = /\bhsa\b/i.test(receipt.paymentMethodSummary ?? '');
            const nextReceipt: PaymentReceiptDraft = {
              paymentDate: receipt.paymentDate ?? today,
              filenameServiceDateHint: receipt.filenameServiceDateHint,
              payee: receipt.payee ?? 'Medical Provider',
              totalPaid: receipt.totalAmount ?? 0,
              paymentMethod: receipt.paymentMethodSummary ?? '',
              paidWithHsa,
              receiptSerial: serial,
              notes: receipt.notesSummary,
              allocations: receipt.allocations,
              targetOverrides: {},
            };
            routedReceipt = nextReceipt;
            setReceiptsById((prev) => ({
              ...prev,
              [item.id]: nextReceipt,
            }));
            setMultiClaimsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setItemStatus({
              status: 'scanned',
              detail: `Detected payment receipt${
                receipt.totalAmount !== null ? ` ($${receipt.totalAmount.toFixed(2)})` : ''
              }${receipt.payee ? ` to ${receipt.payee}` : ''}.`,
            });
            return true;
          }
        }

        // 3b. Provider Account / Payment Ledger (multi-visit summary with nested payment postings)
        if (intent === 'provider_ledger') {
          const ledger = parseProviderLedgerText(rawText, fileName);
          if (ledger.isProviderLedger && ledger.visits.length > 0) {
            const nextLedger: ProviderLedgerQueueDraft = {
              provider: ledger.provider ?? 'Medical Provider',
              patientName: ledger.patientName ?? '',
              diagnosisCodes: ledger.diagnosisCodes ?? '',
              category: ledger.category ?? 'other',
              paidWithHsa: false,
              controlTotals: ledger.controlTotals,
              visits: ledger.visits.map((v) => ({ ...v, included: true })),
              notesSummary: ledger.notesSummary,
            };
            routedLedger = nextLedger;
            setLedgersById((prev) => ({
              ...prev,
              [item.id]: nextLedger,
            }));
            setMultiClaimsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setReceiptsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setItemStatus({
              status: 'scanned',
              detail: `Detected provider payment ledger (${ledger.visits.length} visits${
                ledger.controlTotals?.patientPaid !== null &&
                ledger.controlTotals?.patientPaid !== undefined
                  ? `, $${ledger.controlTotals.patientPaid.toFixed(2)} patient paid`
                  : ''
              }${ledger.controlTotals?.reconcilesWithVisits ? ' · totals verified' : ' · review totals'}).`,
            });
            return true;
          }
        }

        // 4. Provider Statement / Itemized Hospital or Multi-Patient Dental Bill
        if (intent === 'provider_statement') {
          const stmt = parseProviderStatementText(rawText, { fileName });
          if (stmt.isProviderStatement) {
            const today = new Date().toISOString().slice(0, 10);
            const svcDate = stmt.serviceDate ?? today;
            const base = draftsById[item.id] ?? emptyDraft(item.metadata.note || '');
            const resp = stmt.trackedPatientResponsibility ?? 0;
            const stmtDraft: EncounterDraft = {
              ...base,
              service_date: svcDate,
              plan_year: Number(svcDate.slice(0, 4)),
              patient_name: stmt.patientName || base.patient_name,
              provider: stmt.provider ?? 'Medical Provider',
              category: stmt.category ?? 'other',
              is_preventive: false,
              service_description: stmt.serviceDescription,
              visit_summary: stmt.visitSummary,
              billed_amount: stmt.isMultiPatient ? resp : stmt.totalCharges,
              allowed_amount: null,
              insurance_paid: null,
              patient_responsibility: resp,
              hsa_eligible: stmt.category !== 'premium',
              doc_type: 'itemized_receipt',
              requiresManualReview: stmt.requiresReview,
              reviewReason: stmt.reviewReason,
              completedStatementPayment:
                stmt.completedPaymentAmount !== null && stmt.completedPaymentAmount > 0
                  ? {
                      paymentDate: stmt.statementDate ?? svcDate,
                      amount: stmt.completedPaymentAmount,
                      paymentMethod: stmt.paymentMethod,
                      paymentSerial: stmt.paymentSerial,
                      notes: stmt.visitSummary,
                    }
                  : undefined,
            };
            routedSpecialSingle = stmtDraft;
            setDraftsById((prev) => ({ ...prev, [item.id]: stmtDraft }));
            setMultiClaimsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setReceiptsById((prev) => {
              const next = { ...prev };
              delete next[item.id];
              return next;
            });
            setItemStatus({
              status: 'scanned',
              detail: `Detected provider statement (${stmt.provider}, $${resp.toFixed(2)}${stmt.isMultiPatient ? ' isolated tracked share' : ''}).`,
            });
            return true;
          }
        }

        // 5. Multi-Claim EOB / Annual Summary
        const multi = parseMultiClaimDocument(rawText);
        if (multi.isMultiClaim && multi.claims.length >= 2) {
          const supersededCount = multi.claims.filter((c) => c.isSuperseded).length;
          const nextMulti: MultiClaimQueueDraft = {
            format: multi.format,
            controlTotals: multi.controlTotals,
            claims: multi.claims.map((c) => ({
              ...c,
              included: !c.isSuperseded,
            })),
          };
          routedMulti = nextMulti;
          setMultiClaimsById((prev) => ({
            ...prev,
            [item.id]: nextMulti,
          }));
          setReceiptsById((prev) => {
            const next = { ...prev };
            delete next[item.id];
            return next;
          });
          setItemStatus({
            status: 'scanned',
            detail: `Detected ${multi.claims.length} claims in document${
              supersededCount > 0
                ? ` (${supersededCount} superseded original${supersededCount === 1 ? '' : 's'} unchecked)`
                : ''
            }${
              multi.controlTotals?.reconcilesWithActiveClaims &&
              multi.controlTotals.patientResponsibility !== null
                ? ` · Control total $${multi.controlTotals.patientResponsibility.toFixed(2)} verified`
                : ''
            }.`,
          });
          return true;
        }

        return false;
      };

      if (isPdf) {
        const pdf = await extractTextFromPdfBytes(item.fileBytes);
        if (!pdf.isLikelyScanned) {
          if (tryRouteSpecialIntents(pdf.text)) {
            if (routedReceipt) return { ok: true, kind: 'receipt', receiptDraft: routedReceipt };
            if (routedLedger) return { ok: true, kind: 'ledger', ledgerDraft: routedLedger };
            if (routedMulti) return { ok: true, kind: 'multi', multiDraft: routedMulti };
            if (routedSpecialSingle) {
              return { ok: true, kind: 'single', singleDraft: routedSpecialSingle };
            }
          }
          det = parseEobOrBillText(pdf.text);
          let aiUsed = false;

          // Stage 5 Gate: Skip Ollama completely when deterministic spatial extraction already reconciled all core numbers & line descriptions
          const detComplete =
            isDeterministicEobComplete(det) && Boolean(det.service_description?.trim());

          if (aiEnabled && !detComplete) {
            setItemStatus({
              status: 'scanning_ai',
              detail: `Enriching missing fields on ${pdf.pageCount}-page PDF via ${settings.textModel}...`,
            });
            try {
              aiRes = await extractDocumentWithOllama(settings, { text: pdf.text });
              aiUsed = true;
            } catch (aiErr) {
              if (det.confidentFields.length < 2) {
                throw aiErr;
              }
            }
          }

          sourceDetail = aiUsed
            ? `Extracted from ${pdf.pageCount}-page PDF (spatial EOB solver + ${settings.textModel}).`
            : `Extracted deterministically from ${pdf.pageCount}-page PDF (balanced spatial EOB solver).`;
        } else {
          // Stage 1: Always run multi-page OCR first so Stages 2-4 deterministic routing & parsers
          // handle receipts, statements, premiums, Save-It summaries, and EOBs without vision hallucination.
          setItemStatus({
            status: 'scanning_ocr',
            detail: `Running multi-page OCR across ${Math.min(pdf.pageCount, 8)} scanned page${pdf.pageCount === 1 ? '' : 's'}...`,
          });
          let ocrText = '';
          let pagesOcred = 0;
          try {
            const multiOcr = await extractMultiPageOcrFromPdfBytes(item.fileBytes, {
              maxPages: 8,
              scale: 1.75,
              onPageProgress: (page, total) => {
                setItemStatus({
                  status: 'scanning_ocr',
                  detail: `Running OCR on page ${page} of ${total}...`,
                });
              },
            });
            ocrText = multiOcr.text;
            pagesOcred = multiOcr.pagesOcred;
          } catch (ocrErr) {
            if (!aiEnabled || settings.scannedMode !== 'vision') {
              throw ocrErr;
            }
          }

          if (ocrText.trim().length > 0 && tryRouteSpecialIntents(ocrText)) {
            if (routedReceipt) return { ok: true, kind: 'receipt', receiptDraft: routedReceipt };
            if (routedLedger) return { ok: true, kind: 'ledger', ledgerDraft: routedLedger };
            if (routedMulti) return { ok: true, kind: 'multi', multiDraft: routedMulti };
            if (routedSpecialSingle) {
              return { ok: true, kind: 'single', singleDraft: routedSpecialSingle };
            }
          }

          det = parseEobOrBillText(ocrText);
          const detComplete =
            isDeterministicEobComplete(det) && Boolean(det.service_description?.trim());
          let aiUsed = false;

          // Stage 5: Gated Local AI fallback only when deterministic routing & parsing are incomplete
          if (aiEnabled && !detComplete) {
            if (settings.scannedMode === 'vision') {
              const pngBlob = await renderPdfPageToPngBlob(item.fileBytes, 1, 1.75);
              const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
              const imageBase64 = bytesToBase64(pngBytes);
              setItemStatus({
                status: 'scanning_ai',
                detail: `Reading scanned PDF via vision model ${settings.visionModel}...`,
              });
              try {
                aiRes = await extractDocumentWithOllama(settings, { imageBase64 });
                aiUsed = true;
              } catch (aiErr) {
                if (!det || det.confidentFields.length < 2) {
                  throw aiErr;
                }
              }
              sourceDetail = aiUsed
                ? `Scanned PDF (${pagesOcred}p OCR + vision fallback ${settings.visionModel}).`
                : `Scanned PDF (${pagesOcred}p OCR) extracted via deterministic parser.`;
            } else {
              setItemStatus({
                status: 'scanning_ai',
                detail: `Sending ${pagesOcred}-page OCR text to ${settings.textModel}...`,
              });
              try {
                aiRes = await extractDocumentWithOllama(settings, { text: ocrText });
                aiUsed = true;
              } catch (aiErr) {
                if (!det || det.confidentFields.length < 2) {
                  throw aiErr;
                }
              }
              sourceDetail = aiUsed
                ? `Scanned PDF (${pagesOcred}p OCR) extracted + ${settings.textModel}.`
                : `Scanned PDF (${pagesOcred}p OCR) extracted via deterministic parser.`;
            }
          } else {
            sourceDetail = `Scanned PDF (${pagesOcred}p OCR) extracted via deterministic parser.`;
          }
        }
      } else if (item.mime_type.startsWith('text/')) {
        const text = new TextDecoder().decode(item.fileBytes);
        if (tryRouteSpecialIntents(text)) {
          if (routedReceipt) return { ok: true, kind: 'receipt', receiptDraft: routedReceipt };
          if (routedLedger) return { ok: true, kind: 'ledger', ledgerDraft: routedLedger };
          if (routedMulti) return { ok: true, kind: 'multi', multiDraft: routedMulti };
          if (routedSpecialSingle) {
            return { ok: true, kind: 'single', singleDraft: routedSpecialSingle };
          }
        }
        det = parseEobOrBillText(text);
        const detComplete =
          isDeterministicEobComplete(det) && Boolean(det.service_description?.trim());
        let aiUsed = false;
        if (aiEnabled && !detComplete) {
          setItemStatus({
            status: 'scanning_ai',
            detail: `Reading text document via ${settings.textModel}...`,
          });
          try {
            aiRes = await extractDocumentWithOllama(settings, { text });
            aiUsed = true;
          } catch (aiErr) {
            if (det.confidentFields.length < 2) throw aiErr;
          }
        }
        sourceDetail = aiUsed
          ? `Extracted from text document via ${settings.textModel}.`
          : 'Extracted deterministically from text document.';
      } else if (item.mime_type.startsWith('image/')) {
        // Stage 1: Always run browser OCR first so deterministic receipt/statement/EOB routing runs before vision AI
        setItemStatus({
          status: 'scanning_ocr',
          detail: 'Running local browser OCR on image...',
        });
        let ocrText = '';
        try {
          ocrText = await extractTextWithOcr(
            new Blob([item.fileBytes], { type: item.mime_type }),
          );
        } catch (ocrErr) {
          if (!aiEnabled || settings.scannedMode !== 'vision') {
            throw ocrErr;
          }
        }

        if (ocrText.trim().length > 0 && tryRouteSpecialIntents(ocrText)) {
          if (routedReceipt) return { ok: true, kind: 'receipt', receiptDraft: routedReceipt };
          if (routedLedger) return { ok: true, kind: 'ledger', ledgerDraft: routedLedger };
          if (routedMulti) return { ok: true, kind: 'multi', multiDraft: routedMulti };
          if (routedSpecialSingle) {
            return { ok: true, kind: 'single', singleDraft: routedSpecialSingle };
          }
        }

        det = parseEobOrBillText(ocrText);
        const detComplete =
          isDeterministicEobComplete(det) && Boolean(det.service_description?.trim());
        let aiUsed = false;

        if (aiEnabled && !detComplete) {
          if (settings.scannedMode === 'vision') {
            setItemStatus({
              status: 'scanning_ai',
              detail: `Reading image via local vision model ${settings.visionModel}...`,
            });
            const imageBase64 = bytesToBase64(item.fileBytes);
            try {
              aiRes = await extractDocumentWithOllama(settings, { imageBase64 });
              aiUsed = true;
            } catch (aiErr) {
              if (!det || det.confidentFields.length < 2) throw aiErr;
            }
            sourceDetail = aiUsed
              ? `Extracted via browser OCR + vision fallback (${settings.visionModel}).`
              : 'Extracted via offline browser OCR + EOB parser.';
          } else {
            setItemStatus({
              status: 'scanning_ai',
              detail: `Sending OCR text to ${settings.textModel}...`,
            });
            try {
              aiRes = await extractDocumentWithOllama(settings, { text: ocrText });
              aiUsed = true;
            } catch (aiErr) {
              if (!det || det.confidentFields.length < 2) throw aiErr;
            }
            sourceDetail = aiUsed
              ? `Extracted via browser OCR + ${settings.textModel}.`
              : 'Extracted via offline browser OCR + EOB parser.';
          }
        } else {
          sourceDetail = 'Extracted via offline browser OCR + EOB parser.';
        }
      } else {
        throw new Error(`Unsupported file type for AI extraction: ${item.mime_type}`);
      }

      const merged = mergeExtractedDrafts(det, aiRes);

      const base = draftsById[item.id] ?? emptyDraft(item.metadata.note || '');
      const singleDraft: EncounterDraft = {
        ...base,
        service_date: merged.service_date,
        plan_year: Number(merged.service_date.slice(0, 4)),
        patient_name: merged.patient_name || base.patient_name,
        provider: merged.provider || base.provider,
        category: merged.category,
        is_preventive: merged.is_preventive,
        service_description: merged.service_description || base.service_description,
        visit_summary: merged.visit_summary || base.visit_summary || '',
        cpt_codes: merged.cpt_codes || base.cpt_codes,
        diagnosis_codes: merged.diagnosis_codes || base.diagnosis_codes,
        claim_id: merged.claim_id || base.claim_id,
        original_claim_id: det.original_claim_id,
        billed_amount: merged.billed_amount,
        allowed_amount: merged.allowed_amount,
        insurance_paid: merged.insurance_paid,
        deductible_applied: merged.deductible_applied,
        coinsurance_applied: merged.coinsurance_applied,
        copay_applied: merged.copay_applied,
        patient_responsibility: merged.patient_responsibility,
        hsa_eligible: merged.category === 'premium' ? false : base.hsa_eligible,
        doc_type: merged.doc_type,
      };

      setDraftsById((prev) => ({
        ...prev,
        [item.id]: singleDraft,
      }));

      setMultiClaimsById((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setReceiptsById((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setLedgersById((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });

      setItemStatus({ status: 'scanned', detail: sourceDetail });
      return { ok: true, kind: 'single', singleDraft };
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Document extraction failed. Check Settings -> Local AI or enter fields manually.';
      setItemStatus({ status: 'error', error: msg });
      return { ok: false, error: msg };
    }
  }

  async function handleScanSelected() {
    if (!selectedItem || batchRunning) return;
    setError(null);
    await scanSingleItem(selectedItem);
  }

  async function handleScanQueue() {
    if (batchRunning || items.length === 0) return;
    setError(null);
    setNotice(null);
    cancelBatchRef.current = false;
    setBatchRunning(true);

    let completed = 0;
    let autoCommitted = 0;
    let flaggedForReview = 0;
    let failed = 0;
    const liveEncounters = [...existingEncounters];
    const livePayments = [...existingPayments];
    const liveAllocations = [...existingAllocations];

    try {
      for (const item of items) {
        if (cancelBatchRef.current) break;
        const currentStatus = scanStates[item.id]?.status ?? 'queued';
        if (currentStatus === 'scanned' || currentStatus === 'committed') continue;

        const outcome = await scanSingleItem(item);
        if (!outcome.ok) {
          failed += 1;
          continue;
        }
        completed += 1;

        if (!autoCommitClean) continue;

        let evalResult = { clean: false, issues: ['Unknown document format'] };
        if (outcome.kind === 'receipt' && outcome.receiptDraft) {
          evalResult = evaluatePaymentReceiptForAutoCommit(outcome.receiptDraft);
        } else if (outcome.kind === 'ledger' && outcome.ledgerDraft) {
          const totalsOk = Boolean(outcome.ledgerDraft.controlTotals?.reconcilesWithVisits);
          evalResult =
            outcome.ledgerDraft.visits.length > 0 && totalsOk
              ? { clean: true, issues: [] }
              : {
                  clean: false,
                  issues: [
                    'Provider ledger totals could not be automatically verified — review before saving.',
                  ],
                };
        } else if (outcome.kind === 'multi' && outcome.multiDraft) {
          evalResult = evaluateMultiClaimForAutoCommit(outcome.multiDraft.claims);
        } else if (outcome.kind === 'single' && outcome.singleDraft) {
          if (outcome.singleDraft.requiresManualReview) {
            evalResult = {
              clean: false,
              issues: [
                outcome.singleDraft.reviewReason ??
                  'Requires confirmation before committing to ledger.',
              ],
            };
          } else {
            evalResult = evaluateEncounterForAutoCommit(outcome.singleDraft);
          }
        }

        if (!evalResult.clean) {
          flaggedForReview += 1;
          setScanStates((prev) => ({
            ...prev,
            [item.id]: {
              status: 'needs_review',
              detail: prev[item.id]?.detail,
              error: evalResult.issues.join(' · '),
            },
          }));
          continue;
        }

        try {
          if (outcome.kind === 'receipt' && outcome.receiptDraft) {
            await commitPaymentReceiptItem(
              item,
              outcome.receiptDraft,
              liveEncounters,
              livePayments,
              liveAllocations,
            );
          } else if (outcome.kind === 'ledger' && outcome.ledgerDraft) {
            await commitProviderLedgerItem(
              item,
              outcome.ledgerDraft,
              liveEncounters,
              livePayments,
              liveAllocations,
            );
          } else if (outcome.kind === 'multi' && outcome.multiDraft) {
            await commitMultiClaimItem(
              item,
              outcome.multiDraft,
              liveEncounters,
              livePayments,
              liveAllocations,
            );
          } else if (outcome.kind === 'single' && outcome.singleDraft) {
            await commitSingleEncounterItem(
              item,
              outcome.singleDraft,
              liveEncounters,
              livePayments,
              liveAllocations,
            );
          }
          autoCommitted += 1;
          setScanStates((prev) => ({
            ...prev,
            [item.id]: {
              status: 'committed',
              detail: 'Auto-committed to ledger & archived.',
            },
          }));
        } catch (commitErr) {
          flaggedForReview += 1;
          setScanStates((prev) => ({
            ...prev,
            [item.id]: {
              status: 'needs_review',
              error:
                commitErr instanceof Error
                  ? commitErr.message
                  : 'Auto-commit failed — review manually.',
            },
          }));
        }
      }

      if (autoCommitted > 0) {
        await loadInbox();
      }

      if (!cancelBatchRef.current) {
        if (autoCommitClean) {
          setNotice(
            `Bulk scan finished: ${autoCommitted} auto-committed cleanly, ${flaggedForReview + failed} flagged for review${
              flaggedForReview + failed > 0 ? ' (select highlighted files below to fix)' : ''
            }.`,
          );
        } else {
          setNotice(
            `Queue scan finished: ${completed} document${completed === 1 ? '' : 's'} scanned${
              failed > 0 ? `, ${failed} failed` : ''
            }. Review & save each file into your ledger.`,
          );
        }
      } else {
        setNotice(
          `Queue scan paused after ${completed} document${completed === 1 ? '' : 's'}${
            autoCommitted > 0 ? ` (${autoCommitted} auto-committed)` : ''
          }.`,
        );
      }
    } finally {
      setBatchRunning(false);
    }
  }

  function handleStopBatch() {
    cancelBatchRef.current = true;
  }

  async function handleSaveTriage(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !selectedItem) return;
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      if (draft.custodianSaveItSummary) {
        await commitCustodianSaveItArchiveItem(selectedItem);
        setNotice(
          'Archived custodian HSA Save-It! printout in your encrypted document vault without duplicating spreadsheet rows.',
        );
        await loadInbox();
        return;
      }

      const pool = [...existingEncounters];
      const payPool = [...existingPayments];
      const allocPool = [...existingAllocations];
      const { mergedExisting } = await commitSingleEncounterItem(
        selectedItem,
        draft,
        pool,
        payPool,
        allocPool,
      );

      setNotice(
        mergedExisting
          ? 'Merged details into matching existing visit and attached encrypted PDF.'
          : 'Saved to ledger and attached encrypted PDF/artifact to the clinical encounter.',
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save file to ledger');
    } finally {
      setSaving(false);
    }
  }

  async function handleImportMultiClaims(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !selectedItem || !selectedMultiClaim) return;
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      const pool = [...existingEncounters];
      const payPool = [...existingPayments];
      const allocPool = [...existingAllocations];
      const { importedCount, mergedCount } = await commitMultiClaimItem(
        selectedItem,
        selectedMultiClaim,
        pool,
        payPool,
        allocPool,
      );
      setNotice(
        `Imported ${importedCount} claim${importedCount === 1 ? '' : 's'}${
          mergedCount > 0 ? ` (${mergedCount} merged into existing visits)` : ''
        } and archived the encrypted PDF.`,
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import selected claims');
    } finally {
      setSaving(false);
    }
  }

  async function handleSavePaymentReceipt(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !selectedItem || !selectedReceipt) return;
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      const pool = [...existingEncounters];
      const payPool = [...existingPayments];
      const allocPool = [...existingAllocations];
      const { matchedCount, inferredCount, upgradedAutoCopayCount } =
        await commitPaymentReceiptItem(selectedItem, selectedReceipt, pool, payPool, allocPool);
      setNotice(
        `Saved payment receipt (${matchedCount} matched visit${matchedCount === 1 ? '' : 's'}${
          upgradedAutoCopayCount > 0
            ? `, ${upgradedAutoCopayCount} AUTO-COPAY upgraded to Grade A`
            : ''
        }${
          inferredCount > 0
            ? `, ${inferredCount} inferred visit${inferredCount === 1 ? '' : 's'} created`
            : ''
        }) and archived proof of payment.`,
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save payment receipt');
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveProviderLedger(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey || !selectedItem || !selectedLedger) return;
    setSaving(true);
    setError(null);
    setNotice(null);

    try {
      const pool = [...existingEncounters];
      const payPool = [...existingPayments];
      const allocPool = [...existingAllocations];
      const { matchedVisits, createdVisits, createdPayments, skippedAlreadyPaid } =
        await commitProviderLedgerItem(selectedItem, selectedLedger, pool, payPool, allocPool);
      setNotice(
        `Reconciled provider ledger (${matchedVisits} matched, ${createdVisits} created, ${createdPayments} payment${createdPayments === 1 ? '' : 's'} saved${
          skippedAlreadyPaid > 0
            ? `, ${skippedAlreadyPaid} already-paid visit${skippedAlreadyPaid === 1 ? '' : 's'} skipped to avoid duplicates`
            : ''
        }) and archived payment proof.`,
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save provider payment ledger');
    } finally {
      setSaving(false);
    }
  }

  async function handleDismiss(item: DecryptedInboxItem) {
    if (!household) return;
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      await finalizePendingInboxItem(supabase, household.id, item, 'dismissed');
      clearItemDraftState(item.id);
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to dismiss file');
    }
  }

  async function handleGenerateToken() {
    if (!user) return;
    setTokenBusy(true);
    setError(null);
    try {
      const { token, tokenHash } = await generateInboxApiToken();
      const supabase = getSupabaseBrowserClient();
      const { error: updErr } = await supabase
        .from('user_security_profile')
        .update({
          inbox_api_token_hash: tokenHash,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', user.id);

      if (updErr) throw new Error(updErr.message);
      setNewApiToken(token);
      await refreshAccountState();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate inbox API token');
    } finally {
      setTokenBusy(false);
    }
  }

  const eobCheck = validateEobArithmetic({
    billed_amount: draft.billed_amount ?? null,
    allowed_amount: draft.allowed_amount ?? null,
    insurance_paid: draft.insurance_paid ?? null,
    deductible_applied: draft.deductible_applied ?? null,
    coinsurance_applied: draft.coinsurance_applied ?? null,
    copay_applied: draft.copay_applied ?? null,
    patient_responsibility: draft.patient_responsibility,
  });

  const itemScanning =
    selectedScanState.status === 'scanning_ocr' || selectedScanState.status === 'scanning_ai';

  return (
    <div className="space-y-4">
      {showShortcutGuide && (
        <section className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-[#0F172A]">
                Phone &amp; iOS Shortcut Uploads (Optional)
              </h2>
              <p className="text-xs text-[#475569]">
                {profile?.inbox_api_token_hash
                  ? 'An upload API token is currently active on your profile.'
                  : 'No upload API token generated yet.'}
              </p>
            </div>
            <button
              type="button"
              disabled={tokenBusy}
              onClick={() => void handleGenerateToken()}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
            >
              <KeyRound className="h-4 w-4" />
              {profile?.inbox_api_token_hash ? 'Rotate API token' : 'Generate API token'}
            </button>
          </div>

          {newApiToken && (
            <div className="rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] p-4 space-y-1.5">
              <p className="font-semibold text-[#0F5132]">
                Copy this token now (shown once — only its SHA-256 hash is stored):
              </p>
              <code className="block break-all rounded bg-white px-3 py-2 font-mono text-xs text-[#0F172A] select-all">
                {newApiToken}
              </code>
            </div>
          )}

          <ol className="list-decimal space-y-1.5 pl-5 text-[#475569]">
            <li>
              In Apple Shortcuts, create a Share Sheet shortcut accepting{' '}
              <strong>Images and PDFs</strong>.
            </li>
            <li>
              Add <strong>Resize Image</strong> (Width:{' '}
              <code className="rounded bg-[#EEF1F4] px-1">1600</code>) and{' '}
              <strong>Convert Image</strong> to JPEG (~200 KB) so uploads stay under 4 MB.
            </li>
            <li>
              Add <strong>Get Contents of URL</strong>:{' '}
              <code className="rounded bg-[#EEF1F4] px-1">POST</code>{' '}
              <code className="rounded bg-[#EEF1F4] px-1">{originUrl}/api/inbox/upload</code> with
              header{' '}
              <code className="rounded bg-[#EEF1F4] px-1">
                Authorization: Bearer &lt;your-token&gt;
              </code>{' '}
              and Form field <code className="rounded bg-[#EEF1F4] px-1">file</code>.
            </li>
          </ol>
        </section>
      )}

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

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left Queue Panel */}
        <div className="lg:col-span-4 rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
          <div className="border-b border-[#E2E6EC] px-4 py-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-sm text-[#0F172A]">
                Uploaded PDFs &amp; photos ({items.length})
              </span>
              <div className="flex flex-wrap items-center gap-2.5">
                {items.length > 0 && (
                  <label
                    className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#475569] cursor-pointer"
                    title="Automatically save and archive scanned files that pass validation checks; flag only items with errors or mismatches"
                  >
                    <input
                      type="checkbox"
                      checked={autoCommitClean}
                      disabled={batchRunning}
                      onChange={(e) => setAutoCommitClean(e.target.checked)}
                      className="rounded border-[#CBD5E1]"
                    />
                    Auto-commit clean
                  </label>
                )}
                {items.length > 0 && (
                  batchRunning ? (
                    <button
                      type="button"
                      onClick={handleStopBatch}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-1 text-xs font-medium text-[#B91C1C] hover:bg-[#FEE2E2]"
                    >
                      <Square className="h-3 w-3" />
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={queueStats.remaining === 0}
                      onClick={() => void handleScanQueue()}
                      className="hl-transition inline-flex items-center gap-1 rounded-lg bg-[#0F5132] px-2.5 py-1 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-45"
                    >
                      <Play className="h-3 w-3" />
                      {queueStats.remaining > 0
                        ? `Scan Queue (${queueStats.remaining})`
                        : 'All scanned'}
                    </button>
                  )
                )}
              </div>
            </div>

            {items.length > 0 && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-[#475569] tabular-nums">
                  <span>
                    {queueStats.scanned} complete · {queueStats.inProgress} running ·{' '}
                    {queueStats.remaining} remaining
                  </span>
                  <span>{queueStats.pct}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-[#EEF1F4]">
                  <div
                    className="h-full bg-[#0F5132] transition-all duration-300"
                    style={{ width: `${queueStats.pct}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          {loading ? (
            <div className="p-4 text-sm text-[#475569]">Decrypting pending files...</div>
          ) : items.length === 0 ? (
            <div className="p-4 text-sm text-[#475569]">
              No PDFs or receipt photos waiting review. Drop files above anytime.
            </div>
          ) : (
            <ul className="divide-y divide-[#E2E6EC] max-h-[680px] overflow-y-auto">
              {items.map((item) => {
                const active = item.id === selectedId;
                const st = scanStates[item.id]?.status ?? 'queued';
                return (
                  <li
                    key={item.id}
                    className={`flex items-center justify-between gap-2 px-4 py-3 text-sm ${
                      active ? 'bg-[#ECFDF5]' : 'hover:bg-[#F7F8F9]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <p className="truncate font-medium text-[#0F172A]">
                        {item.metadata.originalFilename}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {st === 'scanned' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#D1FAE5] px-2 py-0.5 text-[10px] font-semibold text-[#065F46]">
                            <CheckCircle2 className="h-3 w-3" />
                            Scanned
                          </span>
                        )}
                        {st === 'committed' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#D1FAE5] px-2 py-0.5 text-[10px] font-semibold text-[#065F46]">
                            <CheckCircle2 className="h-3 w-3" />
                            Committed
                          </span>
                        )}
                        {st === 'needs_review' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-semibold text-[#92400E]">
                            <AlertTriangle className="h-3 w-3" />
                            Needs review
                          </span>
                        )}
                        {st === 'scanning_ocr' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-semibold text-[#92400E]">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            OCR running...
                          </span>
                        )}
                        {st === 'scanning_ai' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-semibold text-[#92400E]">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Scanning AI...
                          </span>
                        )}
                        {st === 'error' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#FEE2E2] px-2 py-0.5 text-[10px] font-semibold text-[#B91C1C]">
                            <AlertTriangle className="h-3 w-3" />
                            Failed
                          </span>
                        )}
                        {st === 'queued' && (
                          <span className="inline-flex items-center rounded-full bg-[#EEF1F4] px-2 py-0.5 text-[10px] font-medium text-[#475569]">
                            Queued
                          </span>
                        )}
                        <span className="text-[11px] text-[#475569] tabular-nums">
                          {formatDate(item.created_at)}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDismiss(item)}
                      aria-label="Remove pending file"
                      className="text-[#475569] hover:text-[#B91C1C]"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Right Preview & Form Panel */}
        <div className="lg:col-span-8 space-y-4">
          {!selectedItem ? (
            <div className="rounded-xl border border-[#E2E6EC] bg-white p-8 text-sm text-[#475569]">
              Drop a PDF, photo, plan benefit document, CSV, or Excel spreadsheet above — click{' '}
              <strong>Scan Queue</strong> to automatically extract fields across your documents,
              then review and save each into your vault.
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-[#E2E6EC] bg-white overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E6EC] px-5 py-3">
                  <div>
                    <p className="text-sm font-semibold text-[#0F172A]">
                      {selectedItem.metadata.originalFilename}
                    </p>
                    {selectedItem.metadata.note && (
                      <p className="text-xs text-[#475569]">Note: {selectedItem.metadata.note}</p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {aiOptedOut && (
                      <Link
                        href="/settings"
                        className="inline-flex items-center gap-1 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
                      >
                        <Settings className="h-3.5 w-3.5" />
                        Enable Local AI
                      </Link>
                    )}
                    <button
                      type="button"
                      disabled={itemScanning || batchRunning}
                      onClick={() => void handleScanSelected()}
                      className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {itemScanning
                        ? 'Scanning file...'
                        : aiOptedOut
                          ? 'Auto-extract EOB'
                          : 'Auto-fill with Local AI'}
                    </button>
                  </div>
                </div>

                <DocumentPreview
                  bytes={selectedItem.fileBytes}
                  mimeType={selectedItem.mime_type}
                  fileName={selectedItem.metadata.originalFilename}
                  className="h-[420px]"
                />
              </div>

              {(selectedScanState.status === 'scanning_ocr' ||
                selectedScanState.status === 'scanning_ai') && (
                <div className="flex items-center gap-2 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2.5 text-xs font-medium text-[#92400E]">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                  <span>{selectedScanState.detail ?? 'Scanning document...'}</span>
                </div>
              )}

              {(selectedScanState.status === 'scanned' ||
                selectedScanState.status === 'committed') &&
                selectedScanState.detail && (
                <div className="flex items-center gap-2 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-2.5 text-xs font-medium text-[#0F5132]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{selectedScanState.detail}</span>
                </div>
              )}

              {selectedScanState.status === 'needs_review' && (
                <div className="flex items-start gap-2 rounded-lg border border-[#FCD34D] bg-[#FFFBEB] px-4 py-2.5 text-xs font-medium text-[#92400E]">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Flagged for manual review (not auto-committed):</p>
                    <p>{selectedScanState.error}</p>
                  </div>
                </div>
              )}

              {selectedScanState.status === 'error' && selectedScanState.error && (
                <div className="flex items-center gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs font-medium text-[#B91C1C]">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{selectedScanState.error}</span>
                </div>
              )}

              {selectedReceipt ? (
                <form
                  onSubmit={handleSavePaymentReceipt}
                  className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E6EC] pb-3">
                    <div>
                      <h3 className="font-semibold text-[#0F172A]">
                        Payment Receipt Detected
                      </h3>
                      <p className="text-xs text-[#475569]">
                        Saves directly to your Payments ledger and attaches this document as{' '}
                        <code>payment_proof</code>.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setReceiptsById((prev) => {
                          const next = { ...prev };
                          delete next[selectedItem.id];
                          return next;
                        })
                      }
                      className="text-xs font-medium text-[#475569] underline hover:text-[#0F172A]"
                    >
                      Treat as clinical encounter instead
                    </button>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div>
                      <label className="block font-medium">Payment date</label>
                      <input
                        type="date"
                        required
                        value={selectedReceipt.paymentDate}
                        onChange={(e) =>
                          setReceiptsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedReceipt,
                              paymentDate: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block font-medium">Payee / Provider</label>
                      <input
                        type="text"
                        required
                        value={selectedReceipt.payee}
                        onChange={(e) =>
                          setReceiptsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedReceipt,
                              payee: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div>
                      <label className="block font-medium">Total paid ($)</label>
                      <input
                        type="number"
                        step="0.01"
                        required
                        value={selectedReceipt.totalPaid}
                        onChange={(e) =>
                          setReceiptsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedReceipt,
                              totalPaid: Number(e.target.value),
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block font-medium">Payment method</label>
                      <input
                        type="text"
                        value={selectedReceipt.paymentMethod}
                        onChange={(e) =>
                          setReceiptsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedReceipt,
                              paymentMethod: e.target.value,
                            },
                          }))
                        }
                        placeholder="VISA ending in 4242"
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="block font-medium">Receipt / Trace #</label>
                      <input
                        type="text"
                        value={selectedReceipt.receiptSerial}
                        onChange={(e) =>
                          setReceiptsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedReceipt,
                              receiptSerial: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs font-medium text-[#0F172A]">
                    <input
                      type="checkbox"
                      checked={selectedReceipt.paidWithHsa}
                      onChange={(e) =>
                        setReceiptsById((prev) => ({
                          ...prev,
                          [selectedItem.id]: {
                            ...selectedReceipt,
                            paidWithHsa: e.target.checked,
                          },
                        }))
                      }
                      className="rounded border-[#CBD5E1]"
                    />
                    Paid directly from HSA / FSA account
                  </label>

                  {selectedReceipt.allocations.length > 0 ? (
                    <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3 space-y-2">
                      <p className="text-xs font-semibold text-[#0F172A]">
                        Itemized visit matching ({selectedReceipt.allocations.length})
                      </p>
                      <div className="space-y-2">
                        {selectedReceipt.allocations.map((a, idx) => {
                          const autoMatch = findMatchingEncounter(existingEncounters, {
                            serviceDate: a.serviceDate,
                            provider: a.provider || selectedReceipt.payee,
                            amount: a.amount,
                          });
                          const overrideVal = selectedReceipt.targetOverrides[idx] ?? '__auto__';
                          return (
                            <div
                              key={idx}
                              className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E2E6EC] bg-white px-3 py-2 text-xs"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="font-medium text-[#0F172A]">{a.description}</p>
                                <p className="text-[11px] text-[#475569]">
                                  {autoMatch
                                    ? `Auto-matched: ${autoMatch.encounter.service_date} · ${autoMatch.encounter.provider}`
                                    : a.serviceDate
                                      ? `Will create inferred visit (${a.serviceDate} · ${a.provider || selectedReceipt.payee})`
                                      : 'No service date — choose a visit or leave unallocated'}
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                <select
                                  value={overrideVal}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setReceiptsById((prev) => ({
                                      ...prev,
                                      [selectedItem.id]: {
                                        ...selectedReceipt,
                                        targetOverrides: {
                                          ...selectedReceipt.targetOverrides,
                                          [idx]: val,
                                        },
                                      },
                                    }));
                                  }}
                                  className="max-w-[230px] rounded border border-[#E2E6EC] bg-white px-2 py-1 text-[11px] text-[#0F172A]"
                                >
                                  <option value="__auto__">
                                    {autoMatch ? 'Auto (matched visit)' : 'Auto (create inferred visit)'}
                                  </option>
                                  <option value="__unallocated__">Leave unallocated</option>
                                  {existingEncounters.map((enc) => (
                                    <option key={enc.id} value={enc.id}>
                                      {enc.service_date} · {enc.provider} (${enc.patient_responsibility.toFixed(2)})
                                    </option>
                                  ))}
                                </select>
                                <span className="font-mono font-semibold text-[#0F172A]">
                                  ${a.amount.toFixed(2)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    (() => {
                      const autoCopayIds = new Set<string>();
                      for (const enc of existingEncounters) {
                        if (
                          findAutoCopayPaymentToUpgrade(
                            enc.id,
                            existingPayments,
                            existingAllocations,
                          )
                        ) {
                          autoCopayIds.add(enc.id);
                        }
                      }
                      const subsetMatch = findSubsetSumEncounterMatches(existingEncounters, {
                        paymentDate: selectedReceipt.paymentDate,
                        payee: selectedReceipt.payee,
                        totalPaid: selectedReceipt.totalPaid,
                        autoCopayEncounterIds: autoCopayIds,
                      });
                      const autoMatch = subsetMatch
                        ? null
                        : findMatchingEncounter(existingEncounters, {
                            serviceDate:
                              selectedReceipt.filenameServiceDateHint ??
                              selectedReceipt.paymentDate,
                            paymentDate: selectedReceipt.paymentDate,
                            provider: selectedReceipt.payee,
                            amount: selectedReceipt.totalPaid,
                          });
                      const overrideVal = selectedReceipt.targetOverrides[0] ?? '__auto__';
                      return (
                        <div className="rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3 space-y-1.5 text-xs">
                          <label className="block font-semibold text-[#0F172A]">
                            Link receipt to visit(s)
                          </label>
                          {subsetMatch && overrideVal === '__auto__' && (
                            <p className="rounded border border-[#BBF7D0] bg-[#ECFDF5] px-2.5 py-1.5 text-[11px] font-medium text-[#0F5132]">
                              Bundled subset-sum match ({subsetMatch.encounters.length} visits = $
                              {selectedReceipt.totalPaid.toFixed(2)}):{' '}
                              {subsetMatch.encounters
                                .map(
                                  (e, i) =>
                                    `${e.service_date} ${e.provider} ($${subsetMatch.allocatedAmounts[i].toFixed(2)})`,
                                )
                                .join(' + ')}
                            </p>
                          )}
                          <select
                            value={overrideVal}
                            onChange={(e) => {
                              const val = e.target.value;
                              setReceiptsById((prev) => ({
                                ...prev,
                                [selectedItem.id]: {
                                  ...selectedReceipt,
                                  targetOverrides: {
                                    ...selectedReceipt.targetOverrides,
                                    [0]: val,
                                  },
                                },
                              }));
                            }}
                            className="w-full rounded border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
                          >
                            <option value="__auto__">
                              {subsetMatch
                                ? `Auto (split across ${subsetMatch.encounters.length} bundled visits)`
                                : autoMatch
                                  ? `Auto-matched: ${autoMatch.encounter.service_date} · ${autoMatch.encounter.provider}`
                                  : 'No automatic date/provider match (leave unallocated)'}
                            </option>
                            <option value="__unallocated__">Leave unallocated</option>
                            {existingEncounters.map((enc) => (
                              <option key={enc.id} value={enc.id}>
                                {enc.service_date} · {enc.provider} ($
                                {enc.patient_responsibility.toFixed(2)})
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    })()
                  )}

                  <div>
                    <label className="block font-medium">Notes (encrypted)</label>
                    <textarea
                      rows={3}
                      value={selectedReceipt.notes}
                      onChange={(e) =>
                        setReceiptsById((prev) => ({
                          ...prev,
                          [selectedItem.id]: {
                            ...selectedReceipt,
                            notes: e.target.value,
                          },
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-xs"
                    />
                  </div>

                  <div className="flex justify-end border-t border-[#E2E6EC] pt-4">
                    <button
                      type="submit"
                      disabled={saving}
                      className="hl-transition rounded-lg bg-[#0F5132] px-5 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      {saving ? 'Encrypting & saving payment...' : 'Save payment & archive proof'}
                    </button>
                  </div>
                </form>
              ) : selectedLedger ? (
                <form
                  onSubmit={handleSaveProviderLedger}
                  className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E6EC] pb-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-semibold text-[#0F172A]">
                          Provider Payment Ledger Detected ({selectedLedger.visits.length} visits)
                        </h3>
                        {selectedLedger.controlTotals?.reconcilesWithVisits ? (
                          <span className="rounded-full bg-[#D1FAE5] px-2 py-0.5 text-[10px] font-semibold text-[#065F46]">
                            Totals verified
                          </span>
                        ) : (
                          <span className="rounded-full bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-semibold text-[#92400E]">
                            Totals mismatch — review
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#475569]">
                        Matches existing visits without overwriting EOB line items, skips duplicate
                        payments for already-paid visits, and attaches this ledger as{' '}
                        <code>payment_proof</code>.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setLedgersById((prev) => {
                          const next = { ...prev };
                          delete next[selectedItem.id];
                          return next;
                        })
                      }
                      className="text-xs font-medium text-[#475569] underline hover:text-[#0F172A]"
                    >
                      Treat as single encounter instead
                    </button>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <div>
                      <label className="block font-medium">Provider</label>
                      <input
                        type="text"
                        required
                        value={selectedLedger.provider}
                        onChange={(e) =>
                          setLedgersById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedLedger,
                              provider: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="block font-medium">Patient</label>
                      <input
                        type="text"
                        value={selectedLedger.patientName}
                        onChange={(e) =>
                          setLedgersById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedLedger,
                              patientName: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="block font-medium">Diagnosis (ICD)</label>
                      <input
                        type="text"
                        value={selectedLedger.diagnosisCodes}
                        onChange={(e) =>
                          setLedgersById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedLedger,
                              diagnosisCodes: e.target.value,
                            },
                          }))
                        }
                        className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 font-mono text-xs"
                      />
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs font-medium text-[#0F172A]">
                    <input
                      type="checkbox"
                      checked={selectedLedger.paidWithHsa}
                      onChange={(e) =>
                        setLedgersById((prev) => ({
                          ...prev,
                          [selectedItem.id]: {
                            ...selectedLedger,
                            paidWithHsa: e.target.checked,
                          },
                        }))
                      }
                      className="rounded border-[#CBD5E1]"
                    />
                    Paid directly from HSA / FSA account
                  </label>

                  <div className="max-h-[420px] overflow-auto rounded-lg border border-[#E2E6EC]">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-[#E2E6EC] bg-[#F7F8F9] text-[#475569]">
                        <tr>
                          <th className="w-8 px-3 py-2">Use</th>
                          <th className="px-3 py-2">Service Date</th>
                          <th className="px-3 py-2">Match Status</th>
                          <th className="px-3 py-2 text-right">Billed / Adj</th>
                          <th className="px-3 py-2 text-right">Patient Paid</th>
                          <th className="px-3 py-2">Payment Date(s)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E2E6EC]">
                        {selectedLedger.visits.map((visit, idx) => {
                          const allowedCandidate =
                            visit.billed !== null && visit.adjustment !== null
                              ? Math.round((visit.billed - visit.adjustment) * 100) / 100
                              : null;
                          const matched = findMatchingEncounter(existingEncounters, {
                            serviceDate: visit.serviceDate,
                            provider: selectedLedger.provider,
                            amount: visit.patientPaid > 0 ? visit.patientPaid : allowedCandidate,
                          });
                          const existingPaid = matched
                            ? Math.max(
                                matched.encounter.substantiation.net_paid,
                                existingAllocations
                                  .filter((a) => a.encounter_id === matched.encounter.id)
                                  .reduce((s, a) => s + a.allocated_amount, 0),
                              )
                            : 0;
                          const isAlreadyPaid =
                            Boolean(matched) &&
                            visit.patientPaid > 0 &&
                            existingPaid >= visit.patientPaid - 0.02;

                          return (
                            <tr
                              key={`${visit.serviceDate}-${idx}`}
                              className={isAlreadyPaid ? 'bg-[#F0FDF4]/60' : ''}
                            >
                              <td className="px-3 py-2">
                                <input
                                  type="checkbox"
                                  checked={visit.included}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    setLedgersById((prev) => ({
                                      ...prev,
                                      [selectedItem.id]: {
                                        ...selectedLedger,
                                        visits: selectedLedger.visits.map((v, vi) =>
                                          vi === idx ? { ...v, included: checked } : v,
                                        ),
                                      },
                                    }));
                                  }}
                                />
                              </td>
                              <td className="whitespace-nowrap px-3 py-2 font-mono">
                                {visit.serviceDate}
                              </td>
                              <td className="px-3 py-2">
                                {matched ? (
                                  <div className="space-y-0.5">
                                    <span className="font-medium text-[#0F172A]">
                                      Matched: {matched.encounter.provider}
                                    </span>
                                    {isAlreadyPaid && (
                                      <div>
                                        <span className="inline-block rounded bg-[#D1FAE5] px-1.5 py-0.5 text-[10px] font-semibold text-[#065F46]">
                                          Already paid — will skip duplicate payment
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-[#475569]">Will create new visit</span>
                                )}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[#475569]">
                                {visit.billed !== null ? `$${visit.billed.toFixed(2)}` : '—'} /{' '}
                                {visit.adjustment !== null ? `$${visit.adjustment.toFixed(2)}` : '—'}
                              </td>
                              <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold text-[#0F172A]">
                                ${visit.patientPaid.toFixed(2)}
                              </td>
                              <td className="px-3 py-2 font-mono text-[11px] text-[#475569]">
                                {visit.payments.length > 0
                                  ? visit.payments
                                      .map((p) => `${p.paymentDate} ($${p.amount.toFixed(2)})`)
                                      .join(', ')
                                  : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {selectedLedger.controlTotals && (
                    <p className="text-xs text-[#475569] tabular-nums">
                      Control totals — Billed:{' '}
                      <strong>
                        {selectedLedger.controlTotals.billed !== null
                          ? `$${selectedLedger.controlTotals.billed.toFixed(2)}`
                          : '—'}
                      </strong>{' '}
                      · Adjustments:{' '}
                      <strong>
                        {selectedLedger.controlTotals.adjustment !== null
                          ? `$${selectedLedger.controlTotals.adjustment.toFixed(2)}`
                          : '—'}
                      </strong>{' '}
                      · Patient paid:{' '}
                      <strong>
                        {selectedLedger.controlTotals.patientPaid !== null
                          ? `$${selectedLedger.controlTotals.patientPaid.toFixed(2)}`
                          : '—'}
                      </strong>{' '}
                      · Balance:{' '}
                      <strong>
                        {selectedLedger.controlTotals.patientBalance !== null
                          ? `$${selectedLedger.controlTotals.patientBalance.toFixed(2)}`
                          : '—'}
                      </strong>
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E6EC] pt-4">
                    <span className="text-xs text-[#475569]">
                      {selectedLedger.visits.filter((v) => v.included).length} of{' '}
                      {selectedLedger.visits.length} visits selected
                    </span>
                    <button
                      type="submit"
                      disabled={
                        saving || selectedLedger.visits.filter((v) => v.included).length === 0
                      }
                      className="hl-transition rounded-lg bg-[#0F5132] px-5 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      {saving
                        ? 'Reconciling ledger & archiving proof...'
                        : 'Save ledger payments & proof'}
                    </button>
                  </div>
                </form>
              ) : selectedMultiClaim ? (
                <form
                  onSubmit={handleImportMultiClaims}
                  className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E6EC] pb-3">
                    <div>
                      <h3 className="font-semibold text-[#0F172A]">
                        Multi-Claim Statement ({selectedMultiClaim.claims.length} claims detected)
                      </h3>
                      <p className="text-xs text-[#475569]">
                        Uncheck superseded or duplicate claims before importing into Encounters.
                        {selectedMultiClaim.controlTotals?.patientResponsibility !== null &&
                          selectedMultiClaim.controlTotals?.patientResponsibility !== undefined && (
                            <span
                              className={`ml-2 font-medium ${
                                selectedMultiClaim.controlTotals.reconcilesWithActiveClaims
                                  ? 'text-[#0F5132]'
                                  : 'text-[#B45309]'
                              }`}
                            >
                              · Printed control total: $
                              {selectedMultiClaim.controlTotals.patientResponsibility.toFixed(2)}{' '}
                              (active sum: $
                              {selectedMultiClaim.controlTotals.activeResponsibilitySum.toFixed(2)})
                            </span>
                          )}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setMultiClaimsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedMultiClaim,
                              claims: selectedMultiClaim.claims.map((c) => ({
                                ...c,
                                included: !c.isSuperseded,
                              })),
                            },
                          }))
                        }
                        className="rounded border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#0F172A] hover:bg-[#F7F8F9]"
                      >
                        Select active only
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setMultiClaimsById((prev) => ({
                            ...prev,
                            [selectedItem.id]: {
                              ...selectedMultiClaim,
                              claims: selectedMultiClaim.claims.map((c) => ({
                                ...c,
                                included: true,
                              })),
                            },
                          }))
                        }
                        className="rounded border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#475569] hover:bg-[#F7F8F9]"
                      >
                        Select all
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[420px] overflow-auto rounded-lg border border-[#E2E6EC]">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-[#F7F8F9] text-[#475569] border-b border-[#E2E6EC]">
                        <tr>
                          <th className="px-3 py-2 w-8">Use</th>
                          <th className="px-3 py-2">Date</th>
                          <th className="px-3 py-2">Claim ID</th>
                          <th className="px-3 py-2">Provider / Rx</th>
                          <th className="px-3 py-2">Summary</th>
                          <th className="px-3 py-2 text-right">Ins. Paid</th>
                          <th className="px-3 py-2 text-right">You Owe</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E2E6EC]">
                        {selectedMultiClaim.claims.map((entry, idx) => (
                          <tr
                            key={`${entry.claimId}-${idx}`}
                            className={entry.isSuperseded ? 'bg-[#FFFBEB]/60 text-[#64748B]' : ''}
                          >
                            <td className="px-3 py-2">
                              <input
                                type="checkbox"
                                checked={entry.included}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setMultiClaimsById((prev) => ({
                                    ...prev,
                                    [selectedItem.id]: {
                                      ...selectedMultiClaim,
                                      claims: selectedMultiClaim.claims.map((c, ci) =>
                                        ci === idx ? { ...c, included: checked } : c,
                                      ),
                                    },
                                  }));
                                }}
                              />
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap font-mono">
                              {entry.draft.service_date}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <div className="flex flex-col gap-0.5">
                                <span className="font-mono font-medium text-[#0F172A]">
                                  {entry.claimId}
                                </span>
                                <div className="flex flex-wrap gap-1">
                                  {entry.claimKind === 'rx' && (
                                    <span className="rounded bg-[#E0F2FE] px-1.5 py-0.5 text-[10px] font-semibold text-[#0369A1]">
                                      Rx
                                    </span>
                                  )}
                                  {entry.isSuperseded && (
                                    <span
                                      title={
                                        entry.supersededByClaimId
                                          ? `Superseded by ${entry.supersededByClaimId}`
                                          : 'Adjusted / Superseded original claim'
                                      }
                                      className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-semibold text-[#92400E]"
                                    >
                                      Superseded
                                    </span>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2 max-w-[180px] truncate font-medium text-[#0F172A]">
                              {entry.draft.provider}
                            </td>
                            <td className="px-3 py-2 max-w-[220px] truncate text-[#475569]">
                              {entry.draft.service_description}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {entry.draft.insurance_paid !== null
                                ? `$${entry.draft.insurance_paid.toFixed(2)}`
                                : '—'}
                            </td>
                            <td className="px-3 py-2 text-right font-semibold tabular-nums text-[#0F172A]">
                              ${entry.draft.patient_responsibility.toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E6EC] pt-4">
                    <span className="text-xs text-[#475569]">
                      {selectedMultiClaim.claims.filter((c) => c.included).length} of{' '}
                      {selectedMultiClaim.claims.length} claims selected
                    </span>
                    <button
                      type="submit"
                      disabled={
                        saving ||
                        selectedMultiClaim.claims.filter((c) => c.included).length === 0
                      }
                      className="hl-transition rounded-lg bg-[#0F5132] px-5 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      {saving
                        ? 'Importing claims & archiving PDF...'
                        : `Import ${
                            selectedMultiClaim.claims.filter((c) => c.included).length
                          } Selected Claims & Archive PDF`}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  {draft.reviewReason && (
                    <div className="rounded-lg border border-[#FCD34D] bg-[#FFFBEB] p-4 space-y-2 text-xs text-[#92400E]">
                      <p className="font-semibold">{draft.reviewReason}</p>
                      {draft.candidatePlanYears && draft.candidatePlanYears.length > 1 && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <span className="font-medium">Confirm coverage plan year:</span>
                          {draft.candidatePlanYears.map((yr) => (
                            <button
                              key={yr}
                              type="button"
                              onClick={() =>
                                updateDraft((p) => ({
                                  ...p,
                                  plan_year: yr,
                                  requiresManualReview: false,
                                }))
                              }
                              className={`rounded-md border px-3 py-1 font-semibold ${
                                draft.plan_year === yr
                                  ? 'border-[#0F5132] bg-[#0F5132] text-white'
                                  : 'border-[#E2E6EC] bg-white text-[#0F172A]'
                              }`}
                            >
                              Plan Year {yr}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {draft.custodianSaveItSummary ? (
                    <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm">
                      <h3 className="font-semibold text-[#0F172A]">
                        Custodian HSA Save-It! Summary Detected (
                        {draft.custodianSaveItSummary.custodianName})
                      </h3>
                      <p className="text-xs text-[#475569]">
                        Available to withdraw:{' '}
                        <strong>
                          ${(draft.custodianSaveItSummary.saveItAmount ?? 0).toFixed(2)}
                        </strong>{' '}
                        across <strong>{draft.custodianSaveItSummary.claimIds.length}</strong>{' '}
                        recorded claim IDs
                        {draft.custodianSaveItSummary.hasZeroWithdrawals
                          ? ' · Zero prior HSA Save-It withdrawals confirmed.'
                          : '.'}{' '}
                        Import <code>HSA - Save It.xlsx</code> to populate individual historical
                        rows, and archive this PDF as encrypted custodian proof.
                      </p>
                      <div className="flex justify-end border-t border-[#E2E6EC] pt-4">
                        <button
                          type="button"
                          disabled={saving}
                          onClick={(e) => void handleSaveTriage(e)}
                          className="hl-transition rounded-lg bg-[#0F5132] px-5 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                        >
                          {saving ? 'Archiving...' : 'Archive Custodian Proof in Vault'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                  {!eobCheck.valid && (
                <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-4 space-y-1 text-sm text-[#B91C1C]">
                  <div className="flex items-center gap-2 font-semibold">
                    <AlertTriangle className="h-4 w-4" />
                    EOB arithmetic mismatch detected
                  </div>
                  <ul className="list-disc pl-5 text-xs space-y-0.5">
                    {eobCheck.issues.map((issue, idx) => (
                      <li key={idx}>{issue.message}</li>
                    ))}
                  </ul>
                </div>
              )}

              <form
                onSubmit={handleSaveTriage}
                className="rounded-xl border border-[#E2E6EC] bg-white p-6 space-y-4 text-sm"
              >
                <div className="grid gap-4 sm:grid-cols-3">
                  <div>
                    <label className="block font-medium">Service date</label>
                    <input
                      type="date"
                      required
                      value={draft.service_date}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          service_date: e.target.value,
                          plan_year: e.target.value ? Number(e.target.value.slice(0, 4)) : p.plan_year,
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Patient name</label>
                    <input
                      type="text"
                      required
                      value={draft.patient_name}
                      onChange={(e) =>
                        updateDraft((p) => ({ ...p, patient_name: e.target.value }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Relationship</label>
                    <select
                      value={draft.relationship}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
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

                <div className="grid gap-4 sm:grid-cols-3">
                  <div>
                    <label className="block font-medium">Provider</label>
                    <input
                      type="text"
                      required
                      value={draft.provider}
                      onChange={(e) => updateDraft((p) => ({ ...p, provider: e.target.value }))}
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Category</label>
                    <select
                      value={draft.category}
                      onChange={(e) => {
                        const cat = e.target.value as EncounterCategory;
                        updateDraft((p) => ({
                          ...p,
                          category: cat,
                          hsa_eligible: cat === 'premium' ? false : p.hsa_eligible,
                        }));
                      }}
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                    >
                      {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                        <option key={k} value={k}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium">Document type</label>
                    <select
                      value={draft.doc_type}
                      onChange={(e) =>
                        updateDraft((p) => ({ ...p, doc_type: e.target.value as DocumentType }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2"
                    >
                      {Object.entries(DOC_TYPE_LABELS).map(([k, label]) => (
                        <option key={k} value={k}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid gap-4 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label className="block font-medium">Service description</label>
                    <input
                      type="text"
                      required
                      value={draft.service_description}
                      onChange={(e) =>
                        updateDraft((p) => ({ ...p, service_description: e.target.value }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Claim ID</label>
                    <input
                      type="text"
                      value={draft.claim_id ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({ ...p, claim_id: e.target.value }))
                      }
                      placeholder="Optional EOB Claim #"
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 font-mono text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-medium">Line items &amp; claim remarks</label>
                  <textarea
                    rows={3}
                    value={draft.visit_summary ?? ''}
                    onChange={(e) =>
                      updateDraft((p) => ({ ...p, visit_summary: e.target.value }))
                    }
                    placeholder="Itemized service lines, procedure breakdowns, and remark codes from EOB or bill..."
                    className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 font-mono text-xs"
                  />
                </div>

                <div className="grid gap-4 sm:grid-cols-4">
                  <div>
                    <label className="block font-medium">Billed ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.billed_amount ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          billed_amount: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Allowed ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.allowed_amount ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          allowed_amount: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Insurance paid ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.insurance_paid ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          insurance_paid: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Patient resp. ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      required
                      value={draft.patient_responsibility}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          patient_responsibility: Number(e.target.value),
                        }))
                      }
                      className={`mt-1 w-full rounded-lg border px-3 py-2 tabular-nums ${
                        eobCheck.valid ? 'border-[#E2E6EC]' : 'border-[#B91C1C]'
                      }`}
                    />
                  </div>
                </div>

                <div className="grid gap-4 sm:grid-cols-3">
                  <div>
                    <label className="block font-medium">Deductible ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.deductible_applied ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          deductible_applied: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Coinsurance ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.coinsurance_applied ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          coinsurance_applied: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block font-medium">Copay ($)</label>
                    <input
                      type="number"
                      step="0.01"
                      value={draft.copay_applied ?? ''}
                      onChange={(e) =>
                        updateDraft((p) => ({
                          ...p,
                          copay_applied: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                      className="mt-1 w-full rounded-lg border border-[#E2E6EC] px-3 py-2 tabular-nums"
                    />
                  </div>
                </div>

                  <div className="flex justify-end border-t border-[#E2E6EC] pt-4">
                    <button
                      type="submit"
                      disabled={saving}
                      className="hl-transition rounded-lg bg-[#0F5132] px-5 py-2.5 font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                    >
                      {saving ? 'Encrypting & archiving...' : 'Save to ledger & archive document'}
                    </button>
                  </div>
                </form>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
