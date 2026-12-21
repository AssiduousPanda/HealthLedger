# Software Specification: HealthLedger Vault (v4.1)

## 1. System Overview & Architectural Principles

**HealthLedger Vault** is a client-side encrypted, desktop-first Progressive Web App (PWA) and Windows Electron desktop app with an iPhone companion experience, designed for personal healthcare financial tracking, IRS Publication 969 HSA audit substantiation, longitudinal clinical/fitness correlation, and annual ACA/employer health insurance plan modeling.

### Core Principles
* **Single Codebase, Desktop + Companion Roles:** One Next.js (App Router, TypeScript, Tailwind CSS) app deployed to **Vercel** (`https://...`) and packaged via **Electron** on Windows, backed by **Supabase** (PostgreSQL + Private Storage `phi-vault`):
  * **Desktop (Windows Electron App or Browser):** Full workspace for reviewing documents queued for processing, running spatial PDF normalization + deterministic ledger reconciliation + local Ollama semantic enrichment, bulk CSV/Excel imports, plan simulation, ciphertext vault backups to OneDrive, and `JSZip` IRS audit exports.
  * **iPhone (Safari / Home Screen PWA + iOS Shortcuts — "Companion & Capture"):** Expense & HSA dashboard viewing, one-tap Face ID vault unlock (via WebAuthn PRF) for inspecting PHI/biomarkers/PDFs, and quick capture (queued for processing) via the Mobile PWA or iOS Shortcuts.
* **Client-Side Envelope Encryption with an Explicit Threat Model:** All identifying PHI, clinical notes, CPT/diagnosis codes, biomarker values, provider/payee names, OAuth tokens, and uploaded documents are encrypted in the browser using `AES-256-GCM` with Associated Authenticated Data (AAD) and a shared Household Data Encryption Key (DEK).
* **Clean Financial & Clinical Data Model:** `clinical_encounters` owns expense-level attributes (HSA eligibility, LMN, preventive flag); `payment_transactions` owns cash outflows & refunds; `payment_allocations` is a pure signed bridge; `hsa_distribution_lines` handles partial lump-sum HSA reimbursements; proof flags, net reimbursable balances, and statuses are **derived via SQL views** to prevent state drift.
* **100% Local AI Inference:** Document parsing (`pdfjs-dist` + local OCR / Ollama models) and longitudinal health insights run strictly on the desktop against local **Ollama** (`http://localhost:11434`, tuned for an RTX 3050 Ti with 4 GB VRAM).
* **Primary Manual/CSV/PDF Ingestion + Optional FHIR Sync:** CSV exports, EOB PDF drops, and iPhone capture work on day one with zero external portal dependencies; Epic (Swedish/Providence) and Regence Washington ACA FHIR R4 sync layer cleanly on top in Phase 4.

---

## 2. Threat Model, Authentication & Encryption Architecture

### 2.1 Explicit Threat Model
* **What this protects against:** Compromise or leak of the Supabase PostgreSQL database, Supabase Storage bucket, or cloud backup storage (OneDrive).
* **What this does *not* protect against:** A compromised deployment pipeline (Vercel/GitHub), malicious browser extensions, or XSS executing in the authenticated origin.
* **Mitigations:** Strict **nonce-based Content-Security-Policy (CSP)** via Next.js middleware (no `'unsafe-inline'` scripts), zero third-party analytics/ad scripts, pinned dependencies, 2FA + branch protection on GitHub and Vercel, and a short inactivity auto-lock timer for any IndexedDB-cached session key.
* **Ingest Trust Boundary:** Files uploaded via the Mobile/Desktop PWA are encrypted **in the browser** and uploaded directly to Supabase Storage via signed URLs (Vercel never sees plaintext). Files sent via iOS Shortcuts hit `/api/inbox/upload` (rate-limited and size-capped at 4 MB), where Vercel briefly holds plaintext in memory only long enough to encrypt it with the household's RSA public key before writing to Supabase.

### 2.2 Authentication & Household Tenancy
* **App Login (Supabase Auth):** Standard Supabase Email + Password authentication with public signups disabled (invite-only / allowlisted emails). Long-lived session cookies keep iPhone/desktop signed in without needing a custom WebAuthn session-minting layer.
* **Household Tenancy (Single-User Default, Multi-User Ready):** All data tables are scoped to `household_id`. Onboarding invokes a single `security definer` RPC (`create_household_with_profile`) that atomically creates the household, adds the caller as `owner` in `household_members`, and writes `user_security_profile`. Member-invite UI is deferred out of Phase 1.

### 2.3 True Envelope Encryption (Household DEK + Multi-KEK)
During setup, the browser generates a random 256-bit **Household DEK** (`AES-256-GCM`). All encrypted columns and Storage blobs use this DEK. The DEK is stored *wrapped* by independent KEKs:

1. **Master Passphrase KEK (Required Root — Offline-Attack Hardened):**
   * Derived via **Argon2id (WASM)** (e.g., `hash-wasm`: 64 MiB memory, 3 iterations, parallelism 1, random 16-byte `kdf_salt`, parameters stored in `user_security_profile`) to resist GPU offline guessing if the database leaks.
   * Onboarding includes a built-in **6-word Diceware passphrase generator** (or enforces high entropy).
   * Wraps the DEK (`wrapped_dek_passphrase`), enabling passphrase changes without re-encrypting data.
2. **Printable Recovery Key KEK (Onboarding Step):** Random 256-bit recovery key displayed once at setup (`wrapped_dek_recovery`) so losing a phone + forgetting the passphrase never causes permanent data loss.
3. **Passkey PRF KEK (Vault Unlock Only — Face ID / Windows Hello):** Enrolled per device via WebAuthn with the `prf` extension. Used **exclusively to unwrap the DEK** (not for Supabase auth), giving one-tap Face ID vault unlock on iPhone Safari/PWA (and compatible Edge/Windows Hello devices) with automatic fallback to Master Passphrase where PRF is unsupported. *(Note: Passkeys bind to the domain `rpId`; if migrating domains later, unlock via Master Passphrase and re-enroll Passkeys.)*

### 2.4 Cryptographic Standards & Encryption Boundary
* **Client-Generated Row UUIDs:** Every new row with encrypted columns generates its `id` (`crypto.randomUUID()`) client-side *before* encryption so the ID is available for AAD.
* **AES-256-GCM with AAD:**
  * Every `*_encrypted` column stores base64-encoded `IV (12 bytes) || Ciphertext || AuthTag (16 bytes)` with AAD bound to `"<table>:<column>:<row_id>"` so ciphertexts cannot be swapped across rows or columns undetected.
  * Every `.enc` blob in `phi-vault` binds its AAD to `"phi-vault:<document_id>"`.
  * *Note:* Merging duplicate rows requires decrypting and re-encrypting fields under the surviving `row_id`.
* **DEK-Keyed HMAC-SHA256:** Both `dedup_hash` and `file_hmac` (for document deduplication) are computed client-side via `HMAC-SHA256` using an HKDF-derived HMAC subkey from the DEK, preventing offline dictionary/fingerprinting attacks on PHI or known files.
* **Storage Blobs (`phi-vault`):** Encrypted client-side as `ArrayBuffer` with a per-file 12-byte IV and uploaded directly to Supabase Private Storage via signed upload URLs (no Vercel Blob needed; bypasses Vercel's 4.5 MB serverless body limit).

| Table | Plaintext Columns (Auth + RLS Protected) | Client-Side Encrypted (`AES-256-GCM` + AAD) |
|---|---|---|
| `clinical_encounters` | `plan_year`, `service_date`, `relationship`, `category`, `is_preventive`, `claim_id`, dollar amounts, `hsa_eligible`, `reimbursed_elsewhere`, `taken_as_itemized_deduction`, `lmn_required`, `is_historical_backfill`, `include_in_plan_simulator` | `patient_name`, `provider`, `provider_address`, `cpt_codes`, `diagnosis_codes`, `service_description`, `visit_summary` |
| `payment_transactions` | `payment_date`, `total_paid`, `payment_method`, `paid_directly_with_hsa`, `receipt_serial`, `payment_status`, `refund_of_payment_id`, `import_source` | `payee`, `notes` |
| `payment_allocations` | All columns (`allocation_type`, signed `allocated_amount`) | *(None)* |
| `hsa_distributions` & `hsa_distribution_lines` | `tax_year`, `distribution_date`, `total_amount`, `custodian_name`, `confirmation_number`, line `amount` | `notes` |
| `insurance_plans` | Plan rules (`plan_year`, `carrier_name`, `plan_name`, `plan_type`, `monthly_premium`, `estimated_monthly_aptc`, deductibles, OOP max, coinsurance, copay JSON) | SBC & benefit booklet PDFs in `phi-vault` |
| `encrypted_documents` | `doc_type`, non-PHI `standardized_filename`, `file_hmac`, `storage_path`, `encryption_iv` | File binary (`.enc`), `original_filename` |
| `longitudinal_metrics` | `recorded_date`, `source`, `category` | `payload_encrypted` (JSON: `metric_name`, `metric_value`, `unit`, `ref_low`, `ref_high`) |
| `connected_portals` | `portal_type`, `organization_name`, `fhir_base_url`, `client_id`, `token_expires_at`, `last_sync_at` | `access_token`, `refresh_token` |
| `local_ai_insights` | `generated_at`, `model_name`, `time_window_days`, `prompt_focus` | `insight_markdown` |
| `pending_inbox` | `source`, `mime_type`, `status`, `created_at` | `payload_encrypted` / Storage blob, `wrapped_aes_key`, `metadata_encrypted` |

---

## 3. Complete PostgreSQL / Supabase Schema, Views, Triggers & RLS Policies

```sql
create extension if not exists "pgcrypto";

-- ============================================================
-- 1. HOUSEHOLDS, MEMBERSHIP, SECURITY & ONBOARDING RPC
-- ============================================================
create table households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'My Household',
  inbox_public_key_jwk jsonb not null,          -- RSA-OAEP public key for iPhone Shortcut dropzone
  inbox_private_key_encrypted text not null,    -- RSA-OAEP private key encrypted with Household DEK
  hsa_establishment_date date,                  -- IRS Pub 969: expenses must be incurred on/after this date
  last_backup_at timestamptz,                   -- Tracks "days since last backup" UI reminder
  created_at timestamptz default now()
);

create table household_members (
  household_id uuid not null references households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'member')),
  created_at timestamptz default now(),
  primary key (household_id, user_id)
);

create table user_security_profile (
  user_id uuid primary key references auth.users(id) on delete cascade,
  default_household_id uuid not null references households(id) on delete cascade,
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
create table user_vault_passkeys (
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
      and user_id = auth.uid()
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
      and user_id = auth.uid()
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
  v_uid uuid := auth.uid();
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

-- ============================================================
-- 2. PORTALS & INSURANCE PLANS
-- ============================================================
create table connected_portals (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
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

create table insurance_plans (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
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
create table clinical_encounters (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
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
  clinical_portal_id uuid references connected_portals(id) on delete set null,
  payer_portal_id uuid references connected_portals(id) on delete set null,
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
create table payment_transactions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  payment_date date not null,
  payee_encrypted text not null,
  total_paid numeric(10,2) not null,            -- Positive for outflows, negative for refunds
  payment_method text,
  paid_directly_with_hsa boolean not null default false,
  receipt_serial text,
  payment_status text not null default 'paid' check (payment_status in ('paid', 'pending', 'refunded')),
  refund_of_payment_id uuid references payment_transactions(id) on delete set null,
  import_source text not null default 'manual' check (import_source in (
    'manual', 'inbox_ai', 'legacy_excel', 'regence_csv', 'bulk_pdf', 'fhir_sync'
  )),
  legacy_row_reference text,
  notes_encrypted text,
  dedup_hash text,                              -- Client-side DEK-keyed HMAC-SHA256
  created_at timestamptz default now(),
  unique (household_id, dedup_hash)
);

create table payment_allocations (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  payment_id uuid not null references payment_transactions(id) on delete cascade,
  encounter_id uuid not null references clinical_encounters(id) on delete cascade,
  allocation_type text not null default 'payment' check (allocation_type in ('payment', 'refund')),
  allocated_amount numeric(10,2) not null check (
    (allocation_type = 'payment' and allocated_amount > 0) or
    (allocation_type = 'refund' and allocated_amount < 0)
  ),
  created_at timestamptz default now()
);

create table hsa_distributions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  tax_year int not null,
  distribution_date date not null,
  total_amount numeric(10,2) not null check (total_amount > 0),
  custodian_name text,
  confirmation_number text,
  notes_encrypted text,
  created_at timestamptz default now()
);

create table hsa_distribution_lines (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  distribution_id uuid not null references hsa_distributions(id) on delete cascade,
  allocation_id uuid not null references payment_allocations(id) on delete cascade,
  amount numeric(10,2) not null check (amount > 0),
  created_at timestamptz default now()
);

-- Integrity Trigger 1: Payment allocations cannot exceed |payment_transactions.total_paid|
-- Fires on both payment_allocations writes AND payment_transactions.total_paid edits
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

create constraint trigger trg_check_alloc_cap_on_alloc
after insert or update on payment_allocations
deferrable initially deferred
for each row execute function public.check_payment_allocation_cap();

create constraint trigger trg_check_alloc_cap_on_payment
after update of total_paid on payment_transactions
deferrable initially deferred
for each row execute function public.check_payment_allocation_cap();

-- Integrity Trigger 2: HSA distribution lines cannot exceed allocation or distribution totals
-- (UI also warns if sum(lines) < distribution.total_amount for unreconciled remainder)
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

create constraint trigger trg_check_dist_lines_cap
after insert or update on hsa_distribution_lines
deferrable initially deferred
for each row execute function public.check_distribution_line_caps();

-- ============================================================
-- 5. DOCUMENTS, ENCRYPTED INBOX, METRICS & INSIGHTS
-- ============================================================
create table encrypted_documents (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  payment_id uuid references payment_transactions(id) on delete cascade,
  encounter_id uuid references clinical_encounters(id) on delete cascade,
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

create table pending_inbox (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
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

create table longitudinal_metrics (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  recorded_date date not null,
  source text not null check (source in (
    'epic_fhir_lab', 'lab_pdf', 'apple_health_vitals', 'apple_health_workout', 'manual'
  )),
  category text not null,
  payload_encrypted text not null,              -- Encrypted JSON: {metric_name, metric_value, unit, ref_low, ref_high}
  encounter_id uuid references clinical_encounters(id) on delete set null,
  created_at timestamptz default now()
);

create table local_ai_insights (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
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
create or replace view v_encounter_substantiation
with (security_invoker = true) as
with encounter_docs as (
  -- Direct encounter-level documents
  select encounter_id, doc_type
  from encrypted_documents
  where encounter_id is not null
  union all
  -- Payment-level documents (e.g., card statements / consolidated receipts) linked via allocations
  select pa.encounter_id, ed.doc_type
  from encrypted_documents ed
  join payment_allocations pa on pa.payment_id = ed.payment_id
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
  from payment_allocations pa
  join payment_transactions pt on pt.id = pa.payment_id
  left join (
    select allocation_id, sum(amount) as reimbursed_amt
    from hsa_distribution_lines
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
from clinical_encounters ce
left join doc_flags df on df.encounter_id = ce.id
left join alloc_totals at on at.encounter_id = ce.id;

-- ============================================================
-- 7. INDEXES
-- ============================================================
create index idx_encounters_hh_year_date on clinical_encounters (household_id, plan_year, service_date desc);
create index idx_encounters_hh_claim on clinical_encounters (household_id, claim_id) where claim_id is not null;
create index idx_payments_hh_date on payment_transactions (household_id, payment_date desc);
create index idx_allocations_payment on payment_allocations (payment_id);
create index idx_allocations_encounter on payment_allocations (encounter_id);
create index idx_dist_lines_alloc on hsa_distribution_lines (allocation_id);
create index idx_docs_encounter on encrypted_documents (encounter_id) where encounter_id is not null;
create index idx_docs_payment on encrypted_documents (payment_id) where payment_id is not null;
create index idx_inbox_hh_pending on pending_inbox (household_id, status) where status = 'pending';
create index idx_metrics_user_cat_date on longitudinal_metrics (user_id, category, recorded_date desc);

-- ============================================================
-- 8. ROW-LEVEL SECURITY (RLS) & STORAGE BUCKET POLICIES
-- ============================================================
alter table households enable row level security;
alter table household_members enable row level security;
alter table user_security_profile enable row level security;
alter table user_vault_passkeys enable row level security;
alter table connected_portals enable row level security;
alter table insurance_plans enable row level security;
alter table clinical_encounters enable row level security;
alter table payment_transactions enable row level security;
alter table payment_allocations enable row level security;
alter table hsa_distributions enable row level security;
alter table hsa_distribution_lines enable row level security;
alter table encrypted_documents enable row level security;
alter table pending_inbox enable row level security;
alter table longitudinal_metrics enable row level security;
alter table local_ai_insights enable row level security;

-- Per-user policies
create policy "own_security_profile" on user_security_profile
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own_vault_passkeys" on user_vault_passkeys
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own_household_memberships" on household_members
  for select using (auth.uid() = user_id);

-- Households: members can SELECT/UPDATE; only owners can DELETE; INSERT goes through create_household_with_profile RPC
create policy "hh_select" on households
  for select using (public.is_household_member(id));
create policy "hh_update" on households
  for update using (public.is_household_member(id)) with check (public.is_household_member(id));
create policy "hh_delete_owner_only" on households
  for delete using (public.is_household_owner(id));

-- Household-scoped data tables
create policy "hh_access_portals" on connected_portals
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_plans" on insurance_plans
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_encounters" on clinical_encounters
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_payments" on payment_transactions
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_allocations" on payment_allocations
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_distributions" on hsa_distributions
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_dist_lines" on hsa_distribution_lines
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_documents" on encrypted_documents
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_inbox" on pending_inbox
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_metrics" on longitudinal_metrics
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy "hh_access_insights" on local_ai_insights
  for all using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));

-- Private Storage Bucket ('phi-vault'): object path convention '<household_id>/<document_id>.enc'
-- Requires bucket 'phi-vault' created with public = false
create policy "hh_storage_select" on storage.objects
  for select using (
    bucket_id = 'phi-vault'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );
create policy "hh_storage_insert" on storage.objects
  for insert with check (
    bucket_id = 'phi-vault'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );
create policy "hh_storage_update" on storage.objects
  for update using (
    bucket_id = 'phi-vault'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  ) with check (
    bucket_id = 'phi-vault'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );
create policy "hh_storage_delete" on storage.objects
  for delete using (
    bucket_id = 'phi-vault'
    and public.is_household_member((storage.foldername(name))[1]::uuid)
  );
```

---

## 4. Upload Strategy, Ingestion & Local AI Architecture

### 4.1 Direct Encrypted Uploads (No Vercel Blob Required)
* **PWA Uploads (Desktop & iPhone):** The browser generates `document_id` (`crypto.randomUUID()`), encrypts the file (`AES-256-GCM` with AAD `"phi-vault:<document_id>"`), and uploads the `.enc` blob directly to Supabase Private Storage (`phi-vault/<household_id>/<document_id>.enc`) via a signed upload URL. Bypasses Vercel's 4.5 MB serverless body limit completely.
* **iOS Shortcut Uploads (`/api/inbox/upload`):** Rate-limited and hard-capped at 4 MB. Shortcuts resize photos (~1600px JPEG, ~200 KB) before posting. Larger PDFs (>4 MB) from iPhone upload via the Mobile PWA directly to Supabase Storage.

### 4.2 5-Stage Document Normalization, Routing, Reconciliation & Gated Local AI
* **Local Ollama Setup (`localhost:11434`):** Tuned for 4 GB VRAM hardware (`qwen2.5vl:3b` / `gemma3:4b` or opt-out offline mode). Electron injects local Ollama CORS headers automatically; browser deployments set `OLLAMA_ORIGINS`.
* **Why Deterministic Geometry + Accounting Solver Leads (and AI Follows):** Small 3B–4B local LLMs excel at semantic labeling (clinical category, unstructured OCR text) but fail at 2D table alignment, rotated PDF streams, and multi-column arithmetic. Every uploaded document therefore runs through **five sequential stages** (detailed in **Section 7**):
  1. **Stage 1 — Spatial PDF & Multi-Page OCR Normalizer (`src/lib/ai/pdfExtract.ts`):** Un-rotates per-item 2D affine matrices (`[a, b, c, d, tx, ty]` + `page.rotate`) into upright visual `(x, y)` coordinates, deduplicates synthetic-bold overprinted glyphs (`Δx, Δy < 1.5 pt`), and runs multi-page OCR (`tesseract.js`, up to 8 pages) on low-text-density pages.
  2. **Stage 2 — 5-Way Document Intent Router (`src/lib/import/fileDetector.ts` & `src/lib/ai/eobParser.ts`):** Routes files *before* field parsing into `plan_document`, `eob_claims` (single, multi-claim, or annual summary), `payment_receipt`, `provider_statement`, or `premium_statement` (`category = 'premium'`, `hsa_eligible = false`).
  3. **Stage 3 — Header-Bound Table & Template Extractor (`src/lib/ai/eobParser.ts` & `src/lib/simulator/planDocParser.ts`):** Maps table cells to detected column headers (e.g., Premera 8-column vs. Regence 7-column where `Copay/coinsurance` is combined and column 7 is `What you may owe`), parses all 6 clinical/portal payment receipt templates, and merges SBC + Policy Booklet pairs onto a single `(plan_year, carrier)` plan record.
  4. **Stage 4 — Financial Constraint Solver & Ledger Reconciler (`src/lib/ai/eobValidation.ts` & `src/lib/vault/visitMatcher.ts`):** Verifies summary totals against `SUM(Line Items)` and printed control totals; handles `$0` denied/duplicate claims (e.g., remark `LDD`) without false `Billed - Discount` derivation; resolves claim-adjustment lineage (`E...00` → `Reprocessed Claim ID: E...01`); runs bounded subset-sum matching to link bundled portal receipts across multiple unpaid encounters; auto-banks front-desk counter copays & Rx fills at Grade B (`AUTO-COPAY:<claim_id>`, upgradable in-place to Grade A when a thermal receipt arrives); and sanitizes incomplete optional sub-breakdowns (`Ded / Co-Ins / Copay`) to `null` so balanced claims never fail auto-commit.
  5. **Stage 5 — Gated Local AI Semantic Pass (`src/lib/ai/ollama.ts`):** Locks all deterministically verified dollar amounts and dates so Ollama can never overwrite or half-fill balanced accounting; invokes Ollama strictly for missing semantic fields or unstructured OCR scans.

### 4.3 Clinical, Payer & HealthKit Sync
* **Primary Path (Day One):** Regence Claims CSV export + EOB PDF drop + MyChart PDF/record drop + iPhone Inbox.
* **Apple HealthKit Shortcuts:** Verify available native metrics on iPhone (VO2Max, Resting HR, HRV, Workouts/Distance) → `POST` to `/api/inbox/healthkit`.
* **Optional Phase 4 FHIR R4 Sync:**
  * **Epic Standalone Launch (Public PKCE `S256`):** Presets for Swedish/Providence WA (`https://haikuwa.providence.org/fhirproxy/api/FHIR/R4`), Virginia Mason Franciscan Health / CommonSpirit (`https://epicproxy.et1482.epichosted.com/APIProxyPRD/api/FHIR/R4`), and Epic Sandbox (`https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4`), requesting `launch/patient openid fhirUser patient/Patient.read patient/Encounter.read patient/Observation.read`.
  * **Unified HTTPS Redirect Interception (Desktop & Web):** Both Web and Electron Desktop send the canonical HTTPS `redirect_uri` (`https://healthledger-vault.vercel.app/portals/callback`) so Epic production never rejects `http://localhost`. In Electron (`desktop/main.cjs`), portal login opens in a dedicated child `BrowserWindow`; upon redirect to the HTTPS callback URL, Electron intercepts `will-redirect` / `will-navigate`, closes the pop-up, and forwards `?code=&state=` to the local `http://localhost:<port>/portals/callback` while exchanging the token using the original HTTPS `redirect_uri`.
  * **Encrypted Patient Context & Scoped Queries:** The OAuth token response's `patient` ID is client-side encrypted alongside `access_token` inside `connected_portals.access_token_encrypted` (backwards-compatible v1 JSON envelope) and passed as `patient=<fhir_patient_id>` on Epic `Encounter`, `Observation`, and CARIN Blue Button `ExplanationOfBenefit` sync requests.
  * **Payer CARIN Blue Button R4:** Regence Washington ACA & Premera Blue Cross `ExplanationOfBenefit` auto-stubbing that surfaces "Missing EOB PDF" reminders until the PDF is archived.

---

## 5. Backup Plan (Zero-Decrypt Ciphertext Export → OneDrive) & Core Features

### 5.1 OneDrive-Ready Encrypted Vault Backup Plan
Backups **never decrypt your PHI**:
1. **Export (`HealthLedger_Backup_YYYY-MM-DD.hlvault.zip`):**
   * Packages `manifest.json` (schema version, timestamp, record counts, integrity hashes), `database.json` (all household rows **as-is, still encrypted**, plus wrapped DEK & Argon2id KDF parameters), and `blobs/<document_id>.enc` (all opaque `.enc` files **as-is** from `phi-vault`).
   * Save directly into your **OneDrive** folder (e.g., `OneDrive/Backups/HealthLedger/`). OneDrive never sees plaintext PHI, and you get OneDrive's version history + cloud redundancy for free.
2. **Backup Reminder & Restore Drill:**
   * Exporting updates `households.last_backup_at`. The dashboard displays **"Days since last backup"** (amber > 30 days, red > 90 days).
   * Built-in **"Verify Backup"** button lets you drop any `.hlvault.zip` into the app, enter your Master Passphrase or Recovery Key, and confirm that a random sample of DB rows and `.enc` blobs decrypt cleanly.
   * Built-in **"Restore from Backup"** replays `database.json` and `blobs/*.enc` into a fresh Supabase project if ever needed.
3. **Separate IRS Audit Bundle (`JSZip`):**
   * Strictly separate from backups: decrypts only the selected tax year / distribution's proof PDFs + CSV summary ledger on demand for IRS Pub 969 audits or Form 8889 filing.

### 5.2 Operational Safeguards & Core Workflows
* **Supabase Free-Tier Keepalive:** Vercel Cron/Schedule hits `/api/health/keepalive` every 3 days (authorized via `CRON_SECRET`) to execute a minimal query so Supabase never auto-pauses.
* **HSA Audit & Substantiation Engine:** Net `hsa_reimbursable_remaining` derived automatically across payments, refunds, direct HSA payments, partial `hsa_distribution_lines`, `hsa_eligible`, and `taken_as_itemized_deduction`, with warnings for `service_date < hsa_establishment_date`, `premium` eligibility, or unreconciled distribution totals.
* **Annual ACA / Employer Plan Simulator:** Models net annual cost: `12 * (monthly_premium - estimated_monthly_aptc) - employer_hsa_seed + simulated_claims`, pricing `is_preventive = true` encounters at \$0 pre-deductible.

---

## 6. Phased Implementation Roadmap (Quota-Friendly)

*Before scaffolding Phase 1, verify current stable Next.js and `@supabase/ssr` / `@supabase/supabase-js` versions.*

* **Phase 1 — Core Vault, Ledger, Audit Export & OneDrive Ciphertext Backup (MVP):**
  * Next.js PWA scaffold + nonce-based CSP middleware + Supabase schema, `create_household_with_profile` RPC, views, constraint triggers, RLS + Storage policies, `/api/health/keepalive`.
  * Standard Supabase Email/Password Auth + Argon2id (WASM) Master Passphrase + 6-word Diceware generator + Envelope Encryption (AES-GCM + AAD + DEK-HMAC) + Printable Recovery Key.
  * Encounters (`is_preventive`, expense-level HSA flags), Payments/Refunds, Allocations, `hsa_distributions` + `hsa_distribution_lines`, derived Substantiation Grade dashboard.
  * Encrypted Document Vault (direct signed upload, inline viewer), `JSZip` IRS Audit Export, and **OneDrive Ciphertext Backup + Verify/Restore Drill + "Days since last backup" badge**.
* **Phase 1.5 — Passkey / Face ID Vault Unlock:**
  * WebAuthn PRF enrollment (`user_vault_passkeys`) for one-tap Face ID unlock on iPhone (and compatible Edge/Windows Hello devices), with automatic Master Passphrase fallback.
* **Phase 2 — Local AI Processing Queue & iPhone Capture:**
  * Rate-limited `/api/inbox/upload` (4 MB cap) + iOS Shortcut setup guide, Unified Import Files (`/import`) queue UI with `pdfjs-dist` + Local Ollama/OCR + EOB arithmetic validation, Local AI Settings panel, Claims CSV & Legacy Excel importer.
* **Phase 3 — ACA Plan Simulator, HealthKit & Local AI Insights:**
  * Plan Simulator (with `estimated_monthly_aptc` & `is_preventive`), `/api/inbox/healthkit`, encrypted `longitudinal_metrics` trend charts, and Local Ollama Health Insight reports.
* **Phase 4 — Swedish/Providence & Regence FHIR R4 Sync:**
  * Epic SMART on FHIR R4 + Regence Washington ACA CARIN Blue Button R4 (additive automation on top of Phase 2's proven CSV/PDF path).
* **Phase 5 — Spatial PDF Normalization, 5-Way Document Routing & Ledger Reconciliation Engine (v4.1):**
  * Full architectural upgrade driven by multi-year real-world document edge cases and ledger reconciliation rules documented in **Section 7**.

---

## 7. Ingestion Architecture Post-Mortem: Assumptions, Failure Classes, Domain Rules & Implementation Plan (v4.1)

> **Purpose of this section:** Codifies the engineering failure classes and domain reconciliation rules uncovered when testing the v0.1.6 ingestion pipeline against multi-year EOBs, annual claim summaries, plan SBC/Policy PDFs, historical HSA Save-It spreadsheets, multi-page scanned bills, and payment receipts. All examples below are synthetic and anonymized.

### 7.1 Previous Assumptions (What v4 Originally Assumed — and Why They Broke)

1. **Upright, clean PDF text streams:** Assumed `pdfjs-dist` raw `(transform[4], transform[5])` coordinates always represent upright left-to-right lines without rotated pages or synthetic-bold glyph overprinting.
2. **Single-page scanned documents:** Assumed rendering only **Page 1** (`renderPdfPageToPngBlob(..., pageNumber = 1)`) was sufficient for scanned PDFs.
3. **Every non-plan PDF is an Encounter (`clinical_encounters`):** Assumed almost all uploaded PDFs belong in `parseEobOrBillText` -> `clinical_encounters`, treating payment receipt routing as a narrow single-carrier edge case.
4. **Universal 8-column positional `$` indexing:** Assumed EOB detail and `Total` rows always match an 8-column layout (`[0] Billed, [1] Discount, [2] Allowed, [3] Not Covered, [4] Ded, [5] Co-Ins, [6] Copay, [7] Plan Paid`).
5. **Unverified 3B/4B LLM numeric merging:** Assumed running a 3B/4B local LLM on every document and merging `det.field ?? ai.field` could safely fill blanks without polluting balanced deterministic math.
6. **Hard-blocking optional sub-breakdowns:** Assumed any non-null value in `deductible_applied`, `coinsurance_applied`, or `copay_applied` requires `Ded + Co-Ins + Copay == Patient Responsibility` as a hard auto-commit gate—even though neither HSA substantiation nor `planSimulator.ts` uses those three columns.
7. **`Allowed = Billed - Discount` always holds when `Allowed` is missing:** Assumed zero discount implies `Allowed == Billed`, ignoring denied/duplicate claims where `Billed > 0`, `Discount = $0`, `Allowed = $0`, `Paid = $0`, and `Patient Responsibility = $0`.
8. **Separate electronic receipts exist for every paid visit:** Assumed `Grade B` requires `has_itemized_receipt = true` and `hsa_reimbursable_remaining` only accrues when a separate payment receipt exists—ignoring front-desk counter copays, pharmacy fills, and historical custodian Save-It records.
9. **Any spreadsheet with `'Claim ID'` is an unpaid insurance export:** Assumed `'Claim ID'` in `.xlsx`/`.csv` headers means unpaid EOB claims (`net_paid = $0`), misclassifying historical HSA "Save-It" reimbursement ledgers (`Amount Available`).

---

### 7.2 Failure Classes & Root Causes (v0.1.6 → Phase 5)

| # | Document Class | Observed Failure / Symptom | Root Cause in v0.1.6 Code |
|---|---|---|---|
| **E1** | **Rotated Multi-Page EOBs** | UI threw `Patient Responsibility != Ded + Co-Ins + Copay` and missed all Page 2 line items & remarks. | Carrier prints Page 1 upright (summary only) and rotates Page 2's detail table **90° CCW** (`transform = [0, b, -c, 0, x, y]`). `reconstructPageTextWithLayout()` ignored `transform[1..2]` and sorted by raw PDF `y`, slicing vertically down columns. |
| **E2** | **Duplicate / Denied EOBs** (`Remark LDD`) | `Allowed != Insurance Paid ($0.00) + Patient Responsibility ($0.00)`. | Detail page explicitly printed `Allowed $0.00, Paid $0.00, Resp $0.00` (`LDD: Duplicate claim`). Because rotated Page 2 failed to parse, `eobParser.ts` fell back to `Allowed = Billed - Discount`. |
| **E3** | **Synthetic-Bold & 7-Column EOBs** | Exact **2x** breakdown errors (`copay + coinsurance == 2x patient_responsibility`), fused `"Provider"` labels, and missed multi-claim EOBs. | **(a)** Carrier simulates bold text by overprinting identical strings **4x at sub-pixel offsets**, breaking `/Claim\s+ID\s*:/` splitting. **(b)** 7-column `TOTAL FOR ALL CLAIMS` rows end in `[5] Copay/coinsurance` and `[6] What you may owe`; 8-column indexing mapped `[6]` into `copay_applied` on top of `coinsurance_applied`. |
| **E4** | **Annual Claims Summary Exports** | Pharmacy/vaccine claims failed with `Allowed ($0.00) != Paid + Resp`; cross-file overlap with monthly EOBs. | Rx blocks print `Your discounted rate: $0.00` while `Amount we paid > $0`. Adjustment claims supersede originals via `00` → `01` claim ID suffixes (`Reprocessed Claim ID`). |
| **E5** | **Digital Payment Receipts & Statements** | Receipts failed EOB extraction or parsed `"Trace number: ..."` as Payee and missed Date. | POS/portal payment receipts across multiple templates (`Payment Complete`, `Receipt Patient Copy`, `Transaction Approved`, `Paytype: CREDIT CARD`, `Enterprise Payment Receipt`, `Thank you for your payment`) are payment proofs, **not** EOBs. Multi-patient statements require isolating the tracked member's share. |
| **E6** | **Multi-Page Scanned PDFs** | Pages 2+ silently ignored during OCR/Vision. | `DocumentInboxPanel.tsx` hardcoded `renderPdfPageToPngBlob(item.fileBytes, 1, 1.75)` instead of iterating across scanned pages. |
| **E7** | **Plan PDFs & Historical Save-It Spreadsheets** | SBC & Policy Booklets returned `isLikelyPlanDocument = false`; family vs. individual deductibles swapped; copay bleed; Save-It `.xlsx` routed as unpaid claims. | `fileDetector.ts` vetoed plan docs when `"explanation of benefits"` appeared in a glossary. `planDocParser.ts` scanned too far past copay rows. `detectSpreadsheetMode()` prioritized `'Claim ID'` over `'Amount Available'`. |

---

### 7.3 Core Domain & Reconciliation Learnings (Ledger Rules)

1. **Every Document Proves a Distinct Accounting Role:**
   * **EOB (`eob_claims` → `clinical_encounters`, `doc_type = 'eob'`):** Authoritative for `claim_id`, `service_date`, `billed_amount`, `allowed_amount`, `insurance_paid`, and `patient_responsibility`. Does not by itself prove cash payment (except under the counter-copay or user standing-rule workflows below).
   * **Payment Receipt (`payment_receipt` → `payment_transactions` + `payment_allocations`, `doc_type = 'payment_proof'`):** Authoritative for cash `total_paid`, `payment_date`, card network/last-4, and transaction/reference serials. Never creates a duplicate encounter when a matching visit exists.
   * **Provider Statement (`provider_statement` → `doc_type = 'itemized_receipt'`):** Proves itemized charges and balance billed; links to existing encounter (or creates an encounter awaiting payment/EOB if out-of-network/dental), creating a payment **only** if the statement itself documents a completed patient payment (`$0.00` balance after recorded payment) or the user marks the balance paid.
   * **Insurance Premium Notice (`premium_statement` → `category = 'premium'`, `hsa_eligible = false`):** Never enters the HSA reimbursable bank. Advance year-end binder payments with an unstated coverage period are flagged for 1-click coverage-year confirmation rather than guessed.
   * **Plan SBC & Policy Booklet (`plan_document` → `insurance_plans`):** Pairs SBC (`sbc_storage_path`) and full Policy Booklet (`benefit_booklet_storage_path`) onto a single `(plan_year, carrier_name)` plan record for `/simulator` comparison and HDHP eligibility proof.

2. **Counter Copays vs. Post-Visit Electronic Billing (Real-World Payment Habit):**
   * Front-desk check-in copays (`copay_applied > 0`) and pharmacy prescriptions (`category = 'rx'` with `patient_responsibility > 0`) are paid at the counter on `service_date` and rarely produce follow-up email receipts.
   * By contrast, deductible and coinsurance balances (`copay_applied == 0` or `null`) generate post-visit electronic bills and email receipts weeks later.
   * **Rule:** When an EOB has `copay_applied > 0` (for the copay portion, or full responsibility if pure copay) or `category = 'rx'` with `patient_responsibility > 0` and no matching receipt exists yet, auto-create a tagged counter-payment (`receipt_serial = 'AUTO-COPAY:<claim_id>'`, `payment_date = service_date`, provenance note in `notes`) so it banks at **Grade B** immediately. If a real scanned thermal receipt later matches that visit, **upgrade/replace the `AUTO-COPAY` transaction in-place** (attaching `payment_proof` and promoting **Grade B → Grade A** with zero double-counting). Post-visit deductible/coinsurance EOBs wait for their email receipt by default, with a 1-click **"Mark Paid (Standing Rule — No Receipt)"** action for older settled balances.

3. **Precedence, Correlation & Reconciliation Invariants:**
   * **Printed Date Beats Filename Date:** Always extract the date printed inside the document; filename dates are last-resort fallbacks only when no printed date exists.
   * **Control-Total Verification & Claim Lineage:** On multi-claim exports printing a `Financial totals` summary, verify `SUM(non-superseded claims) == printed control total`. Track claim lineage across both explicit `Original/Adjusted/Reprocessed Claim ID` fields **and** carrier suffix increments (`E10020030000` superseded by `E10020030001`), and merge Annual Summary rows idempotently with individual EOB PDFs by `claim_id`.
   * **Subset-Sum Matching for Bundled Receipts:** Un-itemized portal receipts match deterministically when a unique subset of 2–5 unpaid encounters for the same provider system (`service_date <= payment_date`) sums to `total_paid` within `±$0.01`, splitting `payment_allocations` across each matched encounter. The same subset-sum identity prevents double-counting manual spreadsheet rows against bundled receipts.
   * **Check-In Copay Overpayments:** When a same-day check-in receipt exceeds final EOB responsibility, link the receipt to that visit (`receipt governs cash paid; final EOB governs responsibility`) and record the overpayment discrepancy in `notes`.
   * **Household Member Filtering:** Multi-patient statements/receipts must detect distinct patient names per line item and isolate the tracked member's share (or pause for review with an explicit per-patient split notice).
   * **Substantiation Grades (Aligned with IRS Pub 969 Practical Audit Tiers):**
     * **Grade A:** EOB or Itemized Receipt **plus** Payment Proof (`has_payment_proof = true`), and LMN if `lmn_required = 'yes'`.
     * **Grade B:** Single authoritative document class attached (EOB only, Payment Proof only, Itemized Receipt only, or Custodian Save-It historical backfill), provided `lmn_required <> 'yes'` (or LMN is attached).
     * **Grade C:** Unsubstantiated manual entry with zero documents attached (or missing required LMN).

---

### 7.4 Implementation Architecture (Completed in Phase 5)

1. **Database View Alignment (`supabase/migrations/0003_refine_substantiation_grades.sql` & `src/lib/hsa/substantiation.ts`):**
   * Updated `v_encounter_substantiation` and client-side mirrors to use the refined Grade A / B / C logic.
2. **Stage 1 — Spatial PDF & Multi-Page OCR Normalizer (`src/lib/ai/pdfExtract.ts`):**
   * Un-rotates per-item reading angles from `transform[0..3]` + `page.rotate` into canonical upright page coordinates.
   * Deduplicates synthetic-bold overprinted glyphs (`Δx < 1.5, Δy < 1.5`) and prevents zero-gap punctuation/label fusion.
   * Adds `extractMultiPageOcrFromPdfBytes(bytes, { maxPages: 8 })` for multi-page scanned PDFs.
3. **Stage 2 — 5-Way Document Router & Plan/Spreadsheet Detection (`src/lib/import/fileDetector.ts`, `src/lib/simulator/planDocParser.ts`, `src/lib/import/legacyExcel.ts`):**
   * Prevents glossary mentions of `"Explanation of Benefits"` from vetoing plan documents; disambiguates individual vs. family deductibles/OOP max and row-bounded copays; merges SBC + Policy Booklets onto a single plan row.
   * Detects `'hsa_save_it'` spreadsheets (`Amount Available` / `Unreimbursed` / `Save It`), importing paired historical backfill rows + out-of-pocket payments with subset-sum deduplication against uploaded receipts.
4. **Stage 3 — Header-Bound EOB, Receipt & Statement Parsers (`src/lib/ai/eobParser.ts`):**
   * Supports 8-column and 7-column EOB schemas, multi-claim splitting, Annual Summary Rx discounted-rate normalization and control-total verification, 6+ payment receipt templates, `parseProviderStatementText` (with multi-patient filtering), `parsePremiumStatementText`, and `parseHsaSaveItSummaryText`.
5. **Stage 4 & 5 — Financial Constraint Solver, Lineage/Subset-Sum Matcher, Counter-Copay Lifecycle & Gated Ollama (`src/lib/ai/eobValidation.ts`, `src/lib/vault/visitMatcher.ts`, `src/components/import/DocumentInboxPanel.tsx`, `/encounters`, `/hsa`):**
   * Protects `$0` duplicate/denied (`LDD`) claims, sanitizes incomplete optional sub-breakdowns to `null`, gates Stage 5 Ollama behind OCR + deterministic routing/math, resolves `00 -> 01` claim lineage, matches bundled receipts via bounded subset-sum, and supports `AUTO-COPAY:<claim_id>` Grade B → Grade A in-place upgrades + 1-click **"Mark Paid (No Receipt Saved)"**.
