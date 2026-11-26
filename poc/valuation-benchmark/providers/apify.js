// Apify adapter — same actor as the uncommitted fallback in lib/ebay.js
// (caffein.dev~ebay-sold-listings), so both candidates are benchmarked side by side.

export const name = 'apify'

export function isConfigured() {
  const t = process.env.APIFY_API_TOKEN
  return Boolean(t && t !== 'your_apify_token')
}

export async function fetchComparables(product, { days = 90, count = 240 } = {}) {
  const res = await fetch(
    'https://api.apify.com/v2/acts/caffein.dev~ebay-sold-listings/run-sync-get-dataset-items',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.APIFY_API_TOKEN}`,
      },
      body: JSON.stringify({ keyword: product.query, daysToScrape: days, count, ebaySite: 'ebay.com' }),
      signal: AbortSignal.timeout(120_000),
    }
  )

  if (!res.ok) {
    const err = new Error(`apify ${res.status}`)
    err.status = res.status
    throw err
  }

  const items = await res.json()
  return (Array.isArray(items) ? items : []).map((it) => ({
    title: it.title,
    url: it.url,
    condition: it.condition || null,
    soldDate: it.endedAt || null,
    price: num(it.soldPrice),
    priceIsUpperBound: false,
    shipping: num(it.shippingPrice),
    currency: 'USD',
  }))
}

const num = (v) => {
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : null
}
