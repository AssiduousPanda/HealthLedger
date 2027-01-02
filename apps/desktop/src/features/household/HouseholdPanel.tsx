/**
 * Household Members, 1-click Duplicate Merge, Tax Qualification Overrides & HSA Accounts (`M3b`).
 */

import { useState } from 'react';
import { GitMerge, Plus } from 'lucide-react';
import { todayIsoDate } from '../../lib/money';
import { useVaultQuery, useVaultSession } from '../../worker/vaultClient';

export function HouseholdPanel() {
  const session = useVaultSession();
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [newName, setNewName] = useState('');
  const [newRel, setNewRel] = useState<'self' | 'spouse' | 'dependent' | 'other'>('dependent');
  const [newTaxState, setNewTaxState] = useState<'qualified' | 'not_qualified' | 'unknown'>('qualified');
  const [newBirthYear, setNewBirthYear] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [relOwnerId, setRelOwnerId] = useState('');
  const [relPatientId, setRelPatientId] = useState('');
  const [relYear, setRelYear] = useState(String(new Date().getFullYear()));
  const [relQual, setRelQual] = useState('1');
  const [hsaOwnerId, setHsaOwnerId] = useState('');
  const [hsaCustodian, setHsaCustodian] = useState('');
  const [hsaOpened, setHsaOpened] = useState(todayIsoDate());
  const [hsaLast4, setHsaLast4] = useState('');
  const [busy, setBusy] = useState(false);

  const personsQuery = useVaultQuery<{
    id: string;
    display_name: string;
    relationship: string;
    birth_year: number | null;
    tax_qualification_state: string;
    aliases_json: string;
    expense_count: number;
    episode_count: number;
    account_count: number;
    metric_count: number;
  }>(`
    SELECT
      p.id, p.display_name, p.relationship, p.birth_year, p.tax_qualification_state, p.aliases_json,
      (SELECT COUNT(*) FROM expenses e WHERE e.person_id = p.id AND e.deleted_at IS NULL) AS expense_count,
      (SELECT COUNT(*) FROM care_episodes c WHERE c.person_id = p.id AND c.deleted_at IS NULL) AS episode_count,
      (SELECT COUNT(*) FROM hsa_accounts h WHERE h.owner_person_id = p.id AND h.deleted_at IS NULL) AS account_count,
      (SELECT COUNT(*) FROM longitudinal_metrics m WHERE m.person_id = p.id AND m.deleted_at IS NULL) AS metric_count
    FROM persons p
    WHERE p.deleted_at IS NULL
    ORDER BY p.relationship ASC, p.display_name ASC
  `);

  const taxRelsQuery = useVaultQuery<{
    id: string;
    owner_person_id: string;
    patient_person_id: string;
    owner_name: string;
    patient_name: string;
    tax_year: number;
    is_qualifying_individual: number;
  }>(`
    SELECT
      r.id, r.owner_person_id, r.patient_person_id,
      o.display_name AS owner_name, p.display_name AS patient_name,
      r.tax_year, r.is_qualifying_individual
    FROM person_tax_relationships r
    JOIN persons o ON o.id = r.owner_person_id
    JOIN persons p ON p.id = r.patient_person_id
    WHERE r.deleted_at IS NULL
    ORDER BY r.tax_year DESC, o.display_name ASC
  `);

  const hsaQuery = useVaultQuery<{
    id: string;
    owner_person_id: string;
    owner_name: string;
    custodian_name: string;
    opened_date: string;
    effective_established_date: string;
    account_last4: string | null;
  }>(`
    SELECT h.id, h.owner_person_id, p.display_name AS owner_name,
           h.custodian_name, h.opened_date, h.effective_established_date, h.account_last4
    FROM hsa_accounts h
    JOIN persons p ON p.id = h.owner_person_id
    WHERE h.deleted_at IS NULL
    ORDER BY h.effective_established_date ASC
  `);

  const selfCount = personsQuery.rows.filter((p) => p.relationship === 'self').length;
  const sourceRow = personsQuery.rows.find((p) => p.id === mergeSourceId);

  async function handleAddPerson(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setNotice(null);
    const effectiveTax = newRel === 'other' && newTaxState === 'qualified' ? 'unknown' : newTaxState;
    const birthYear = newBirthYear.trim() ? Number(newBirthYear) : null;
    try {
      const id = `per_${crypto.randomUUID()}`;
      await session.commit('CreatePerson', [
        {
          op: 'insert',
          table: 'persons',
          pk: { id },
          after: {
            id,
            display_name: newName.trim(),
            relationship: newRel,
            birth_year: birthYear && Number.isInteger(birthYear) ? birthYear : null,
            tax_qualification_state: effectiveTax,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setNewName('');
      setNewBirthYear('');
      setNotice({ kind: 'ok', text: `Added household member ${newName.trim()}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleUpdatePerson(id: string, relationship: string, taxState: string) {
    const safeTax = relationship === 'other' && taxState === 'qualified' ? 'unknown' : taxState;
    setNotice(null);
    try {
      await session.commit('UpdatePerson', [
        {
          op: 'update',
          table: 'persons',
          pk: { id },
          after: { relationship, tax_qualification_state: safeTax },
        },
      ]);
      setNotice({ kind: 'ok', text: 'Updated household member settings.' });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleMerge() {
    if (!mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId) {
      setNotice({ kind: 'err', text: 'Select two different members to merge.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await session.mergePersons(mergeSourceId, mergeTargetId);
      setMergeSourceId('');
      setNotice({
        kind: 'ok',
        text: `Merged duplicate member (${res.rePointedCount} linked records updated). Aliases: ${res.mergedAliases.join(', ') || 'none'}.`,
      });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function handleUpsertTaxRel(e: React.FormEvent) {
    e.preventDefault();
    const owner = relOwnerId || personsQuery.rows[0]?.id;
    const patient = relPatientId || personsQuery.rows[1]?.id || personsQuery.rows[0]?.id;
    const yr = Number(relYear);
    if (!owner || !patient || !Number.isInteger(yr)) return;
    setNotice(null);
    try {
      const existing = await session.querySql<{ id: string }>(
        'SELECT id FROM person_tax_relationships WHERE owner_person_id = ? AND patient_person_id = ? AND tax_year = ?',
        [owner, patient, yr],
      );
      if (existing[0]?.id) {
        await session.commit('UpdateTaxRelationship', [
          {
            op: 'update',
            table: 'person_tax_relationships',
            pk: { id: existing[0].id },
            after: { is_qualifying_individual: Number(relQual), deleted_at: null },
          },
        ]);
      } else {
        const id = `ptr_${crypto.randomUUID()}`;
        await session.commit('CreateTaxRelationship', [
          {
            op: 'insert',
            table: 'person_tax_relationships',
            pk: { id },
            after: {
              id,
              owner_person_id: owner,
              patient_person_id: patient,
              tax_year: yr,
              is_qualifying_individual: Number(relQual),
            },
          },
        ]);
      }
      setNotice({ kind: 'ok', text: `Saved tax qualification override for ${yr}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handleAddHsaAccount(e: React.FormEvent) {
    e.preventDefault();
    const owner = hsaOwnerId || personsQuery.rows[0]?.id;
    if (!owner || !hsaCustodian.trim()) return;
    setNotice(null);
    try {
      const id = `hsa_${crypto.randomUUID()}`;
      await session.commit('CreateHsaAccount', [
        {
          op: 'insert',
          table: 'hsa_accounts',
          pk: { id },
          after: {
            id,
            owner_person_id: owner,
            custodian_name: hsaCustodian.trim(),
            opened_date: hsaOpened,
            effective_established_date: hsaOpened,
            account_last4: hsaLast4.trim() || null,
            created_at: new Date().toISOString(),
          },
        },
      ]);
      setHsaCustodian('');
      setHsaLast4('');
      setNotice({ kind: 'ok', text: `Added HSA account at ${hsaCustodian.trim()}.` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Household members and HSA accounts</h1>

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

      {selfCount > 1 ? (
        <div
          className="rounded-lg px-4 py-3 text-sm"
          style={{
            backgroundColor: 'var(--status-amber-bg)',
            border: '1px solid var(--status-amber-border)',
            color: 'var(--status-amber)',
          }}
        >
          {selfCount} members are currently marked as self. Use Merge duplicate members below to combine historical name variations cleanly while preserving aliases.
        </div>
      ) : null}

      <section
        className="space-y-4 rounded-xl p-5"
        style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
      >
        <h2 className="text-sm font-semibold">Members</h2>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-hairline)' }}>
                <th className="py-2 pr-4 font-medium">Name and aliases</th>
                <th className="py-2 pr-4 font-medium">Relationship</th>
                <th className="py-2 pr-4 font-medium">Tax qualification</th>
                <th className="py-2 text-right font-medium">Linked records</th>
              </tr>
            </thead>
            <tbody>
              {personsQuery.rows.map((p) => {
                let aliases: string[] = [];
                try {
                  const parsed = JSON.parse(p.aliases_json);
                  if (Array.isArray(parsed)) aliases = parsed.filter((x) => typeof x === 'string');
                } catch {
                  aliases = [];
                }
                return (
                  <tr key={p.id} style={{ borderBottom: '1px solid var(--border-hairline)' }}>
                    <td className="py-2.5 pr-4">
                      <div className="font-medium">{p.display_name}</div>
                      {aliases.length > 0 ? (
                        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          Aliases: {aliases.join(', ')}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-4">
                      <select
                        value={p.relationship}
                        onChange={(e) => void handleUpdatePerson(p.id, e.target.value, p.tax_qualification_state)}
                        className="px-2 py-1"
                      >
                        <option value="self">Self</option>
                        <option value="spouse">Spouse</option>
                        <option value="dependent">Dependent</option>
                        <option value="other">Other</option>
                      </select>
                    </td>
                    <td className="py-2.5 pr-4">
                      <select
                        value={p.tax_qualification_state}
                        onChange={(e) => void handleUpdatePerson(p.id, p.relationship, e.target.value)}
                        className="px-2 py-1"
                      >
                        {p.relationship !== 'other' ? <option value="qualified">Qualified</option> : null}
                        <option value="not_qualified">Not qualified</option>
                        <option value="unknown">Unknown</option>
                      </select>
                    </td>
                    <td className="py-2.5 text-right tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {p.expense_count} exp, {p.account_count} HSA, {p.metric_count} metrics
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <form
          onSubmit={(e) => void handleAddPerson(e)}
          className="flex flex-wrap items-end gap-2 border-t pt-4 text-sm"
          style={{ borderColor: 'var(--border-hairline)' }}
        >
          <input type="text" placeholder="Full name" value={newName} onChange={(e) => setNewName(e.target.value)} required className="min-w-[180px] flex-1 px-2.5 py-1.5" />
          <select value={newRel} onChange={(e) => setNewRel(e.target.value as typeof newRel)} className="px-2.5 py-1.5">
            <option value="self">Self</option>
            <option value="spouse">Spouse</option>
            <option value="dependent">Dependent</option>
            <option value="other">Other</option>
          </select>
          <select value={newTaxState} onChange={(e) => setNewTaxState(e.target.value as typeof newTaxState)} className="px-2.5 py-1.5">
            {newRel !== 'other' ? <option value="qualified">Qualified</option> : null}
            <option value="not_qualified">Not qualified</option>
            <option value="unknown">Unknown</option>
          </select>
          <input type="number" placeholder="Birth yr" value={newBirthYear} onChange={(e) => setNewBirthYear(e.target.value)} className="w-24 px-2.5 py-1.5 tabular-nums" />
          <button
            type="submit"
            className="hl-transition inline-flex items-center gap-1 rounded-md px-3 py-1.5 font-medium"
            style={{ backgroundColor: 'var(--accent-primary)', color: 'var(--accent-ink)' }}
          >
            <Plus size={14} />
            Add member
          </button>
        </form>

        {personsQuery.rows.length >= 2 ? (
          <div className="space-y-2 border-t pt-4 text-sm" style={{ borderColor: 'var(--border-hairline)' }}>
            <h3 className="font-semibold">Merge duplicate members</h3>
            <div className="flex flex-wrap items-center gap-2">
              <select value={mergeSourceId} onChange={(e) => setMergeSourceId(e.target.value)} className="min-w-[180px] px-2.5 py-1.5">
                <option value="">Source (merge and archive)...</option>
                {personsQuery.rows.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name} ({p.expense_count} exp)
                  </option>
                ))}
              </select>
              <span style={{ color: 'var(--text-muted)' }}>into</span>
              <select value={mergeTargetId} onChange={(e) => setMergeTargetId(e.target.value)} className="min-w-[180px] px-2.5 py-1.5">
                <option value="">Target (keep)...</option>
                {personsQuery.rows
                  .filter((p) => p.id !== mergeSourceId)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.display_name} ({p.expense_count} exp)
                    </option>
                  ))}
              </select>
              <button
                type="button"
                disabled={busy || !mergeSourceId || !mergeTargetId || mergeSourceId === mergeTargetId}
                onClick={() => void handleMerge()}
                className="hl-transition inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium disabled:opacity-40"
                style={{ border: '1px solid var(--border-hairline)', color: 'var(--text-ink)' }}
              >
                <GitMerge size={14} />
                Merge atomically
              </button>
            </div>
            {sourceRow ? (
              <p className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
                Will re-point {sourceRow.expense_count} expenses, {sourceRow.episode_count} episodes, {sourceRow.account_count} HSA accounts, and {sourceRow.metric_count} metrics, then archive {sourceRow.display_name} as an alias.
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div
          className="space-y-4 rounded-xl p-5 text-sm"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <h2 className="text-sm font-semibold">HSA accounts</h2>
          <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
            {hsaQuery.rows.map((h) => (
              <div key={h.id} className="flex items-center justify-between py-2">
                <div>
                  <div className="font-medium">
                    {h.custodian_name}
                    {h.account_last4 ? ` (${h.account_last4})` : ''}
                  </div>
                  <div style={{ color: 'var(--text-muted)' }}>Owner: {h.owner_name}</div>
                </div>
                <span className="tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  Est. {h.effective_established_date}
                </span>
              </div>
            ))}
          </div>
          <form onSubmit={(e) => void handleAddHsaAccount(e)} className="grid grid-cols-2 gap-2 border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
            <input type="text" placeholder="Custodian name" value={hsaCustodian} onChange={(e) => setHsaCustodian(e.target.value)} required className="px-2.5 py-1.5" />
            <select value={hsaOwnerId || personsQuery.rows[0]?.id || ''} onChange={(e) => setHsaOwnerId(e.target.value)} className="px-2.5 py-1.5">
              {personsQuery.rows.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.display_name}
                </option>
              ))}
            </select>
            <input type="date" value={hsaOpened} onChange={(e) => setHsaOpened(e.target.value)} className="px-2.5 py-1.5" />
            <input type="text" maxLength={4} placeholder="Last 4" value={hsaLast4} onChange={(e) => setHsaLast4(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            <button type="submit" className="col-span-2 rounded-md px-3 py-1.5 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
              Add HSA account
            </button>
          </form>
        </div>

        <div
          className="space-y-4 rounded-xl p-5 text-sm"
          style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border-hairline)' }}
        >
          <h2 className="text-sm font-semibold">Per-year tax qualification overrides</h2>
          {taxRelsQuery.rows.length === 0 ? (
            <p style={{ color: 'var(--text-muted)' }}>No year-specific overrides set.</p>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-hairline)' }}>
              {taxRelsQuery.rows.map((r) => (
                <div key={r.id} className="flex items-center justify-between py-2">
                  <span>
                    {r.tax_year}: {r.owner_name} for {r.patient_name}
                  </span>
                  <span style={{ color: r.is_qualifying_individual === 1 ? 'var(--accent-primary)' : 'var(--status-crimson)' }}>
                    {r.is_qualifying_individual === 1 ? 'Qualifying' : 'Not qualifying'}
                  </span>
                </div>
              ))}
            </div>
          )}
          <form onSubmit={(e) => void handleUpsertTaxRel(e)} className="grid grid-cols-2 gap-2 border-t pt-3" style={{ borderColor: 'var(--border-hairline)' }}>
            <select value={relOwnerId || personsQuery.rows[0]?.id || ''} onChange={(e) => setRelOwnerId(e.target.value)} className="px-2.5 py-1.5">
              {personsQuery.rows.map((p) => (
                <option key={p.id} value={p.id}>
                  Owner: {p.display_name}
                </option>
              ))}
            </select>
            <select value={relPatientId || personsQuery.rows[1]?.id || personsQuery.rows[0]?.id || ''} onChange={(e) => setRelPatientId(e.target.value)} className="px-2.5 py-1.5">
              {personsQuery.rows.map((p) => (
                <option key={p.id} value={p.id}>
                  Patient: {p.display_name}
                </option>
              ))}
            </select>
            <input type="number" value={relYear} onChange={(e) => setRelYear(e.target.value)} className="px-2.5 py-1.5 tabular-nums" />
            <select value={relQual} onChange={(e) => setRelQual(e.target.value)} className="px-2.5 py-1.5">
              <option value="1">Qualifying</option>
              <option value="0">Not qualifying</option>
            </select>
            <button type="submit" className="col-span-2 rounded-md px-3 py-1.5 font-medium" style={{ border: '1px solid var(--border-hairline)' }}>
              Save override
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
