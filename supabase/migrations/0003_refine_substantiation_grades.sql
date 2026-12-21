-- Align v_encounter_substantiation grading with IRS Pub 969 practical audit tiers (SPEC.md v4.1):
--   Grade A: (EOB or Itemized Receipt) + Payment Proof (and LMN if required)
--   Grade B: Single authoritative document class (EOB, Itemized Receipt, Payment Proof) or historical Save-It backfill (and LMN if required)
--   Grade C: Zero documents attached or missing required LMN

create or replace view public.v_encounter_substantiation
with (security_invoker = true) as
with encounter_docs as (
  -- Direct encounter-level documents
  select encounter_id, doc_type
  from public.encrypted_documents
  where encounter_id is not null
  union all
  -- Payment-level documents (e.g., card statements / consolidated receipts) linked via allocations
  select pa.encounter_id, ed.doc_type
  from public.encrypted_documents ed
  join public.payment_allocations pa on pa.payment_id = ed.payment_id
  where ed.payment_id is not null
),
doc_flags as (
  select
    encounter_id,
    bool_or(doc_type = 'itemized_receipt') as has_itemized_receipt,
    bool_or(doc_type = 'eob') as has_eob,
    bool_or(doc_type = 'payment_proof') as has_payment_proof,
    bool_or(doc_type = 'lmn') as has_lmn
  from encounter_docs
  group by encounter_id
),
alloc_totals as (
  select
    pa.encounter_id,
    coalesce(sum(pa.allocated_amount), 0) as net_paid,
    coalesce(sum(case when pt.paid_directly_with_hsa then pa.allocated_amount else 0 end), 0) as paid_with_hsa_amount,
    coalesce(sum(dl.reimbursed_amt), 0) as hsa_reimbursed_amount
  from public.payment_allocations pa
  join public.payment_transactions pt on pt.id = pa.payment_id
  left join (
    select allocation_id, sum(amount) as reimbursed_amt
    from public.hsa_distribution_lines
    group by allocation_id
  ) dl on dl.allocation_id = pa.id
  group by pa.encounter_id
)
select
  ce.id as encounter_id,
  ce.household_id,
  ce.plan_year,
  ce.service_date,
  ce.patient_responsibility,
  ce.hsa_eligible,
  ce.taken_as_itemized_deduction,
  coalesce(at.net_paid, 0) as net_paid,
  coalesce(at.paid_with_hsa_amount, 0) as paid_with_hsa_amount,
  coalesce(at.hsa_reimbursed_amount, 0) as hsa_reimbursed_amount,
  case
    when not ce.hsa_eligible or ce.taken_as_itemized_deduction then 0::numeric(10,2)
    else greatest(
      coalesce(at.net_paid, 0) - coalesce(at.paid_with_hsa_amount, 0)
      - coalesce(at.hsa_reimbursed_amount, 0) - ce.reimbursed_elsewhere,
      0
    )
  end as hsa_reimbursable_remaining,
  coalesce(df.has_itemized_receipt, false) as has_itemized_receipt,
  coalesce(df.has_eob, false) as has_eob,
  coalesce(df.has_payment_proof, false) as has_payment_proof,
  coalesce(df.has_lmn, false) as has_lmn,
  case
    when ce.lmn_required = 'yes' and not coalesce(df.has_lmn, false) then 'C'
    when (coalesce(df.has_eob, false) or coalesce(df.has_itemized_receipt, false))
     and coalesce(df.has_payment_proof, false) then 'A'
    when coalesce(df.has_eob, false)
      or coalesce(df.has_itemized_receipt, false)
      or coalesce(df.has_payment_proof, false)
      or ce.is_historical_backfill then 'B'
    else 'C'
  end as substantiation_grade,
  case
    when ce.manual_status_override is not null then ce.manual_status_override
    when ce.allowed_amount is null and not coalesce(df.has_eob, false) then 'awaiting_eob'
    when coalesce(at.net_paid, 0) >= ce.patient_responsibility then 'paid_in_full'
    else 'balance_due'
  end as derived_encounter_status
from public.clinical_encounters ce
left join doc_flags df on df.encounter_id = ce.id
left join alloc_totals at on at.encounter_id = ce.id;
