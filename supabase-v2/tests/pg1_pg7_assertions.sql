-- HealthLedger Vault v2 — 44-Assertion Postgres 16.16 RLS, RPC & Storage Verification (PG1-PG7)
-- Run transactionally against a fresh Supabase/Postgres 16 instance after applying 0001_v2_sync.sql:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase-v2/tests/pg1_pg7_assertions.sql
--
-- Everything runs inside BEGIN ... ROLLBACK so zero test rows persist.

begin;

-- Seed two auth.users rows for owner and intruder verification
insert into auth.users (id, email, aud, role, created_at, updated_at)
values
  ('11111111-1111-4111-8111-111111111111', 'owner@example.invalid', 'authenticated', 'authenticated', now(), now()),
  ('22222222-2222-4222-8222-222222222222', 'intruder@example.invalid', 'authenticated', 'authenticated', now(), now())
on conflict (id) do nothing;

create temp table _pg_results (
  group_name text not null,
  check_id text not null,
  passed boolean not null,
  detail text not null
);

grant insert, select on table _pg_results to anon, authenticated;

-- Helper: execute SQL expecting failure matching optional substring
create or replace function pg_temp.assert_fails(
  p_group text,
  p_id text,
  p_sql text,
  p_expected_substr text
) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
    insert into _pg_results values (p_group, p_id, false, 'Expected error containing: ' || p_expected_substr);
  exception when others then
    if p_expected_substr = '' or position(lower(p_expected_substr) in lower(sqlerrm)) > 0 then
      insert into _pg_results values (p_group, p_id, true, sqlerrm);
    else
      insert into _pg_results values (p_group, p_id, false, 'Unexpected error: ' || sqlerrm);
    end if;
  end;
end;
$$;

grant execute on function pg_temp.assert_fails(text, text, text, text) to anon, authenticated;

-- ============================================================
-- PG1 (24 assertions): anon denied on all 5 tables (4 verbs each = 20) + 4 RPCs
-- ============================================================
set local role anon;
select set_config('request.jwt.claim.sub', '', true);

do $$
declare
  t text;
  v_hh uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
begin
  foreach t in array array['households','household_members','vault_commands','vault_checkpoints','pending_inbox']
  loop
    perform pg_temp.assert_fails('PG1', t || '_select', format('select count(*) from public.%I', t), 'permission denied');
    perform pg_temp.assert_fails('PG1', t || '_insert', format('insert into public.%I default values', t), 'permission denied');
    perform pg_temp.assert_fails('PG1', t || '_update', format('update public.%I set created_at = now()', t), 'permission denied');
    perform pg_temp.assert_fails('PG1', t || '_delete', format('delete from public.%I', t), 'permission denied');
  end loop;

  perform pg_temp.assert_fails('PG1', 'rpc_is_member', format('select public.is_household_member(%L)', v_hh), 'permission denied');
  perform pg_temp.assert_fails('PG1', 'rpc_bootstrap', format('select public.bootstrap_household(%L, ''GEN'', ''{}''::jsonb, ''pk'')', v_hh), 'permission denied');
  perform pg_temp.assert_fails('PG1', 'rpc_update_keyring', format('select public.update_keyring(%L, 1, ''{}''::jsonb)', v_hh), 'permission denied');
  perform pg_temp.assert_fails('PG1', 'rpc_push_cmds', format('select public.push_vault_commands(%L, ''[]''::jsonb)', v_hh), 'permission denied');
end;
$$;

-- ============================================================
-- Bootstrap valid owner household
-- ============================================================
set local role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);

select public.bootstrap_household(
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid,
  'CHECKPOINT_GENESIS:0000000000000000000000000000000000000000000000000000000000000000',
  '{"format":"HLV2-KEYRING","version":6,"keyringVersion":1,"inboxPubKeyX25519B64":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}'::jsonb,
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
);

-- ============================================================
-- PG2 (5 assertions): Single-household-per-project claim & membership guards
-- ============================================================
do $$
begin
  -- 1. Owner idempotent retry on SAME household succeeds
  perform public.bootstrap_household(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid,
    'CHECKPOINT_GENESIS:0000000000000000000000000000000000000000000000000000000000000000',
    '{}'::jsonb,
    'pk'
  );
  insert into _pg_results values ('PG2', 'owner_idempotent_same_hh', true, 'OK');

  -- 2. Owner attempting SECOND household ID rejected
  perform pg_temp.assert_fails(
    'PG2', 'owner_second_hh',
    'select public.bootstrap_household(''bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb''::uuid, ''GEN'', ''{}''::jsonb, ''pk'')',
    'PROJECT_ALREADY_CLAIMED'
  );

  -- 3. Direct INSERT into household_members denied for owner
  perform pg_temp.assert_fails(
    'PG2', 'owner_direct_member_insert',
    'insert into public.household_members(household_id, user_id) values (''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'', ''22222222-2222-4222-8222-222222222222'')',
    'permission denied'
  );
end;
$$;

-- Switch to second authenticated user (intruder)
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);

do $$
begin
  -- 4. Second user claiming SAME household rejected
  perform pg_temp.assert_fails(
    'PG2', 'intruder_claim_same_hh',
    'select public.bootstrap_household(''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa''::uuid, ''GEN'', ''{}''::jsonb, ''pk'')',
    'PROJECT_ALREADY_CLAIMED'
  );

  -- 5. Second user claiming NEW household rejected
  perform pg_temp.assert_fails(
    'PG2', 'intruder_claim_new_hh',
    'select public.bootstrap_household(''cccccccc-cccc-4ccc-8ccc-cccccccccccc''::uuid, ''GEN'', ''{}''::jsonb, ''pk'')',
    'PROJECT_ALREADY_CLAIMED'
  );
end;
$$;

-- Switch back to owner
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);

-- ============================================================
-- PG3 (4 assertions): Direct owner mutations on households & vault_commands denied
-- ============================================================
do $$
begin
  perform pg_temp.assert_fails(
    'PG3', 'hh_direct_update_seq',
    'update public.households set latest_seq = 999 where id = ''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa''',
    'permission denied'
  );
  perform pg_temp.assert_fails(
    'PG3', 'cmd_direct_insert',
    'insert into public.vault_commands(household_id, seq, command_id, prev_command_hash, envelope_sha256, envelope_b64) values (''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'', 1, gen_random_uuid(), ''h'', ''s'', ''b'')',
    'permission denied'
  );
  perform pg_temp.assert_fails(
    'PG3', 'cmd_direct_update',
    'update public.vault_commands set prev_command_hash = ''tamper''',
    'permission denied'
  );
  perform pg_temp.assert_fails(
    'PG3', 'cmd_direct_delete',
    'delete from public.vault_commands',
    'permission denied'
  );
end;
$$;

-- ============================================================
-- PG4 (2 assertions): update_keyring optimistic version concurrency
-- ============================================================
do $$
begin
  perform pg_temp.assert_fails(
    'PG4', 'stale_keyring_version_0',
    'select public.update_keyring(''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa''::uuid, 0, ''{"keyringVersion":1}''::jsonb)',
    'KEYRING_VERSION_CONFLICT'
  );
  perform public.update_keyring(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid,
    1,
    '{"format":"HLV2-KEYRING","version":6,"keyringVersion":2,"inboxPubKeyX25519B64":"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="}'::jsonb
  );
  perform pg_temp.assert_fails(
    'PG4', 'replayed_keyring_version_1',
    'select public.update_keyring(''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa''::uuid, 1, ''{"keyringVersion":2}''::jsonb)',
    'KEYRING_VERSION_CONFLICT'
  );
end;
$$;

-- ============================================================
-- PG5 (1 assertion) & PG6 (2 assertions): Hash-CAS & Idempotent Retry
-- ============================================================
do $$
declare
  v_hh uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_cmd uuid := 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  v_hdr bytea;
  v_env bytea;
  v_b64 text;
  v_sha text;
  v_res jsonb;
begin
  -- Build minimal valid 68-byte HLV2 Kind=1 v2 envelope
  v_hdr := '\x484c563202010000'::bytea
        || decode(replace(v_hh::text, '-', ''), 'hex')
        || decode(replace(v_cmd::text, '-', ''), 'hex')
        || repeat('\x00'::bytea, 12)::bytea; -- 12-byte IV -> 52-byte header
  v_env := v_hdr || repeat('\xaa'::bytea, 16)::bytea; -- 16-byte GCM tag -> 68 bytes
  v_b64 := encode(v_env, 'base64');
  v_sha := encode(pg_catalog.sha256(v_env), 'hex');

  -- PG5: Wrong envelope_sha256 rejected
  perform pg_temp.assert_fails(
    'PG5', 'bad_envelope_sha256',
    format(
      'select public.push_vault_commands(%L::uuid, jsonb_build_array(jsonb_build_object(''seq'', 1, ''command_id'', %L, ''prev_command_hash'', ''CHECKPOINT_GENESIS:0000000000000000000000000000000000000000000000000000000000000000'', ''envelope_sha256'', repeat(''f'', 64), ''envelope_b64'', %L)))',
      v_hh, v_cmd, v_b64
    ),
    'ENVELOPE_HASH_MISMATCH'
  );

  -- PG6.1: Valid push advances latest_seq to 1 (accepted = 1)
  v_res := public.push_vault_commands(
    v_hh,
    jsonb_build_array(jsonb_build_object(
      'seq', 1,
      'command_id', v_cmd,
      'prev_command_hash', 'CHECKPOINT_GENESIS:0000000000000000000000000000000000000000000000000000000000000000',
      'envelope_sha256', v_sha,
      'envelope_b64', v_b64
    ))
  );
  insert into _pg_results values (
    'PG6', 'initial_valid_push',
    (v_res->>'latest_seq')::bigint = 1 and (v_res->>'accepted')::int = 1,
    v_res::text
  );

  -- PG6.2: Identical retry is idempotent (accepted = 0, latest_seq stays 1)
  v_res := public.push_vault_commands(
    v_hh,
    jsonb_build_array(jsonb_build_object(
      'seq', 1,
      'command_id', v_cmd,
      'prev_command_hash', 'CHECKPOINT_GENESIS:0000000000000000000000000000000000000000000000000000000000000000',
      'envelope_sha256', v_sha,
      'envelope_b64', v_b64
    ))
  );
  insert into _pg_results values (
    'PG6', 'idempotent_retry_push',
    (v_res->>'latest_seq')::bigint = 1 and (v_res->>'accepted')::int = 0,
    v_res::text
  );
end;
$$;

-- ============================================================
-- PG7 (6 assertions): Storage 'phi-vault' bucket RLS & malformed path guard
-- ============================================================
do $$
declare
  v_bucket_public boolean;
begin
  select public into v_bucket_public from storage.buckets where id = 'phi-vault';
  insert into _pg_results values ('PG7', 'bucket_is_private', v_bucket_public is false, coalesce(v_bucket_public::text, 'missing'));

  -- Owner can insert into own UUID folder
  insert into storage.objects (bucket_id, name)
  values ('phi-vault', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/blobs/ab/test.enc');
  insert into _pg_results values ('PG7', 'owner_insert_own_folder', true, 'OK');

  -- Owner cannot insert into malformed non-UUID folder (no 22P02 crash, blocked by RLS!)
  perform pg_temp.assert_fails(
    'PG7', 'owner_malformed_folder_blocked',
    'insert into storage.objects (bucket_id, name) values (''phi-vault'', ''not-a-uuid/blobs/ab/test.enc'')',
    'row-level security'
  );

  -- Owner cannot insert into another household UUID folder
  perform pg_temp.assert_fails(
    'PG7', 'owner_other_hh_blocked',
    'insert into storage.objects (bucket_id, name) values (''phi-vault'', ''bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/blobs/ab/test.enc'')',
    'row-level security'
  );

  -- Owner cannot insert into unrelated bucket even with own UUID prefix
  perform pg_temp.assert_fails(
    'PG7', 'owner_wrong_bucket_blocked',
    'insert into storage.objects (bucket_id, name) values (''other-bucket'', ''aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/blobs/ab/test.enc'')',
    'row-level security'
  );
end;
$$;

-- Intruder cannot see owner's Storage object
select set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
insert into _pg_results
select 'PG7', 'intruder_cannot_select_phi_vault',
       count(*) = 0,
       'visible_rows=' || count(*)
from storage.objects
where bucket_id = 'phi-vault';

-- Assert zero failures
reset role;
do $$
declare
  v_failed int;
  v_total int;
begin
  select count(*), count(*) filter (where not passed) into v_total, v_failed from _pg_results;
  raise notice 'PG1-PG7 Results: %/% passed (% failed)', v_total - v_failed, v_total, v_failed;
  if v_failed > 0 then
    raise exception 'PG1_PG7_ASSERTIONS_FAILED: % of % failed', v_failed, v_total;
  end if;
end;
$$;

select group_name, check_id, passed, detail from _pg_results order by group_name, check_id;

rollback;
