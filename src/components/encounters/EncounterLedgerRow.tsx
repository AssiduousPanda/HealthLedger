'use client';

import React from 'react';
import { CATEGORY_LABELS, formatCurrency } from '@/lib/format';
import type { ClinicalEncounter } from '@/types/database';

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export function formatShortEncounterDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m) return isoDate;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || !Number.isFinite(day)) return isoDate;
  return `${MONTH_SHORT[monthIdx]} ${day}, ${m[1]}`;
}

export interface HsaStatusBadge {
  label: string;
  className: string;
}

export function deriveEncounterHsaStatus(enc: ClinicalEncounter): HsaStatusBadge {
  const sub = enc.substantiation;
  if (sub.hsa_reimbursable_remaining > 0.009) {
    return {
      label: 'In HSA bank',
      className: 'bg-[#FFFBEB] text-[#B45309]',
    };
  }
  if (sub.paid_with_hsa_amount > 0.009 || sub.hsa_reimbursed_amount > 0.009) {
    return {
      label: 'HSA paid',
      className: 'bg-[#ECFDF5] text-[#0F5132]',
    };
  }
  if (sub.derived_encounter_status === 'balance_due') {
    return {
      label: 'Balance due',
      className: 'bg-[#EFF6FF] text-[#1D4ED8]',
    };
  }
  if (sub.derived_encounter_status === 'awaiting_eob') {
    return {
      label: 'Awaiting EOB',
      className: 'bg-[#EEF1F4] text-[#475569]',
    };
  }
  return {
    label: 'Settled',
    className: 'bg-[#EEF1F4] text-[#475569]',
  };
}

export function EncounterLedgerHeader() {
  return (
    <div className="hidden grid-cols-[108px_132px_minmax(0,1fr)_130px_130px] items-center gap-4 border-b border-[#E2E6EC] bg-white px-7 py-2.5 text-[13px] font-semibold text-[#475569] md:grid">
      <span>Date</span>
      <span className="text-center">HSA status</span>
      <span>Encounter</span>
      <span className="text-right">Patient resp.</span>
      <span className="text-right">In HSA bank</span>
    </div>
  );
}

export function EncounterLedgerRow({
  encounter,
  onSelect,
}: {
  encounter: ClinicalEncounter;
  onSelect: () => void;
}) {
  const hsaStatus = deriveEncounterHsaStatus(encounter);
  const grade = encounter.substantiation.substantiation_grade;
  const gradeColor =
    grade === 'A'
      ? 'text-[#0F5132]'
      : grade === 'B'
        ? 'text-[#B45309]'
        : 'text-[#B91C1C]';

  const categoryLabel = CATEGORY_LABELS[encounter.category] ?? encounter.category;
  const summaryLine = encounter.service_description
    ? `${categoryLabel} - ${encounter.service_description}`
    : categoryLabel;

  return (
    <button
      type="button"
      onClick={onSelect}
      className="hl-transition grid w-full cursor-pointer grid-cols-1 items-center gap-3 border-b border-[#E2E6EC] bg-white px-4 py-3.5 text-left hover:bg-[#F7F8F9] focus:bg-[#F7F8F9] focus:outline-none focus:ring-2 focus:ring-inset focus:ring-[#0F5132]/30 md:grid-cols-[108px_132px_minmax(0,1fr)_130px_130px] md:gap-4 md:px-7"
    >
      {/* Far left: Date */}
      <div className="text-sm font-medium tabular-nums text-[#0F172A] whitespace-nowrap">
        {formatShortEncounterDate(encounter.service_date)}
      </div>

      {/* Second column: Centered HSA status pill + Grade */}
      <div className="flex flex-row items-center gap-2 md:flex-col md:justify-center md:gap-1 md:text-center">
        <span
          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[13px] font-semibold whitespace-nowrap ${hsaStatus.className}`}
        >
          {hsaStatus.label}
        </span>
        <span className={`text-[13px] font-semibold ${gradeColor}`}>Grade {grade}</span>
      </div>

      {/* Middle: Provider + 2nd-line Category - Service summary */}
      <div className="min-w-0">
        <div className="truncate text-[15px] font-semibold text-[#0F172A]">
          {encounter.provider}
        </div>
        <div className="mt-0.5 truncate text-[13px] text-[#475569]">{summaryLine}</div>
      </div>

      {/* Right 1: Patient resp. + Billed */}
      <div className="flex items-baseline justify-between gap-2 tabular-nums md:flex-col md:items-end md:gap-0.5">
        <span className="text-[15px] font-semibold text-[#0F172A]">
          {formatCurrency(encounter.patient_responsibility)}
        </span>
        <span className="text-[13px] text-[#475569]">
          Billed{' '}
          {encounter.billed_amount !== null ? formatCurrency(encounter.billed_amount) : '-'}
        </span>
      </div>

      {/* Right 2: In HSA bank + Paid */}
      <div className="flex items-baseline justify-between gap-2 tabular-nums md:flex-col md:items-end md:gap-0.5">
        <span
          className={`text-[15px] font-semibold ${
            encounter.substantiation.hsa_reimbursable_remaining > 0.009
              ? 'text-[#0F5132]'
              : 'text-[#0F172A]'
          }`}
        >
          {formatCurrency(encounter.substantiation.hsa_reimbursable_remaining)}
        </span>
        <span className="text-[13px] text-[#475569]">
          Paid {formatCurrency(encounter.substantiation.net_paid)}
        </span>
      </div>
    </button>
  );
}
