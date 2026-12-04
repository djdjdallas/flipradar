# Auth compatibility tests

```bash
npm run test:auth
```

Checks that `authenticateRequest()` accepts a Supabase Bearer JWT (Chrome extension) or a
cookie session (dashboard), never mixes the two, and that every query for user data runs as
that user under RLS.

## How it works

`run.mjs` starts three throwaway things and removes them afterwards:

1. A local PostgreSQL cluster in a temp directory, loaded with `schema.sql` and then this
   repo's real migrations `005`, `007` and `008`.
2. `supabase-stub.mjs`, which verifies JWTs like Supabase Auth and runs data API calls in
   that database the way PostgREST does (`SET LOCAL ROLE` + `request.jwt.claims`). RLS,
   grants and `auth.uid()` are enforced by Postgres, not by the stub.
3. `next dev` for this app, pointed at the stub.

It then calls the real route handlers over HTTP and asserts on responses and database rows.
Nothing touches production, eBay, Stripe, Anthropic or PostHog.

Needs PostgreSQL server binaries (`initdb`, `pg_ctl`, `psql`). Set `PG_BIN` if they are not
found. When run as root it uses `runuser -u postgres` because Postgres will not start as root.

## Limits of this test

- `schema.sql` is a **reconstruction**. Migrations 001-004 are not in this repo, so the
  base tables and owner-only policies were inferred from the route handlers. The 007 and 008
  checks run against the real migration files, but the base policies must be compared with
  production. Run this in the Supabase SQL editor and compare with `schema.sql`:

  ```sql
  select tablename, policyname, roles, cmd, qual, with_check
    from pg_policies where schemaname = 'public' order by 1, 2;
  ```

- Stripe checkout, the billing portal and the webhook are only checked for "still requires a
  cookie session". They are not exercised end to end.
- `/api/extract` and `/api/vision-extract` are only checked for rejecting bad credentials
  (a valid call would hit Anthropic / Gemini).
