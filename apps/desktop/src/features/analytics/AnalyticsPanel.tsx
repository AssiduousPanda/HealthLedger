/**
 * Stitch Spend Analytics screen (`screens/analytics/Analytics.html`).
 * Year/Member/Date-Basis pill toolbar, 3-column summary KPI strip, Cumulative YTD vs
 * Deductible SVG chart, Spend by Category bars, and Top Providers drill-down table.
 */

import { useMemo, useState } from 'react';
import { ReceiptText, PiggyBank, Wallet } from 'lucide-react';
import { EXPENSE_CATEGORY_LABELS, formatCents } from '../../lib/money';
import { useVaultQuery } from '../../worker/vaultClient';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface AnalyticsPanelProps {
  onFilterProvider: (provider: string) => void;
}

export function AnalyticsPanel({ onFilterProvider }: AnalyticsPanelProps) {
  const [yearFilter, setYearFilter] = useState<string>('latest');
  const [memberFilter, setMemberFilter] = useState<string>('all');
  const [dateBasis, setDateBasis] = useState<'service' | 'payment'>('service');

  const personsQuery = useVaultQuery<{ id: string; display_name: string }>(
    'SELECT id, display_name FROM persons WHERE deleted_at IS NULL ORDER BY display_name ASC',
  );

  const plansQuery = useVaultQuery<{
    plan_year: number;
    plan_name: string;
    annual_deductible_ind_cents: number;
    annual_deductible_fam_cents: number | null;
    oop_max_ind_cents: number;
    is_active_plan: number;
  }>(`
    SELECT plan_year, plan_name, annual_deductible_ind_cents, annual_deductible_fam_cents,
           oop_max_ind_cents, is_active_plan
    FROM insurance_plans
    WHERE deleted_at IS NULL
    ORDER BY is_active_plan DESC, plan_year DESC
  `);

  const rowsQuery = useVaultQuery<{
    expense_id: string;
    person_id: string;
    plan_year: number;
    service_start_date: string;
    latest_payment_date: string | null;
    payee_or_provider: string;
    category: string;
    billed_cents: number | null;
    allowed_cents: number | null;
    effective_obligation_cents: number;
    available_to_reimburse_cents: number;
  }>(`
    SELECT
      v.expense_id, e.person_id, e.plan_year, e.service_start_date,
      (SELECT MAX(pt.payment_date) FROM payment_allocations pa
       JOIN payment_transactions pt ON pt.id = pa.payment_id
       WHERE pa.expense_id = e.id AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
      ) AS latest_payment_date,
      e.payee_or_provider, e.category, e.billed_cents, e.allowed_cents,
      v.effective_obligation_cents, v.available_to_reimburse_cents
    FROM v_expense_substantiation v
    JOIN expenses e ON e.id = v.expense_id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date ASC
  `);

  const availableYears = useMemo(() => {
    const set = new Set<number>();
    for (const r of rowsQuery.rows) {
      const yr =
        dateBasis === 'payment' && r.latest_payment_date
          ? Number(r.latest_payment_date.slice(0, 4))
          : Number(r.plan_year);
      if (Number.isInteger(yr) && yr >= 1990) set.add(yr);
    }
    return [...set].sort((a, b) => b - a);
  }, [rowsQuery.rows, dateBasis]);

  const activeYearNum =
    yearFilter === 'all'
      ? null
      : yearFilter === 'latest'
        ? (availableYears[0] ?? null)
        : Number(yearFilter);

  const filtered = useMemo(() => {
    return rowsQuery.rows.filter((r) => {
      if (memberFilter !== 'all' && r.person_id !== memberFilter) return false;
      if (activeYearNum !== null) {
        const refDate = dateBasis === 'payment' ? r.latest_payment_date : r.service_start_date;
        const yr =
          dateBasis === 'payment'
            ? refDate
              ? Number(refDate.slice(0, 4))
              : -1
            : Number(r.plan_year);
        if (yr !== activeYearNum) return false;
      }
      return true;
    });
  }, [rowsQuery.rows, memberFilter, activeYearNum, dateBasis]);

  const totals = useMemo(() => {
    let billed = 0;
    let obligation = 0;
    let availableHsa = 0;
    const byMonth = new Array<number>(12).fill(0);
    const byCategory = new Map<string, number>();
    const byProvider = new Map<
      string,
      { provider: string; visits: number; billed: number; allowed: number; resp: number }
    >();

    for (const r of filtered) {
      const b = Math.max(0, Number(r.billed_cents ?? r.effective_obligation_cents));
      const a = Math.max(0, Number(r.allowed_cents ?? r.effective_obligation_cents));
      const o = Math.max(0, Number(r.effective_obligation_cents));
      billed += b;
      obligation += o;
      availableHsa += Math.max(0, Number(r.available_to_reimburse_cents));

      const dateStr = (dateBasis === 'payment' ? r.latest_payment_date : r.service_start_date) ?? r.service_start_date;
      const monthIdx = Number(dateStr.slice(5, 7)) - 1;
      if (monthIdx >= 0 && monthIdx < 12) byMonth[monthIdx] += o;

      byCategory.set(r.category, (byCategory.get(r.category) ?? 0) + o);
      const curProv = byProvider.get(r.payee_or_provider);
      if (curProv) {
        curProv.visits += 1;
        curProv.billed += b;
        curProv.allowed += a;
        curProv.resp += o;
      } else {
        byProvider.set(r.payee_or_provider, {
          provider: r.payee_or_provider,
          visits: 1,
          billed: b,
          allowed: a,
          resp: o,
        });
      }
    }

    const savings = Math.max(0, billed - obligation);
    const savingsPct = billed > 0 ? Math.round((savings / billed) * 100) : 0;

    const cumulative: number[] = [];
    for (let i = 0; i < byMonth.length; i += 1) {
      cumulative.push((i > 0 ? cumulative[i - 1] : 0) + byMonth[i]);
    }

    const categories = Array.from(byCategory.entries())
      .map(([key, cents]) => ({
        key,
        label: EXPENSE_CATEGORY_LABELS[key] ?? key,
        cents,
        pct: obligation > 0 ? Math.round((cents / obligation) * 100) : 0,
      }))
      .sort((a, b) => b.cents - a.cents);

    const providers = Array.from(byProvider.values())
      .sort((a, b) => b.resp - a.resp)
      .slice(0, 10);

    return { billed, savings, savingsPct, obligation, availableHsa, cumulative, categories, providers };
  }, [filtered, dateBasis]);

  const activePlan =
    activeYearNum !== null
      ? (plansQuery.rows.find((p) => p.plan_year === activeYearNum) ?? plansQuery.rows[0] ?? null)
      : (plansQuery.rows[0] ?? null);
  const deductibleTarget = activePlan ? Math.max(0, Number(activePlan.annual_deductible_ind_cents)) : 0;
  const dedRemaining = Math.max(0, deductibleTarget - totals.obligation);
  const dedPct = deductibleTarget > 0 ? Math.round((Math.min(deductibleTarget, totals.obligation) / deductibleTarget) * 100) : 0;

  const chart = useMemo(() => {
    const w = 600;
    const h = 220;
    const padL = 62;
    const padR = 16;
    const padT = 22;
    const padB = 30;
    const maxVal = Math.max(deductibleTarget * 1.15, totals.cumulative[11] * 1.15, 10000);
    const xAt = (i: number) => padL + (i / 11) * (w - padL - padR);
    const yAt = (v: number) => h - padB - (v / maxVal) * (h - padT - padB);
    const pts = totals.cumulative.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`);
    const linePoints = pts.join(' ');
    const areaPoints = `${xAt(0).toFixed(1)},${(h - padB).toFixed(1)} ${linePoints} ${xAt(11).toFixed(1)},${(h - padB).toFixed(1)}`;
    const dedY = deductibleTarget > 0 ? yAt(deductibleTarget) : null;
    return { w, h, padL, padR, padB, maxVal, linePoints, areaPoints, dedY, lastX: xAt(11), lastY: yAt(totals.cumulative[11]) };
  }, [deductibleTarget, totals.cumulative]);

  return (
    <div className="flex flex-col gap-5">
      <section
        aria-label="Analytics filters"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Year filter"
            className="inline-flex items-center rounded-full p-0.5"
            style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
          >
            {availableYears.slice(0, 3).map((yr, idx) => {
              const value = idx === 0 ? 'latest' : String(yr);
              const active = yearFilter === value;
              return (
                <button
                  key={yr}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setYearFilter(value)}
                  className="hl-transition rounded-full px-3 py-1 tabular-nums whitespace-nowrap hl-label-sm"
                  style={{
                    backgroundColor: active ? 'var(--surface)' : 'transparent',
                    border: active ? '1px solid var(--outline)' : '1px solid transparent',
                    color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
                  }}
                >
                  {idx === 0 ? `${yr} YTD` : String(yr)}
                </button>
              );
            })}
            <button
              type="button"
              role="tab"
              aria-selected={yearFilter === 'all'}
              onClick={() => setYearFilter('all')}
              className="hl-transition rounded-full px-3 py-1 whitespace-nowrap hl-label-sm"
              style={{
                backgroundColor: yearFilter === 'all' ? 'var(--surface)' : 'transparent',
                border: yearFilter === 'all' ? '1px solid var(--outline)' : '1px solid transparent',
                color: yearFilter === 'all' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              }}
            >
              All Years
            </button>
          </div>

          <select
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
            className="px-2.5 py-1.5 hl-label-sm"
          >
            <option value="all">All Members</option>
            {personsQuery.rows.map((p) => (
              <option key={p.id} value={p.id}>
                {p.display_name}
              </option>
            ))}
          </select>
        </div>

        <div
          role="group"
          aria-label="Date basis"
          className="inline-flex items-center rounded-full p-0.5"
          style={{ backgroundColor: 'var(--surface-container)', border: '1px solid var(--outline)' }}
        >
          <button
            type="button"
            onClick={() => setDateBasis('service')}
            className="hl-transition rounded-full px-3 py-1 whitespace-nowrap hl-label-sm"
            style={{
              backgroundColor: dateBasis === 'service' ? 'var(--surface)' : 'transparent',
              border: dateBasis === 'service' ? '1px solid var(--outline)' : '1px solid transparent',
              color: dateBasis === 'service' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
            }}
          >
            Service Date
          </button>
          <button
            type="button"
            onClick={() => setDateBasis('payment')}
            className="hl-transition rounded-full px-3 py-1 whitespace-nowrap hl-label-sm"
            style={{
              backgroundColor: dateBasis === 'payment' ? 'var(--surface)' : 'transparent',
              border: dateBasis === 'payment' ? '1px solid var(--outline)' : '1px solid transparent',
              color: dateBasis === 'payment' ? 'var(--on-surface)' : 'var(--on-surface-variant)',
            }}
          >
            Payment Date
          </button>
        </div>
      </section>

      <section className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-3">
        <article
          className="flex flex-col justify-between gap-3 rounded-lg p-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex items-center justify-between">
            <span className="uppercase tracking-wide hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Total Billed {activeYearNum ? `(${activeYearNum})` : ''}
            </span>
            <ReceiptText size={16} style={{ color: 'var(--on-surface-variant)' }} />
          </div>
          <div>
            <p className="tabular-nums hl-display-lg">{formatCents(totals.billed)}</p>
            <p className="mt-1 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Across {filtered.length} clinical encounter(s)
            </p>
          </div>
        </article>

        <article
          className="flex flex-col justify-between gap-3 rounded-lg p-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex items-center justify-between">
            <span className="uppercase tracking-wide hl-label-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Network & Plan Savings
            </span>
            <PiggyBank size={16} style={{ color: 'var(--primary)' }} />
          </div>
          <div>
            <p className="tabular-nums hl-display-lg" style={{ color: 'var(--primary)' }}>
              {formatCents(totals.savings)}
            </p>
            <p className="mt-1 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {totals.savingsPct}% reduced from billed charges
            </p>
          </div>
        </article>

        <article
          className="flex flex-col justify-between gap-3 rounded-lg p-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--primary)' }}
        >
          <div className="flex items-center justify-between">
            <span className="uppercase tracking-wide hl-label-sm" style={{ color: 'var(--primary)' }}>
              Patient Out-of-Pocket
            </span>
            <Wallet size={16} style={{ color: 'var(--primary)' }} />
          </div>
          <div>
            <p className="tabular-nums hl-display-lg">{formatCents(totals.obligation)}</p>
            <p className="mt-1 tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {deductibleTarget > 0
                ? `${dedPct}% toward ${formatCents(deductibleTarget)} deductible`
                : 'Add an active plan to track deductible progress'}
            </p>
          </div>
        </article>
      </section>

      <section className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        <article
          className="flex flex-col gap-4 rounded-lg p-5 lg:col-span-7"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="hl-headline-md">Cumulative Spend vs. Deductible</h2>
              <p className="tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                {activePlan
                  ? `${activePlan.plan_name} · ${formatCents(deductibleTarget)} Deductible`
                  : `${activeYearNum ?? 'All years'} cumulative patient responsibility`}
              </p>
            </div>
            {deductibleTarget > 0 ? (
              <span
                className="rounded-full px-2.5 py-0.5 tabular-nums hl-label-sm"
                style={{ backgroundColor: 'var(--primary-container)', color: 'var(--on-primary-container)' }}
              >
                {formatCents(dedRemaining)} to deductible
              </span>
            ) : null}
          </div>

          <div
            className="w-full rounded p-3"
            style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
          >
            <svg viewBox={`0 0 ${chart.w} ${chart.h}`} className="h-52 w-full" role="img" aria-label="Cumulative spend chart">
              <line x1={chart.padL} y1={chart.h - chart.padB} x2={chart.w - chart.padR} y2={chart.h - chart.padB} stroke="var(--outline-strong)" strokeWidth="1" />
              {chart.dedY !== null ? (
                <>
                  <line x1={chart.padL} y1={chart.dedY} x2={chart.w - chart.padR} y2={chart.dedY} stroke="var(--warning)" strokeWidth="1.5" strokeDasharray="6 4" />
                  <text x={chart.w - chart.padR - 4} y={Math.max(12, chart.dedY - 5)} textAnchor="end" fill="var(--warning)" fontSize="10" fontWeight="600">
                    Deductible ({formatCents(deductibleTarget)})
                  </text>
                </>
              ) : null}
              <text x={chart.padL - 8} y={28} textAnchor="end" fill="var(--on-surface-variant)" fontSize="10">
                {formatCents(Math.round(chart.maxVal))}
              </text>
              <text x={chart.padL - 8} y={chart.h - chart.padB + 4} textAnchor="end" fill="var(--on-surface-variant)" fontSize="10">
                $0
              </text>
              <polygon points={chart.areaPoints} fill="var(--primary-container)" opacity="0.85" />
              <polyline points={chart.linePoints} fill="none" stroke="var(--primary)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
              <circle cx={chart.lastX} cy={chart.lastY} r="4" fill="var(--primary)" stroke="var(--surface)" strokeWidth="1.5" />
              {MONTHS.map((m, i) => {
                if (i % 2 !== 0 && i !== 11) return null;
                const x = chart.padL + (i / 11) * (chart.w - chart.padL - chart.padR);
                return (
                  <text key={m} x={x} y={chart.h - 10} textAnchor="middle" fill="var(--on-surface-variant)" fontSize="10">
                    {m}
                  </text>
                );
              })}
            </svg>
          </div>
        </article>

        <article
          className="flex flex-col justify-between gap-4 rounded-lg p-5 lg:col-span-5"
          style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
        >
          <div>
            <h2 className="hl-headline-md">Spend by Category</h2>
            <p className="tabular-nums hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Patient Responsibility ({formatCents(totals.obligation)})
            </p>
          </div>

          <div className="flex flex-col gap-3">
            {totals.categories.length === 0 ? (
              <p className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
                No expenses in this slice yet.
              </p>
            ) : (
              totals.categories.slice(0, 6).map((cat) => (
                <div key={cat.key} className="flex flex-col gap-1">
                  <div className="flex justify-between tabular-nums hl-label-sm">
                    <span>{cat.label}</span>
                    <span>
                      {formatCents(cat.cents)} ({cat.pct}%)
                    </span>
                  </div>
                  <div
                    className="h-2 w-full overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--surface-container)' }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${Math.min(100, cat.pct)}%`, backgroundColor: 'var(--primary)' }}
                    />
                  </div>
                </div>
              ))
            )}
          </div>

          <div
            className="flex items-center justify-between pt-3 tabular-nums"
            style={{ borderTop: '1px solid var(--outline)' }}
          >
            <span className="hl-body-sm" style={{ color: 'var(--on-surface-variant)' }}>
              Held in HSA Bank (Reimbursable)
            </span>
            <span className="hl-title-md" style={{ color: 'var(--primary)' }}>
              {formatCents(totals.availableHsa)}
            </span>
          </div>
        </article>
      </section>

      <section
        className="overflow-hidden rounded-lg"
        style={{ backgroundColor: 'var(--surface)', border: '1px solid var(--outline)' }}
      >
        <div
          className="px-4 py-3"
          style={{
            backgroundColor: 'var(--surface-container-low)',
            borderBottom: '1px solid var(--outline)',
          }}
        >
          <h2 className="hl-title-md">Top Providers {activeYearNum ? `(${activeYearNum})` : ''}</h2>
        </div>
        {totals.providers.length === 0 ? (
          <div className="px-4 py-6 text-sm" style={{ color: 'var(--on-surface-variant)' }}>
            No provider spend recorded for this filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead
                style={{
                  backgroundColor: 'var(--surface-container-low)',
                  borderBottom: '1px solid var(--outline)',
                  color: 'var(--on-surface-variant)',
                }}
              >
                <tr>
                  <th className="px-4 py-2.5 uppercase tracking-wide hl-label-sm">Provider</th>
                  <th className="px-4 py-2.5 text-right uppercase tracking-wide hl-label-sm">Visits</th>
                  <th className="px-4 py-2.5 text-right uppercase tracking-wide hl-label-sm">Billed</th>
                  <th className="px-4 py-2.5 text-right uppercase tracking-wide hl-label-sm">Allowed</th>
                  <th className="px-4 py-2.5 text-right uppercase tracking-wide hl-label-sm">Patient Resp.</th>
                </tr>
              </thead>
              <tbody className="divide-y tabular-nums" style={{ borderColor: 'var(--outline)' }}>
                {totals.providers.map((p) => (
                  <tr key={p.provider}>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => onFilterProvider(p.provider)}
                        className="hl-transition font-medium hover:underline"
                        style={{ color: 'var(--primary)' }}
                      >
                        {p.provider}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-right">{p.visits}</td>
                    <td className="px-4 py-3 text-right">{formatCents(p.billed)}</td>
                    <td className="px-4 py-3 text-right">{formatCents(p.allowed)}</td>
                    <td className="px-4 py-3 text-right font-semibold">{formatCents(p.resp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
