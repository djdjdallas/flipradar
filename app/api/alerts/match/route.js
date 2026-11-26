import { authenticateRequest } from '@/lib/auth'
import { createServiceClient } from '@/lib/supabase/server'
import { NextResponse } from 'next/server'

// POST /api/alerts/match — save a match to alert_matches table
export async function POST(request) {
  try {
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const { user } = auth
    const body = await request.json()

    const { alert_id, listing_title, listing_price, source_url } = body

    if (!alert_id) {
      return NextResponse.json({ error: 'Missing alert_id' }, { status: 400 })
    }

    const serviceClient = await createServiceClient()

    // Verify the alert belongs to the caller before any service-role write
    const { data: alert, error: alertError } = await serviceClient
      .from('alerts')
      .select('id')
      .eq('id', alert_id)
      .eq('user_id', user.id)
      .maybeSingle()

    if (alertError) {
      console.error('[FlipChecker API] Alert ownership check error:', alertError)
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
    if (!alert) {
      return NextResponse.json({ error: 'Alert not found' }, { status: 404 })
    }

    // Insert match
    const { data: match, error } = await serviceClient
      .from('alert_matches')
      .insert({
        alert_id,
        user_id: user.id,
        listing_title: listing_title || null,
        listing_price: listing_price || null,
        source_url: source_url || null
      })
      .select()
      .single()

    if (error) {
      console.error('[FlipChecker API] Alert match insert error:', error)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    // Increment times_triggered on the alert (RPC defined in 007_security_hardening.sql)
    const { error: triggerError } = await serviceClient.rpc('increment_alert_triggers', {
      p_alert_id: alert_id,
      p_user_id: user.id
    })
    if (triggerError) {
      console.error('[FlipChecker API] increment_alert_triggers error:', triggerError)
    }

    return NextResponse.json({ match })
  } catch (error) {
    console.error('[FlipChecker API] Alert match POST error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
