-- 007_security_hardening.sql
-- Closes privilege-escalation and data-integrity holes found in the Nov 2026 audit.
-- Every app caller of the functions below uses the service-role client, so
-- revoking client (anon/authenticated) access does not change app behaviour.
--
-- Written to be safe on a database where earlier migrations (e.g. 003) were
-- never applied: it locks down whichever of these objects actually exist,
-- under any signature, and reports what it touched via NOTICE.

-- ============================================
-- 1. SECURITY DEFINER helpers that take a user id. Functions are executable
--    by PUBLIC by default, so any signed-in user could call them for ANY user:
--    generate_api_key returned the new key (account takeover), revoke_api_key
--    could disable anyone's key, etc. Service role only.
--    search_path is pinned to prevent hijacking; `extensions` is kept because
--    generate_api_key uses pgcrypto's gen_random_bytes.
-- ============================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.proname
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('generate_api_key', 'revoke_api_key', 'decrement_deal_count',
                         'reset_daily_usage', 'handle_new_user')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, extensions, pg_temp', r.sig);
    IF r.proname <> 'handle_new_user' THEN  -- trigger function: no direct callers
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
    END IF;
    RAISE NOTICE '007: locked down %', r.sig;
  END LOOP;
END $$;

-- ============================================
-- 2. increment_usage: concurrency-safe + service role only.
--    The old version read the counter, then wrote it in a separate statement, so
--    parallel requests could all pass the limit check. It was also callable by
--    any signed-in user for any p_user_id (burn someone else's quota).
--    Limits unchanged from 005 (free 10 / flipper 150 / pro 10000).
-- ============================================
CREATE OR REPLACE FUNCTION public.increment_usage(p_user_id uuid, p_action text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tier     text;
  v_used     int;
  v_reset_at timestamptz;
  v_limit    int;
BEGIN
  -- Row lock serialises concurrent calls for the same user.
  SELECT tier, COALESCE(lookups_used_today, 0), lookups_reset_at
    INTO v_tier, v_used, v_reset_at
    FROM public.profiles
   WHERE id = p_user_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'error', 'profile_not_found', 'used', 0, 'limit', 0);
  END IF;

  IF v_reset_at IS NULL OR v_reset_at < now() - interval '24 hours' THEN
    v_used := 0;
    v_reset_at := now();
  END IF;

  v_limit := CASE v_tier
    WHEN 'free'    THEN 10
    WHEN 'flipper' THEN 150
    WHEN 'pro'     THEN 10000
    ELSE 10
  END;

  IF v_used >= v_limit THEN
    UPDATE public.profiles
       SET lookups_used_today = v_used, lookups_reset_at = v_reset_at
     WHERE id = p_user_id;
    RETURN jsonb_build_object(
      'allowed', false,
      'used', v_used,
      'limit', v_limit,
      'resets_at', v_reset_at + interval '24 hours'
    );
  END IF;

  UPDATE public.profiles
     SET lookups_used_today = v_used + 1, lookups_reset_at = v_reset_at
   WHERE id = p_user_id;

  INSERT INTO public.usage_logs (user_id, action) VALUES (p_user_id, p_action);

  RETURN jsonb_build_object(
    'allowed', true,
    'used', v_used + 1,
    'limit', v_limit,
    'remaining', v_limit - v_used - 1
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.increment_usage(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.increment_usage(uuid, text) TO service_role;

-- ============================================
-- 3. profiles: the "Users can update own profile" policy had no column limits,
--    so a user could set their own tier = 'pro', subscription_status, api_key,
--    or reset lookups_used_today from the browser. Only the columns the
--    dashboard actually edits with the user's session stay writable.
--    (Stripe webhook / server routes use the service role and are unaffected.)
-- ============================================
REVOKE UPDATE ON public.profiles FROM anon, authenticated;
DO $$
DECLARE
  c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['full_name', 'avatar_url', 'email_alerts_enabled', 'updated_at'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = c) THEN
      EXECUTE format('GRANT UPDATE (%I) ON public.profiles TO authenticated', c);
    ELSE
      RAISE NOTICE '007: profiles.% does not exist, skipped', c;
    END IF;
  END LOOP;
END $$;

-- ============================================
-- 4. Shared caches: the "Service role can manage ..." policies were
--    FOR ALL USING (true) with no TO clause, so they applied to every role:
--    any signed-in user could insert/overwrite/delete prices shown to all
--    users. The service role bypasses RLS, so these policies are not needed.
-- ============================================
DO $$
BEGIN
  IF to_regclass('public.price_cache') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Service role can manage price cache" ON public.price_cache;
  END IF;
  IF to_regclass('public.price_history') IS NOT NULL THEN
    DROP POLICY IF EXISTS "Service role can manage price history" ON public.price_history;
  END IF;
END $$;

-- ============================================
-- 5. increment_alert_triggers: referenced by /api/alerts/match but never
--    created. Scoped to the alert owner; service role only.
-- ============================================
CREATE OR REPLACE FUNCTION public.increment_alert_triggers(p_alert_id uuid, p_user_id uuid)
RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  UPDATE public.alerts
     SET times_triggered = COALESCE(times_triggered, 0) + 1,
         last_triggered_at = now()
   WHERE id = p_alert_id
     AND user_id = p_user_id;
$$;

REVOKE EXECUTE ON FUNCTION public.increment_alert_triggers(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.increment_alert_triggers(uuid, uuid) TO service_role;
