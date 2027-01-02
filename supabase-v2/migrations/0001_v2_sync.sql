-- HealthLedger Vault v2 — Hardened 5-Table Supabase Sync Migration (SPEC-v2.md §6.5)
-- Built-in pg_catalog.sha256() is used below (zero pgcrypto / extensions schema dependency).
grant usage on schema public to authenticated;

-- SETUP REQUIREMENT: Disable public signups (enable_signup = false) in Supabase Auth
-- immediately after creating the owner account!

create table public.households (
  id uuid primary key,
  latest_seq bigint not null default 0,
  latest_command_hash text not null,
  keyring_version int not null default 1,
  keyring_json jsonb not null,
  inbox_pubkey_x25519 text not null,
  updated_at timestamptz default now()
);

create table public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  primary key (household_id, user_id)
);

create table public.vault_commands (
  household_id uuid not null references public.households(id) on delete cascade,
  seq bigint not null,
  command_id uuid not null,
  prev_command_hash text not null,
  envelope_sha256 text not null,
  envelope_b64 text not null,
  created_at timestamptz default now(),
  primary key (household_id, seq),
  unique (household_id, command_id)
);

create table public.vault_checkpoints (
  household_id uuid not null references public.households(id) on delete cascade,
  checkpoint_id uuid not null,
  seq bigint not null,
  command_chain_hash text not null,
  storage_path text not null,
  sha256_hex text not null,
  byte_size bigint not null,
  created_at timestamptz default now(),
  primary key (household_id, checkpoint_id)
);

create table public.pending_inbox (
  id uuid primary key,
  household_id uuid not null references public.households(id) on delete cascade,
  storage_path text not null,
  padded_byte_size bigint not null,
  status text not null default 'pending' check (status in ('pending','processed','dismissed')),
  created_at timestamptz default now()
);

create or replace function public.is_household_member(target_hh uuid)
returns boolean language sql security definer stable set search_path = '' as $$
  select exists (select 1 from public.household_members where household_id = target_hh and user_id = (select auth.uid()));
$$;

-- R3-B1 & R5 FIX: Strict single-household-per-project claim RPC (blocks second user AND second household id!)
create or replace function public.bootstrap_household(
  p_id uuid, p_genesis text, p_keyring jsonb, p_inbox_pk text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  lock table public.households in exclusive mode;
  if (select auth.uid()) is null then raise exception 'ACCESS_DENIED'; end if;
  if exists (select 1 from public.households where id <> p_id) then
    raise exception 'PROJECT_ALREADY_CLAIMED';
  end if;
  if exists (select 1 from public.households where id = p_id) then
    if not public.is_household_member(p_id) then
      raise exception 'PROJECT_ALREADY_CLAIMED';
    end if;
    return;
  end if;
  insert into public.households(id, latest_command_hash, keyring_json, inbox_pubkey_x25519)
  values (p_id, p_genesis, p_keyring, p_inbox_pk);
  insert into public.household_members(household_id, user_id) values (p_id, (select auth.uid()));
end;
$$;

-- R3-B1 FIX: Optimistic keyring update RPC (prevents direct latest_seq mutation!)
create or replace function public.update_keyring(
  p_id uuid, p_expected int, p_keyring jsonb
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_household_member(p_id) then raise exception 'ACCESS_DENIED'; end if;
  update public.households
  set keyring_json = p_keyring,
      inbox_pubkey_x25519 = coalesce(nullif(p_keyring->>'inboxPubKeyX25519B64', ''), inbox_pubkey_x25519),
      keyring_version = p_expected + 1,
      updated_at = now()
  where id = p_id and keyring_version = p_expected;
  if not found then raise exception 'KEYRING_VERSION_CONFLICT'; end if;
end;
$$;

create or replace function public.push_vault_commands(
  p_household_id uuid,
  p_commands jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hh public.households%rowtype;
  v_cmd jsonb;
  v_existing public.vault_commands%rowtype;
  v_raw bytea;
  v_actual_sha text;
  v_hdr_hh bytea;
  v_hdr_cmd bytea;
  v_next_seq bigint;
  v_last_hash text;
  v_accepted int := 0;
begin
  if not public.is_household_member(p_household_id) then raise exception 'ACCESS_DENIED'; end if;
  if jsonb_typeof(p_commands) <> 'array' or jsonb_array_length(p_commands) > 100 then
    raise exception 'INVALID_COMMAND_BATCH_SIZE';
  end if;

  select * into v_hh from public.households where id = p_household_id for update;
  if not found then raise exception 'HOUSEHOLD_NOT_FOUND'; end if;

  v_next_seq := v_hh.latest_seq;
  v_last_hash := v_hh.latest_command_hash;

  for v_cmd in select * from jsonb_array_elements(p_commands) order by (value->>'seq')::bigint asc
  loop
    v_raw := decode(v_cmd->>'envelope_b64', 'base64');
    if octet_length(v_raw) < 68 or octet_length(v_raw) > 1048576 then
      raise exception 'INVALID_ENVELOPE_SIZE';
    end if;
    if substring(v_raw from 1 for 4) <> '\x484c5632'::bytea
       or get_byte(v_raw, 4) <> 2 or get_byte(v_raw, 5) <> 1 then
      raise exception 'INVALID_HLV2_HEADER';
    end if;
    v_hdr_hh  := decode(replace(p_household_id::text, '-', ''), 'hex');
    v_hdr_cmd := decode(replace((v_cmd->>'command_id')::uuid::text, '-', ''), 'hex');
    if substring(v_raw from 9 for 16) <> v_hdr_hh or substring(v_raw from 25 for 16) <> v_hdr_cmd then
      raise exception 'ENVELOPE_IDENTITY_MISMATCH';
    end if;

    v_actual_sha := encode(pg_catalog.sha256(v_raw), 'hex');
    if v_actual_sha <> lower(v_cmd->>'envelope_sha256') then
      raise exception 'ENVELOPE_HASH_MISMATCH';
    end if;

    select * into v_existing from public.vault_commands
    where household_id = p_household_id and command_id = (v_cmd->>'command_id')::uuid;

    if found then
      if v_existing.envelope_sha256 <> v_actual_sha or v_existing.seq <> (v_cmd->>'seq')::bigint then
        raise exception 'COMMAND_ID_PAYLOAD_MISMATCH';
      end if;
    else
      if (v_cmd->>'seq')::bigint <> v_next_seq + 1 or (v_cmd->>'prev_command_hash') <> v_last_hash then
        raise exception 'HASH_OR_SEQ_CONFLICT:latest_seq=%,latest_hash=%', v_next_seq, v_last_hash;
      end if;

      insert into public.vault_commands (
        household_id, seq, command_id, prev_command_hash, envelope_sha256, envelope_b64
      ) values (
        p_household_id, (v_cmd->>'seq')::bigint, (v_cmd->>'command_id')::uuid,
        v_cmd->>'prev_command_hash', v_actual_sha, v_cmd->>'envelope_b64'
      );

      v_next_seq := (v_cmd->>'seq')::bigint;
      v_last_hash := v_actual_sha;
      v_accepted := v_accepted + 1;
    end if;
  end loop;

  update public.households
  set latest_seq = v_next_seq, latest_command_hash = v_last_hash, updated_at = now()
  where id = p_household_id;

  return jsonb_build_object('latest_seq', v_next_seq, 'latest_command_hash', v_last_hash, 'accepted', v_accepted);
end;
$$;

revoke all on function public.is_household_member(uuid), public.bootstrap_household(uuid, text, jsonb, text),
  public.update_keyring(uuid, int, jsonb), public.push_vault_commands(uuid, jsonb) from public, anon;
grant execute on function public.is_household_member(uuid), public.bootstrap_household(uuid, text, jsonb, text),
  public.update_keyring(uuid, int, jsonb), public.push_vault_commands(uuid, jsonb) to authenticated;

revoke all on table public.households, public.household_members, public.vault_commands,
  public.vault_checkpoints, public.pending_inbox from public, anon;
-- households, household_members, and vault_commands are SELECT-only directly (all writes go via RPC!).
-- vault_checkpoints and pending_inbox intentionally allow RLS-enforced (is_household_member) client writes.
grant select on table public.households, public.household_members, public.vault_commands to authenticated;
grant select, insert, delete on table public.vault_checkpoints to authenticated;
grant select, insert, update, delete on table public.pending_inbox to authenticated;

alter table public.households        enable row level security;
alter table public.household_members enable row level security;
alter table public.vault_commands    enable row level security;
alter table public.vault_checkpoints enable row level security;
alter table public.pending_inbox     enable row level security;

create policy hh_member_select on public.households for select to authenticated using (public.is_household_member(id));
create policy mem_select_self  on public.household_members for select to authenticated using (user_id = (select auth.uid()));
create policy cmd_member_read  on public.vault_commands for select to authenticated using (public.is_household_member(household_id));
create policy chk_member_all   on public.vault_checkpoints for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy inbox_member_all on public.pending_inbox for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));

-- Private Storage Bucket ('phi-vault', public = false)
insert into storage.buckets (id, name, public)
values ('phi-vault', 'phi-vault', false)
on conflict (id) do update set public = false;

-- Paths: <hh>/blobs/<2ch>/<uuid>.enc | <hh>/checkpoints/<chk>.enc | <hh>/inbox/<id>.enc | <hh>/secrets/desktop_secrets.enc
-- Crash-safe CASE WHEN prevents 22P02 ::uuid cast errors on malformed or non-UUID folder paths.
create policy phi_member_all on storage.objects for all to authenticated
  using (
    case
      when bucket_id = 'phi-vault'
       and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_household_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  )
  with check (
    case
      when bucket_id = 'phi-vault'
       and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_household_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );
