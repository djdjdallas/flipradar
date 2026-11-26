// Turns raw comparables into the standardized ValuationResult from the audit.
import { isComparable } from './match.js'
import { median, quantile, trimOutliers, round2 } from './stats.js'

const MIN_COMPS = 5

export function valuate(providerName, product, comparables) {
  const judged = comparables.map((c) => ({ ...c, match: isComparable(c.title, product) }))
  const relevant = judged.filter((c) => c.match.ok && c.price > 0)
  const prices = trimOutliers(relevant.map((c) => c.price))

  const enough = prices.length >= MIN_COMPS
  return {
    provider: providerName,
    productId: product.id,
    condition: product.condition || 'any',
    currency: 'USD',
    priceBasis: 'sold', // both adapters return completed sales only
    medianPrice: enough ? round2(median(prices)) : null,
    conservativePrice: enough ? round2(quantile(prices, 0.25)) : null,
    sampleCount: prices.length,
    rawCount: comparables.length,
    relevantCount: relevant.length,
    upperBoundCount: relevant.filter((c) => c.priceIsUpperBound).length,
    confidence: confidence(prices),
    fetchedAt: new Date().toISOString(),
    rejectReasons: tally(judged.filter((c) => !c.match.ok).map((c) => c.match.reason)),
    comparables: relevant.slice(0, 10),
  }
}

// 0–1. Rewards sample size, penalises spread. A heuristic, not a calibrated model.
function confidence(sorted) {
  if (sorted.length < MIN_COMPS) return 0
  const m = median(sorted)
  const spread = m > 0 ? (quantile(sorted, 0.75) - quantile(sorted, 0.25)) / m : 1
  const sizeScore = Math.min(1, sorted.length / 30)
  const spreadScore = Math.max(0, 1 - spread)
  return round2(0.5 * sizeScore + 0.5 * spreadScore)
}

function tally(list) {
  return list.reduce((acc, k) => ((acc[k] = (acc[k] || 0) + 1), acc), {})
}
