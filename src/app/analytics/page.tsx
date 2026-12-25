'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowUpRight, Filter, RotateCcw, Users, X } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { useVault } from '@/components/vault/VaultProvider';
import {
  CATEGORY_COLORS,
  MONTH_LABELS,
  YEAR_LINE_COLORS,
  buildSpendRecords,
  computeCumulativeYtdByYear,
  computeSpendByMonthCategory,
  computeSpendByYearCategory,
  computeSummaryKpis,
  computeTopProviders,
  filterSpendRecords,
  pickPlanThresholdsForYear,
  type SpendBasis,
} from '@/lib/analytics/spending';
import { CATEGORY_LABELS, formatCurrency, formatDate } from '@/lib/format';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { listInsurancePlans } from '@/lib/vault/phase3Records';
import {
  listDecryptedEncounters,
  listDecryptedPayments,
  listPaymentAllocations,
  mergeEncounterPatientNames,
} from '@/lib/vault/records';
import type {
  ClinicalEncounter,
  EncounterCategory,
  InsurancePlanRow,
  PaymentAllocationRow,
  PaymentTransaction,
} from '@/types/database';

function formatCompactDollar(value: number): string {
  if (Math.abs(value) >= 1000) {
    return `$${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
  }
  return `$${Math.round(value)}`;
}

export default function AnalyticsPage() {
  const { household, dek, hmacKey } = useVault();
  const [encounters, setEncounters] = useState<ClinicalEncounter[]>([]);
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [allocations, setAllocations] = useState<PaymentAllocationRow[]>([]);
  const [plans, setPlans] = useState<InsurancePlanRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Interactive exploration controls
  const [basis, setBasis] = useState<SpendBasis>('service_date');
  const [includePremiums, setIncludePremiums] = useState(true);
  const [yearFilter, setYearFilter] = useState<number | 'all'>('all');
  const [monthFilter, setMonthFilter] = useState<number | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<EncounterCategory | 'all'>('all');
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [patientFilter, setPatientFilter] = useState<string | 'all'>('all');
  const [sortBy, setSortBy] = useState<'date_desc' | 'amount_desc'>('date_desc');

  // Member name merge modal state
  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [selectedMergeNames, setSelectedMergeNames] = useState<string[]>([]);
  const [canonicalMemberName, setCanonicalMemberName] = useState('');
  const [mergingMembers, setMergingMembers] = useState(false);

  const loadData = useCallback(async () => {
    if (!household || !dek || !hmacKey) return;
    setLoading(true);
    setError(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const ctx = { householdId: household.id, dek, hmacKey };
      const [encList, payList, allocList, planList] = await Promise.all([
        listDecryptedEncounters(supabase, ctx),
        listDecryptedPayments(supabase, ctx),
        listPaymentAllocations(supabase, household.id),
        listInsurancePlans(supabase, household.id),
      ]);
      setEncounters(encList);
      setPayments(payList);
      setAllocations(allocList);
      setPlans(planList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load analytics data');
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

  // Base normalized records (before interactive chart filters)
  const baseRecords = useMemo(
    () =>
      buildSpendRecords({
        encounters,
        payments,
        allocations,
        plans,
        basis,
        includePremiums,
      }),
    [allocations, basis, encounters, includePremiums, payments, plans],
  );

  // Distinct patient_name variants directly from encounters (for member merge tool)
  const encounterMemberGroups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const enc of encounters) {
      const key = enc.patient_name.trim() || '';
      const list = map.get(key);
      if (list) list.push(enc.id);
      else map.set(key, [enc.id]);
    }
    return Array.from(map.entries())
      .map(([rawName, ids]) => ({
        rawName,
        displayLabel: rawName || '(Blank / Household)',
        count: ids.length,
        encounterIds: ids,
      }))
      .sort((a, b) => b.count - a.count || a.displayLabel.localeCompare(b.displayLabel));
  }, [encounters]);

  function openMergeModal() {
    const nonEmptyTop = encounterMemberGroups.find((g) => g.rawName.length > 0);
    setSelectedMergeNames(encounterMemberGroups.map((g) => g.rawName));
    setCanonicalMemberName(nonEmptyTop?.rawName ?? '');
    setMergeModalOpen(true);
  }

  async function handleMergeMemberNames(e: React.FormEvent) {
    e.preventDefault();
    if (!household || !dek || !hmacKey) return;
    const targetName = canonicalMemberName.trim();
    if (!targetName) {
      setError('Enter a canonical member name to merge into.');
      return;
    }
    const idsToUpdate: string[] = [];
    for (const grp of encounterMemberGroups) {
      if (selectedMergeNames.includes(grp.rawName) && grp.rawName !== targetName) {
        idsToUpdate.push(...grp.encounterIds);
      }
    }
    if (idsToUpdate.length === 0) {
      setMergeModalOpen(false);
      setNotice(`All selected encounters already use "${targetName}".`);
      return;
    }

    setMergingMembers(true);
    setError(null);
    setNotice(null);
    try {
      const supabase = getSupabaseBrowserClient();
      const updatedCount = await mergeEncounterPatientNames(
        supabase,
        { householdId: household.id, dek, hmacKey },
        idsToUpdate,
        targetName,
      );
      setMergeModalOpen(false);
      setPatientFilter('all');
      setNotice(
        `Merged ${updatedCount} encounter${updatedCount === 1 ? '' : 's'} into "${targetName}".`,
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to merge member names');
    } finally {
      setMergingMembers(false);
    }
  }

  const availableYears = useMemo(() => {
    const set = new Set<number>();
    for (const r of baseRecords) set.add(r.year);
    return Array.from(set).sort((a, b) => b - a);
  }, [baseRecords]);

  const availablePatients = useMemo(() => {
    const set = new Set<string>();
    for (const r of baseRecords) set.add(r.patient);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [baseRecords]);

  const availableCategories = useMemo(() => {
    const set = new Set<EncounterCategory>();
    for (const r of baseRecords) set.add(r.category);
    return Array.from(set).sort((a, b) =>
      CATEGORY_LABELS[a].localeCompare(CATEGORY_LABELS[b]),
    );
  }, [baseRecords]);

  // Filtered records for KPIs, Monthly, Providers, Breakdown, and Drill-Down Table
  const filteredRecords = useMemo(
    () =>
      filterSpendRecords(baseRecords, {
        year: yearFilter,
        month: monthFilter,
        category: categoryFilter,
        provider: providerFilter,
        patient: patientFilter,
      }),
    [baseRecords, categoryFilter, monthFilter, patientFilter, providerFilter, yearFilter],
  );

  // Records for multi-year charts (keep all years visible while honoring category/provider/patient)
  const crossYearRecords = useMemo(
    () =>
      filterSpendRecords(baseRecords, {
        year: 'all',
        month: null,
        category: categoryFilter,
        provider: providerFilter,
        patient: patientFilter,
      }),
    [baseRecords, categoryFilter, patientFilter, providerFilter],
  );

  // Records for Monthly chart (keep all 12 months visible while honoring year/category/provider/patient)
  const monthlyScopeRecords = useMemo(
    () =>
      filterSpendRecords(baseRecords, {
        year: yearFilter,
        month: null,
        category: categoryFilter,
        provider: providerFilter,
        patient: patientFilter,
      }),
    [baseRecords, categoryFilter, patientFilter, providerFilter, yearFilter],
  );

  const kpis = useMemo(() => computeSummaryKpis(filteredRecords), [filteredRecords]);
  const yearlyChart = useMemo(
    () => computeSpendByYearCategory(crossYearRecords),
    [crossYearRecords],
  );
  const monthlyChart = useMemo(
    () => computeSpendByMonthCategory(monthlyScopeRecords),
    [monthlyScopeRecords],
  );
  // Cumulative YTD vs Deductible / OOP Max is strictly clinical care (premiums never count toward deductible/OOP max)
  const cumulativeYtd = useMemo(
    () => computeCumulativeYtdByYear(crossYearRecords.filter((r) => r.category !== 'premium')),
    [crossYearRecords],
  );
  const assumedPremiumCount = useMemo(
    () => filteredRecords.filter((r) => r.isAssumed).length,
    [filteredRecords],
  );
  const topProviders = useMemo(() => computeTopProviders(filteredRecords, 8), [filteredRecords]);

  const topCategory = useMemo(() => {
    const map = new Map<EncounterCategory, number>();
    for (const r of filteredRecords) {
      map.set(r.category, (map.get(r.category) ?? 0) + r.amount);
    }
    let bestCat: EncounterCategory | null = null;
    let bestAmt = 0;
    for (const [cat, amt] of map.entries()) {
      if (amt > bestAmt) {
        bestAmt = amt;
        bestCat = cat;
      }
    }
    const sharePct =
      kpis.totalSpend > 0 ? Math.round((bestAmt / kpis.totalSpend) * 1000) / 10 : 0;
    return bestCat ? { category: bestCat, total: bestAmt, sharePct } : null;
  }, [filteredRecords, kpis.totalSpend]);

  const planThresholds = useMemo(
    () => pickPlanThresholdsForYear(plans, yearFilter, availableYears),
    [availableYears, plans, yearFilter],
  );

  const sortedDrilldown = useMemo(() => {
    const copy = [...filteredRecords];
    if (sortBy === 'amount_desc') {
      copy.sort((a, b) => b.amount - a.amount || b.date.localeCompare(a.date));
    } else {
      copy.sort((a, b) => b.date.localeCompare(a.date));
    }
    return copy;
  }, [filteredRecords, sortBy]);

  const hasActiveFilters =
    yearFilter !== 'all' ||
    monthFilter !== null ||
    categoryFilter !== 'all' ||
    providerFilter !== null ||
    patientFilter !== 'all';

  function resetFilters() {
    setYearFilter('all');
    setMonthFilter(null);
    setCategoryFilter('all');
    setProviderFilter(null);
    setPatientFilter('all');
  }

  // Insurance breakdown bar percentages (Service Date mode)
  const breakdownSegments = useMemo(() => {
    if (basis !== 'service_date' || kpis.totalBilled <= 0) return null;
    const total = kpis.totalBilled;
    const discountPct = Math.min(100, (kpis.totalNetworkDiscount / total) * 100);
    const insPct = Math.min(100 - discountPct, (kpis.totalInsurancePaid / total) * 100);
    const oopPct = Math.max(0, 100 - discountPct - insPct);
    return { discountPct, insPct, oopPct };
  }, [basis, kpis.totalBilled, kpis.totalInsurancePaid, kpis.totalNetworkDiscount]);

  return (
    <AppShell flush>
      <div className="flex flex-1 flex-col bg-white">
        {/* Top Page Header */}
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] px-4 py-5 sm:px-7">
          <div>
            <h1 className="text-2xl font-bold text-[#0F172A]">Spend Analytics</h1>
            <p className="mt-0.5 text-sm text-[#475569]">
              Explore healthcare spending by month, year, category, and provider. Click any chart
              bar to filter.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Service Date vs Payment Date Lens Toggle */}
            <div
              className="inline-flex rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-0.5 text-xs font-medium"
              role="group"
              aria-label="Date basis"
            >
              <button
                type="button"
                onClick={() => setBasis('service_date')}
                className={`rounded-md px-3 py-1.5 transition ${
                  basis === 'service_date'
                    ? 'bg-[#0F5132] text-white shadow-xs'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                Service date
              </button>
              <button
                type="button"
                onClick={() => setBasis('payment_date')}
                className={`rounded-md px-3 py-1.5 transition ${
                  basis === 'payment_date'
                    ? 'bg-[#0F5132] text-white shadow-xs'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                Payment date
              </button>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A]">
              <input
                type="checkbox"
                checked={includePremiums}
                onChange={(e) => setIncludePremiums(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[#0F5132]"
              />
              Include premiums
            </label>
          </div>
        </header>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[#E2E6EC] bg-[#F7F8F9] px-4 py-3 text-xs sm:px-7">
          <span className="inline-flex items-center gap-1.5 font-semibold text-[#475569]">
            <Filter className="h-3.5 w-3.5" />
            Filters:
          </span>

          <select
            value={yearFilter === 'all' ? 'all' : String(yearFilter)}
            onChange={(e) => {
              const val = e.target.value;
              setYearFilter(val === 'all' ? 'all' : Number(val));
            }}
            aria-label="Filter by year"
            className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
          >
            <option value="all">All years</option>
            {availableYears.map((yr) => (
              <option key={yr} value={String(yr)}>
                {yr}
              </option>
            ))}
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value as EncounterCategory | 'all')}
            aria-label="Filter by category"
            className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
          >
            <option value="all">All categories</option>
            {availableCategories.map((cat) => (
              <option key={cat} value={cat}>
                {CATEGORY_LABELS[cat]}
              </option>
            ))}
          </select>

          {availablePatients.length > 1 && (
            <select
              value={patientFilter}
              onChange={(e) => setPatientFilter(e.target.value)}
              aria-label="Filter by household member"
              className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
            >
              <option value="all">All members</option>
              {availablePatients.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          )}

          {encounterMemberGroups.length > 1 && (
            <button
              type="button"
              onClick={openMergeModal}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1.5 text-xs font-medium text-[#0F5132] hover:bg-[#ECFDF5]"
              title="Reconcile duplicate patient name spellings into one canonical name"
            >
              <Users className="h-3.5 w-3.5" />
              Merge members ({encounterMemberGroups.length})
            </button>
          )}

          {assumedPremiumCount > 0 && (
            <span className="rounded-full bg-[#EEF1F4] px-2.5 py-1 text-[11px] font-medium text-[#475569]">
              Includes {assumedPremiumCount} assumed plan premium
              {assumedPremiumCount === 1 ? '' : 's'}
            </span>
          )}

          {/* Active interactive filter pills */}
          {monthFilter !== null && (
            <button
              type="button"
              onClick={() => setMonthFilter(null)}
              className="inline-flex items-center gap-1 rounded-full bg-[#ECFDF5] px-2.5 py-1 font-medium text-[#0F5132] hover:opacity-80"
            >
              Month: {MONTH_LABELS[monthFilter - 1]} ×
            </button>
          )}

          {providerFilter !== null && (
            <button
              type="button"
              onClick={() => setProviderFilter(null)}
              className="inline-flex items-center gap-1 rounded-full bg-[#ECFDF5] px-2.5 py-1 font-medium text-[#0F5132] hover:opacity-80"
            >
              Provider: {providerFilter} ×
            </button>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="ml-auto inline-flex items-center gap-1 rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1 font-medium text-[#475569] hover:text-[#0F172A]"
            >
              <RotateCcw className="h-3 w-3" />
              Reset filters
            </button>
          )}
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
              aria-label="Dismiss notice"
              className="text-[#0F5132] hover:opacity-75"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {loading ? (
          <div className="flex flex-1 items-center justify-center p-12 text-sm text-[#475569]">
            Decrypting encounters &amp; payments for analytics...
          </div>
        ) : baseRecords.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center p-12 text-center">
            <p className="text-base font-semibold text-[#0F172A]">No spending data yet</p>
            <p className="mt-1 max-w-md text-sm text-[#475569]">
              Import EOBs, receipts, or spreadsheets to see monthly trends, deductible pacing, and
              provider concentration charts.
            </p>
            <Link
              href="/import"
              className="mt-4 rounded-lg bg-[#0F5132] px-4 py-2 text-sm font-medium text-white hover:bg-[#0B3E26]"
            >
              Go to Import Files
            </Link>
          </div>
        ) : (
          <div className="space-y-6 px-4 py-6 sm:px-7">
            {/* KPI Summary Cards */}
            <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <div className="rounded-xl border border-[#E2E6EC] bg-[#F7F8F9] p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                  {basis === 'service_date' ? 'Out-of-pocket responsibility' : 'Total cash paid'}
                </p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-[#0F172A]">
                  {formatCurrency(kpis.totalSpend)}
                </p>
                <p className="mt-1 text-xs text-[#475569]">
                  {kpis.count} {basis === 'service_date' ? 'encounters' : 'payments'} · avg{' '}
                  <span className="tabular-nums font-medium text-[#0F172A]">
                    {formatCurrency(kpis.avgPerItem)}
                  </span>
                </p>
              </div>

              <div className="rounded-xl border border-[#E2E6EC] bg-[#F7F8F9] p-4">
                {basis === 'service_date' ? (
                  <>
                    <p className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Insurance &amp; network savings
                    </p>
                    <p className="mt-1 text-2xl font-bold tabular-nums text-[#0F5132]">
                      {formatCurrency(kpis.totalNetworkDiscount + kpis.totalInsurancePaid)}
                    </p>
                    <p className="mt-1 text-xs text-[#475569]">
                      Effective OOP:{' '}
                      <span className="tabular-nums font-medium text-[#0F172A]">
                        {kpis.effectiveOopRate.toFixed(1)}%
                      </span>{' '}
                      of {formatCurrency(kpis.totalBilled)} billed
                    </p>
                  </>
                ) : (
                  <>
                    <p className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                      Paid directly with HSA
                    </p>
                    <p className="mt-1 text-2xl font-bold tabular-nums text-[#0F5132]">
                      {formatCurrency(kpis.hsaDirectTotal)}
                    </p>
                    <p className="mt-1 text-xs text-[#475569]">
                      Out-of-pocket card/bank:{' '}
                      <span className="tabular-nums font-medium text-[#0F172A]">
                        {formatCurrency(Math.max(0, kpis.totalSpend - kpis.hsaDirectTotal))}
                      </span>
                    </p>
                  </>
                )}
              </div>

              <div className="rounded-xl border border-[#E2E6EC] bg-[#F7F8F9] p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                  Top category
                </p>
                <p className="mt-1 truncate text-xl font-bold text-[#0F172A]">
                  {topCategory ? CATEGORY_LABELS[topCategory.category] : '—'}
                </p>
                <p className="mt-1 text-xs text-[#475569]">
                  {topCategory ? (
                    <>
                      <span className="tabular-nums font-medium text-[#0F172A]">
                        {formatCurrency(topCategory.total)}
                      </span>{' '}
                      ({topCategory.sharePct.toFixed(1)}% of spend)
                    </>
                  ) : (
                    'No matching spend'
                  )}
                </p>
              </div>

              <div className="rounded-xl border border-[#E2E6EC] bg-[#F7F8F9] p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                  Top provider
                </p>
                <p className="mt-1 truncate text-xl font-bold text-[#0F172A]">
                  {topProviders[0]?.provider ?? '—'}
                </p>
                <p className="mt-1 text-xs text-[#475569]">
                  {topProviders[0] ? (
                    <>
                      <span className="tabular-nums font-medium text-[#0F172A]">
                        {formatCurrency(topProviders[0].total)}
                      </span>{' '}
                      ({topProviders[0].sharePct.toFixed(1)}% · {topProviders[0].count}x)
                    </>
                  ) : (
                    'No matching spend'
                  )}
                </p>
              </div>
            </section>

            {/* Billed -> Network Discount -> Insurance -> OOP Breakdown Bar */}
            {breakdownSegments && (
              <section className="rounded-xl border border-[#E2E6EC] bg-white p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <h2 className="font-semibold uppercase tracking-wide text-[#475569]">
                    Billed to Out-of-Pocket Breakdown
                  </h2>
                  <span className="tabular-nums font-medium text-[#0F172A]">
                    Total Billed: {formatCurrency(kpis.totalBilled)}
                  </span>
                </div>
                <div className="mt-3 flex h-3.5 w-full overflow-hidden rounded-full bg-[#EEF1F4]">
                  <div
                    style={{ width: `${breakdownSegments.discountPct}%` }}
                    className="bg-[#94A3B8]"
                    title={`Network discount: ${formatCurrency(kpis.totalNetworkDiscount)}`}
                  />
                  <div
                    style={{ width: `${breakdownSegments.insPct}%` }}
                    className="bg-[#2563EB]"
                    title={`Insurance paid: ${formatCurrency(kpis.totalInsurancePaid)}`}
                  />
                  <div
                    style={{ width: `${breakdownSegments.oopPct}%` }}
                    className="bg-[#0F5132]"
                    title={`Your out-of-pocket: ${formatCurrency(kpis.totalSpend)}`}
                  />
                </div>
                <div className="mt-2.5 flex flex-wrap gap-x-6 gap-y-1 text-xs text-[#475569]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-full bg-[#94A3B8]" />
                    Network discount:{' '}
                    <strong className="tabular-nums text-[#0F172A]">
                      {formatCurrency(kpis.totalNetworkDiscount)}
                    </strong>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-full bg-[#2563EB]" />
                    Insurance paid:{' '}
                    <strong className="tabular-nums text-[#0F172A]">
                      {formatCurrency(kpis.totalInsurancePaid)}
                    </strong>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-full bg-[#0F5132]" />
                    Your out-of-pocket:{' '}
                    <strong className="tabular-nums text-[#0F172A]">
                      {formatCurrency(kpis.totalSpend)}
                    </strong>
                  </span>
                </div>
              </section>
            )}

            {/* 2x2 Chart Grid */}
            <section className="grid gap-6 xl:grid-cols-2">
              {/* 1. Cumulative YTD Spend vs Deductible & OOP Max */}
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-5">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Cumulative YTD Spend vs. Plan Thresholds
                    </h2>
                    <p className="text-xs text-[#475569]">
                      Running clinical spend Jan → Dec (premiums excluded)
                      {planThresholds
                        ? ` · ${planThresholds.planYear} ${planThresholds.planName} overlays`
                        : ''}
                    </p>
                  </div>
                </div>
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={cumulativeYtd.rows}
                      margin={{ top: 8, right: 16, left: 4, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E6EC" />
                      <XAxis dataKey="monthLabel" tick={{ fontSize: 11, fill: '#475569' }} />
                      <YAxis
                        tickFormatter={formatCompactDollar}
                        tick={{ fontSize: 11, fill: '#475569' }}
                        width={54}
                      />
                      <Tooltip
                        formatter={(value) => formatCurrency(Number(value ?? 0))}
                        contentStyle={{
                          borderRadius: '0.5rem',
                          borderColor: '#E2E6EC',
                          fontSize: '12px',
                        }}
                      />
                      <Legend wrapperStyle={{ fontSize: '12px' }} />
                      {planThresholds && planThresholds.deductible > 0 && (
                        <ReferenceLine
                          y={planThresholds.deductible}
                          stroke="#D97706"
                          strokeDasharray="5 5"
                          label={{
                            value: `Deductible ${formatCompactDollar(planThresholds.deductible)}`,
                            position: 'insideTopRight',
                            fill: '#B45309',
                            fontSize: 11,
                          }}
                        />
                      )}
                      {planThresholds && planThresholds.oopMax > 0 && (
                        <ReferenceLine
                          y={planThresholds.oopMax}
                          stroke="#DC2626"
                          strokeDasharray="5 5"
                          label={{
                            value: `OOP Max ${formatCompactDollar(planThresholds.oopMax)}`,
                            position: 'insideTopRight',
                            fill: '#B91C1C',
                            fontSize: 11,
                          }}
                        />
                      )}
                      {cumulativeYtd.years.map((yr, idx) => (
                        <Line
                          key={yr}
                          type="monotone"
                          dataKey={String(yr)}
                          name={String(yr)}
                          stroke={YEAR_LINE_COLORS[idx % YEAR_LINE_COLORS.length]}
                          strokeWidth={yearFilter === yr || yearFilter === 'all' ? 2.5 : 1.2}
                          strokeOpacity={
                            yearFilter === 'all' || yearFilter === yr ? 1 : 0.35
                          }
                          dot={false}
                          activeDot={{ r: 5 }}
                        />
                      ))}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* 2. Spend by Month x Category */}
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-5">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Spend by Month &amp; Category
                    </h2>
                    <p className="text-xs text-[#475569]">
                      {yearFilter === 'all' ? 'All years combined' : `Year ${yearFilter}`} · click
                      a month bar to drill down
                    </p>
                  </div>
                </div>
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={monthlyChart.rows}
                      margin={{ top: 8, right: 12, left: 4, bottom: 4 }}
                      onClick={(state) => {
                        const label = state?.activeLabel;
                        if (typeof label === 'string') {
                          const idx = MONTH_LABELS.indexOf(
                            label as (typeof MONTH_LABELS)[number],
                          );
                          if (idx >= 0) {
                            const clickedMonth = idx + 1;
                            setMonthFilter((prev) =>
                              prev === clickedMonth ? null : clickedMonth,
                            );
                          }
                        }
                      }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E6EC" />
                      <XAxis dataKey="monthLabel" tick={{ fontSize: 11, fill: '#475569' }} />
                      <YAxis
                        tickFormatter={formatCompactDollar}
                        tick={{ fontSize: 11, fill: '#475569' }}
                        width={54}
                      />
                      <Tooltip
                        formatter={(value, name) => [
                          formatCurrency(Number(value ?? 0)),
                          CATEGORY_LABELS[name as EncounterCategory] ?? String(name),
                        ]}
                        contentStyle={{
                          borderRadius: '0.5rem',
                          borderColor: '#E2E6EC',
                          fontSize: '12px',
                        }}
                      />
                      <Legend
                        formatter={(val) =>
                          CATEGORY_LABELS[val as EncounterCategory] ?? String(val)
                        }
                        wrapperStyle={{ fontSize: '11px' }}
                      />
                      {monthlyChart.categories.map((cat) => (
                        <Bar
                          key={cat}
                          dataKey={cat}
                          stackId="m"
                          fill={CATEGORY_COLORS[cat]}
                          className="cursor-pointer"
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* 3. Spend by Year x Category */}
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-5">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Spend by Year &amp; Category
                    </h2>
                    <p className="text-xs text-[#475569]">
                      Year-over-year comparison · click a year bar to filter
                    </p>
                  </div>
                </div>
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={yearlyChart.rows}
                      margin={{ top: 8, right: 12, left: 4, bottom: 4 }}
                      onClick={(state) => {
                        const label = state?.activeLabel;
                        if (typeof label === 'string') {
                          const yr = Number(label);
                          if (Number.isFinite(yr)) {
                            setYearFilter((prev) => (prev === yr ? 'all' : yr));
                          }
                        }
                      }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E6EC" />
                      <XAxis dataKey="year" tick={{ fontSize: 11, fill: '#475569' }} />
                      <YAxis
                        tickFormatter={formatCompactDollar}
                        tick={{ fontSize: 11, fill: '#475569' }}
                        width={54}
                      />
                      <Tooltip
                        formatter={(value, name) => [
                          formatCurrency(Number(value ?? 0)),
                          CATEGORY_LABELS[name as EncounterCategory] ?? String(name),
                        ]}
                        contentStyle={{
                          borderRadius: '0.5rem',
                          borderColor: '#E2E6EC',
                          fontSize: '12px',
                        }}
                      />
                      <Legend
                        formatter={(val) =>
                          CATEGORY_LABELS[val as EncounterCategory] ?? String(val)
                        }
                        wrapperStyle={{ fontSize: '11px' }}
                      />
                      {yearlyChart.categories.map((cat) => (
                        <Bar
                          key={cat}
                          dataKey={cat}
                          stackId="y"
                          fill={CATEGORY_COLORS[cat]}
                          className="cursor-pointer"
                        />
                      ))}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* 4. Top Providers (80/20 Concentration) */}
              <div className="rounded-xl border border-[#E2E6EC] bg-white p-5">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold text-[#0F172A]">
                      Top Providers (Spend Concentration)
                    </h2>
                    <p className="text-xs text-[#475569]">
                      Top {topProviders.length} providers · click a bar to isolate
                    </p>
                  </div>
                </div>
                {topProviders.length === 0 ? (
                  <div className="flex h-72 items-center justify-center text-xs text-[#475569]">
                    No providers with spend in this filter.
                  </div>
                ) : (
                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={topProviders}
                        layout="vertical"
                        margin={{ top: 4, right: 20, left: 10, bottom: 4 }}
                        onClick={(state) => {
                          const label = state?.activeLabel;
                          if (typeof label === 'string') {
                            setProviderFilter((prev) => (prev === label ? null : label));
                          }
                        }}
                      >
                        <CartesianGrid strokeDasharray="3 3" stroke="#E2E6EC" />
                        <XAxis
                          type="number"
                          tickFormatter={formatCompactDollar}
                          tick={{ fontSize: 11, fill: '#475569' }}
                        />
                        <YAxis
                          type="category"
                          dataKey="provider"
                          width={140}
                          tick={{ fontSize: 11, fill: '#0F172A' }}
                          tickFormatter={(v: string) =>
                            v.length > 20 ? `${v.slice(0, 19)}…` : v
                          }
                        />
                        <Tooltip
                          formatter={(value, _name, item) => {
                            const row = item?.payload as
                              | { sharePct: number; count: number }
                              | undefined;
                            return [
                              `${formatCurrency(Number(value ?? 0))}${
                                row ? ` (${row.sharePct.toFixed(1)}% · ${row.count}x)` : ''
                              }`,
                              'Spend',
                            ];
                          }}
                          contentStyle={{
                            borderRadius: '0.5rem',
                            borderColor: '#E2E6EC',
                            fontSize: '12px',
                          }}
                        />
                        <Bar dataKey="total" radius={[0, 4, 4, 0]} className="cursor-pointer">
                          {topProviders.map((entry) => (
                            <Cell
                              key={entry.provider}
                              fill={
                                providerFilter === entry.provider
                                  ? '#2563EB'
                                  : providerFilter
                                    ? '#CBD5E1'
                                    : '#0F5132'
                              }
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>
            </section>

            {/* Interactive Drill-Down Table */}
            <section className="rounded-xl border border-[#E2E6EC] bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E6EC] px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A]">
                    Matching {basis === 'service_date' ? 'Encounters' : 'Payments'} (
                    {sortedDrilldown.length})
                  </h2>
                  <p className="text-xs text-[#475569]">
                    Underlying records for your active chart &amp; filter selection
                  </p>
                </div>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as 'date_desc' | 'amount_desc')}
                  aria-label="Sort matching records"
                  className="rounded-lg border border-[#E2E6EC] bg-white px-2.5 py-1 text-xs font-medium text-[#0F172A]"
                >
                  <option value="date_desc">Sort: Newest first</option>
                  <option value="amount_desc">Sort: Highest spend</option>
                </select>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#E2E6EC] bg-[#F7F8F9] text-[11px] uppercase tracking-wide text-[#475569]">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">Date</th>
                      <th className="px-4 py-2.5 font-semibold">Provider / Payee</th>
                      <th className="px-4 py-2.5 font-semibold">Category</th>
                      <th className="px-4 py-2.5 font-semibold">Member</th>
                      {basis === 'service_date' && (
                        <th className="px-4 py-2.5 text-right font-semibold">Billed</th>
                      )}
                      <th className="px-4 py-2.5 text-right font-semibold">
                        {basis === 'service_date' ? 'Out-of-pocket' : 'Paid'}
                      </th>
                      <th className="px-4 py-2.5 text-right font-semibold">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E6EC]">
                    {sortedDrilldown.slice(0, 50).map((row) => (
                      <tr key={`${row.kind}-${row.id}`} className="hover:bg-[#F7F8F9]">
                        <td className="whitespace-nowrap px-4 py-2.5 tabular-nums text-[#475569]">
                          {formatDate(row.date)}
                        </td>
                        <td className="px-4 py-2.5 font-medium text-[#0F172A]">
                          <span>{row.provider}</span>
                          {row.isAssumed && (
                            <span className="ml-2 inline-flex items-center rounded-full bg-[#FFFBEB] px-2 py-0.5 text-[10px] font-medium text-[#B45309]">
                              Assumed from plan
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5">
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#F7F8F9] px-2 py-0.5 text-[11px] font-medium text-[#0F172A]">
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{ backgroundColor: CATEGORY_COLORS[row.category] }}
                            />
                            {CATEGORY_LABELS[row.category]}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-[#475569]">
                          {row.patient}
                        </td>
                        {basis === 'service_date' && (
                          <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-[#475569]">
                            {row.billed > 0 ? formatCurrency(row.billed) : '—'}
                          </td>
                        )}
                        <td className="whitespace-nowrap px-4 py-2.5 text-right font-semibold tabular-nums text-[#0F172A]">
                          {formatCurrency(row.amount)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right">
                          {row.isAssumed ? (
                            <Link
                              href="/simulator"
                              className="inline-flex items-center gap-1 font-medium text-[#475569] hover:text-[#0F172A] hover:underline"
                            >
                              Plan
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </Link>
                          ) : row.encounterId ? (
                            <Link
                              href={`/encounters?detail=${row.encounterId}`}
                              className="inline-flex items-center gap-1 font-medium text-[#0F5132] hover:underline"
                            >
                              Open
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </Link>
                          ) : (
                            <Link
                              href="/payments"
                              className="inline-flex items-center gap-1 font-medium text-[#475569] hover:text-[#0F172A] hover:underline"
                            >
                              Payments
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            </Link>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {sortedDrilldown.length > 50 && (
                  <p className="border-t border-[#E2E6EC] px-4 py-2.5 text-center text-xs text-[#475569]">
                    Showing top 50 of {sortedDrilldown.length} matching records. Use filters above
                    to narrow further.
                  </p>
                )}
              </div>
            </section>
          </div>
        )}
      </div>

      {/* Merge Duplicate Member Names Modal */}
      {mergeModalOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-xl border border-[#E2E6EC] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E6EC] pb-3">
              <div>
                <h2 className="text-base font-semibold text-[#0F172A]">
                  Merge household member names
                </h2>
                <p className="mt-0.5 text-xs text-[#475569]">
                  Reconcile spelling/case variants across all encrypted encounters into one
                  canonical name.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMergeModalOpen(false)}
                aria-label="Close modal"
                className="text-[#475569] hover:text-[#0F172A]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={(e) => void handleMergeMemberNames(e)} className="mt-4 space-y-4">
              <div>
                <div className="mb-2 flex items-center justify-between text-xs">
                  <span className="font-semibold text-[#0F172A]">
                    Select variants to merge:
                  </span>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedMergeNames(encounterMemberGroups.map((g) => g.rawName))
                      }
                      className="text-[#0F5132] hover:underline"
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedMergeNames([])}
                      className="text-[#475569] hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-[#E2E6EC] bg-[#F7F8F9] p-3">
                  {encounterMemberGroups.map((grp) => {
                    const checked = selectedMergeNames.includes(grp.rawName);
                    return (
                      <label
                        key={grp.rawName || '__blank__'}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-md bg-white px-2.5 py-1.5 text-xs"
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedMergeNames((prev) => [...prev, grp.rawName]);
                              } else {
                                setSelectedMergeNames((prev) =>
                                  prev.filter((n) => n !== grp.rawName),
                                );
                              }
                            }}
                            className="h-3.5 w-3.5 rounded accent-[#0F5132]"
                          />
                          <span className="font-medium text-[#0F172A]">{grp.displayLabel}</span>
                        </span>
                        <span className="tabular-nums text-[#475569]">
                          {grp.count} visit{grp.count === 1 ? '' : 's'}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-[#0F172A]">
                  Canonical name
                </label>
                <input
                  type="text"
                  required
                  value={canonicalMemberName}
                  onChange={(e) => setCanonicalMemberName(e.target.value)}
                  placeholder="e.g. Nathaniel Stott"
                  className="mt-1 w-full rounded-lg border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {encounterMemberGroups
                    .filter((g) => g.rawName.length > 0)
                    .slice(0, 6)
                    .map((g) => (
                      <button
                        key={g.rawName}
                        type="button"
                        onClick={() => setCanonicalMemberName(g.rawName)}
                        className="rounded-full border border-[#E2E6EC] bg-[#F7F8F9] px-2.5 py-0.5 text-[11px] text-[#0F172A] hover:bg-[#ECFDF5] hover:text-[#0F5132]"
                      >
                        {g.rawName}
                      </button>
                    ))}
                </div>
              </div>

              {(() => {
                const target = canonicalMemberName.trim();
                const willUpdate = encounterMemberGroups
                  .filter(
                    (g) => selectedMergeNames.includes(g.rawName) && g.rawName !== target,
                  )
                  .reduce((sum, g) => sum + g.count, 0);
                return (
                  <p className="rounded-lg bg-[#F7F8F9] px-3 py-2 text-xs text-[#475569]">
                    {willUpdate > 0 && target ? (
                      <>
                        Will re-encrypt and update{' '}
                        <strong className="text-[#0F172A]">
                          {willUpdate} encounter{willUpdate === 1 ? '' : 's'}
                        </strong>{' '}
                        to <strong className="text-[#0F172A]">{target}</strong>.
                      </>
                    ) : (
                      'Select at least one variant different from the canonical name.'
                    )}
                  </p>
                );
              })()}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setMergeModalOpen(false)}
                  className="rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={mergingMembers || !canonicalMemberName.trim()}
                  className="rounded-lg bg-[#0F5132] px-4 py-2 text-xs font-medium text-white hover:bg-[#0B3E26] disabled:opacity-50"
                >
                  {mergingMembers ? 'Merging...' : 'Merge selected names'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
