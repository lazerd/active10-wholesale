Overnight keep-warm (applied 2026-11-30 via pg_cron, job "portal-keepwarm"):
every 10 minutes from 01:00-13:59 UTC, the hours the growth tick does not run,
pg_net does a GET on /rest/v1/products?select=id&limit=1 with the public anon key
so the API layer and its database connections stay warm for evening shoppers.
Remove with: select cron.unschedule('portal-keepwarm');
