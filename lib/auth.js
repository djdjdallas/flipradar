/**
 * Centralized authentication helper for FlipChecker API
 *
 * authenticateRequest(request) accepts either:
 *   1. A Supabase JWT in `Authorization: Bearer <token>` (Chrome extension), or
 *   2. Supabase session cookies (web dashboard).
 *
 * Rules:
 *   - If an Authorization header is present it is the ONLY credential considered.
 *     A bad, expired or malformed token is a 401. It never falls back to cookies,
 *     so a request cannot end up acting as a different user than the one whose
 *     token it presented.
 *   - Cookies are used only when no Authorization header was sent.
 *
 * On success it returns { user, profile, supabase, authMethod } where `supabase`
 * is a client that runs as that user, so Postgres RLS applies to every query
 * made with it. Routes must use it for user data instead of creating their own
 * client. The service-role client is never used to authenticate or to look up
 * the caller's profile here.
 */

import { createClient } from '@/lib/supabase/server'
import { createClient as createDirectClient } from '@supabase/supabase-js'

const PROFILE_COLUMNS = 'id, tier, deals_saved_count, lookups_used_today, lookups_reset_at'

/**
 * Authenticate a request by Bearer JWT (if supplied) or session cookies.
 *
 * @param {Request} request - The incoming request
 * @returns {Promise<{user, profile, supabase, authMethod} | {error, status}>}
 */
export async function authenticateRequest(request) {
  const authHeader = request.headers.get('authorization')

  // `!== null` on purpose: an empty or malformed header still means the caller
  // chose header auth, so it must fail rather than fall through to cookies.
  if (authHeader !== null) {
    return authenticateBearer(request)
  }

  return authenticateWithSession()
}

/**
 * Authenticate a Supabase JWT sent as `Authorization: Bearer <token>`.
 * Never consults cookies.
 *
 * @param {Request} request - The incoming request
 * @returns {Promise<{user, profile, supabase, authMethod} | {error, status}>}
 */
export async function authenticateBearer(request) {
  const authHeader = request.headers.get('authorization')

  if (authHeader === null) {
    return { error: 'Missing authorization header', status: 401 }
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  if (!match) {
    return { error: 'Invalid authorization header', status: 401 }
  }

  return authenticateWithJwt(match[1])
}

/**
 * Load the caller's profile with THEIR client (RLS: users can read own profile).
 */
async function loadProfile(supabase, user) {
  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select(PROFILE_COLUMNS)
    .eq('id', user.id)
    .single()

  if (profileError) {
    console.error('[FlipChecker API] Profile fetch error:', profileError)
    // Still return the user; fall back to the most restrictive tier
  }

  return profile || { id: user.id, tier: 'free', deals_saved_count: 0 }
}

/**
 * Authenticate using Supabase session cookies
 *
 * @returns {Promise<{user, profile, supabase, authMethod} | {error, status}>}
 */
async function authenticateWithSession() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return { error: 'Unauthorized', status: 401 }
    }

    return {
      user,
      profile: await loadProfile(supabase, user),
      supabase,
      authMethod: 'session'
    }
  } catch (err) {
    console.error('[FlipChecker API] Session auth error:', err)
    return { error: 'Authentication failed', status: 500 }
  }
}

/**
 * Authenticate using a Supabase JWT.
 *
 * The token is verified by Supabase Auth (signature, expiry, revoked session),
 * not just decoded locally. The returned client sends the same token to
 * PostgREST, so queries run as the `authenticated` role with auth.uid() set to
 * this user and existing RLS policies apply exactly as they do for cookies.
 *
 * @param {string} token - Supabase access token
 * @returns {Promise<{user, profile, supabase, authMethod} | {error, status}>}
 */
async function authenticateWithJwt(token) {
  try {
    const supabase = createDirectClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      {
        // Stateless: one request, one token. No storage, no background refresh.
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${token}` } }
      }
    )

    const { data: { user }, error } = await supabase.auth.getUser(token)

    if (error || !user) {
      return { error: 'Invalid token', status: 401 }
    }

    return {
      user,
      profile: await loadProfile(supabase, user),
      supabase,
      authMethod: 'bearer_token'
    }
  } catch (err) {
    console.error('[FlipChecker API] JWT auth error:', err)
    return { error: 'Authentication failed', status: 500 }
  }
}
