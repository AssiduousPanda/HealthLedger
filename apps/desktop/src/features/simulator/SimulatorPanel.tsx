/**
 * Medical Plans & Cost Modeler (`M3b`).
 * Uses integer cents & basis points via `packages/core` `planSimulatorV2.ts`.
 */

import { useMemo, useState } from 'react';
import { FilePlus2, Plus, Trash2 } from 'lucide-react';
import {
  computeHistoricalYearBaselinesV2,
  type InsurancePlanV2,
  type PlanTypeV2,
  serializePlanCopayRulesCents,
  simulatePlanAnnualCostV2,
  type SimulatorExpenseInputV2,
} from '../../../../../packages/core/src/index';
import {
  VaultDocumentModal,
  type VaultDocumentPreviewTarget,
} from '../../components/VaultDocumentModal';
import {
  bpsToPercentInput,
  formatCents,
  parseDollarsToCentsInput,
  parsePercentToBpsInput,
} from '../../lib/money';
import { pickDocumentFile } from '../../lib/platformHost';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

export function SimulatorPanel() {
  const session = useVaultSession();
  const [tab, setTab] = useState<'compare' | 'modeler'>('compare');
  const [scenario, setScenario] = useState<'last' | 'worst' | 'best' | 'selected'>('last');
  const [selectedYear, setSelectedYear] = useState('');
  const [useFamily, setUseFamily] = useState(false);
  const [marginalTaxPct, setMarginalTaxPct] = useState('22');
  const [plannedHsa, setPlannedHsa] = useState('4300');
  const [previewTarget, setPreviewTarget] = useState<VaultDocumentPreviewTarget | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [carrier, setCarrier] = useState('');
  const [planName, setPlanName] = useState('');
  const [planYear, setPlanYear] = useState(String(new Date().getFullYear()));
  const [planType, setPlanType] = useState<PlanTypeV2>('HDHP_HSA');
  const [premium, setPremium] = useState('');
  const [aptc, setAptc] = useState('0');
  const [hsaSeed, setHsaSeed] = useState('0');
  const [dedInd, setDedInd] = useState('');
  const [oopInd, setOopInd] = useState('');
  const [coinsPct, setCoinsPct] = useState('20');
  const [pcpCopay, setPcpCopay] = useState('30');

  const plansQuery = useVaultQuery<InsurancePlanV2 & Record<string, string | number | null>>(
    `SELECT * FROM insurance_plans WHERE deleted_at IS NULL ORDER BY plan_year DESC, plan_name ASC`,
  );

  const planDocsQuery = useVaultQuery<{
    target_id: string;
    blob_id: string;
    standardized_filename: string;
    mime_type: string;
    doc_type: string;
  }>(`
    SELECT dl.target_id, d.blob_id, d.standardized_filename, d.mime_type, d.doc_type
    FROM document_links dl
    JOIN documents d ON d.id = dl.document_id
    WHERE dl.target_type = 'plan' AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
  `);

  const expensesQuery = useVaultQuery<SimulatorExpenseInputV2 & Record<string, string | number | null>>(`
    SELECT
      e.id, e.plan_year, e.service_start_date, e.payee_or_provider, e.category,
      e.is_preventive, e.billed_cents, e.allowed_cents,
      v.effective_obligation_cents, e.include_in_plan_simulator
    FROM expenses e
    JOIN v_expense_substantiation v ON v.expense_id = e.id
    WHERE e.deleted_at IS NULL
    ORDER BY e.service_start_date ASC
  `);

  const baselines = useMemo(
    () => computeHistoricalYearBaselinesV2(expensesQuery.rows),
    [expensesQuery.rows],
  );

  const activeScenarioYear =
    scenario === 'last'
      ? baselines.lastYear?.year
      : scenario === 'worst'
        ? baselines.worstYear?.year
        : scenario === 'best'
          ? baselines.bestYear?.year
          : selectedYear
            ? Number(selectedYear)
            : baselines.lastYear?.year;

  const scenarioExpenses = useMemo(
    () => expensesQuery.rows.filter((e) => e.plan_year === activeScenarioYear),
    [expensesQuery.rows, activeScenarioYear],
  );

  const simulations = useMemo(() => {
    const marginalTaxBps = parsePercentToBpsInput(marginalTaxPct) ?? 0;
    const plannedHsaContributionCents = parseDollarsToCentsInput(plannedHsa, { allowZero: true }) ?? 0;
    return plansQuery.rows
      .map((plan) =>
        simulatePlanAnnualCostV2(plan, scenarioExpenses, {
          useFamilyLimits: useFamily,
          marginalTaxBps,
          plannedHsaContributionCents,
        }),
      )
      .sort((a, b) => a.effectiveNetCostAfterHsaTaxCents - b.effectiveNetCostAfterHsaTaxCents);
  }, [plansQuery.rows, scenarioExpenses, useFamily, marginalTaxPct, plannedHsa]);

  async function handleAddPlan(e: React.FormEvent) {
    e.preventDefault();
    setNotice(null);
    const premCents = parseDollarsToCentsInput(premium, { allowZero: true });
    const aptcCents = parseDollarsToCentsInput(aptc, { allowZero: true }) ?? 0;
    const seedCents = parseDollarsToCentsInput(hsaSeed, { allowZero: true }) ?? 0;
    const dedCents = parseDollarsToCentsInput(dedInd, { allowZero: true });
    const oopCents = parseDollarsToCentsInput(oopInd, { allowZero: true });
    const coinsBps = parsePercentToBpsInput(coinsPct);
    const pcpCents = parseDollarsToCentsInput(pcpCopay, { allowZero: true });

    if (!carrier.trim() || !planName.trim() || premCents === null || dedCents === null || oopCents === null || coinsBps === null) {
      setNotice({ kind: 'err', text: 'Fill out carrier, plan name, premium, deductible, OOP max, and coinsurance.' });
      return;
    }

    try {
      const id = `plan_${crypto.randomUUID()}`;
      const copaysJson = serializePlanCopayRulesCents(
        planType !== 'HDHP_HSA' && pcpCents !== null ? { doctor_clinic: pcpCents } : {},
      );
      await session.commit('CreateInsurancePlan', [
        {
          op: 'insert',
          table: 'insurance_plans',
          pk: { id },
          after: {
            id,
            plan_year: Number(planYear) || new Date().getFullYear(),
            carrier_name: carrier.trim(),
            plan_name: planName.trim(),
            plan_type: planType,
            is_active_plan: plansQuery.rows.length === 0 ? 1 : 0,
            active_months_mask: 4095,
            monthly_premium_cents: premCents,
            estimated_monthly_aptc_cents: aptcCents,
            employer_hsa_seed_cents: seedCents,
            annual_deductible_ind_cents: dedCents,
            oop_max_ind_cents: oopCents,
            coinsurance_bps: coinsBps,
            copay_rules_json: copaysJson,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setCarrier('');
      setPlanName('');
      setPremium('');
      setDedInd('');
      setOopInd('');
      setNotice({ kind: 'ok', text: `Saved plan ${planName.trim()}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleAttachSbc(planId: string) {
    const picked = await pickDocumentFile('Attach plan SBC or benefit booklet');
    if (!picked) return;
    setNotice(null);
    try {
      await session.writeBlobAndCommit({
        bytes: picked.bytes,
        docType: 'sbc',
        filename: picked.name,
        mimeType: picked.mimeType,
        linkTarget: { targetType: 'plan', targetId: planId },
      });
      setNotice({ kind: 'ok', text: `Attached ${picked.name}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="text-xl font-semibold">Medical plans</h1>
        <div
          role="tablist"
          aria-label="Simulator view"
          className="inline-flex rounded-md p-0.5 text-sm"
          style={{ backgroundColor: 'var(--bg-subtle)', border: '1px solid var(--border-hairline)' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'compare'}
            onClick={() => setTab('compare')}
            className="hl-transition rounded px-3 py-1 font-medium"
            style={{
              backgroundColor: tab === 'compare' ? 'var(--bg-surface)' : 'transparent',
              color: tab === 'compare' ? 'var(--text-ink)' : 'var(--text-muted)',
            }}
          >
            Plan comparison
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'modeler'}
            onClick={() => setTab('modeler')}
            className="hl-transition rounded px-3 py-1 font-medium"
            style={{
              backgroundColor: tab === 'modeler' ? 'var(--bg-surface)' : 'transparent',
              color: tab === 'modeler' ? 'var(--text-ink)' : 'var(--text-muted)',
            }}
          >
            Cost modeler
          </button>
        </div>
      </div>

      {notice ? (
        <div
          className="rounded-lg px-4 py-2.5 text-sm"
          style={{
            backgroundColor: notice.kind === 'ok' ? 'var(--accent-tint)' : 'var(--status-crimson-bg)',
            border: `1px solid ${notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson-border)'}`,
            color: notice.kind === 'ok' ? 'var(--accent-primary)' : 'var(--status-crimson)',
          }}
        >
          {notice.text}
        </div>
      ) : null}

      {tab === 'compare' ? (
        <>
          <section
            className="overflow-hidden rounded-xl"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
          >
            {plansQuery.rows.length === 0 ? (
              <div className="px-5 py-8 text-sm" style={{ color: 'var(--text-muted)' }}>
                No insurance plans saved yet. Add a plan below to compare benefits and replay your medical history.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                      <th className="px-4 py-2.5 font-medium">Year</th>
                      <th className="px-4 py-2.5 font-medium">Plan</th>
                      <th className="px-4 py-2.5 font-medium">Type</th>
                      <th className="px-4 py-2.5 text-right font-medium">Monthly net</th>
                      <th className="px-4 py-2.5 text-right font-medium">Deductible</th>
                      <th className="px-4 py-2.5 text-right font-medium">OOP max</th>
                      <th className="px-4 py-2.5 text-right font-medium">Coinsurance</th>
                      <th className="px-4 py-2.5 font-medium">Docs</th>
                      <th className="px-4 py-2.5 text-right font-medium">Remove</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plansQuery.rows.map((p) => {
                      const doc = planDocsQuery.rows.find((d) => d.target_id === p.id);
                      return (
                        <tr key={p.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                          <td className="px-4 py-2.5 tabular-nums">{p.plan_year}</td>
                          <td className="px-4 py-2.5">
                            <div className="font-medium">{p.plan_name}</div>
                            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>{p.carrier_name}</div>
                          </td>
                          <td className="px-4 py-2.5">{p.plan_type.replace('_', ' ')}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">
                            {formatCents(Math.max(0, Number(p.monthly_premium_cents) - Number(p.estimated_monthly_aptc_cents)))}
                          </td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{formatCents(Number(p.annual_deductible_ind_cents))}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{formatCents(Number(p.oop_max_ind_cents))}</td>
                          <td className="px-4 py-2.5 text-right tabular-nums">{bpsToPercentInput(p.coinsurance_bps)}%</td>
                          <td className="px-4 py-2.5">
                            <div className="flex items-center gap-2">
                              {doc ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewTarget({
                                      blobId: doc.blob_id,
                                      fileName: doc.standardized_filename,
                                      mimeType: doc.mime_type,
                                    })
                                  }
                                  className="underline underline-offset-2"
                                  style={{ color: 'var(--accent-primary)' }}
                                >
                                  Preview
                                </button>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => void handleAttachSbc(p.id)}
                                className="inline-flex items-center gap-1"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                <FilePlus2 size={13} />
                                Attach
                              </button>
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                void session.commit('ArchiveInsurancePlan', [
                                  {
                                    op: 'update',
                                    table: 'insurance_plans',
                                    pk: { id: p.id },
                                    after: { deleted_at: new Date().toISOString() },
                                  },
                                ])
                              }
                              aria-label={`Archive ${p.plan_name}`}
                              className="p-1"
                              style={{ color: 'var(--status-crimson)' }}
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <form
            onSubmit={(e) => void handleAddPlan(e)}
            className="grid grid-cols-2 gap-3 rounded-xl p-5 text-sm md:grid-cols-4"
            style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
          >
            <h2 className="col-span-full text-sm font-semibold">Add insurance plan</h2>
            <input type="text" placeholder="Carrier" value={carrier} onChange={(e) => setCarrier(e.target.value)} required className="px-2.5 py-1.5" />
            <input type="text" placeholder="Plan name" value={planName} onChange={(e) => setPlanName(e.target.value)} required className="px-2.5 py-1.5" />
            <input type="number" placeholder="Year" value={planYear} onChange={(e) => setPlanYear(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            <select value={planType} onChange={(e) => setPlanType(e.target.value as PlanTypeV2)} className="px-2.5 py-1.5">
              <option value="HDHP_HSA">HDHP (HSA)</option>
              <option value="PPO">PPO</option>
              <option value="EPO">EPO</option>
              <option value="HMO">HMO</option>
            </select>
            <input type="text" inputMode="decimal" placeholder="Monthly premium $" value={premium} onChange={(e) => setPremium(e.target.value)} required className="px-2.5 py-1.5 tabular-nums" />
            <input type="text" inputMode="decimal" placeholder="Monthly APTC $" value={aptc} onChange={(e) => setAptc(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            <input type="text" inputMode="decimal" placeholder="HSA seed / yr $" value={hsaSeed} onChange={(e) => setHsaSeed(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            <input type="text" inputMode="decimal" placeholder="Deductible ind $" value={dedInd} onChange={(e) => setDedInd(e.target.value)} required className="px-2.5 py-1.5 tabular-nums" />
            <input type="text" inputMode="decimal" placeholder="OOP max ind $" value={oopInd} onChange={(e) => setOopInd(e.target.value)} required className="px-2.5 py-1.5 tabular-nums" />
            <input type="text" inputMode="decimal" placeholder="Coinsurance %" value={coinsPct} onChange={(e) => setCoinsPct(e.target.value)} required className="px-2.5 py-1.5 tabular-nums" />
            {planType !== 'HDHP_HSA' ? (
              <input type="text" inputMode="decimal" placeholder="Doctor copay $" value={pcpCopay} onChange={(e) => setPcpCopay(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            ) : null}
            <button
              type="submit"
              className="hl-transition inline-flex items-center justify-center gap-1 rounded-md px-3 py-1.5 font-medium"
              style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
            >
              <Plus size={14} />
              Save plan
            </button>
          </form>
        </>
      ) : (
        <section
          className="space-y-4 rounded-xl p-5 text-sm"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <label className="space-y-1">
              <span>Historical baseline</span>
              <select value={scenario} onChange={(e) => setScenario(e.target.value as typeof scenario)} className="block px-2.5 py-1.5">
                <option value="last">Last year ({baselines.lastYear?.year ?? 'n/a'})</option>
                <option value="worst">Worst year ({baselines.worstYear?.year ?? 'n/a'})</option>
                <option value="best">Best year ({baselines.bestYear?.year ?? 'n/a'})</option>
                <option value="selected">Selected year</option>
              </select>
            </label>
            {scenario === 'selected' ? (
              <label className="space-y-1">
                <span>Year</span>
                <select value={selectedYear || String(baselines.lastYear?.year ?? '')} onChange={(e) => setSelectedYear(e.target.value)} className="block px-2.5 py-1.5">
                  {baselines.years.map((y) => (
                    <option key={y.year} value={String(y.year)}>
                      {y.year} ({y.expenseCount} claims)
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="space-y-1">
              <span>Marginal tax %</span>
              <input type="text" inputMode="decimal" value={marginalTaxPct} onChange={(e) => setMarginalTaxPct(e.target.value)} className="block w-24 px-2.5 py-1.5 tabular-nums" />
            </label>
            <label className="space-y-1">
              <span>Planned HSA contrib $</span>
              <input type="text" inputMode="decimal" value={plannedHsa} onChange={(e) => setPlannedHsa(e.target.value)} className="block w-28 px-2.5 py-1.5 tabular-nums" />
            </label>
            <label className="flex items-center gap-2 pb-1.5">
              <input type="checkbox" checked={useFamily} onChange={(e) => setUseFamily(e.target.checked)} />
              <span>Use family limits</span>
            </label>
          </div>

          {simulations.length === 0 ? (
            <p style={{ color: 'var(--text-muted)' }}>Add at least one insurance plan to run cost replay.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                    <th className="py-2 pr-4 font-medium">Plan</th>
                    <th className="py-2 pr-4 text-right font-medium">Net premiums</th>
                    <th className="py-2 pr-4 text-right font-medium">Claims cost</th>
                    <th className="py-2 pr-4 text-right font-medium">HSA seed</th>
                    <th className="py-2 pr-4 text-right font-medium">HSA tax saved</th>
                    <th className="py-2 text-right font-medium">Effective total</th>
                  </tr>
                </thead>
                <tbody>
                  {simulations.map((s) => (
                    <tr key={s.planId} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium">{s.planName}</div>
                        <div className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          Deductible {formatCents(s.deductibleUsedCents)} / {formatCents(s.deductibleTargetCents)}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 text-right tabular-nums">{formatCents(s.annualNetPremiumsCents)}</td>
                      <td className="py-2.5 pr-4 text-right tabular-nums">{formatCents(s.simulatedClaimsCostCents)}</td>
                      <td className="py-2.5 pr-4 text-right tabular-nums">{formatCents(-s.employerHsaSeedCents)}</td>
                      <td className="py-2.5 pr-4 text-right tabular-nums">{formatCents(-s.hsaTaxSavingsCents)}</td>
                      <td className="py-2.5 text-right tabular-nums font-bold" style={{ color: 'var(--accent-primary)' }}>
                        {formatCents(s.effectiveNetCostAfterHsaTaxCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <VaultDocumentModal target={previewTarget} onClose={() => setPreviewTarget(null)} />
    </div>
  );
}
