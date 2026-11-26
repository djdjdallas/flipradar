-- 008_remove_api_keys.sql
-- The extension authenticates with Supabase JWTs; the fr_ API-key feature from
-- 003 was never used (and production never had it applied). The dashboard UI,
-- /api/api-key route and lib/auth.js key path have been removed, so drop the
-- database side too. Every statement is a no-op where 003 was never applied.

DROP FUNCTION IF EXISTS public.generate_api_key(uuid);
DROP FUNCTION IF EXISTS public.revoke_api_key(uuid);
DROP INDEX IF EXISTS public.profiles_api_key_idx;
ALTER TABLE public.profiles DROP COLUMN IF EXISTS api_key;
