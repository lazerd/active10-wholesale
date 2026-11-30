-- One-request "who is this" lookup for the portal's first paint.
-- SECURITY INVOKER: runs with the caller's own row-level permissions, so it
-- returns exactly what the three separate client queries returned.
create or replace function public.portal_boot()
returns json
language sql
stable
security invoker
set search_path = public
as $$
  select json_build_object(
    'is_admin', exists (select 1 from admin_emails where lower(email) = lower(auth.email())),
    'customer', (select to_json(c) from customers c where c.email = auth.email() limit 1),
    'is_affiliate', exists (select 1 from affiliates)
  )
$$;
revoke all on function public.portal_boot() from public, anon;
grant execute on function public.portal_boot() to authenticated;
