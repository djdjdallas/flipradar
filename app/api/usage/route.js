import { authenticateRequest } from '@/lib/auth'
import { NextResponse } from 'next/server'

export async function GET(request) {
  try {
    // Bearer JWT (extension) or session cookies (dashboard).
    // `supabase` runs as the authenticated user (RLS applies).
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const { user, supabase } = auth

    // Get user profile
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('tier, lookups_used_today, lookups_reset_at, deals_saved_count')
      .eq('id', user.id)
      .single()

    if (profileError || !profile) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 })
    }

    // Get tier limits
    const { data: limits } = await supabase.rpc('get_tier_limits', {
      p_tier: profile.tier
    })

    // Check if usage needs reset
    const resetAt = new Date(profile.lookups_reset_at)
    const now = new Date()
    const hoursSinceReset = (now - resetAt) / (1000 * 60 * 60)

    let used = profile.lookups_used_today
    if (hoursSinceReset >= 24) {
      used = 0 // Will be reset on next usage
    }

    const limit = limits?.lookups_per_day || 10
    const nextReset = new Date(resetAt.getTime() + 24 * 60 * 60 * 1000)

    return NextResponse.json({
      tier: profile.tier,
      lookups: {
        used,
        limit,
        remaining: Math.max(0, limit - used),
        resets_at: nextReset.toISOString()
      },
      deals: {
        saved: profile.deals_saved_count,
        limit: limits?.saved_deals || 25
      },
      limits
    })

  } catch (error) {
    console.error('Usage check error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
