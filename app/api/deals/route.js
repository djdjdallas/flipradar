import { createServiceClient } from '@/lib/supabase/server'
import { authenticateRequest } from '@/lib/auth'
import { NextResponse } from 'next/server'
import { getPostHogClient } from '@/lib/posthog-server'

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Detect if payload is new extension format or old format
 * New format has itemId, extractionMethod, or uses camelCase for keys
 */
function isNewExtensionFormat(body) {
  return (
    body.itemId !== undefined ||
    body.extractionMethod !== undefined ||
    body.sellerName !== undefined ||
    body.priceData !== undefined
  )
}

/**
 * Normalize payload to database-ready format
 * Handles both old format (snake_case) and new extension format (camelCase)
 */
function normalizePayload(body, isNewFormat) {
  if (!isNewFormat) {
    // Old format - return as-is (already uses snake_case)
    return {
      source_url: body.source_url,
      user_title: body.user_title,
      user_asking_price: parsePrice(body.user_asking_price),
      ebay_estimate_low: body.ebay_estimate_low,
      ebay_estimate_high: body.ebay_estimate_high,
      ebay_estimate_avg: body.ebay_estimate_avg,
      ebay_search_url: body.ebay_search_url,
      notes: body.notes
    }
  }

  // New extension format - map camelCase to snake_case
  const price = parsePrice(body.price)

  return {
    // Core fields
    source_url: body.url,
    fb_listing_id: body.itemId || null,
    user_title: body.title || 'Untitled Deal',
    listing_title: body.title || null,
    user_asking_price: price,
    listing_price: price,

    // Additional listing details
    location: body.location || null,
    seller_name: body.sellerName || null,
    condition: body.condition || null,
    description: body.description || null,
    images: body.images || null,

    // Extraction metadata
    extraction_method: body.extractionMethod || null,
    selectors_used: body.selectorsUsed || null,

    // Price data if provided by extension
    ebay_estimate_low: body.priceData?.ebayLow || body.ebay_estimate_low || null,
    ebay_estimate_high: body.priceData?.ebayHigh || body.ebay_estimate_high || null,
    ebay_estimate_avg: body.priceData?.ebayAvg || body.ebay_estimate_avg || null,
    ebay_sold_count: body.priceData?.soldCount || null,
    ebay_search_url: body.ebay_search_url || null,

    notes: body.notes || null
  }
}

/**
 * Parse price from various formats (string or number)
 */
function parsePrice(priceValue) {
  if (priceValue === null || priceValue === undefined) return null
  if (typeof priceValue === 'number') return priceValue

  // Remove currency symbols and parse
  const cleaned = String(priceValue).replace(/[^0-9.]/g, '')
  const parsed = parseFloat(cleaned)
  return isNaN(parsed) ? null : parsed
}

/**
 * Calculate estimated profit based on asking price and eBay estimates
 */
function calculateEstimatedProfit(askingPrice, ebayLow, ebayHigh) {
  if (!askingPrice || !ebayLow) {
    return { low: null, high: null }
  }

  const feeMultiplier = 0.87 // Account for eBay fees (~13%)

  const low = Math.round((ebayLow * feeMultiplier - askingPrice) * 100) / 100
  const high = ebayHigh
    ? Math.round((ebayHigh * feeMultiplier - askingPrice) * 100) / 100
    : low

  return { low, high }
}

// Saved-deal limits per tier (-1 = unlimited). Mirrors get_tier_limits().
const DEAL_LIMITS = { free: 25, flipper: 1000, pro: -1 }

const DEAL_STATUSES = ['watching', 'contacted', 'purchased', 'sold', 'passed', 'expired']

// The only fields a client may change through PATCH. Everything else on the
// row (owner, listing data, eBay estimates, computed profit, timestamps) is
// set by the server.
const PATCHABLE_FIELDS = ['status', 'purchase_price', 'sold_price', 'notes']

/**
 * Count the deals a user actually has. The limit is enforced against this,
 * not against the cached profiles.deals_saved_count, which can drift.
 */
async function countUserDeals(serviceClient, userId) {
  const { count, error } = await serviceClient
    .from('deals')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)

  if (error) throw error
  return count || 0
}

/**
 * Set the cached counter to the real number of rows. Idempotent, so repeated
 * or concurrent calls cannot push it up or down the way +1 / -1 could.
 */
async function syncDealCount(serviceClient, userId) {
  const count = await countUserDeals(serviceClient, userId)
  const { error } = await serviceClient
    .from('profiles')
    .update({ deals_saved_count: count })
    .eq('id', userId)

  if (error) console.error('[FlipChecker API] Deal count sync error:', error)
  return count
}

/**
 * Validate and pick the fields a PATCH may change.
 * @returns {{ updates: object } | { error: string }}
 */
function sanitizeDealPatch(body) {
  const updates = {}

  for (const field of PATCHABLE_FIELDS) {
    if (body[field] === undefined) continue
    const value = body[field]

    if (field === 'status') {
      if (!DEAL_STATUSES.includes(value)) return { error: 'Invalid status' }
      updates.status = value
    } else if (field === 'notes') {
      if (value !== null && typeof value !== 'string') return { error: 'Invalid notes' }
      updates.notes = value === null ? null : value.slice(0, 5000)
    } else {
      // Prices: the dashboard sends '' for an empty input
      if (value === null || value === '') {
        updates[field] = null
      } else {
        const num = typeof value === 'number' ? value : Number(value)
        if (!Number.isFinite(num) || num < 0 || num > 10000000) return { error: `Invalid ${field}` }
        updates[field] = num
      }
    }
  }

  return { updates }
}

// ============================================================================
// GET - List user's deals
// ============================================================================

export async function GET(request) {
  try {
    // Bearer JWT (extension) or session cookies (dashboard)
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    // `supabase` runs as the authenticated user (RLS applies)
    const { user, supabase } = auth

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const limit = parseInt(searchParams.get('limit') || '50')
    const offset = parseInt(searchParams.get('offset') || '0')

    let query = supabase
      .from('deals')
      .select('*', { count: 'exact' })
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    if (status && status !== 'all') {
      query = query.eq('status', status)
    }

    const { data: deals, count, error } = await query

    if (error) {
      console.error('[FlipChecker API] Deals fetch error:', error)
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({
      deals: deals || [],
      total: count || 0,
      limit,
      offset
    })

  } catch (error) {
    console.error('[FlipChecker API] Deals GET error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ============================================================================
// POST - Save new deal (supports both old and new extension formats)
// ============================================================================

export async function POST(request) {
  try {
    // Bearer JWT (extension) or session cookies (dashboard)
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    const { user, profile } = auth
    const body = await request.json()

    // Detect format and normalize
    const isNewFormat = isNewExtensionFormat(body)
    const normalized = normalizePayload(body, isNewFormat)

    // Generate fallback eBay search URL from title if not provided
    if (!normalized.ebay_search_url && normalized.user_title) {
      const q = encodeURIComponent(normalized.user_title.substring(0, 100))
      normalized.ebay_search_url = `https://www.ebay.com/sch/i.html?_nkw=${q}&LH_Complete=1&LH_Sold=1`
    }

    // Validate required field
    if (!normalized.source_url) {
      return NextResponse.json({
        error: 'Missing required field: source_url (or url for new format)'
      }, { status: 400 })
    }

    // Calculate estimated profit
    const profit = calculateEstimatedProfit(
      normalized.user_asking_price,
      normalized.ebay_estimate_low,
      normalized.ebay_estimate_high
    )

    const serviceClient = await createServiceClient()

    // Prepare insert data
    const insertData = {
      user_id: user.id,
      source_url: normalized.source_url,
      fb_listing_id: normalized.fb_listing_id,
      user_title: normalized.user_title || 'Untitled Deal',
      listing_title: normalized.listing_title,
      user_asking_price: normalized.user_asking_price,
      listing_price: normalized.listing_price,
      location: normalized.location,
      seller_name: normalized.seller_name,
      condition: normalized.condition,
      description: normalized.description,
      images: normalized.images,
      extraction_method: normalized.extraction_method,
      selectors_used: normalized.selectors_used,
      ebay_estimate_low: normalized.ebay_estimate_low,
      ebay_estimate_high: normalized.ebay_estimate_high,
      ebay_estimate_avg: normalized.ebay_estimate_avg,
      ebay_sold_count: normalized.ebay_sold_count,
      ebay_search_url: normalized.ebay_search_url,
      estimated_profit_low: profit.low,
      estimated_profit_high: profit.high,
      notes: normalized.notes
    }

    const limit = DEAL_LIMITS[profile?.tier] ?? DEAL_LIMITS.free
    const limitResponse = () => NextResponse.json({
      error: 'Deal limit reached',
      limit,
      tier: profile?.tier || 'free'
    }, { status: 403 })

    // Find an existing deal for this listing (re-saving the same listing is an
    // update and must keep working when the user is at their limit)
    const findExisting = async () => {
      if (!normalized.fb_listing_id) return null
      const { data } = await serviceClient
        .from('deals')
        .select('id')
        .eq('user_id', user.id)
        .eq('fb_listing_id', normalized.fb_listing_id)
        .order('created_at', { ascending: true })
        .limit(1)
      return data?.[0] || null
    }

    const updateExisting = (dealId) => serviceClient
      .from('deals')
      .update({ ...insertData, updated_at: new Date().toISOString() })
      .eq('id', dealId)
      .eq('user_id', user.id)
      .select()
      .single()

    let deal, error, isUpdate = false

    const existingDeal = await findExisting()

    if (existingDeal) {
      isUpdate = true
      const result = await updateExisting(existingDeal.id)
      deal = result.data
      error = result.error
    } else {
      // New deal: enforce the limit against the real row count
      if (limit > 0 && (await countUserDeals(serviceClient, user.id)) >= limit) {
        return limitResponse()
      }

      const result = await serviceClient
        .from('deals')
        .insert(insertData)
        .select()
        .single()

      deal = result.data
      error = result.error

      if (error?.message?.includes('deal_limit_reached')) {
        // Database-level limit guard (migration 009), which is race-free
        return limitResponse()
      }

      if (error?.code === '23505' && normalized.fb_listing_id) {
        // A concurrent request saved the same listing first: update that row
        const raced = await findExisting()
        if (raced) {
          isUpdate = true
          const retry = await updateExisting(raced.id)
          deal = retry.data
          error = retry.error
        }
      }

      if (!error && deal && !isUpdate) {
        const total = await syncDealCount(serviceClient, user.id)

        // Parallel requests can each pass the check above before any of them
        // inserts. If that pushed the user over the limit, remove this row when
        // it is one of the newest "overflow" rows. (Best effort without a
        // database lock; migration 009 makes it exact.)
        if (limit > 0 && total > limit) {
          const { data: newest } = await serviceClient
            .from('deals')
            .select('id')
            .eq('user_id', user.id)
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .limit(total - limit)

          if ((newest || []).some(row => row.id === deal.id)) {
            await serviceClient.from('deals').delete().eq('id', deal.id).eq('user_id', user.id)
            await syncDealCount(serviceClient, user.id)
            return limitResponse()
          }
        }
      }
    }

    if (error) {
      console.error('[FlipChecker API] Deal insert/upsert error:', error)
      return NextResponse.json({ error: 'Failed to save deal' }, { status: 500 })
    }

    // Track deal saved event (only for new deals, not updates)
    if (!isUpdate && deal) {
      const posthog = getPostHogClient()
      posthog.capture({
        distinctId: user.id,
        event: 'deal_saved',
        properties: {
          deal_id: deal.id,
          asking_price: normalized.user_asking_price,
          extraction_method: normalized.extraction_method,
          has_ebay_estimate: !!normalized.ebay_estimate_avg
        }
      })
    }

    return NextResponse.json({
      deal,
      isUpdate,
      format: isNewFormat ? 'extension' : 'legacy'
    })

  } catch (error) {
    console.error('[FlipChecker API] Deals POST error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ============================================================================
// PATCH - Update deal
// ============================================================================

export async function PATCH(request) {
  try {
    // Bearer JWT (extension) or session cookies (dashboard)
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    // `supabase` runs as the authenticated user (RLS applies)
    const { user, supabase } = auth
    const body = await request.json()
    const id = body?.id

    if (!id || typeof id !== 'string') {
      return NextResponse.json({ error: 'Missing deal ID' }, { status: 400 })
    }

    // Only allowlisted, validated fields are written. The request body is
    // never passed to the database as-is.
    const sanitized = sanitizeDealPatch(body)
    if (sanitized.error) {
      return NextResponse.json({ error: sanitized.error }, { status: 400 })
    }
    const updates = sanitized.updates

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'No updatable fields provided' }, { status: 400 })
    }

    // Calculate actual profit if marking as sold (always server-side)
    if (updates.status === 'sold' && updates.sold_price != null) {
      // Get current deal to get purchase_price
      const { data: currentDeal } = await supabase
        .from('deals')
        .select('purchase_price, user_asking_price')
        .eq('id', id)
        .eq('user_id', user.id)
        .maybeSingle()

      const purchasePrice = updates.purchase_price ?? currentDeal?.purchase_price ?? currentDeal?.user_asking_price
      if (purchasePrice != null) {
        // Account for eBay fees (~13%) and PayPal (~3%)
        const netSoldPrice = updates.sold_price * 0.84
        updates.actual_profit = Math.round((netSoldPrice - purchasePrice) * 100) / 100
      }
    }

    // Update deal
    const { data: deal, error } = await supabase
      .from('deals')
      .update({
        ...updates,
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .eq('user_id', user.id)
      .select()
      .maybeSingle()

    if (error) {
      console.error('[FlipChecker API] Deal update error:', error)
      return NextResponse.json({ error: 'Failed to update deal' }, { status: 500 })
    }

    if (!deal) {
      return NextResponse.json({ error: 'Deal not found' }, { status: 404 })
    }

    return NextResponse.json({ deal })

  } catch (error) {
    console.error('[FlipChecker API] Deals PATCH error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ============================================================================
// DELETE - Remove deal
// ============================================================================

export async function DELETE(request) {
  try {
    // Bearer JWT (extension) or session cookies (dashboard)
    const auth = await authenticateRequest(request)
    if (auth.error) {
      return NextResponse.json({ error: auth.error }, { status: auth.status })
    }

    // `supabase` runs as the authenticated user (RLS applies)
    const { user, supabase } = auth

    const { searchParams } = new URL(request.url)
    const id = searchParams.get('id')

    if (!id) {
      return NextResponse.json({ error: 'Missing deal ID' }, { status: 400 })
    }

    // Delete deal and learn whether a row was actually removed
    const { data: deleted, error } = await supabase
      .from('deals')
      .delete()
      .eq('id', id)
      .eq('user_id', user.id)
      .select('id')

    if (error) {
      console.error('[FlipChecker API] Deal delete error:', error)
      return NextResponse.json({ error: 'Failed to delete deal' }, { status: 500 })
    }

    if (!deleted || deleted.length === 0) {
      // Unknown id, someone else's deal, or already deleted: change nothing
      return NextResponse.json({ error: 'Deal not found' }, { status: 404 })
    }

    // Recount instead of decrementing, so repeated deletes cannot lower the counter
    const serviceClient = await createServiceClient()
    await syncDealCount(serviceClient, user.id)

    return NextResponse.json({ success: true })

  } catch (error) {
    console.error('[FlipChecker API] Deals DELETE error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
