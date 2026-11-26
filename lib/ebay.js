// eBay API helpers for price lookups

let cachedToken = null
let tokenExpiry = null

// Get OAuth token for eBay API
async function getEbayOAuthToken() {
  // Return cached token if still valid
  if (cachedToken && tokenExpiry && Date.now() < tokenExpiry) {
    return cachedToken
  }

  const credentials = Buffer.from(
    `${process.env.EBAY_APP_ID}:${process.env.EBAY_CERT_ID}`
  ).toString('base64')

  const response = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope'
  })

  if (!response.ok) {
    const errorBody = await response.text()
    console.error('eBay OAuth error:', response.status, errorBody)
    throw new Error(`Failed to get eBay OAuth token: ${response.status}`)
  }

  const data = await response.json()
  cachedToken = data.access_token
  // Token expires in seconds, cache for slightly less
  tokenExpiry = Date.now() + (data.expires_in - 60) * 1000

  return cachedToken
}

// Fetch active listings from eBay Browse API
export async function fetchEbayActiveListings(query, category = null, limit = 50) {
  try {
    const token = await getEbayOAuthToken()

    const params = new URLSearchParams({
      q: query,
      limit: String(limit),
      sort: 'price'
    })

    if (category) {
      params.set('category_ids', category)
    }

    const response = await fetch(
      `https://api.ebay.com/buy/browse/v1/item_summary/search?${params}`,
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
          'Content-Type': 'application/json'
        }
      }
    )

    if (!response.ok) {
      const errorBody = await response.text()
      console.error('eBay Browse API error:', response.status, errorBody)
      return emptyPriceResult('ebay_active')
    }

    const data = await response.json()

    if (!data.itemSummaries || data.itemSummaries.length === 0) {
      return emptyPriceResult('ebay_active')
    }

    // Extract prices (price + shipping)
    const prices = data.itemSummaries
      .map(item => {
        const price = parseFloat(item.price?.value || 0)
        const shipping = parseFloat(item.shippingOptions?.[0]?.shippingCost?.value || 0)
        return price + shipping
      })
      .filter(p => p > 0)
      .sort((a, b) => a - b)

    if (prices.length === 0) {
      return emptyPriceResult('ebay_active')
    }

    // Calculate stats
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length
    const median = prices[Math.floor(prices.length / 2)]

    // Remove outliers for low/high (10th and 90th percentile)
    const p10Index = Math.floor(prices.length * 0.1)
    const p90Index = Math.floor(prices.length * 0.9)
    const p10 = prices[p10Index] || prices[0]
    const p90 = prices[p90Index] || prices[prices.length - 1]

    return {
      source: 'ebay_active',
      sample_count: prices.length,
      low: round(p10),
      high: round(p90),
      avg: round(avg),
      median: round(median),
      samples: data.itemSummaries.slice(0, 10).map(item => ({
        title: item.title,
        price: item.price?.value,
        shipping: item.shippingOptions?.[0]?.shippingCost?.value,
        condition: item.condition,
        url: item.itemWebUrl,
        image: item.image?.imageUrl
      }))
    }
  } catch (error) {
    console.error('eBay Browse API fetch error:', error.message || error)
    return emptyPriceResult('ebay_active')
  }
}

// Fetch sold/completed listings from eBay Finding API
export async function fetchEbaySoldListings(query, category = null, limit = 50) {
  try {
    const appId = process.env.EBAY_APP_ID
    if (!appId) {
      console.error('eBay Finding API: EBAY_APP_ID not configured')
      return emptyPriceResult('ebay_sold')
    }

    const params = new URLSearchParams({
      'OPERATION-NAME': 'findCompletedItems',
      'SERVICE-VERSION': '1.0.0',
      'SECURITY-APPNAME': appId,
      'RESPONSE-DATA-FORMAT': 'JSON',
      'REST-PAYLOAD': '',
      'keywords': query,
      'paginationInput.entriesPerPage': String(limit),
      'itemFilter(0).name': 'SoldItemsOnly',
      'itemFilter(0).value': 'true',
      'sortOrder': 'PricePlusShippingLowest'
    })

    if (category) {
      params.set('categoryId', category)
    }

    const response = await fetch(
      `https://svcs.ebay.com/services/search/FindingService/v1?${params}`
    )

    if (!response.ok) {
      const errorBody = await response.text()
      console.error('eBay Finding API error:', response.status, errorBody)
      return emptyPriceResult('ebay_sold')
    }

    const data = await response.json()
    const result = data.findCompletedItemsResponse?.[0]
    const items = result?.searchResult?.[0]?.item

    if (!items || items.length === 0) {
      return emptyPriceResult('ebay_sold')
    }

    const prices = items
      .map(item => {
        const price = parseFloat(item.sellingStatus?.[0]?.currentPrice?.[0]?.__value__ || 0)
        const shipping = parseFloat(item.shippingInfo?.[0]?.shippingServiceCost?.[0]?.__value__ || 0)
        return price + shipping
      })
      .filter(p => p > 0)
      .sort((a, b) => a - b)

    if (prices.length === 0) {
      return emptyPriceResult('ebay_sold')
    }

    const avg = prices.reduce((a, b) => a + b, 0) / prices.length
    const median = prices[Math.floor(prices.length / 2)]
    const p10Index = Math.floor(prices.length * 0.1)
    const p90Index = Math.floor(prices.length * 0.9)
    const p10 = prices[p10Index] || prices[0]
    const p90 = prices[p90Index] || prices[prices.length - 1]

    return {
      source: 'ebay_sold',
      sample_count: prices.length,
      low: round(p10),
      high: round(p90),
      avg: round(avg),
      median: round(median),
      samples: items.slice(0, 10).map(item => ({
        title: item.title?.[0],
        price: item.sellingStatus?.[0]?.currentPrice?.[0]?.__value__,
        shipping: item.shippingInfo?.[0]?.shippingServiceCost?.[0]?.__value__,
        condition: item.condition?.[0]?.conditionDisplayName?.[0],
        url: item.viewItemURL?.[0],
        image: item.galleryURL?.[0]
      }))
    }
  } catch (error) {
    console.error('eBay Finding API fetch error:', error.message || error)
    return emptyPriceResult('ebay_sold')
  }
}

// Generate eBay search URL for manual lookup
export function generateEbaySearchUrl(query, soldOnly = false) {
  const params = new URLSearchParams({
    _nkw: query,
    _sop: '13' // Sort by price + shipping lowest
  })

  if (soldOnly) {
    params.set('LH_Complete', '1')
    params.set('LH_Sold', '1')
  }

  return `https://www.ebay.com/sch/i.html?${params.toString()}`
}

// Fetch sold listings via Apify eBay Sold Listings actor (caffein.dev/ebay-sold-listings)
export async function fetchEbayViaApify(query, category = null, limit = 50) {
  const token = process.env.APIFY_API_TOKEN
  if (!token || token === 'your_apify_token') {
    console.log('Apify: APIFY_API_TOKEN not configured, skipping')
    return emptyPriceResult('apify')
  }

  try {
    const actorId = 'caffein.dev~ebay-sold-listings'
    const input = {
      keyword: query,
      daysToScrape: 30,
      count: limit,
      ebaySite: 'ebay.com'
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 45000)

    const response = await fetch(
      `https://api.apify.com/v2/acts/${actorId}/run-sync-get-dataset-items`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(input),
        signal: controller.signal
      }
    )

    clearTimeout(timeoutId)

    if (!response.ok) {
      const errorBody = await response.text()
      console.error('Apify API error:', response.status, errorBody)
      return emptyPriceResult('apify')
    }

    const items = await response.json()

    if (!Array.isArray(items) || items.length === 0) {
      console.log('Apify: No sold items returned for query:', query)
      return emptyPriceResult('apify')
    }

    // Extract prices — use totalPrice (sold + shipping) when available, else soldPrice
    const prices = items
      .map(item => {
        if (item.totalPrice) return parseFloat(item.totalPrice)
        const sold = parseFloat(item.soldPrice || 0)
        const shipping = parseFloat(item.shippingPrice || 0)
        return sold + shipping
      })
      .filter(p => p > 0)
      .sort((a, b) => a - b)

    if (prices.length === 0) {
      return emptyPriceResult('apify')
    }

    const avg = prices.reduce((a, b) => a + b, 0) / prices.length
    const median = prices[Math.floor(prices.length / 2)]
    const p10Index = Math.floor(prices.length * 0.1)
    const p90Index = Math.floor(prices.length * 0.9)
    const p10 = prices[p10Index] || prices[0]
    const p90 = prices[p90Index] || prices[prices.length - 1]

    console.log(`Apify: Got ${prices.length} sold items for "${query}", range $${p10}-$${p90}`)

    return {
      source: 'apify',
      sample_count: prices.length,
      low: round(p10),
      high: round(p90),
      avg: round(avg),
      median: round(median),
      samples: items.slice(0, 10).map(item => ({
        title: item.title || '',
        price: item.soldPrice || item.totalPrice || null,
        shipping: item.shippingPrice || null,
        condition: null,
        url: item.url || null,
        image: null,
        soldDate: item.endedAt || null
      }))
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      console.error('Apify: Request timed out for query:', query)
    } else {
      console.error('Apify fetch error:', error.message || error)
    }
    return emptyPriceResult('apify')
  }
}

function emptyPriceResult(source) {
  return {
    source,
    sample_count: 0,
    low: null,
    high: null,
    avg: null,
    median: null,
    samples: []
  }
}

function round(num) {
  return Math.round(num * 100) / 100
}
