-- TEST-ONLY base schema for tests/auth-compat.
--
-- The production base schema (migrations 001-004) is not in this repo, so the
-- tables and owner-only RLS policies below are a RECONSTRUCTION from the route
-- handlers and from what migrations 005/007/008 reference. The repo's real
-- migrations 005, 007 and 008 are applied on top of this file by run.mjs.
-- Compare against production with the query in README.md before relying on it.

-- Supabase-style roles. service_role bypasses RLS, like on Supabase.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

-- auth.uid(): same definition Supabase uses (reads the verified JWT claims
-- that PostgREST puts in request.jwt.claims for the current transaction).
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid
$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT current_setting('request.jwt.claims', true)::jsonb ->> 'role'
$$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  email text,
  full_name text,
  avatar_url text,
  tier text NOT NULL DEFAULT 'free',
  stripe_customer_id text,
  stripe_subscription_id text,
  subscription_status text,
  lookups_used_today int NOT NULL DEFAULT 0,
  lookups_reset_at timestamptz DEFAULT now(),
  deals_saved_count int NOT NULL DEFAULT 0,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.deals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  source_url text NOT NULL,
  fb_listing_id text,
  user_title text,
  listing_title text,
  user_asking_price numeric,
  listing_price numeric,
  location text,
  seller_name text,
  condition text,
  description text,
  images jsonb,
  extraction_method text,
  selectors_used jsonb,
  ebay_estimate_low numeric,
  ebay_estimate_high numeric,
  ebay_estimate_avg numeric,
  ebay_sold_count int,
  ebay_search_url text,
  estimated_profit_low numeric,
  estimated_profit_high numeric,
  status text DEFAULT 'watching',
  purchase_price numeric,
  sold_price numeric,
  actual_profit numeric,
  notes text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  search_query text NOT NULL,
  max_price numeric,
  is_active boolean DEFAULT true,
  times_triggered int DEFAULT 0,
  last_triggered_at timestamptz,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.alert_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id uuid NOT NULL REFERENCES public.alerts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  listing_title text,
  listing_price numeric,
  source_url text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.price_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  search_query text NOT NULL,
  category text,
  source text NOT NULL,
  sample_count int,
  price_low numeric,
  price_high numeric,
  price_avg numeric,
  price_median numeric,
  raw_data jsonb,
  fetched_at timestamptz DEFAULT now(),
  expires_at timestamptz,
  UNIQUE (search_query, category, source)
);

CREATE TABLE public.usage_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  action text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.watchlist_filters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  keywords text NOT NULL,
  max_buy_price numeric,
  min_profit numeric,
  location_radius int,
  is_active boolean DEFAULT true,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.watchlist_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id),
  filter_id uuid REFERENCES public.watchlist_filters(id) ON DELETE CASCADE,
  listing_title text,
  listing_price numeric,
  ebay_avg_price numeric,
  estimated_profit numeric,
  listing_url text,
  fb_listing_id text,
  is_dismissed boolean DEFAULT false,
  found_at timestamptz DEFAULT now()
);

-- Supabase grants table privileges to the API roles by default; RLS is the gate.
GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watchlist_filters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watchlist_alerts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own profile" ON public.profiles
  FOR SELECT TO authenticated USING (auth.uid() = id);
CREATE POLICY "Users can update own profile" ON public.profiles
  FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

CREATE POLICY "Users manage own deals" ON public.deals
  FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage own alerts" ON public.alerts
  FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users view own alert matches" ON public.alert_matches
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Users view own usage logs" ON public.usage_logs
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Users manage own watchlist filters" ON public.watchlist_filters
  FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users manage own watchlist alerts" ON public.watchlist_alerts
  FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- Shared cache: readable by signed-in users. The over-broad policy that 007
-- removes is recreated here so the test proves 007 actually drops it.
CREATE POLICY "Authenticated users can read price cache" ON public.price_cache
  FOR SELECT TO authenticated USING (true);
CREATE POLICY "Service role can manage price cache" ON public.price_cache
  FOR ALL USING (true) WITH CHECK (true);

-- Pre-007 helper (SECURITY DEFINER, callable by anyone until 007 locks it down)
CREATE FUNCTION public.decrement_deal_count(p_user_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.profiles SET deals_saved_count = GREATEST(deals_saved_count - 1, 0) WHERE id = p_user_id;
$$;
