// CompSniper adapter — GET /v1/scrape (eBay sold listings).
// Docs: https://api.compsniper.com/docs/api-reference
// Returns raw comparables; valuation math happens in lib/valuate.js so every
// provider is scored identically.

const BASE = 'https://api.compsniper.com/v1'

export const name = 'compsniper'

export function isConfigured() {
  return Boolean(process.env.COMPSNIPER_API_KEY)
}

export async function fetchComparables(product, { days = 90, count = 240, bestOffer = true } = {}) {
  const soldAfter = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10)
  const params = new URLSearchParams({
    keyword: product.query,
    count: String(count),
    ebaySite: 'ebay.com',
    sold: 'true',
    soldAfter,
    itemCondition: product.condition || 'any',
    bestOfferPrice: String(bestOffer),
  })
  if (product.ebay_category_id) params.set('categoryId', product.ebay_category_id)

  const res = await fetch(`${BASE}/scrape?${params}`, {
    headers: { Authorization: `Bearer ${process.env.COMPSNIPER_API_KEY}` },
    signal: AbortSignal.timeout(60_000),
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const err = new Error(`compsniper ${res.status} ${body?.error?.code || body?.code || ''}`.trim())
    err.status = res.status
    err.code = body?.error?.code || body?.code || null
    err.retryAfter = Number(res.headers.get('retry-after')) || null
    throw err
  }

  const data = await res.json()
  return (data.items || []).map((it) => {
    const sold = num(it.soldPrice)
    const accepted = it.acceptedOfferPriceStatus === 'found' ? num(it.acceptedOfferPrice) : null
    return {
      title: it.title,
      url: it.url,
      condition: it.condition || null,
      soldDate: it.endedAt || null,
      // soldPrice is only an upper bound on accepted Best Offers — prefer the real figure.
      price: accepted ?? sold,
      priceIsUpperBound: Boolean(it.bestOfferAccepted && accepted == null),
      shipping: num(it.shippingPrice),
      currency: it.soldCurrency || 'USD',
    }
  })
}

const num = (v) => {
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : null
}
