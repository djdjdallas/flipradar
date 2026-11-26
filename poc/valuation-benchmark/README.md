# Valuation provider benchmark

Standalone proof of concept from the Nov 2026 data-provider audit (§8). It does not import
from or write to the production app.

```bash
node run.js --selftest                                   # offline check, no key needed
COMPSNIPER_API_KEY=cs_live_... node run.js --limit 5     # smoke test (5 requests)
COMPSNIPER_API_KEY=cs_live_... node run.js               # full 100-product run
APIFY_API_TOKEN=... node run.js --provider apify         # same benchmark, Apify actor
```

Options: `--group switch` (playstation|xbox|switch|ds3ds|retro|accessories|games),
`--days 90` (sold window), `--delay 2500` (ms between calls; the free plan allows 30/min).

## Before the full run

1. **Fill `benchmark_median`** in `products.csv` for each product using eBay Seller Hub →
   Product Research (90 days, sold, matching condition). This is the ground truth; without
   it, pricing error can't be measured.
2. **Budget:** the full run uses about 100 billable requests, which is the free plan's whole
   monthly quota with nothing left for retries or reruns. Use the $9 Starter plan (2,000/mo)
   for the benchmark.

## Outputs (`results/`)

- `*-summary.json`: pass/fail against the audit's thresholds
- `*-review.csv`: one row per product with the top 3 comps. Fill `correct_id` (y/n) by hand
  to score product identification (target ≥ 95%)
- `*.jsonl`: full raw results

## How it values

The relevance filter (`lib/match.js`) applies per-product `must`/`exclude` terms plus global
exclusions (for parts, box only, lots and similar). It then trims IQR outliers, reports the
median, and reports p25 as the conservative price. It needs at least 5 relevant comps or it
returns no price. Accepted Best Offer prices replace `soldPrice` when CompSniper returns
them, because `soldPrice` is only an upper bound for those sales.
