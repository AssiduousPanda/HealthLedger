-- Revoke anon EXECUTE privileges on SECURITY DEFINER helper functions and onboarding RPC
revoke execute on function public.is_household_member(uuid) from anon;
revoke execute on function public.is_household_owner(uuid) from anon;
revoke execute on function public.create_household_with_profile(
  uuid, text, jsonb, text, date, text, int, int, int, text, text
) from anon;
