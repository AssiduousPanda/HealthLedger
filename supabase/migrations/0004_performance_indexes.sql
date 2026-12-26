-- Add covering indexes for household_id and foreign key lookups flagged by Supabase performance advisors.
-- In particular, idx_metrics_hh_date_id accelerates paginated longitudinal_metrics reads (20k+ rows).

create index if not exists idx_metrics_hh_date_id
  on public.longitudinal_metrics (household_id, recorded_date desc, id asc);

create index if not exists idx_metrics_encounter_id
  on public.longitudinal_metrics (encounter_id)
  where encounter_id is not null;

create index if not exists idx_encrypted_documents_hh
  on public.encrypted_documents (household_id);

create index if not exists idx_hsa_distributions_hh
  on public.hsa_distributions (household_id);

create index if not exists idx_hsa_distribution_lines_hh
  on public.hsa_distribution_lines (household_id);

create index if not exists idx_hsa_distribution_lines_dist
  on public.hsa_distribution_lines (distribution_id);

create index if not exists idx_insurance_plans_hh
  on public.insurance_plans (household_id);

create index if not exists idx_payment_allocations_hh
  on public.payment_allocations (household_id);

create index if not exists idx_payment_transactions_refund
  on public.payment_transactions (refund_of_payment_id)
  where refund_of_payment_id is not null;

create index if not exists idx_connected_portals_hh
  on public.connected_portals (household_id);

create index if not exists idx_connected_portals_user
  on public.connected_portals (user_id);

create index if not exists idx_local_ai_insights_hh
  on public.local_ai_insights (household_id);

create index if not exists idx_local_ai_insights_user
  on public.local_ai_insights (user_id);

create index if not exists idx_encounters_clinical_portal
  on public.clinical_encounters (clinical_portal_id)
  where clinical_portal_id is not null;

create index if not exists idx_encounters_payer_portal
  on public.clinical_encounters (payer_portal_id)
  where payer_portal_id is not null;

create index if not exists idx_household_members_user
  on public.household_members (user_id);

create index if not exists idx_pending_inbox_uploaded_by
  on public.pending_inbox (uploaded_by);

create index if not exists idx_user_security_profile_hh
  on public.user_security_profile (default_household_id);

create index if not exists idx_user_vault_passkeys_user
  on public.user_vault_passkeys (user_id);
