/**
 * Structured per-kind verification form fields for `ImportReviewWorkbench.tsx` (`M4`).
 */

import {
  EXPENSE_KIND_LABELS,
  type IngestParsedArtifactV2,
  type PremiumOrDpcExpenseKind,
} from '../../../../../packages/core/src/index';
import {
  centsToDollarsInput,
  formatCents,
  parseDollarsToCentsInput,
} from '../../lib/money';

interface ImportArtifactFormFieldsProps {
  artifact: IngestParsedArtifactV2;
  onUpdateArtifact: (next: IngestParsedArtifactV2) => void;
  fieldHandlers: (key: string) => {
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
  };
}

export function ImportArtifactFormFields({
  artifact,
  onUpdateArtifact,
  fieldHandlers,
}: ImportArtifactFormFieldsProps) {
  if (artifact.kind === 'eob') {
    const activeEob = artifact.claims.find((c) => !c.isSuperseded) ?? artifact.claims[0];
    if (!activeEob) return null;
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {artifact.claims.length > 1 ? (
          <div
            className="rounded p-2.5 text-sm sm:col-span-2"
            style={{ backgroundColor: 'var(--surface-container-low)', border: '1px solid var(--outline)' }}
          >
            Multi-claim document: <strong>{artifact.claims.length}</strong> claim(s) detected
            {artifact.controlTotals
              ? artifact.controlTotals.reconcilesWithActiveClaims
                ? ` · Control total reconciled (${formatCents(artifact.controlTotals.activeResponsibilitySumCents)})`
                : ' · Control total check needs review'
              : ''}
          </div>
        ) : null}
        <label className="flex flex-col gap-1 sm:col-span-2" {...fieldHandlers('provider')}>
          <span className="hl-label-sm">Provider Name</span>
          <input
            type="text"
            value={activeEob.provider}
            onChange={(e) => {
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index ? { ...c, provider: e.target.value } : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('serviceDate')}>
          <span className="hl-label-sm">Service Date (Pub 969)</span>
          <input
            type="date"
            value={activeEob.serviceDate}
            onChange={(e) => {
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index ? { ...c, serviceDate: e.target.value } : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('claimId')}>
          <span className="hl-label-sm">Claim ID</span>
          <input
            type="text"
            value={activeEob.claimId}
            onChange={(e) => {
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index ? { ...c, claimId: e.target.value } : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('billedCents')}>
          <span className="hl-label-sm">Billed Amount</span>
          <input
            type="text"
            inputMode="decimal"
            defaultValue={activeEob.billedCents !== null ? centsToDollarsInput(activeEob.billedCents) : ''}
            onBlur={(e) => {
              const cents = e.target.value.trim()
                ? parseDollarsToCentsInput(e.target.value, { allowZero: true })
                : null;
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index ? { ...c, billedCents: cents } : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('allowedCents')}>
          <span className="hl-label-sm">Allowed Amount</span>
          <input
            type="text"
            inputMode="decimal"
            defaultValue={activeEob.allowedCents !== null ? centsToDollarsInput(activeEob.allowedCents) : ''}
            onBlur={(e) => {
              const cents = e.target.value.trim()
                ? parseDollarsToCentsInput(e.target.value, { allowZero: true })
                : null;
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index ? { ...c, allowedCents: cents } : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2" {...fieldHandlers('patientResponsibilityCents')}>
          <span className="hl-label-sm" style={{ color: 'var(--primary)' }}>
            Patient Responsibility (Owed)
          </span>
          <input
            type="text"
            inputMode="decimal"
            defaultValue={centsToDollarsInput(activeEob.patientResponsibilityCents)}
            onBlur={(e) => {
              const cents = parseDollarsToCentsInput(e.target.value, { allowZero: true });
              if (cents === null) return;
              const next = artifact.claims.map((c) =>
                c.index === activeEob.index
                  ? { ...c, patientResponsibilityCents: Math.max(0, cents) }
                  : c,
              );
              onUpdateArtifact({ ...artifact, claims: next });
            }}
            className="px-3 py-2 text-sm font-semibold tabular-nums"
            style={{
              backgroundColor: 'var(--primary-container)',
              borderColor: 'var(--primary)',
              color: 'var(--on-primary-container)',
            }}
          />
        </label>
        {activeEob.isDuplicateSubmission ? (
          <p className="text-sm sm:col-span-2" style={{ color: 'var(--on-surface-variant)' }}>
            Flagged as duplicate submission (`LDD`) — stored for lineage without double-counting.
          </p>
        ) : null}
      </div>
    );
  }

  if (artifact.kind === 'payment_receipt') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 sm:col-span-2" {...fieldHandlers('provider')}>
          <span className="hl-label-sm">Payee</span>
          <input
            type="text"
            value={artifact.payee}
            onChange={(e) => onUpdateArtifact({ ...artifact, payee: e.target.value })}
            className="px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('serviceDate')}>
          <span className="hl-label-sm">Payment Date</span>
          <input
            type="date"
            value={artifact.paymentDate}
            onChange={(e) => onUpdateArtifact({ ...artifact, paymentDate: e.target.value })}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('patientResponsibilityCents')}>
          <span className="hl-label-sm">Total Paid</span>
          <input
            type="text"
            inputMode="decimal"
            defaultValue={centsToDollarsInput(artifact.totalPaidCents)}
            onBlur={(e) => {
              const cents = parseDollarsToCentsInput(e.target.value, { allowZero: false });
              if (cents && cents > 0) onUpdateArtifact({ ...artifact, totalPaidCents: cents });
            }}
            className="px-3 py-2 text-sm font-semibold tabular-nums"
          />
        </label>
      </div>
    );
  }

  if (artifact.kind === 'provider_statement') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 sm:col-span-2" {...fieldHandlers('provider')}>
          <span className="hl-label-sm">Provider</span>
          <input
            type="text"
            value={artifact.provider}
            onChange={(e) => onUpdateArtifact({ ...artifact, provider: e.target.value })}
            className="px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('serviceDate')}>
          <span className="hl-label-sm">Service Date</span>
          <input
            type="date"
            value={artifact.serviceDate}
            onChange={(e) => onUpdateArtifact({ ...artifact, serviceDate: e.target.value })}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('patientResponsibilityCents')}>
          <span className="hl-label-sm">Tracked Responsibility</span>
          <input
            type="text"
            inputMode="decimal"
            defaultValue={centsToDollarsInput(artifact.trackedResponsibilityCents)}
            onBlur={(e) => {
              const cents = parseDollarsToCentsInput(e.target.value, { allowZero: true });
              if (cents !== null) {
                onUpdateArtifact({ ...artifact, trackedResponsibilityCents: Math.max(0, cents) });
              }
            }}
            className="px-3 py-2 text-sm font-semibold tabular-nums"
          />
        </label>
        {artifact.isMultiPatient ? (
          <p className="text-sm sm:col-span-2" style={{ color: 'var(--on-warning-container)' }}>
            Multi-patient statement detected ({artifact.patientShares.length} shares isolated).
          </p>
        ) : null}
      </div>
    );
  }

  if (artifact.kind === 'premium_or_dpc') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 sm:col-span-2" {...fieldHandlers('provider')}>
          <span className="hl-label-sm">Carrier / Practice</span>
          <input
            type="text"
            value={artifact.carrierOrProvider}
            onChange={(e) => onUpdateArtifact({ ...artifact, carrierOrProvider: e.target.value })}
            className="px-3 py-2 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="hl-label-sm">Expense Kind (Rule L4)</span>
          <select
            value={artifact.expenseKind}
            onChange={(e) => {
              const kind = e.target.value as PremiumOrDpcExpenseKind;
              onUpdateArtifact({
                ...artifact,
                expenseKind: kind,
                category: kind === 'dpc_membership' ? 'doctor_clinic' : 'premium',
                hsaEligibility: kind === 'premium_standard_ineligible' ? 'ineligible' : 'eligible',
              });
            }}
            className="px-3 py-2 text-sm"
          >
            {[
              'premium_standard_ineligible',
              'premium_cobra',
              'premium_unemployment',
              'premium_ltc_qualified',
              'premium_medicare_65plus',
              'dpc_membership',
            ].map((k) => (
              <option key={k} value={k}>
                {EXPENSE_KIND_LABELS[k] ?? k}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1" {...fieldHandlers('serviceDate')}>
          <span className="hl-label-sm">Payment Date</span>
          <input
            type="date"
            value={artifact.paymentDate}
            onChange={(e) => onUpdateArtifact({ ...artifact, paymentDate: e.target.value })}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="hl-label-sm">Coverage Plan Year</span>
          <input
            type="number"
            value={artifact.planYear}
            onChange={(e) => onUpdateArtifact({ ...artifact, planYear: Number(e.target.value) })}
            className="px-3 py-2 text-sm tabular-nums"
          />
        </label>
        {artifact.ambiguousCoverageYear ? (
          <p className="text-sm sm:col-span-2" style={{ color: 'var(--on-warning-container)' }}>
            {artifact.reviewReason ?? 'December binder payment: confirm target coverage year.'}
          </p>
        ) : null}
      </div>
    );
  }

  if (artifact.kind === 'plan_document') {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="text-sm sm:col-span-2">
          <strong>{artifact.planYear} {artifact.carrierName}</strong> — {artifact.planName} ({artifact.planType})
        </div>
        <div className="rounded p-3 text-sm tabular-nums" style={{ backgroundColor: 'var(--surface-container-low)' }}>
          Deductible (Ind / Fam): {formatCents(artifact.deductibleIndCents)} /{' '}
          {artifact.deductibleFamCents !== null ? formatCents(artifact.deductibleFamCents) : '—'}
        </div>
        <div className="rounded p-3 text-sm tabular-nums" style={{ backgroundColor: 'var(--surface-container-low)' }}>
          OOP Max (Ind / Fam): {formatCents(artifact.oopMaxIndCents)} /{' '}
          {artifact.oopMaxFamCents !== null ? formatCents(artifact.oopMaxFamCents) : '—'}
        </div>
      </div>
    );
  }

  if (artifact.kind === 'spreadsheet') {
    return (
      <div className="rounded-lg p-4 text-sm" style={{ backgroundColor: 'var(--surface-container-low)' }}>
        Detected mode: <strong>{artifact.mode}</strong> · <strong>{artifact.rows.length}</strong> row(s) ready for chunked atomic import.
      </div>
    );
  }

  if (artifact.kind === 'apple_health') {
    return (
      <div className="rounded-lg p-4 text-sm" style={{ backgroundColor: 'var(--surface-container-low)' }}>
        Parsed <strong>{artifact.metrics.length}</strong> daily vitals rollup(s) from{' '}
        <strong>{artifact.totalRawSamplesMatched}</strong> Apple Health sample(s).
      </div>
    );
  }

  return (
    <div className="rounded-lg p-4 text-sm" style={{ backgroundColor: 'var(--surface-container-low)' }}>
      HSA Save-It Custodian Summary: {artifact.custodianName ?? 'Custodian'} ·{' '}
      {artifact.saveItAmountCents !== null ? formatCents(artifact.saveItAmountCents) : '—'}
    </div>
  );
}
