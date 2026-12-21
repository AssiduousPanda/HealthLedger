'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, Plus, ShieldCheck, Sparkles, X } from 'lucide-react';
import { useVault } from '@/components/vault/VaultProvider';
import { checkOllamaHealth, extractPlanWithOllama } from '@/lib/ai/ollama';
import { extractTextFromPdfBytes, extractTextWithOcr } from '@/lib/ai/pdfExtract';
import { loadLocalAiOptOut, loadLocalAiSettings } from '@/lib/ai/settings';
import { isPlanSbcDocument } from '@/lib/import/fileDetector';
import { parsePlanDocumentsText } from '@/lib/simulator/planDocParser';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  findMatchingSavedPlan,
  listInsurancePlans,
  upsertInsurancePlan,
  type UpsertInsurancePlanInput,
} from '@/lib/vault/phase3Records';
import { uploadEncryptedDocument } from '@/lib/vault/records';
import type { CopayRulesMap, PlanBenefitDetails, PlanType } from '@/types/database';

interface PlanDocumentImportPanelProps {
  files: File[];
  onAddFiles: (moreFiles: File[]) => void;
  onClear: () => void;
  onSaved: (summary: string) => void;
}

const DEFAULT_PLAN_FORM = (): UpsertInsurancePlanInput => ({
  plan_year: new Date().getFullYear(),
  carrier_name: 'Regence BlueShield',
  plan_name: '',
  plan_type: 'EPO',
  is_active_plan: false,
  monthly_premium: 750,
  estimated_monthly_aptc: 0,
  employer_hsa_seed: 0,
  annual_deductible_individual: 3300,
  annual_deductible_family: null,
  oop_max_individual: 9200,
  oop_max_family: null,
  coinsurance_rate: 0.2,
  copay_rules_json: {},
});

async function extractTextFromPlanFile(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const lower = file.name.toLowerCase();
  if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
    const pdf = await extractTextFromPdfBytes(bytes);
    return pdf.text;
  }
  if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|heic)$/i.test(lower)) {
    return extractTextWithOcr(new Blob([bytes], { type: file.type || 'image/png' }));
  }
  return new TextDecoder().decode(bytes);
}

export function PlanDocumentImportPanel({
  files,
  onAddFiles,
  onClear,
  onSaved,
}: PlanDocumentImportPanelProps) {
  const { household, dek, hmacKey } = useVault();
  const addMoreInputRef = useRef<HTMLInputElement | null>(null);

  const [extracting, setExtracting] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [planForm, setPlanForm] = useState<UpsertInsurancePlanInput>(DEFAULT_PLAN_FORM);
  const [copayDoctor, setCopayDoctor] = useState('');
  const [copaySpecialist, setCopaySpecialist] = useState('');
  const [copayRx, setCopayRx] = useState('');
  const [networkName, setNetworkName] = useState('');
  const [networkNotes, setNetworkNotes] = useState('');
  const [primaryCareSummary, setPrimaryCareSummary] = useState('');
  const [specialistSummary, setSpecialistSummary] = useState('');
  const [genericDrugsSummary, setGenericDrugsSummary] = useState('');
  const [documentNotes, setDocumentNotes] = useState('');
  const [extractionReport, setExtractionReport] = useState<{
    detected: string[];
    missing: string[];
    usedOllama: boolean;
  } | null>(null);

  const parseAllFiles = useCallback(async (incoming: File[]) => {
    if (incoming.length === 0) return;
    setExtracting(true);
    setError(null);
    try {
      const texts: string[] = [];
      const fileNames: string[] = [];
      for (const f of incoming) {
        fileNames.push(f.name);
        texts.push(await extractTextFromPlanFile(f));
      }

      const combinedText = texts.join('\n\n---\n\n');
      const parsed = parsePlanDocumentsText(combinedText, fileNames);
      let usedOllama = false;
      const aiDraft = { ...parsed };

      if (!loadLocalAiOptOut()) {
        try {
          const settings = loadLocalAiSettings();
          const health = await checkOllamaHealth(settings.ollamaBaseUrl);
          if (health.ok && health.models.length > 0 && combinedText.trim().length > 20) {
            const ollamaRes = await extractPlanWithOllama(settings, { text: combinedText });
            usedOllama = true;
            if (ollamaRes.plan_year && !aiDraft.plan_year) {
              aiDraft.plan_year = ollamaRes.plan_year;
              aiDraft.detectedFields.push('Plan year (AI)');
            }
            if (ollamaRes.carrier_name && !aiDraft.carrier_name) {
              aiDraft.carrier_name = ollamaRes.carrier_name;
              aiDraft.detectedFields.push('Carrier (AI)');
            }
            if (
              ollamaRes.plan_name &&
              (!aiDraft.plan_name || aiDraft.detectedFields.includes('Plan name (from file)'))
            ) {
              aiDraft.plan_name = ollamaRes.plan_name;
              aiDraft.detectedFields.push('Plan name (AI)');
            }
            if (ollamaRes.plan_type && !aiDraft.plan_type) {
              aiDraft.plan_type = ollamaRes.plan_type;
              aiDraft.detectedFields.push('Plan type (AI)');
            }
            if (ollamaRes.monthly_premium !== null && aiDraft.monthly_premium === undefined) {
              aiDraft.monthly_premium = ollamaRes.monthly_premium;
              aiDraft.detectedFields.push('Monthly premium (AI)');
            }
            if (
              ollamaRes.estimated_monthly_aptc !== null &&
              aiDraft.estimated_monthly_aptc === undefined
            ) {
              aiDraft.estimated_monthly_aptc = ollamaRes.estimated_monthly_aptc;
              aiDraft.detectedFields.push('Monthly APTC (AI)');
            }
            if (ollamaRes.employer_hsa_seed !== null && aiDraft.employer_hsa_seed === undefined) {
              aiDraft.employer_hsa_seed = ollamaRes.employer_hsa_seed;
              aiDraft.detectedFields.push('Employer HSA seed (AI)');
            }
            if (
              ollamaRes.annual_deductible_individual !== null &&
              aiDraft.annual_deductible_individual === undefined
            ) {
              aiDraft.annual_deductible_individual = ollamaRes.annual_deductible_individual;
              aiDraft.detectedFields.push('Individual deductible (AI)');
            }
            if (
              ollamaRes.annual_deductible_family !== null &&
              aiDraft.annual_deductible_family === undefined
            ) {
              aiDraft.annual_deductible_family = ollamaRes.annual_deductible_family;
              aiDraft.detectedFields.push('Family deductible (AI)');
            }
            if (
              ollamaRes.oop_max_individual !== null &&
              aiDraft.oop_max_individual === undefined
            ) {
              aiDraft.oop_max_individual = ollamaRes.oop_max_individual;
              aiDraft.detectedFields.push('Individual OOP max (AI)');
            }
            if (ollamaRes.oop_max_family !== null && aiDraft.oop_max_family === undefined) {
              aiDraft.oop_max_family = ollamaRes.oop_max_family;
              aiDraft.detectedFields.push('Family OOP max (AI)');
            }
            if (ollamaRes.coinsurance_rate !== null && aiDraft.coinsurance_rate === undefined) {
              aiDraft.coinsurance_rate = ollamaRes.coinsurance_rate;
              aiDraft.detectedFields.push('Coinsurance rate (AI)');
            }
            if (ollamaRes.copay_doctor !== null && aiDraft.copayDoctor === undefined) {
              aiDraft.copayDoctor = String(ollamaRes.copay_doctor);
              aiDraft.detectedFields.push('Primary care copay (AI)');
            }
            if (ollamaRes.copay_specialist !== null && aiDraft.copaySpecialist === undefined) {
              aiDraft.copaySpecialist = String(ollamaRes.copay_specialist);
              aiDraft.detectedFields.push('Specialist copay (AI)');
            }
            if (ollamaRes.copay_rx !== null && aiDraft.copayRx === undefined) {
              aiDraft.copayRx = String(ollamaRes.copay_rx);
              aiDraft.detectedFields.push('Rx copay (AI)');
            }
          }
        } catch {
          // Deterministic parser values already extracted; ignore optional Ollama failure
        }
      }

      const missing = aiDraft.missingFields.filter((m) => {
        if (m === 'Monthly premium' && aiDraft.monthly_premium !== undefined) return false;
        if (m === 'Individual deductible' && aiDraft.annual_deductible_individual !== undefined) {
          return false;
        }
        if (m === 'Individual OOP max' && aiDraft.oop_max_individual !== undefined) return false;
        return true;
      });

      setPlanForm({
        ...DEFAULT_PLAN_FORM(),
        plan_year: aiDraft.plan_year ?? new Date().getFullYear(),
        carrier_name: aiDraft.carrier_name ?? 'Regence BlueShield',
        plan_name: aiDraft.plan_name ?? '',
        plan_type: aiDraft.plan_type ?? 'EPO',
        monthly_premium: aiDraft.monthly_premium ?? 750,
        estimated_monthly_aptc: aiDraft.estimated_monthly_aptc ?? 0,
        employer_hsa_seed: aiDraft.employer_hsa_seed ?? 0,
        annual_deductible_individual: aiDraft.annual_deductible_individual ?? 3300,
        annual_deductible_family: aiDraft.annual_deductible_family ?? null,
        oop_max_individual: aiDraft.oop_max_individual ?? 9200,
        oop_max_family: aiDraft.oop_max_family ?? null,
        coinsurance_rate: aiDraft.coinsurance_rate ?? 0.2,
      });

      setCopayDoctor(aiDraft.copayDoctor ?? '');
      setCopaySpecialist(aiDraft.copaySpecialist ?? '');
      setCopayRx(aiDraft.copayRx ?? '');
      setNetworkName(aiDraft.networkName ?? '');
      setNetworkNotes(aiDraft.networkNotes ?? '');
      setPrimaryCareSummary(
        aiDraft.primaryCareSummary ??
          (aiDraft.copayDoctor ? `$${aiDraft.copayDoctor} copay` : ''),
      );
      setSpecialistSummary(
        aiDraft.specialistSummary ??
          (aiDraft.copaySpecialist ? `$${aiDraft.copaySpecialist} copay` : ''),
      );
      setGenericDrugsSummary(
        aiDraft.genericDrugsSummary ?? (aiDraft.copayRx ? `$${aiDraft.copayRx} copay` : ''),
      );
      setDocumentNotes(aiDraft.documentNotes ?? `Document: ${fileNames.join(', ')}`);
      setExtractionReport({
        detected: Array.from(new Set(aiDraft.detectedFields)),
        missing,
        usedOllama,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse plan benefit documents.');
    } finally {
      setExtracting(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => {
      void parseAllFiles(files);
    }, 0);
    return () => clearTimeout(id);
  }, [files, parseAllFiles]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) {
      setError('Please unlock your vault before saving a plan.');
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const datePrefix = `${planForm.plan_year}-01-01`;

      const existingPlans = await listInsurancePlans(supabase, household.id);
      const matchedPlan = findMatchingSavedPlan(existingPlans, {
        plan_year: planForm.plan_year,
        carrier_name: planForm.carrier_name,
        plan_name: planForm.plan_name,
      });
      const prevDetails = matchedPlan?.copay_rules_json?.benefit_details;

      let primaryDocId: string | undefined = prevDetails?.document_id;
      let primaryDocFilename: string | undefined = prevDetails?.document_filename;
      let sbcDocId: string | undefined = prevDetails?.sbc_document_id;
      let sbcDocFilename: string | undefined = prevDetails?.sbc_document_filename;
      let bookletDocId: string | undefined = prevDetails?.booklet_document_id;
      let bookletDocFilename: string | undefined = prevDetails?.booklet_document_filename;

      let sbcStoragePath: string | null | undefined = matchedPlan?.sbc_storage_path;
      let sbcEncryptionIv: string | null | undefined = matchedPlan?.sbc_encryption_iv;
      let bookletStoragePath: string | null | undefined =
        matchedPlan?.benefit_booklet_storage_path;
      let bookletEncryptionIv: string | null | undefined =
        matchedPlan?.benefit_booklet_encryption_iv;

      for (let i = 0; i < files.length; i++) {
        const fileTextSample = await extractTextFromPlanFile(files[i]).catch(() => '');
        const isSbc = isPlanSbcDocument(files[i].name, fileTextSample);
        const uploaded = await uploadEncryptedDocument(supabase, ctx, {
          file: files[i],
          doc_type: 'other',
          date_prefix: datePrefix,
          encounter_id: null,
          payment_id: null,
        });
        if (isSbc) {
          sbcStoragePath = uploaded.storagePath;
          sbcEncryptionIv = uploaded.ivBase64;
          sbcDocId = uploaded.documentId;
          sbcDocFilename = files[i].name;
          primaryDocId = uploaded.documentId;
          primaryDocFilename = files[i].name;
        } else {
          bookletStoragePath = uploaded.storagePath;
          bookletEncryptionIv = uploaded.ivBase64;
          bookletDocId = uploaded.documentId;
          bookletDocFilename = files[i].name;
          if (!primaryDocId) {
            primaryDocId = uploaded.documentId;
            primaryDocFilename = files[i].name;
          }
        }
      }

      const mergedNotes = [prevDetails?.document_notes, documentNotes.trim()]
        .filter(Boolean)
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .join(' | ');

      const benefitDetails: PlanBenefitDetails = {
        network_name: networkName.trim() || prevDetails?.network_name || undefined,
        network_notes: networkNotes.trim() || prevDetails?.network_notes || undefined,
        primary_care_summary:
          primaryCareSummary.trim() || prevDetails?.primary_care_summary || undefined,
        specialist_summary:
          specialistSummary.trim() || prevDetails?.specialist_summary || undefined,
        generic_drugs_summary:
          genericDrugsSummary.trim() || prevDetails?.generic_drugs_summary || undefined,
        document_notes: mergedNotes || undefined,
        document_id: primaryDocId,
        document_filename: primaryDocFilename,
        sbc_document_id: sbcDocId,
        sbc_document_filename: sbcDocFilename,
        booklet_document_id: bookletDocId,
        booklet_document_filename: bookletDocFilename,
      };

      const copayRules: CopayRulesMap = {
        ...(matchedPlan?.copay_rules_json ?? {}),
      };
      if (copayDoctor.trim() !== '' && Number.isFinite(Number(copayDoctor))) {
        copayRules.doctor_clinic = Number(copayDoctor);
      }
      if (copaySpecialist.trim() !== '' && Number.isFinite(Number(copaySpecialist))) {
        copayRules.specialist = Number(copaySpecialist);
      }
      if (copayRx.trim() !== '' && Number.isFinite(Number(copayRx))) {
        copayRules.rx = Number(copayRx);
      }
      copayRules.benefit_details = benefitDetails;

      await upsertInsurancePlan(supabase, household.id, {
        ...planForm,
        id: matchedPlan?.id,
        copay_rules_json: copayRules,
        sbc_storage_path: sbcStoragePath ?? null,
        sbc_encryption_iv: sbcEncryptionIv ?? null,
        benefit_booklet_storage_path: bookletStoragePath ?? null,
        benefit_booklet_encryption_iv: bookletEncryptionIv ?? null,
      });

      onSaved(
        `${matchedPlan ? 'Merged onto existing' : 'Saved'} ${planForm.plan_year} ${planForm.carrier_name} ${planForm.plan_name || 'plan'} and encrypted ${files.length} document${files.length === 1 ? '' : 's'} in your vault.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save insurance plan.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-xl border border-[#E2E6EC] bg-white p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <FileText className="h-5 w-5 text-[#0F5132]" />
            <h2 className="text-lg font-semibold text-[#0F172A]">
              Review &amp; Save Medical Plan Benefits
            </h2>
          </div>
          <p className="mt-1 text-xs text-[#475569]">
            Extracted from {files.map((f) => f.name).join(' + ')}. The uploaded PDF/image will be
            encrypted in your vault and linked to this plan&apos;s{' '}
            <strong>View document</strong> button on Medical Plans.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={extracting || saving}
            onClick={() => addMoreInputRef.current?.click()}
            className="hl-transition inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
          >
            <Plus className="h-3.5 w-3.5" />
            Add premium statement / doc
          </button>
          <input
            ref={addMoreInputRef}
            type="file"
            multiple
            accept=".pdf,.png,.jpg,.jpeg,.webp,.heic,.txt"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onAddFiles(Array.from(e.target.files));
              }
              e.target.value = '';
            }}
            className="hidden"
          />
          <button
            type="button"
            onClick={onClear}
            aria-label="Discard plan draft"
            className="rounded-lg border border-[#E2E6EC] p-1.5 text-[#475569] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {extracting && (
        <div className="mt-4 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] px-4 py-3 text-xs text-[#475569]">
          Reading plan benefit PDF/statement locally in your browser...
        </div>
      )}

      {extractionReport && !extracting && (
        <div className="mt-4 rounded-lg border border-[#BBF7D0] bg-[#ECFDF5] px-4 py-3 text-xs text-[#0F5132]">
          <div className="flex flex-wrap items-center gap-2 font-semibold">
            <Sparkles className="h-4 w-4" />
            <span>
              Extracted {extractionReport.detected.length} field
              {extractionReport.detected.length === 1 ? '' : 's'}
              {extractionReport.usedOllama ? ' (with local Ollama assist)' : ' offline'}
            </span>
          </div>
          {extractionReport.detected.length > 0 && (
            <p className="mt-1 text-[#065F46]">
              <strong>Detected:</strong> {extractionReport.detected.join(', ')}
            </p>
          )}
          {extractionReport.missing.length > 0 && (
            <p className="mt-1 text-[#92400E]">
              <strong>Confirm manually below:</strong> {extractionReport.missing.join(', ')}{' '}
              (if premiums are on a separate letter, click{' '}
              <em>Add premium statement / doc</em> above).
            </p>
          )}
        </div>
      )}

      {error && (
        <div className="mt-4 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#B91C1C]">
          {error}
        </div>
      )}

      <form onSubmit={handleSave} className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">Plan year</label>
          <input
            type="number"
            value={planForm.plan_year}
            onChange={(e) => setPlanForm((f) => ({ ...f, plan_year: Number(e.target.value) }))}
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">Insurer / Carrier</label>
          <input
            type="text"
            value={planForm.carrier_name}
            onChange={(e) => setPlanForm((f) => ({ ...f, carrier_name: e.target.value }))}
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">Plan name</label>
          <input
            type="text"
            value={planForm.plan_name}
            onChange={(e) => setPlanForm((f) => ({ ...f, plan_name: e.target.value }))}
            placeholder="e.g. Cascade Silver"
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">Plan type</label>
          <select
            value={planForm.plan_type}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, plan_type: e.target.value as PlanType }))
            }
            className="w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
          >
            <option value="HDHP_HSA">HDHP (HSA-eligible)</option>
            <option value="PPO">PPO</option>
            <option value="EPO">EPO</option>
            <option value="HMO">HMO</option>
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">Network name</label>
          <input
            type="text"
            value={networkName}
            onChange={(e) => setNetworkName(e.target.value)}
            placeholder="e.g. Individual and Family Network"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
          />
        </div>
        <div className="flex items-end pb-2">
          <label className="flex items-center gap-2 text-sm font-medium text-[#0F172A]">
            <input
              type="checkbox"
              checked={planForm.is_active_plan}
              onChange={(e) =>
                setPlanForm((f) => ({ ...f, is_active_plan: e.target.checked }))
              }
              className="h-4 w-4 accent-[#0F5132]"
            />
            Active household plan
          </label>
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Gross monthly premium ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.monthly_premium}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, monthly_premium: Number(e.target.value) }))
            }
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Est. monthly APTC credit ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.estimated_monthly_aptc}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, estimated_monthly_aptc: Number(e.target.value) }))
            }
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Employer HSA seed ($/yr)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.employer_hsa_seed}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, employer_hsa_seed: Number(e.target.value) }))
            }
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Individual deductible ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.annual_deductible_individual}
            onChange={(e) =>
              setPlanForm((f) => ({
                ...f,
                annual_deductible_individual: Number(e.target.value),
              }))
            }
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Family deductible ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.annual_deductible_family ?? ''}
            onChange={(e) =>
              setPlanForm((f) => ({
                ...f,
                annual_deductible_family: e.target.value ? Number(e.target.value) : null,
              }))
            }
            placeholder="Optional"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Coinsurance (%)
          </label>
          <input
            type="number"
            min="0"
            max="100"
            value={Math.round(planForm.coinsurance_rate * 100)}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, coinsurance_rate: Number(e.target.value) / 100 }))
            }
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Individual OOP max ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.oop_max_individual}
            onChange={(e) =>
              setPlanForm((f) => ({ ...f, oop_max_individual: Number(e.target.value) }))
            }
            required
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Family OOP max ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={planForm.oop_max_family ?? ''}
            onChange={(e) =>
              setPlanForm((f) => ({
                ...f,
                oop_max_family: e.target.value ? Number(e.target.value) : null,
              }))
            }
            placeholder="Optional"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Network / policy notes
          </label>
          <input
            type="text"
            value={networkNotes}
            onChange={(e) => setNetworkNotes(e.target.value)}
            placeholder="e.g. No referral needed; out-of-network emergency only"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Primary care copay ($, for modeling)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={copayDoctor}
            onChange={(e) => setCopayDoctor(e.target.value)}
            placeholder="Leave blank if deductible"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Specialist copay ($, for modeling)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={copaySpecialist}
            onChange={(e) => setCopaySpecialist(e.target.value)}
            placeholder="Leave blank if deductible"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Generic Rx copay ($, for modeling)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            value={copayRx}
            onChange={(e) => setCopayRx(e.target.value)}
            placeholder="Leave blank if deductible"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Primary care benefit summary (table)
          </label>
          <input
            type="text"
            value={primaryCareSummary}
            onChange={(e) => setPrimaryCareSummary(e.target.value)}
            placeholder="e.g. First two visits $1, additional visits $30"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Specialist benefit summary (table)
          </label>
          <input
            type="text"
            value={specialistSummary}
            onChange={(e) => setSpecialistSummary(e.target.value)}
            placeholder="e.g. $65 (deductible does not apply)"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Generic drugs summary (table)
          </label>
          <input
            type="text"
            value={genericDrugsSummary}
            onChange={(e) => setGenericDrugsSummary(e.target.value)}
            placeholder="e.g. $25 retail / $75 home delivery"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div className="sm:col-span-2 lg:col-span-3">
          <label className="mb-1 block text-xs font-medium text-[#475569]">
            Document provenance / booklet notes
          </label>
          <input
            type="text"
            value={documentNotes}
            onChange={(e) => setDocumentNotes(e.target.value)}
            placeholder="e.g. Policy WW0125PSDEPOE, SBC attached"
            className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
          />
        </div>

        <div className="sm:col-span-2 lg:col-span-3 flex flex-wrap items-center justify-end gap-3 border-t border-[#E2E6EC] pt-4">
          <button
            type="button"
            onClick={onClear}
            className="rounded-lg border border-[#E2E6EC] px-4 py-2 text-sm text-[#475569]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || extracting}
            className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-5 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
          >
            <ShieldCheck className="h-4 w-4" />
            {saving ? 'Encrypting & saving plan...' : 'Save plan & encrypt document'}
          </button>
        </div>
      </form>
    </section>
  );
}
