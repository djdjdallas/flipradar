-- 009_deal_limit_guard.sql
-- PROPOSED. Not applied anywhere yet; apply only after review.
--
-- The saved-deal limit is checked in the API route, which cannot be made
-- race-free on its own: parallel requests can all pass the check before any
-- of them inserts. This enforces the limit inside the database, where one
-- insert per user is evaluated at a time.
--
-- The route works with or without this migration. Without it the limit is
-- best effort under concurrency; with it the limit is exact.

-- ============================================
-- 1. Saved-deal limit enforced on insert
-- ============================================
CREATE OR REPLACE FUNCTION public.enforce_deal_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tier  text;
  v_limit int;
  v_count int;
BEGIN
  -- One insert at a time per user (released at end of transaction)
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text, 0));

  SELECT tier INTO v_tier FROM public.profiles WHERE id = NEW.user_id;
  v_limit := (public.get_tier_limits(COALESCE(v_tier, 'free')) ->> 'saved_deals')::int;

  IF v_limit IS NULL OR v_limit < 0 THEN
    RETURN NEW;  -- unlimited tier
  END IF;

  SELECT count(*) INTO v_count FROM public.deals WHERE user_id = NEW.user_id;

  IF v_count >= v_limit THEN
    -- The API route maps this message to HTTP 403
    RAISE EXCEPTION 'deal_limit_reached' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_deal_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_enforce_limit ON public.deals;
CREATE TRIGGER deals_enforce_limit
  BEFORE INSERT ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_deal_limit();

-- ============================================
-- 2. One deal per listing per user
--    Check for existing duplicates BEFORE applying, or this statement fails:
--      select count(*) from (select 1 from deals where fb_listing_id is not null
--        group by user_id, fb_listing_id having count(*) > 1) d;
-- ============================================
CREATE UNIQUE INDEX IF NOT EXISTS deals_user_listing_unique
  ON public.deals (user_id, fb_listing_id)
  WHERE fb_listing_id IS NOT NULL;
