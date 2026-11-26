/**
 * Centralized authentication helper for FlipChecker API
 * - authenticateRequest: session cookies (dashboard and extension requests that carry them)
 * - authenticateBearer:  Supabase JWT in `Authorization: Bearer <token>` (extension)
 */

import { createClient, createServiceClient } from '@/lib/supabase/server'
import { createClient as createDirectClient } from '@supabase/supabase-js'

/**
 * Authenticate request via Supabase session cookies
 *
 * @param {Request} request - The incoming request
 * @returns {Promise<{user, profile, authMethod} | {error, status}>}
 */
// eslint-disable-next-line no-unused-vars
export async function authenticateRequest(request) {
  return authenticateWithSession()
}

/**
 * Authenticate a Supabase JWT sent as `Authorization: Bearer <token>`
 *
 * @param {Request} request - The incoming request
 * @returns {Promise<{user, profile, authMethod} | {error, status}>}
 */
export async function authenticateBearer(request) {
  const authHeader = request.headers.get('authorization')

  if (!authHeader?.startsWith('Bearer ')) {
    return { error: 'Missing authorization header', status: 401 }
  }

  return authenticateWithJwt(authHeader.substring(7))
}

/**
 * Authenticate using Supabase session cookies
 *
 * @returns {Promise<{user, profile, authMethod} | {error, status}>}
 */
async function authenticateWithSession() {
  try {
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()

    if (authError || !user) {
      return { error: 'Unauthorized', status: 401 }
    }

    // Get profile
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('id, tier, deals_saved_count, lookups_used_today, lookups_reset_at')
      .eq('id', user.id)
      .single()

    if (profileError) {
      console.error('[FlipChecker API] Profile fetch error:', profileError)
      // Still return user even if profile fetch fails
    }

    return {
      user,
      profile: profile || { id: user.id, tier: 'free', deals_saved_count: 0 },
      authMethod: 'session'
    }
  } catch (err) {
    console.error('[FlipChecker API] Session auth error:', err)
    return { error: 'Authentication failed', status: 500 }
  }
}

/**
 * Authenticate using Supabase JWT token
 * Used for programmatic access with short-lived tokens
 *
 * @param {string} token - Supabase JWT token
 * @returns {Promise<{user, profile, authMethod} | {error, status}>}
 */
async function authenticateWithJwt(token) {
  try {
    // Create a direct Supabase client with the anon key
    const supabase = createDirectClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    )

    const { data: { user }, error } = await supabase.auth.getUser(token)

    if (error || !user) {
      return { error: 'Invalid token', status: 401 }
    }

    // Get profile using service client (to bypass RLS for this lookup)
    const serviceClient = await createServiceClient()
    const { data: profile, error: profileError } = await serviceClient
      .from('profiles')
      .select('id, tier, deals_saved_count, lookups_used_today, lookups_reset_at')
      .eq('id', user.id)
      .single()

    if (profileError) {
      console.error('[FlipChecker API] Profile fetch error:', profileError)
    }

    return {
      user,
      profile: profile || { id: user.id, tier: 'free', deals_saved_count: 0 },
      authMethod: 'bearer_token'
    }
  } catch (err) {
    console.error('[FlipChecker API] JWT auth error:', err)
    return { error: 'Authentication failed', status: 500 }
  }
}
