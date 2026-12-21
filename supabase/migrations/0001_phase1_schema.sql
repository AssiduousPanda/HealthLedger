-- HealthLedger Vault — Phase 1 Complete Schema, Views, Triggers, RLS & Storage Policies
-- Aligned with SPEC.md Section 3 & Supabase security best practices

create extension if not exists "pgcrypto";

-- ============================================================
-- 1. HOUSEHOLDS, MEMBERSHIP, SECURITY & ONBOARDING RPC
-- ============================================================
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'My Household',
  inbox_public_key_jwk jsonb not null,          -- RSA-OAEP public key for iPhone Shortcut dropzone
  inbox_private_key_encrypted text not null,    -- RSA-OAEP private key encrypted with Household DEK
  hsa_establishment_date date,                  -- IRS Pub 969: expenses must be incurred on/after this date
  last_backup_at timestamptz,                   -- Tracks "days since last backup" UI reminder
  created_at timestamptz default now()
);

create table if not exists public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'member')),
  created_at timestamptz default now(),
  primary key (household_id, user_id)
);

create table if not exists public.user_security_profile (
  user_id uuid primary key references auth.users(id) on delete cascade,
  default_household_id uuid not null references public.households(id) on delete cascade,
  kdf_algorithm text not null default 'argon2id',
  kdf_salt text not null,
  kdf_memory_kib int not null default 65536,    -- 64 MiB
  kdf_iterations int not null default 3,
  kdf_parallelism int not null default 1,
  wrapped_dek_passphrase text not null,
  wrapped_dek_recovery text,
  inbox_api_token_hash text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- Passkeys used exclusively for WebAuthn PRF vault unlock (DEK unwrapping)
create table if not exists public.user_vault_passkeys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  credential_id text not null unique,
  device_name text not null,
  prf_salt text not null,
  wrapped_dek_prf text not null,
  last_used_at timestamptz,
  created_at timestamptz default now()
);

-- Hardened RLS helper functions (explicit empty search_path)
create or replace function public.is_household_member(target_household_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.household_members
    where household_id = target_household_id
      and user_id = (select auth.uid())
  );
$$;

create or replace function public.is_household_owner(target_household_id uuid)
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1 from public.household_members
    where household_id = target_household_id
      and user_id = (select auth.uid())
      and role = 'owner'
  );
$$;

-- Atomic onboarding RPC (avoids RLS bootstrap deadlock on households / household_members)
create or replace function public.create_household_with_profile(
  p_household_id uuid,
  p_household_name text,
  p_inbox_public_key_jwk jsonb,
  p_inbox_private_key_encrypted text,
  p_hsa_establishment_date date,
  p_kdf_salt text,
  p_kdf_memory_kib int,
  p_kdf_iterations int,
  p_kdf_parallelism int,
  p_wrapped_dek_passphrase text,
  p_wrapped_dek_recovery text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if exists (select 1 from public.user_security_profile where user_id = v_uid) then
    raise exception 'Security profile already initialized for user';
  end if;

  insert into public.households (
    id, name, inbox_public_key_jwk, inbox_private_key_encrypted, hsa_establishment_date
  ) values (
    p_household_id, coalesce(nullif(p_household_name, ''), 'My Household'),
    p_inbox_public_key_jwk, p_inbox_private_key_encrypted, p_hsa_establishment_date
  );

  insert into public.household_members (household_id, user_id, role)
  values (p_household_id, v_uid, 'owner');

  insert into public.user_security_profile (
    user_id, default_household_id, kdf_algorithm, kdf_salt,
    kdf_memory_kib, kdf_iterations, kdf_parallelism,
    wrapped_dek_passphrase, wrapped_dek_recovery
  ) values (
    v_uid, p_household_id, 'argon2id', p_kdf_salt,
    p_kdf_memory_kib, p_kdf_iterations, p_kdf_parallelism,
    p_wrapped_dek_passphrase, p_wrapped_dek_recovery
  );

  return p_household_id;
end;
$$;

revoke all on function public.is_household_member(uuid) from public;
grant execute on function public.is_household_member(uuid) to authenticated;

revoke all on function public.is_household_owner(uuid) from public;
grant execute on function public.is_household_owner(uuid) to authenticated;

revoke all on function public.create_household_with_profile(
  uuid, text, jsonb, text, date, text, int, int, int, text, text
) from public;
grant execute on function public.create_household_with_profile(
  uuid, text, jsonb, text, date, text, int, int, int, text, text
) to authenticated;

-- ============================================================
-- 2. PORTALS & INSURANCE PLANS
-- ============================================================
create table if not exists public.connected_portals (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  portal_type text not null check (portal_type in ('ehr_clinical', 'payer_eob')),
  organization_name text not null,
  fhir_base_url text not null,
  client_id text not null,
  access_token_encrypted text,
  refresh_token_encrypted text,
  token_expires_at timestamptz,
  last_sync_at timestamptz,
  created_at timestamptz default now()
);

create table if not exists public.insurance_plans (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  plan_year int not null,
  carrier_name text not null,
  plan_name text not null,
  plan_type text not null check (plan_type in ('HDHP_HSA', 'PPO', 'EPO', 'HMO')),
  is_active_plan boolean default false,
  monthly_premium numeric(10,2) not null,
  estimated_monthly_aptc numeric(10,2) not null default 0.00, -- ACA Premium Tax Credit subsidy
  employer_hsa_seed numeric(10,2) not null default 0.00,
  annual_deductible_individual numeric(10,2) not null,
  annual_deductible_family numeric(10,2),
  oop_max_individual numeric(10,2) not null,
  oop_max_family numeric(10,2),
  coinsurance_rate numeric(5,4) not null,
  copay_rules_json jsonb not null,
  sbc_storage_path text,
  sbc_encryption_iv text,
  benefit_booklet_storage_path text,
  benefit_booklet_encryption_iv text,
  created_at timestamptz default now()
);

-- ============================================================
-- 3. CLINICAL ENCOUNTERS (EXPENSE & HSA ELIGIBILITY LAYER)
-- ============================================================
create table if not exists public.clinical_encounters (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  plan_year int not null,
  service_date date not null,
  patient_name_encrypted text not null,
  relationship text not null default 'self' check (relationship in ('self', 'spouse', 'dependent')),
  provider_encrypted text not null,
  provider_address_encrypted text,
  category text not null check (category in (
    'doctor_clinic', 'specialist', 'pt_rehab', 'hospital',
    'lab_imaging', 'rx', 'dental_vision', 'mental_health', 'premium', 'other'
  )),
  is_preventive boolean not null default false,
  cpt_codes_encrypted text,
  diagnosis_codes_encrypted text,
  service_description_encrypted text not null,
  visit_summary_encrypted text,
  claim_id text,
  fhir_encounter_id text,
  payer_eob_fhir_id text,
  clinical_portal_id uuid references public.connected_portals(id) on delete set null,
  payer_portal_id uuid references public.connected_portals(id) on delete set null,
  billed_amount numeric(10,2),
  allowed_amount numeric(10,2),
  insurance_paid numeric(10,2),
  deductible_applied numeric(10,2),
  coinsurance_applied numeric(10,2),
  copay_applied numeric(10,2),
  patient_responsibility numeric(10,2) not null,
  -- Expense-level HSA & tax substantiation attributes
  hsa_eligible boolean not null default true,   -- App defaults to FALSE when category = 'premium'
  reimbursed_elsewhere numeric(10,2) not null default 0.00,
  other_reimbursement_source text,
  taken_as_itemized_deduction boolean not null default false,
  lmn_required text not null default 'no' check (lmn_required in ('yes', 'no', 'unknown')),
  manual_status_override text check (manual_status_override in ('scheduled', 'disputed')),
  is_historical_backfill boolean not null default false,
  include_in_plan_simulator boolean not null default true,
  dedup_hash text,                              -- Client-side DEK-keyed HMAC-SHA256
  created_at timestamptz default now(),
  unique (household_id, fhir_encounter_id),
  unique (household_id, payer_eob_fhir_id),
  unique (household_id, dedup_hash)
);

-- ============================================================
-- 4. PAYMENTS, ALLOCATIONS & PARTIAL HSA DISTRIBUTIONS
-- ============================================================
create table if not exists public.payment_transactions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  payment_date date not null,
  payee_encrypted text not null,
  total_paid numeric(10,2) not null,            -- Positive for outflows, negative for refunds
  payment_method text,
  paid_directly_with_hsa boolean not null default false,
  receipt_serial text,
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending', 'refunded')),
  refund_of_payment_id uuid references public.payment_transactions(id) on delete set null,
  import_source text not null default 'manual' check (import_source in (
    'manual', 'inbox_ai', 'legacy_excel', 'regence_csv', 'bulk_pdf', 'fhir_sync'
  )),
  legacy_row_reference text,
  notes_encrypted text,
  dedup_hash text,                              -- Client-side DEK-keyed HMAC-SHA256
  created_at timestamptz default now(),
  unique (household_id, dedup_hash)
);

create table if not exists public.payment_allocations (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  payment_id uuid not null references public.payment_transactions(id) on delete cascade,
  encounter_id uuid not null references public.clinical_encounters(id) on delete cascade,
  allocation_type text not null default 'payment' check (allocation_type in ('payment', 'refund')),
  allocated_amount numeric(10,2) not null check (
    (allocation_type = 'payment' and allocated_amount > 0) or
    (allocation_type = 'refund' and allocated_amount < 0)
  ),
  created_at timestamptz default now()
);

create table if not exists public.hsa_distributions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  tax_year int not null,
  distribution_date date not null,
  total_amount numeric(10,2) not null check (total_amount > 0),
  custodian_name text,
  confirmation_number text,
  notes_encrypted text,
  created_at timestamptz default now()
);

create table if not exists public.hsa_distribution_lines (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  distribution_id uuid not null references public.hsa_distributions(id) on delete cascade,
  allocation_id uuid not null references public.payment_allocations(id) on delete cascade,
  amount numeric(10,2) not null check (amount > 0),
  created_at timestamptz default now()
);

-- Integrity Trigger 1: Payment allocations cannot exceed |payment_transactions.total_paid|
create or replace function public.check_payment_allocation_cap()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_payment_id uuid;
  v_total_paid numeric(10,2);
  v_allocated numeric(10,2);
begin
  v_payment_id := case when tg_table_name = 'payment_transactions' then new.id else new.payment_id end;

  select total_paid into v_total_paid
  from public.payment_transactions where id = v_payment_id;

  select coalesce(sum(allocated_amount), 0) into v_allocated
  from public.payment_allocations where payment_id = v_payment_id;

  if abs(v_allocated) > abs(v_total_paid) then
    raise exception 'Allocated total (%) exceeds payment total (%)', v_allocated, v_total_paid;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_check_alloc_cap_on_alloc on public.payment_allocations;
create constraint trigger trg_check_alloc_cap_on_alloc
after insert or update on public.payment_allocations
deferrable initially deferred
for each row execute function public.check_payment_allocation_cap();

drop trigger if exists trg_check_alloc_cap_on_payment on public.payment_transactions;
create constraint trigger trg_check_alloc_cap_on_payment
after update of total_paid on public.payment_transactions
deferrable initially deferred
for each row execute function public.check_payment_allocation_cap();

-- Integrity Trigger 2: HSA distribution lines cannot exceed allocation or distribution totals
create or replace function public.check_distribution_line_caps()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_alloc_amt numeric(10,2);
  v_alloc_type text;
  v_paid_with_hsa boolean;
  v_alloc_reimbursed numeric(10,2);
  v_dist_total numeric(10,2);
  v_dist_used numeric(10,2);
begin
  select pa.allocated_amount, pa.allocation_type, pt.paid_directly_with_hsa
  into v_alloc_amt, v_alloc_type, v_paid_with_hsa
  from public.payment_allocations pa
  join public.payment_transactions pt on pt.id = pa.payment_id
  where pa.id = new.allocation_id;

  if v_alloc_type <> 'payment' or v_paid_with_hsa then
    raise exception 'Cannot reimburse a refund or a payment already paid directly with HSA';
  end if;

  select coalesce(sum(amount), 0) into v_alloc_reimbursed
  from public.hsa_distribution_lines where allocation_id = new.allocation_id;

  if v_alloc_reimbursed > v_alloc_amt then
    raise exception 'Reimbursed total (%) exceeds allocated payment (%)', v_alloc_reimbursed, v_alloc_amt;
  end if;

  select total_amount into v_dist_total
  from public.hsa_distributions where id = new.distribution_id;

  select coalesce(sum(amount), 0) into v_dist_used
  from public.hsa_distribution_lines where distribution_id = new.distribution_id;

  if v_dist_used > v_dist_total then
    raise exception 'Distribution lines total (%) exceeds distribution total (%)', v_dist_used, v_dist_total;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_check_dist_lines_cap on public.hsa_distribution_lines;
create constraint trigger trg_check_dist_lines_cap
after insert or update on public.hsa_distribution_lines
deferrable initially deferred
for each row execute function public.check_distribution_line_caps();

-- ============================================================
-- 5. DOCUMENTS, ENCRYPTED INBOX, METRICS & INSIGHTS
-- ============================================================
create table if not exists public.encrypted_documents (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  payment_id uuid references public.payment_transactions(id) on delete cascade,
  encounter_id uuid references public.clinical_encounters(id) on delete cascade,
  doc_type text not null check (doc_type in (
    'itemized_receipt', 'eob', 'payment_proof', 'lmn', 'avs_summary', 'lab_report', 'other'
  )),
  standardized_filename text not null,
  original_filename_encrypted text not null,
  file_hmac text not null,                      -- Client-side DEK-keyed HMAC-SHA256 of file bytes
  storage_path text not null,
  encryption_iv text not null,
  created_at timestamptz default now()
);

create table if not exists public.pending_inbox (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  uploaded_by uuid references auth.users(id) on delete set null,
  source text not null check (source in ('ios_shortcut', 'mobile_pwa', 'healthkit', 'desktop_drop')),
  mime_type text not null,
  storage_path text,
  payload_encrypted text,
  wrapped_aes_key text not null,
  encryption_iv text not null,
  metadata_encrypted text,
  status text not null default 'pending' check (status in ('pending', 'processed', 'dismissed')),
  created_at timestamptz default now()
);

create table if not exists public.longitudinal_metrics (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  recorded_date date not null,
  source text not null check (source in (
    'epic_fhir_lab', 'lab_pdf', 'apple_health_vitals', 'apple_health_workout', 'manual'
  )),
  category text not null,
  payload_encrypted text not null,              -- Encrypted JSON: {metric_name, metric_value, unit, ref_low, ref_high}
  encounter_id uuid references public.clinical_encounters(id) on delete set null,
  created_at timestamptz default now()
);

create table if not exists public.local_ai_insights (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  generated_at timestamptz default now(),
  model_name text not null,
  time_window_days int not null,
  prompt_focus text not null,
  insight_markdown_encrypted text not null
);

-- ============================================================
-- 6. DERIVED VIEWS (INCLUDES PAYMENT-LEVEL DOCS & HSA GATES)
-- ============================================================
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
    when coalesce(df.has_itemized_receipt, false)
     and coalesce(df.has_eob, false)
     and coalesce(df.has_payment_proof, false) then 'A'
    when coalesce(df.has_itemized_receipt, false)
     and (coalesce(df.has_eob, false) or coalesce(df.has_payment_proof, false)) then 'B'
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

-- ============================================================
-- 7. INDEXES
-- ============================================================
create index if not exists idx_encounters_hh_year_date on public.clinical_encounters (household_id, plan_year, service_date desc);
create index if not exists idx_encounters_hh_claim on public.clinical_encounters (household_id, claim_id) where claim_id is not null;
create index if not exists idx_payments_hh_date on public.payment_transactions (household_id, payment_date desc);
create index if not exists idx_allocations_payment on public.payment_allocations (payment_id);
create index if not exists idx_allocations_encounter on public.payment_allocations (encounter_id);
create index if not exists idx_dist_lines_alloc on public.hsa_distribution_lines (allocation_id);
create index if not exists idx_docs_encounter on public.encrypted_documents (encounter_id) where encounter_id is not null;
create index if not exists idx_docs_payment on public.encrypted_documents (payment_id) where payment_id is not null;
create index if not exists idx_inbox_hh_pending on public.pending_inbox (household_id, status) where status = 'pending';
create index if not exists idx_metrics_user_cat_date on public.longitudinal_metrics (user_id, category, recorded_date desc);

-- ============================================================
-- 8. ROW-LEVEL SECURITY (RLS) & STORAGE BUCKET POLICIES
-- ============================================================
alter table public.households enable row level security;
alter table public.household_members enable row level security;
alter table public.user_security_profile enable row level security;
alter table public.user_vault_passkeys enable row level security;
alter table public.connected_portals enable row level security;
alter table public.insurance_plans enable row level security;
alter table public.clinical_encounters enable row level security;
alter table public.payment_transactions enable row level security;
alter table public.payment_allocations enable row level security;
alter table public.hsa_distributions enable row level security;
alter table public.hsa_distribution_lines enable row level security;
alter table public.encrypted_documents enable row level security;
alter table public.pending_inbox enable row level security;
alter table public.longitudinal_metrics enable row level security;
alter table public.local_ai_insights enable row level security;

-- Per-user policies
drop policy if exists "own_security_profile" on public.user_security_profile;
create policy "own_security_profile" on public.user_security_profile
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "own_vault_passkeys" on public.user_vault_passkeys;
create policy "own_vault_passkeys" on public.user_vault_passkeys
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "own_household_memberships" on public.household_members;
create policy "own_household_memberships" on public.household_members
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- Households: members can SELECT/UPDATE; only owners can DELETE; INSERT goes through create_household_with_profile RPC
drop policy if exists "hh_select" on public.households;
create policy "hh_select" on public.households
  for select to authenticated
  using (public.is_household_member(id));

drop policy if exists "hh_update" on public.households;
create policy "hh_update" on public.households
  for update to authenticated
  using (public.is_household_member(id))
  with check (public.is_household_member(id));

drop policy if exists "hh_delete_owner_only" on public.households;
create policy "hh_delete_owner_only" on public.households
  for delete to authenticated
  using (public.is_household_owner(id));

-- Household-scoped data tables
drop policy if exists "hh_access_portals" on public.connected_portals;
create policy "hh_access_portals" on public.connected_portals
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_plans" on public.insurance_plans;
create policy "hh_access_plans" on public.insurance_plans
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_encounters" on public.clinical_encounters;
create policy "hh_access_encounters" on public.clinical_encounters
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_payments" on public.payment_transactions;
create policy "hh_access_payments" on public.payment_transactions
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_allocations" on public.payment_allocations;
create policy "hh_access_allocations" on public.payment_allocations
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_distributions" on public.hsa_distributions;
create policy "hh_access_distributions" on public.hsa_distributions
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_dist_lines" on public.hsa_distribution_lines;
create policy "hh_access_dist_lines" on public.hsa_distribution_lines
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_documents" on public.encrypted_documents;
create policy "hh_access_documents" on public.encrypted_documents
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_inbox" on public.pending_inbox;
create policy "hh_access_inbox" on public.pending_inbox
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_metrics" on public.longitudinal_metrics;
create policy "hh_access_metrics" on public.longitudinal_metrics
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

drop policy if exists "hh_access_insights" on public.local_ai_insights;
create policy "hh_access_insights" on public.local_ai_insights
  for all to authenticated
  using (public.is_household_member(household_id))
  with check (public.is_household_member(household_id));

-- Private Storage Bucket ('phi-vault'): object path convention '<household_id>/<document_id>.enc'
insert into storage.buckets (id, name, public)
values ('phi-vault', 'phi-vault', false)
on conflict (id) do update set public = false;

drop policy if exists "hh_storage_select" on storage.objects;
create policy "hh_storage_select" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'phi-vault'
    and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );

drop policy if exists "hh_storage_insert" on storage.objects;
create policy "hh_storage_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'phi-vault'
    and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );

drop policy if exists "hh_storage_update" on storage.objects;
create policy "hh_storage_update" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'phi-vault'
    and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  )
  with check (
    bucket_id = 'phi-vault'
    and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );

drop policy if exists "hh_storage_delete" on storage.objects;
create policy "hh_storage_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'phi-vault'
    and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );
