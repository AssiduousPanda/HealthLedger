'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Calculator,
  Check,
  Eye,
  FileUp,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { DocumentPreview } from '@/components/documents/DocumentPreview';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import { CATEGORY_LABELS, formatCurrency } from '@/lib/format';
import {
  computeHistoricalYearBaselines,
  simulatePlanAnnualCost,
  type HistoricalYearSummary,
} from '@/lib/simulator/planSimulator';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  deleteInsurancePlan,
  listInsurancePlans,
  upsertInsurancePlan,
  type UpsertInsurancePlanInput,
} from '@/lib/vault/phase3Records';
import {
  downloadAndDecryptDocument,
  listDecryptedEncounters,
} from '@/lib/vault/records';
import type {
  ClinicalEncounter,
  CopayRulesMap,
  EncounterCategory,
  EncryptedDocumentRow,
  InsurancePlanRow,
  PlanBenefitDetails,
  PlanType,
} from '@/types/database';

type ActiveTab = 'comparison' | 'modeler';
type ScenarioMode = 'last' | 'worst' | 'best' | 'selected';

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

function formatPairAmount(individual: number, family: number | null): string {
  const indivStr = formatCurrency(individual);
  if (family === null || family <= 0) {
    return `${indivStr} / —`;
  }
  return `${indivStr} / ${formatCurrency(family)}`;
}

function formatCopayDisplay(
  summary: string | undefined,
  numericCopay: number | undefined,
): string {
  if (summary && summary.trim().length > 0) return summary.trim();
  if (typeof numericCopay === 'number' && Number.isFinite(numericCopay)) {
    return `${formatCurrency(numericCopay)} copay`;
  }
  return '—';
}

export default function MedicalPlansPage() {
  const { household, dek, hmacKey } = useVault();
  const [plans, setPlans] = useState<InsurancePlanRow[]>([]);
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('comparison');
  const [selectedComparisonYears, setSelectedComparisonYears] = useState<number[]>([]);
  const comparisonYearsInitRef = useRef(false);

  // Cost Modeler controls
  const [scenarioMode, setScenarioMode] = useState<ScenarioMode>('last');
  const [customScenarioYear, setCustomScenarioYear] = useState<number | null>(null);
  const [candidatePlanIds, setCandidatePlanIds] = useState<string[]>([]);
  const candidatePlansInitRef = useRef(false);
  const [useFamilyLimits, setUseFamilyLimits] = useState(false);
  const [marginalTaxRatePct, setMarginalTaxRatePct] = useState(22);
  const [plannedHsaContrib, setPlannedHsaContrib] = useState(4300);

  // What-if synthetic encounter
  const [showWhatIfDrawer, setShowWhatIfDrawer] = useState(false);
  const [whatIfCost, setWhatIfCost] = useState('');
  const [whatIfCategory, setWhatIfCategory] = useState<EncounterCategory>('specialist');
  const [whatIfPreventive, setWhatIfPreventive] = useState(false);
  const [whatIfList, setWhatIfList] = useState<ClinicalEncounter[]>([]);

  // Add/Edit Plan Modal
  const [showPlanModal, setShowPlanModal] = useState(false);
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
  const [preservedDocRef, setPreservedDocRef] = useState<{
    document_id?: string;
    document_filename?: string;
  }>({});
  const [saving, setSaving] = useState(false);

  // Sandboxed Document Viewer Modal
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
      const [planRows, encRows] = await Promise.all([
        listInsurancePlans(supabase, household.id),
        listDecryptedEncounters(supabase, { householdId: household.id, dek, hmacKey }),
      ]);
      setPlans(planRows);
      setEncounters(encRows);
      if (!comparisonYearsInitRef.current && planRows.length > 0) {
        const distinctYears = Array.from(new Set(planRows.map((p) => p.plan_year))).sort(
          (a, b) => a - b,
        );
        setSelectedComparisonYears(distinctYears.slice(-4));
        comparisonYearsInitRef.current = true;
      }
      if (!candidatePlansInitRef.current && planRows.length > 0) {
        setCandidatePlanIds(planRows.map((p) => p.id));
        candidatePlansInitRef.current = true;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load medical plans data');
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

  // Distinct plan years sorted chronologically ascending (2024, 2025, 2026, 2027)
  const allPlanYears = useMemo(() => {
    return Array.from(new Set(plans.map((p) => p.plan_year))).sort((a, b) => a - b);
  }, [plans]);

  const displayedComparisonPlans = useMemo(() => {
    const yearSet = new Set(selectedComparisonYears);
    return plans
      .filter((p) => yearSet.has(p.plan_year))
      .sort((a, b) => a.plan_year - b.plan_year || a.created_at.localeCompare(b.created_at));
  }, [plans, selectedComparisonYears]);

  const baselines = useMemo(() => computeHistoricalYearBaselines(encounters), [encounters]);

  const activeBaselineSummary: HistoricalYearSummary | null = useMemo(() => {
    if (scenarioMode === 'last') return baselines.lastYear;
    if (scenarioMode === 'worst') return baselines.worstYear;
    if (scenarioMode === 'best') return baselines.bestYear;
    return (
      baselines.years.find((y) => y.year === customScenarioYear) ?? baselines.lastYear ?? null
    );
  }, [baselines, customScenarioYear, scenarioMode]);

  const candidatePlans = useMemo(() => {
    const set = new Set(candidatePlanIds);
    return plans.filter((p) => set.has(p.id));
  }, [candidatePlanIds, plans]);

  const simulatedEncounters = useMemo(() => {
    const targetYear = activeBaselineSummary?.year;
    const base =
      targetYear !== undefined ? encounters.filter((e) => e.plan_year === targetYear) : [];
    return [...base, ...whatIfList];
  }, [activeBaselineSummary, encounters, whatIfList]);

  const modelResults = useMemo(() => {
    return candidatePlans
      .map((plan) =>
        simulatePlanAnnualCost(plan, simulatedEncounters, {
          useFamilyLimits,
          marginalTaxRate: marginalTaxRatePct / 100,
          plannedHsaContribution: plannedHsaContrib,
        }),
      )
      .sort((a, b) => a.effectiveNetCostAfterHsaTax - b.effectiveNetCostAfterHsaTax);
  }, [
    candidatePlans,
    marginalTaxRatePct,
    plannedHsaContrib,
    simulatedEncounters,
    useFamilyLimits,
  ]);

  const lowestCostId = modelResults[0]?.planId ?? null;

  // Cross-scenario stress matrix (Best / Last / Worst year)
  const stressScenarios = useMemo(() => {
    const list: Array<{ key: string; label: string; summary: HistoricalYearSummary }> = [];
    if (baselines.bestYear) {
      list.push({ key: 'best', label: `Best year (${baselines.bestYear.year})`, summary: baselines.bestYear });
    }
    if (baselines.lastYear) {
      list.push({ key: 'last', label: `Last year (${baselines.lastYear.year})`, summary: baselines.lastYear });
    }
    if (baselines.worstYear) {
      list.push({ key: 'worst', label: `Worst year (${baselines.worstYear.year})`, summary: baselines.worstYear });
    }
    return list;
  }, [baselines]);

  const stressMatrix = useMemo(() => {
    return candidatePlans.map((plan) => {
      const cells = stressScenarios.map((sc) => {
        const yearEncs = [...encounters.filter((e) => e.plan_year === sc.summary.year), ...whatIfList];
        const sim = simulatePlanAnnualCost(plan, yearEncs, {
          useFamilyLimits,
          marginalTaxRate: marginalTaxRatePct / 100,
          plannedHsaContribution: plannedHsaContrib,
        });
        return { key: sc.key, sim };
      });
      return { plan, cells };
    });
  }, [
    candidatePlans,
    encounters,
    marginalTaxRatePct,
    plannedHsaContrib,
    stressScenarios,
    useFamilyLimits,
    whatIfList,
  ]);

  function toggleComparisonYear(year: number) {
    setSelectedComparisonYears((prev) =>
      prev.includes(year) ? prev.filter((y) => y !== year) : [...prev, year].sort((a, b) => a - b),
    );
  }

  function toggleCandidatePlan(planId: string) {
    setCandidatePlanIds((prev) =>
      prev.includes(planId) ? prev.filter((id) => id !== planId) : [...prev, planId],
    );
  }

  function openNewPlan() {
    setPlanForm(DEFAULT_PLAN_FORM());
    setCopayDoctor('');
    setCopaySpecialist('');
    setCopayRx('');
    setNetworkName('');
    setNetworkNotes('');
    setPrimaryCareSummary('');
    setSpecialistSummary('');
    setGenericDrugsSummary('');
    setDocumentNotes('');
    setPreservedDocRef({});
    setShowPlanModal(true);
  }

  function openEditPlan(plan: InsurancePlanRow) {
    const details = plan.copay_rules_json?.benefit_details;
    setPlanForm({
      id: plan.id,
      plan_year: plan.plan_year,
      carrier_name: plan.carrier_name,
      plan_name: plan.plan_name,
      plan_type: plan.plan_type,
      is_active_plan: plan.is_active_plan,
      monthly_premium: plan.monthly_premium,
      estimated_monthly_aptc: plan.estimated_monthly_aptc,
      employer_hsa_seed: plan.employer_hsa_seed,
      annual_deductible_individual: plan.annual_deductible_individual,
      annual_deductible_family: plan.annual_deductible_family,
      oop_max_individual: plan.oop_max_individual,
      oop_max_family: plan.oop_max_family,
      coinsurance_rate: plan.coinsurance_rate,
      copay_rules_json: plan.copay_rules_json ?? {},
    });
    setCopayDoctor(
      plan.copay_rules_json?.doctor_clinic !== undefined
        ? String(plan.copay_rules_json.doctor_clinic)
        : '',
    );
    setCopaySpecialist(
      plan.copay_rules_json?.specialist !== undefined
        ? String(plan.copay_rules_json.specialist)
        : '',
    );
    setCopayRx(plan.copay_rules_json?.rx !== undefined ? String(plan.copay_rules_json.rx) : '');
    setNetworkName(details?.network_name ?? '');
    setNetworkNotes(details?.network_notes ?? '');
    setPrimaryCareSummary(details?.primary_care_summary ?? '');
    setSpecialistSummary(details?.specialist_summary ?? '');
    setGenericDrugsSummary(details?.generic_drugs_summary ?? '');
    setDocumentNotes(details?.document_notes ?? '');
    setPreservedDocRef({
      document_id: details?.document_id,
      document_filename: details?.document_filename,
    });
    setShowPlanModal(true);
  }

  async function handleSavePlan(e: React.FormEvent) {
    e.preventDefault();
    if (!household) return;
    setSaving(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const benefitDetails: PlanBenefitDetails = {
        network_name: networkName.trim() || undefined,
        network_notes: networkNotes.trim() || undefined,
        primary_care_summary: primaryCareSummary.trim() || undefined,
        specialist_summary: specialistSummary.trim() || undefined,
        generic_drugs_summary: genericDrugsSummary.trim() || undefined,
        document_notes: documentNotes.trim() || undefined,
        document_id: preservedDocRef.document_id,
        document_filename: preservedDocRef.document_filename,
      };

      const copayRules: CopayRulesMap = {};
      if (copayDoctor.trim() !== '' && Number.isFinite(Number(copayDoctor))) {
        copayRules.doctor_clinic = Number(copayDoctor);
      }
      if (copaySpecialist.trim() !== '' && Number.isFinite(Number(copaySpecialist))) {
        copayRules.specialist = Number(copaySpecialist);
      }
      if (copayRx.trim() !== '' && Number.isFinite(Number(copayRx))) {
        copayRules.rx = Number(copayRx);
      }
      if (Object.values(benefitDetails).some((v) => v !== undefined)) {
        copayRules.benefit_details = benefitDetails;
      }

      const savedId = await upsertInsurancePlan(supabase, household.id, {
        ...planForm,
        copay_rules_json: copayRules,
      });

      setSelectedComparisonYears((prev) =>
        prev.includes(planForm.plan_year)
          ? prev
          : [...prev, planForm.plan_year].sort((a, b) => a - b).slice(-4),
      );
      setCandidatePlanIds((prev) => (prev.includes(savedId) ? prev : [...prev, savedId]));
      setShowPlanModal(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save insurance plan');
    } finally {
      setSaving(false);
    }
  }

  async function handleDeletePlan(plan: InsurancePlanRow) {
    if (!household) return;
    if (!window.confirm(`Delete ${plan.plan_year} ${plan.carrier_name} ${plan.plan_name}?`)) {
      return;
    }
    try {
      const supabase = getSupabaseBrowserClient();
      await deleteInsurancePlan(supabase, household.id, plan.id);
      setShowPlanModal(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete plan');
    }
  }

  async function handleViewPlanDocument(plan: InsurancePlanRow) {
    const details = plan.copay_rules_json?.benefit_details;
    if (!household || !dek || !details?.document_id) return;

    setViewerLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const { data, error: rowErr } = await supabase
        .from('encrypted_documents')
        .select('id, storage_path, standardized_filename')
        .eq('id', details.document_id)
        .eq('household_id', household.id)
        .single();

      if (rowErr || !data) {
        throw new Error(
          rowErr?.message ?? 'Attached plan document could not be found in your vault.',
        );
      }

      const row = data as Pick<
        EncryptedDocumentRow,
        'id' | 'storage_path' | 'standardized_filename'
      >;
      const { bytes, mimeType } = await downloadAndDecryptDocument(supabase, dek, row);
      const title = details.document_filename || row.standardized_filename;

      setViewerMime(mimeType);
      setViewerTitle(title);
      setViewerBytes(bytes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to decrypt plan document');
    } finally {
      setViewerLoading(false);
    }
  }

  function closeViewer() {
    setViewerBytes(null);
    setViewerMime('');
    setViewerTitle('');
  }

  function addWhatIfEncounter(e: React.FormEvent) {
    e.preventDefault();
    const cost = Number(whatIfCost);
    if (!Number.isFinite(cost) || cost <= 0) return;

    const now = new Date().toISOString();
    const synthetic: ClinicalEncounter = {
      id: `whatif-${crypto.randomUUID()}`,
      household_id: household?.id ?? 'sim',
      plan_year: activeBaselineSummary?.year ?? new Date().getFullYear(),
      service_date: `${activeBaselineSummary?.year ?? new Date().getFullYear()}-07-15`,
      patient_name: 'Household',
      relationship: 'self',
      provider: 'Hypothetical Event',
      provider_address: '',
      category: whatIfCategory,
      is_preventive: whatIfPreventive,
      cpt_codes: '',
      diagnosis_codes: '',
      service_description: `What-if ${CATEGORY_LABELS[whatIfCategory]}`,
      visit_summary: '',
      claim_id: null,
      billed_amount: cost,
      allowed_amount: cost,
      insurance_paid: 0,
      deductible_applied: 0,
      coinsurance_applied: 0,
      copay_applied: 0,
      patient_responsibility: cost,
      hsa_eligible: true,
      reimbursed_elsewhere: 0,
      other_reimbursement_source: null,
      taken_as_itemized_deduction: false,
      lmn_required: 'no',
      manual_status_override: null,
      is_historical_backfill: false,
      include_in_plan_simulator: true,
      created_at: now,
      substantiation: {
        encounter_id: 'sim',
        household_id: household?.id ?? 'sim',
        plan_year: activeBaselineSummary?.year ?? new Date().getFullYear(),
        service_date: `${activeBaselineSummary?.year ?? new Date().getFullYear()}-07-15`,
        patient_responsibility: cost,
        hsa_eligible: true,
        taken_as_itemized_deduction: false,
        net_paid: 0,
        paid_with_hsa_amount: 0,
        hsa_reimbursed_amount: 0,
        hsa_reimbursable_remaining: cost,
        has_itemized_receipt: false,
        has_eob: false,
        has_payment_proof: false,
        has_lmn: false,
        substantiation_grade: 'C',
        derived_encounter_status: 'awaiting_eob',
      },
    };
    setWhatIfList((prev) => [...prev, synthetic]);
    setWhatIfCost('');
  }

  return (
    <AppShell>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">Medical Plans</h1>
            <p className="text-sm text-[#475569]">
              Compare plan benefits year by year and model candidate plans against your historical
              medical expenses.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Link
              href="/import?mode=plan"
              className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
            >
              <FileUp className="h-4 w-4 text-[#0F5132]" />
              Import plan docs
            </Link>
            <button
              type="button"
              onClick={openNewPlan}
              className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
            >
              <Plus className="h-4 w-4" />
              Add plan manually
            </button>
          </div>
        </div>

        {/* 2-Tab Navigation */}
        <div className="flex items-center gap-1 border-b border-[#E2E6EC]">
          <button
            type="button"
            onClick={() => setActiveTab('comparison')}
            className={`border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'comparison'
                ? 'border-[#0F5132] text-[#0F172A]'
                : 'border-transparent text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Plan Comparison
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('modeler')}
            className={`border-b-2 px-4 py-2.5 text-sm font-medium transition-colors ${
              activeTab === 'modeler'
                ? 'border-[#0F5132] text-[#0F172A]'
                : 'border-transparent text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Cost Modeler
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}

        {loading ? (
          <div className="rounded-xl border border-[#E2E6EC] bg-white p-8 text-sm text-[#475569]">
            Loading plans and claims history...
          </div>
        ) : plans.length === 0 ? (
          <div className="rounded-xl border border-[#E2E6EC] bg-white p-8 text-center">
            <h2 className="text-base font-semibold text-[#0F172A]">
              No medical plans added yet
            </h2>
            <p className="mx-auto mt-1 max-w-md text-sm text-[#475569]">
              Upload your Summary of Benefits &amp; Coverage (SBC) PDFs and premium statements on
              the Import Files page, or add a plan manually.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-3">
              <Link
                href="/import?mode=plan"
                className="hl-transition inline-flex items-center gap-2 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26]"
              >
                <FileUp className="h-4 w-4" />
                Upload plan documents in Import Files
              </Link>
              <button
                type="button"
                onClick={openNewPlan}
                className="hl-transition inline-flex items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-4 py-2 text-sm font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
              >
                <Plus className="h-4 w-4" />
                Add manually
              </button>
            </div>
          </div>
        ) : activeTab === 'comparison' ? (
          /* ================================================================
             TAB 1: YEAR-BY-YEAR PLAN COMPARISON
             ================================================================ */
          <div className="space-y-8">
            {/* Year Selector Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E2E6EC] bg-white px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="mr-1 text-xs font-medium text-[#475569]">Compare years:</span>
                {allPlanYears.map((yr) => {
                  const selected = selectedComparisonYears.includes(yr);
                  return (
                    <button
                      key={yr}
                      type="button"
                      onClick={() => toggleComparisonYear(yr)}
                      className={`hl-transition inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
                        selected
                          ? 'border-[#0F5132] bg-[#0F5132] text-white'
                          : 'border-[#E2E6EC] bg-[#F7F8F9] text-[#475569] hover:text-[#0F172A]'
                      }`}
                    >
                      {selected && <Check className="h-3 w-3" />}
                      {yr}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedComparisonYears(allPlanYears.slice(-4))}
                  className="rounded-md border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#475569] hover:bg-[#EEF1F4] hover:text-[#0F172A]"
                >
                  Last 4 years
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedComparisonYears(allPlanYears)}
                  className="rounded-md border border-[#E2E6EC] px-2.5 py-1 font-medium text-[#475569] hover:bg-[#EEF1F4] hover:text-[#0F172A]"
                >
                  All years
                </button>
              </div>
            </div>

            {displayedComparisonPlans.length === 0 ? (
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
                Select at least one plan year above to view benefit cards and side-by-side
                comparison.
              </div>
            ) : (
              <>
                {/* Top Cards Grid */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                  {displayedComparisonPlans.map((plan) => {
                    const netMonthly = Math.max(
                      0,
                      plan.monthly_premium - plan.estimated_monthly_aptc,
                    );
                    const details = plan.copay_rules_json?.benefit_details;
                    const docLabel =
                      details?.document_notes ||
                      (details?.document_filename ? `Document: ${details.document_filename}` : null);
                    const metaParts = [
                      `${formatCurrency(netMonthly)}/mo`,
                      details?.network_name,
                      plan.plan_type === 'HDHP_HSA' ? 'HDHP / HSA' : plan.plan_type,
                    ].filter(Boolean);

                    return (
                      <div
                        key={plan.id}
                        className="flex flex-col justify-between rounded-xl border border-[#E2E6EC] bg-white p-5"
                      >
                        <div>
                          <div className="flex items-start justify-between gap-2">
                            <div className="font-serif text-3xl font-normal tracking-tight text-[#0F172A]">
                              {plan.plan_year}
                            </div>
                            {plan.is_active_plan && (
                              <span className="rounded-full bg-[#ECFDF5] px-2.5 py-0.5 text-[11px] font-medium text-[#0F5132]">
                                Active
                              </span>
                            )}
                          </div>

                          <div className="mt-2 text-sm font-semibold text-[#0F172A]">
                            {plan.carrier_name} {plan.plan_name}
                          </div>

                          <p className="mt-1 text-xs leading-relaxed text-[#475569]">
                            {metaParts.join(' · ')}
                            {details?.network_notes ? `; ${details.network_notes}` : ''}
                          </p>

                          {docLabel && (
                            <p className="mt-3 text-xs leading-relaxed text-[#475569]">
                              {docLabel}
                            </p>
                          )}
                        </div>

                        <div className="mt-5 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => openEditPlan(plan)}
                            className="hl-transition inline-flex items-center gap-1.5 rounded-full border border-[#E2E6EC] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4]"
                          >
                            <Pencil className="h-3 w-3" />
                            Edit
                          </button>
                          {details?.document_id && (
                            <button
                              type="button"
                              disabled={viewerLoading}
                              onClick={() => void handleViewPlanDocument(plan)}
                              className="hl-transition inline-flex items-center gap-1.5 rounded-full border border-[#E2E6EC] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#EEF1F4] disabled:opacity-50"
                            >
                              <Eye className="h-3 w-3" />
                              {viewerLoading ? 'Decrypting...' : 'View document'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Side by Side Comparison Table */}
                <section className="rounded-xl border border-[#E2E6EC] bg-white p-6">
                  <h2 className="font-serif text-xl font-normal text-[#0F172A]">Side by side</h2>
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full min-w-[640px] border-collapse text-left text-sm">
                      <thead>
                        <tr className="border-b border-[#E2E6EC] text-xs font-medium text-[#475569]">
                          <th className="w-56 py-3 pr-4 font-normal" />
                          {displayedComparisonPlans.map((plan) => (
                            <th key={plan.id} className="min-w-[170px] px-3 py-3 font-medium text-[#0F172A]">
                              <div className="text-sm font-semibold">{plan.plan_year}</div>
                              {displayedComparisonPlans.filter(
                                (p) => p.plan_year === plan.plan_year,
                              ).length > 1 && (
                                <div className="text-[11px] font-normal text-[#475569]">
                                  {plan.plan_name}
                                </div>
                              )}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E2E6EC] text-xs">
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Insurer</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 text-[#0F172A]">
                              {p.carrier_name}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Plan</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 text-[#0F172A]">
                              {p.plan_name}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Monthly premium</td>
                          {displayedComparisonPlans.map((p) => {
                            const netMonthly = Math.max(
                              0,
                              p.monthly_premium - p.estimated_monthly_aptc,
                            );
                            return (
                              <td key={p.id} className="px-3 py-3 font-mono text-[#0F172A]">
                                <div>{formatCurrency(netMonthly)}</div>
                                {p.estimated_monthly_aptc > 0 && (
                                  <div className="font-sans text-[11px] text-[#475569]">
                                    ({formatCurrency(p.monthly_premium)} −{' '}
                                    {formatCurrency(p.estimated_monthly_aptc)} APTC)
                                  </div>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">
                            Deductible (individual / family)
                          </td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 font-mono text-[#0F172A]">
                              {formatPairAmount(
                                p.annual_deductible_individual,
                                p.annual_deductible_family,
                              )}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">
                            Out-of-pocket max (individual / family)
                          </td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 font-mono text-[#0F172A]">
                              {formatPairAmount(p.oop_max_individual, p.oop_max_family)}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Coinsurance</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 font-mono text-[#0F172A]">
                              {Math.round(p.coinsurance_rate * 100)}%
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Primary care</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 text-[#0F172A]">
                              {formatCopayDisplay(
                                p.copay_rules_json?.benefit_details?.primary_care_summary,
                                p.copay_rules_json?.doctor_clinic,
                              )}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Specialist</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 text-[#0F172A]">
                              {formatCopayDisplay(
                                p.copay_rules_json?.benefit_details?.specialist_summary,
                                p.copay_rules_json?.specialist,
                              )}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <td className="py-3 pr-4 font-medium text-[#475569]">Generic drugs</td>
                          {displayedComparisonPlans.map((p) => (
                            <td key={p.id} className="px-3 py-3 text-[#0F172A]">
                              {formatCopayDisplay(
                                p.copay_rules_json?.benefit_details?.generic_drugs_summary,
                                p.copay_rules_json?.rx,
                              )}
                            </td>
                          ))}
                        </tr>
                        {displayedComparisonPlans.some((p) => p.employer_hsa_seed > 0) && (
                          <tr>
                            <td className="py-3 pr-4 font-medium text-[#475569]">
                              Employer HSA seed
                            </td>
                            {displayedComparisonPlans.map((p) => (
                              <td key={p.id} className="px-3 py-3 font-mono text-[#0F172A]">
                                {p.employer_hsa_seed > 0
                                  ? `${formatCurrency(p.employer_hsa_seed)}/yr`
                                  : '—'}
                              </td>
                            ))}
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </div>
        ) : (
          /* ================================================================
             TAB 2: COST MODELER (PAST EXPENSES VS. CANDIDATE PLANS)
             ================================================================ */
          <div className="space-y-6">
            {/* Step A: Historical Expense Baseline */}
            <section className="rounded-xl border border-[#E2E6EC] bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A]">
                    1. Choose Historical Expense Baseline
                  </h2>
                  <p className="text-xs text-[#475569]">
                    Replay a full year of your actual medical visits &amp; allowed amounts against
                    any candidate plans below.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowWhatIfDrawer((v) => !v)}
                  className="text-xs font-medium text-[#0F5132] hover:underline"
                >
                  {showWhatIfDrawer ? 'Hide what-if event' : '+ Add hypothetical event'}
                </button>
              </div>

              {baselines.years.length === 0 ? (
                <div className="mt-4 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-4 text-xs text-[#475569]">
                  No historical encounters found yet. Import your claims CSV or bills on{' '}
                  <Link href="/import" className="font-medium text-[#0F5132] hover:underline">
                    Import Files
                  </Link>
                  , or add a hypothetical medical event below to test plan out-of-pocket costs.
                </div>
              ) : (
                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <button
                    type="button"
                    onClick={() => setScenarioMode('last')}
                    className={`rounded-xl border p-3.5 text-left transition-colors ${
                      scenarioMode === 'last'
                        ? 'border-[#0F5132] bg-[#ECFDF5]'
                        : 'border-[#E2E6EC] bg-[#F7F8F9] hover:border-[#94A3B8]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[#0F172A]">
                      Last year ({baselines.lastYear?.year})
                    </div>
                    <div className="mt-1 font-mono text-xs text-[#475569]">
                      {baselines.lastYear?.encounterCount} visits ·{' '}
                      {formatCurrency(baselines.lastYear?.totalAllowed ?? 0)} allowed
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setScenarioMode('worst')}
                    className={`rounded-xl border p-3.5 text-left transition-colors ${
                      scenarioMode === 'worst'
                        ? 'border-[#0F5132] bg-[#ECFDF5]'
                        : 'border-[#E2E6EC] bg-[#F7F8F9] hover:border-[#94A3B8]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[#0F172A]">
                      Worst year ({baselines.worstYear?.year})
                    </div>
                    <div className="mt-1 font-mono text-xs text-[#475569]">
                      {baselines.worstYear?.encounterCount} visits ·{' '}
                      {formatCurrency(baselines.worstYear?.totalAllowed ?? 0)} allowed
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setScenarioMode('best')}
                    className={`rounded-xl border p-3.5 text-left transition-colors ${
                      scenarioMode === 'best'
                        ? 'border-[#0F5132] bg-[#ECFDF5]'
                        : 'border-[#E2E6EC] bg-[#F7F8F9] hover:border-[#94A3B8]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[#0F172A]">
                      Best year ({baselines.bestYear?.year})
                    </div>
                    <div className="mt-1 font-mono text-xs text-[#475569]">
                      {baselines.bestYear?.encounterCount} visits ·{' '}
                      {formatCurrency(baselines.bestYear?.totalAllowed ?? 0)} allowed
                    </div>
                  </button>

                  <div
                    onClick={() => setScenarioMode('selected')}
                    className={`cursor-pointer rounded-xl border p-3.5 text-left transition-colors ${
                      scenarioMode === 'selected'
                        ? 'border-[#0F5132] bg-[#ECFDF5]'
                        : 'border-[#E2E6EC] bg-[#F7F8F9] hover:border-[#94A3B8]'
                    }`}
                  >
                    <div className="text-xs font-semibold text-[#0F172A]">Selected year</div>
                    <select
                      value={customScenarioYear ?? baselines.lastYear?.year ?? ''}
                      onChange={(e) => {
                        setScenarioMode('selected');
                        setCustomScenarioYear(Number(e.target.value));
                      }}
                      className="mt-1.5 w-full rounded-md border border-[#E2E6EC] bg-white px-2 py-1 text-xs text-[#0F172A]"
                    >
                      {baselines.years.map((y) => (
                        <option key={y.year} value={y.year}>
                          {y.year} ({y.encounterCount} visits · {formatCurrency(y.totalAllowed)})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {showWhatIfDrawer && (
                <form
                  onSubmit={addWhatIfEncounter}
                  className="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3"
                >
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#475569]">
                      Allowed cost ($)
                    </label>
                    <input
                      type="number"
                      step="1"
                      min="1"
                      value={whatIfCost}
                      onChange={(e) => setWhatIfCost(e.target.value)}
                      placeholder="3500"
                      className="w-32 rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-medium text-[#475569]">Category</label>
                    <select
                      value={whatIfCategory}
                      onChange={(e) => setWhatIfCategory(e.target.value as EncounterCategory)}
                      className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs text-[#0F172A]"
                    >
                      {(Object.keys(CATEGORY_LABELS) as EncounterCategory[])
                        .filter((c) => c !== 'premium')
                        .map((c) => (
                          <option key={c} value={c}>
                            {CATEGORY_LABELS[c]}
                          </option>
                        ))}
                    </select>
                  </div>
                  <label className="flex items-center gap-1.5 pb-1.5 text-xs text-[#0F172A]">
                    <input
                      type="checkbox"
                      checked={whatIfPreventive}
                      onChange={(e) => setWhatIfPreventive(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#0F5132]"
                    />
                    Preventive ($0)
                  </label>
                  <button
                    type="submit"
                    className="rounded-lg bg-[#0F5132] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#0B3D26]"
                  >
                    + Add to scenario
                  </button>
                  {whatIfList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setWhatIfList([])}
                      className="text-xs font-medium text-[#B91C1C] hover:underline"
                    >
                      Clear {whatIfList.length} what-if(s)
                    </button>
                  )}
                </form>
              )}
            </section>

            {/* Step B: Candidate Plans & Tax Settings */}
            <section className="rounded-xl border border-[#E2E6EC] bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[#0F172A]">
                  2. Candidate Plans &amp; Modeling Assumptions
                </h2>
                <button
                  type="button"
                  onClick={() => setCandidatePlanIds(plans.map((p) => p.id))}
                  className="text-xs font-medium text-[#0F5132] hover:underline"
                >
                  Select all plans
                </button>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {plans.map((p) => {
                  const active = candidatePlanIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => toggleCandidatePlan(p.id)}
                      className={`hl-transition inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium ${
                        active
                          ? 'border-[#0F5132] bg-[#0F5132] text-white'
                          : 'border-[#E2E6EC] bg-[#F7F8F9] text-[#475569] hover:text-[#0F172A]'
                      }`}
                    >
                      {active && <Check className="h-3 w-3" />}
                      {p.plan_year} · {p.carrier_name} {p.plan_name}
                    </button>
                  );
                })}
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 border-t border-[#E2E6EC] pt-4 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#475569]">
                    Deductible &amp; OOP tier
                  </label>
                  <select
                    value={useFamilyLimits ? 'family' : 'individual'}
                    onChange={(e) => setUseFamilyLimits(e.target.value === 'family')}
                    className="w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
                  >
                    <option value="individual">Individual limits</option>
                    <option value="family">Family limits</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#475569]">
                    Marginal tax rate (%)
                  </label>
                  <input
                    type="number"
                    min="0"
                    max="60"
                    value={marginalTaxRatePct}
                    onChange={(e) => setMarginalTaxRatePct(Number(e.target.value))}
                    className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[#475569]">
                    Planned HSA contribution ($, HDHP only)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="50"
                    value={plannedHsaContrib}
                    onChange={(e) => setPlannedHsaContrib(Number(e.target.value))}
                    className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                  />
                </div>
              </div>
            </section>

            {/* Cross-Scenario Best / Last / Worst Matrix */}
            {stressScenarios.length >= 2 && stressMatrix.length > 0 && (
              <section className="rounded-xl border border-[#E2E6EC] bg-white p-5">
                <h2 className="text-sm font-semibold text-[#0F172A]">
                  Out-of-Pocket &amp; Total Cost Across Best / Last / Worst Years
                </h2>
                <p className="mt-0.5 text-xs text-[#475569]">
                  Each cell shows modeled medical out-of-pocket spend and total effective annual
                  cost (net premiums + OOP − employer HSA seed − HSA tax savings).
                </p>

                <div className="mt-4 overflow-x-auto">
                  <table className="w-full min-w-[600px] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-[#E2E6EC] text-[#475569]">
                        <th className="py-2.5 pr-4 font-semibold">Candidate Plan</th>
                        {stressScenarios.map((sc) => (
                          <th key={sc.key} className="px-3 py-2.5 font-semibold">
                            <div>{sc.label}</div>
                            <div className="font-normal text-[#475569]">
                              {formatCurrency(sc.summary.totalAllowed)} allowed
                            </div>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E2E6EC]">
                      {stressMatrix.map(({ plan, cells }) => (
                        <tr key={plan.id}>
                          <td className="py-3 pr-4 font-medium text-[#0F172A]">
                            {plan.plan_year} · {plan.carrier_name} {plan.plan_name}
                          </td>
                          {cells.map(({ key, sim }) => {
                            const colMin = Math.min(
                              ...stressMatrix.map(
                                (r) =>
                                  r.cells.find((c) => c.key === key)?.sim
                                    .effectiveNetCostAfterHsaTax ?? Infinity,
                              ),
                            );
                            const isLowest = sim.effectiveNetCostAfterHsaTax === colMin;
                            return (
                              <td key={key} className="px-3 py-3">
                                <div className="font-mono font-semibold text-[#0F172A]">
                                  {formatCurrency(sim.effectiveNetCostAfterHsaTax)} net
                                  {isLowest && (
                                    <span className="ml-1.5 rounded bg-[#ECFDF5] px-1.5 py-0.5 font-sans text-[10px] font-semibold text-[#0F5132]">
                                      Lowest
                                    </span>
                                  )}
                                </div>
                                <div className="font-mono text-[11px] text-[#475569]">
                                  {formatCurrency(sim.simulatedClaimsCost)} OOP +{' '}
                                  {formatCurrency(sim.annualNetPremiums)} prem
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* Detailed Results for Active Scenario */}
            {candidatePlans.length === 0 ? (
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-6 text-sm text-[#475569]">
                Select at least one candidate plan above to model out-of-pocket costs.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                {modelResults.map((res) => {
                  const isLowest = res.planId === lowestCostId;
                  const dedPct =
                    res.deductibleTarget > 0
                      ? Math.min(100, (res.deductibleUsed / res.deductibleTarget) * 100)
                      : 0;
                  const oopPct =
                    res.oopMaxTarget > 0
                      ? Math.min(100, (res.oopUsed / res.oopMaxTarget) * 100)
                      : 0;

                  return (
                    <div
                      key={res.planId}
                      className={`rounded-xl border bg-white p-5 ${
                        isLowest ? 'border-[#0F5132] ring-1 ring-[#0F5132]/30' : 'border-[#E2E6EC]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-xs font-medium text-[#475569]">
                            {res.carrierName} · {res.planType === 'HDHP_HSA' ? 'HDHP / HSA' : res.planType}
                          </div>
                          <h3 className="mt-0.5 text-base font-semibold text-[#0F172A]">
                            {res.planName}
                          </h3>
                        </div>
                        {isLowest && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#ECFDF5] px-2.5 py-0.5 text-[11px] font-semibold text-[#0F5132]">
                            <Calculator className="h-3 w-3" />
                            Lowest net cost
                          </span>
                        )}
                      </div>

                      <div className="mt-4 rounded-lg bg-[#F7F8F9] p-3">
                        <div className="text-[11px] font-medium text-[#475569]">
                          Effective net annual cost{' '}
                          {activeBaselineSummary ? `(${activeBaselineSummary.year} usage)` : ''}
                        </div>
                        <div className="mt-0.5 font-mono text-2xl font-bold text-[#0F172A]">
                          {formatCurrency(res.effectiveNetCostAfterHsaTax)}
                        </div>
                      </div>

                      <dl className="mt-4 space-y-1.5 text-xs">
                        <div className="flex justify-between">
                          <dt className="text-[#475569]">Annual net premiums</dt>
                          <dd className="font-mono text-[#0F172A]">
                            {formatCurrency(res.annualNetPremiums)}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="text-[#475569]">Estimated claims OOP</dt>
                          <dd className="font-mono font-semibold text-[#0F172A]">
                            {formatCurrency(res.simulatedClaimsCost)}
                          </dd>
                        </div>
                        {res.employerHsaSeed > 0 && (
                          <div className="flex justify-between">
                            <dt className="text-[#475569]">Employer HSA seed</dt>
                            <dd className="font-mono text-[#0F5132]">
                              −{formatCurrency(res.employerHsaSeed)}
                            </dd>
                          </div>
                        )}
                        {res.hsaTaxSavings > 0 && (
                          <div className="flex justify-between">
                            <dt className="text-[#475569]">Est. HSA tax savings</dt>
                            <dd className="font-mono text-[#0F5132]">
                              −{formatCurrency(res.hsaTaxSavings)}
                            </dd>
                          </div>
                        )}
                      </dl>

                      <div className="mt-4 space-y-2 border-t border-[#E2E6EC] pt-3 text-[11px]">
                        <div>
                          <div className="flex justify-between text-[#475569]">
                            <span>Deductible reached</span>
                            <span className="font-mono">
                              {formatCurrency(res.deductibleUsed)} /{' '}
                              {formatCurrency(res.deductibleTarget)}
                            </span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#EEF1F4]">
                            <div
                              className="h-full bg-[#0F5132]"
                              style={{ width: `${dedPct}%` }}
                            />
                          </div>
                        </div>
                        <div>
                          <div className="flex justify-between text-[#475569]">
                            <span>OOP max reached</span>
                            <span className="font-mono">
                              {formatCurrency(res.oopUsed)} / {formatCurrency(res.oopMaxTarget)}
                            </span>
                          </div>
                          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[#EEF1F4]">
                            <div
                              className="h-full bg-[#0F5132]"
                              style={{ width: `${oopPct}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Add / Edit Plan Modal */}
      {showPlanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="max-h-[92dvh] w-full max-w-3xl overflow-y-auto rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-[#0F172A]">
                {planForm.id ? 'Edit Medical Plan' : 'Add Medical Plan'}
              </h2>
              <button
                type="button"
                onClick={() => setShowPlanModal(false)}
                className="rounded-lg border border-[#E2E6EC] p-1 text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSavePlan} className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">Plan year</label>
                <input
                  type="number"
                  value={planForm.plan_year}
                  onChange={(e) =>
                    setPlanForm((f) => ({ ...f, plan_year: Number(e.target.value) }))
                  }
                  required
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Insurer / Carrier
                </label>
                <input
                  type="text"
                  value={planForm.carrier_name}
                  onChange={(e) =>
                    setPlanForm((f) => ({ ...f, carrier_name: e.target.value }))
                  }
                  required
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">Plan name</label>
                <input
                  type="text"
                  value={planForm.plan_name}
                  onChange={(e) =>
                    setPlanForm((f) => ({ ...f, plan_name: e.target.value }))
                  }
                  placeholder="e.g. Cascade Bronze"
                  required
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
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
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Network name
                </label>
                <input
                  type="text"
                  value={networkName}
                  onChange={(e) => setNetworkName(e.target.value)}
                  placeholder="e.g. Individual and Family Network"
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
                    setPlanForm((f) => ({
                      ...f,
                      estimated_monthly_aptc: Number(e.target.value),
                    }))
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
                  Coinsurance (%)
                </label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  value={Math.round(planForm.coinsurance_rate * 100)}
                  onChange={(e) =>
                    setPlanForm((f) => ({
                      ...f,
                      coinsurance_rate: Number(e.target.value) / 100,
                    }))
                  }
                  required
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
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Primary care copay ($, numeric for modeler)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={copayDoctor}
                  onChange={(e) => setCopayDoctor(e.target.value)}
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Primary care benefit text (table)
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
                  Specialist copay ($, numeric for modeler)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={copaySpecialist}
                  onChange={(e) => setCopaySpecialist(e.target.value)}
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Specialist benefit text (table)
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
                  Generic Rx copay ($, numeric for modeler)
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={copayRx}
                  onChange={(e) => setCopayRx(e.target.value)}
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Generic drugs benefit text (table)
                </label>
                <input
                  type="text"
                  value={genericDrugsSummary}
                  onChange={(e) => setGenericDrugsSummary(e.target.value)}
                  placeholder="e.g. $25 retail / $75 home delivery"
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs font-medium text-[#475569]">
                  Document provenance / booklet notes
                </label>
                <input
                  type="text"
                  value={documentNotes}
                  onChange={(e) => setDocumentNotes(e.target.value)}
                  placeholder="e.g. Policy WW0125PSDEPOE, SBC saved"
                  className="w-full rounded-lg border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
                />
              </div>

              <label className="sm:col-span-2 flex items-center gap-2 text-sm text-[#0F172A]">
                <input
                  type="checkbox"
                  checked={planForm.is_active_plan}
                  onChange={(e) =>
                    setPlanForm((f) => ({ ...f, is_active_plan: e.target.checked }))
                  }
                  className="h-4 w-4 accent-[#0F5132]"
                />
                Mark as active household plan
              </label>

              <div className="sm:col-span-2 flex items-center justify-between gap-3 border-t border-[#E2E6EC] pt-4">
                {planForm.id ? (
                  <button
                    type="button"
                    onClick={() => {
                      const found = plans.find((p) => p.id === planForm.id);
                      if (found) void handleDeletePlan(found);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#FECACA] px-3 py-2 text-xs font-medium text-[#B91C1C] hover:bg-[#FEF2F2]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete plan
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowPlanModal(false)}
                    className="rounded-lg border border-[#E2E6EC] px-4 py-2 text-sm text-[#475569]"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
                  >
                    {saving ? 'Saving...' : 'Save plan'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Inline Decrypted Plan Document Viewer Modal */}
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
