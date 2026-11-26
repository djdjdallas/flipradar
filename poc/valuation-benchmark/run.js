#!/usr/bin/env node
// Valuation provider benchmark (audit §8). Standalone: imports nothing from the app.
//
//   node run.js --provider compsniper [--limit 10] [--group switch] [--delay 2500]
//   node run.js --selftest
//
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import * as compsniper from './providers/compsniper.js'
import * as apify from './providers/apify.js'
import { valuate } from './lib/valuate.js'
import { quantile, median, round2 } from './lib/stats.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROVIDERS = { compsniper, apify }

const { values: args } = parseArgs({
  options: {
    provider: { type: 'string', default: 'compsniper' },
    limit: { type: 'string' },
    group: { type: 'string' },
    delay: { type: 'string', default: '2500' }, // free plan = 30 req/min
    days: { type: 'string', default: '90' },
    selftest: { type: 'boolean', default: false },
  },
})

const products = loadProducts(join(HERE, 'products.csv'))
  .filter((p) => !args.group || p.group === args.group)
  .slice(0, args.limit ? Number(args.limit) : undefined)

if (args.selftest) selftest()
else await main()

async function main() {
  const provider = PROVIDERS[args.provider]
  if (!provider) die(`Unknown provider "${args.provider}". Options: ${Object.keys(PROVIDERS).join(', ')}`)
  if (!provider.isConfigured()) die(`${args.provider} is not configured — set its API key env var (see README).`)

  console.log(`Benchmarking ${provider.name} on ${products.length} products…\n`)
  const rows = []

  for (const [i, product] of products.entries()) {
    const started = Date.now()
    let row
    try {
      const comps = await withRetry(() => provider.fetchComparables(product, { days: Number(args.days) }))
      row = { ok: true, latencyMs: Date.now() - started, product, result: valuate(provider.name, product, comps) }
    } catch (err) {
      row = { ok: false, latencyMs: Date.now() - started, product, error: err.message, status: err.status }
      if (err.code === 'quota_exceeded') {
        rows.push(row)
        console.error('\nQuota exceeded — stopping run.')
        break
      }
    }
    rows.push(row)
    logRow(i, row)
    if (i < products.length - 1) await sleep(Number(args.delay))
  }

  writeOutputs(provider.name, rows)
}

async function withRetry(fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (err) {
      const retryable = [429, 502, 503].includes(err.status) && err.code !== 'quota_exceeded'
      if (!retryable || i >= attempts) throw err
      const wait = (err.retryAfter || 10 * i) * 1000
      console.warn(`  ${err.message} — retrying in ${wait / 1000}s`)
      await sleep(wait)
    }
  }
}

function logRow(i, row) {
  const p = row.product
  const tag = `[${String(i + 1).padStart(3)}] ${p.id.padEnd(28)}`
  if (!row.ok) return console.log(`${tag} FAIL ${row.error}`)
  const r = row.result
  const err = pctError(r.medianPrice, p.benchmark_median)
  console.log(
    `${tag} median $${r.medianPrice ?? '—'}  cons $${r.conservativePrice ?? '—'}  ` +
      `comps ${r.relevantCount}/${r.rawCount}  conf ${r.confidence}  ` +
      `${err == null ? '' : `err ${(err * 100).toFixed(1)}%  `}${row.latencyMs}ms`
  )
}

function writeOutputs(providerName, rows) {
  const dir = join(HERE, 'results')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const base = join(dir, `${providerName}-${stamp}`)

  writeFileSync(`${base}.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')

  // Manual review sheet: fill `correct_id` (y/n) to measure product identification.
  const header = ['id', 'group', 'query', 'median', 'conservative', 'benchmark_median', 'abs_err_pct',
    'relevant', 'raw', 'confidence', 'latency_ms', 'error', 'comp_1', 'comp_2', 'comp_3', 'correct_id']
  const lines = rows.map((r) => {
    const v = r.result || {}
    const err = pctError(v.medianPrice, r.product.benchmark_median)
    const comps = (v.comparables || []).slice(0, 3).map((c) => `$${c.price} ${c.title}`)
    return [r.product.id, r.product.group, r.product.query, v.medianPrice, v.conservativePrice,
      r.product.benchmark_median, err == null ? '' : round2(err * 100), v.relevantCount, v.rawCount,
      v.confidence, r.latencyMs, r.error || '', comps[0], comps[1], comps[2], ''].map(csv).join(',')
  })
  writeFileSync(`${base}-review.csv`, [header.join(','), ...lines].join('\n') + '\n')

  const summary = summarize(rows)
  writeFileSync(`${base}-summary.json`, JSON.stringify(summary, null, 2))
  printSummary(summary)
  console.log(`\nWrote ${base}.jsonl, -review.csv, -summary.json`)
}

function summarize(rows) {
  const ok = rows.filter((r) => r.ok)
  const latencies = rows.map((r) => r.latencyMs).sort((a, b) => a - b)
  const errors = ok
    .map((r) => pctError(r.result.medianPrice, r.product.benchmark_median))
    .filter((e) => e != null)
    .sort((a, b) => a - b)
  const enoughComps = ok.filter((r) => r.result.sampleCount >= 5).length

  return {
    products: rows.length,
    successRate: ratio(ok.length, rows.length),
    sufficientCompsRate: ratio(enoughComps, rows.length),
    benchmarkedProducts: errors.length,
    medianAbsError: errors.length ? round2(median(errors)) : null,
    p95LatencyMs: latencies.length ? Math.round(quantile(latencies, 0.95)) : null,
    unlabeledActiveFallbacks: ok.filter((r) => r.result.priceBasis !== 'sold').length,
    upperBoundPriceShare: ratio(
      ok.reduce((s, r) => s + r.result.upperBoundCount, 0),
      ok.reduce((s, r) => s + r.result.relevantCount, 0)
    ),
    billableRequests: ok.length, // CompSniper: failed requests are not charged
  }
}

function printSummary(s) {
  const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`)
  const checks = [
    ['Successful API requests', pct(s.successRate), s.successRate >= 0.99, '≥ 99%'],
    ['Products with ≥5 relevant comps', pct(s.sufficientCompsRate), s.sufficientCompsRate >= 0.9, '≥ 90%'],
    ['Median absolute pricing error', `${pct(s.medianAbsError)} (n=${s.benchmarkedProducts})`,
      s.medianAbsError == null ? null : s.medianAbsError <= 0.15, '≤ 15%'],
    ['p95 latency', `${s.p95LatencyMs}ms`, s.p95LatencyMs < 8000, '< 8000ms'],
    ['Unlabeled active-price fallbacks', String(s.unlabeledActiveFallbacks), s.unlabeledActiveFallbacks === 0, '0'],
    ['Correct product identification', 'manual — fill correct_id in review CSV', null, '≥ 95%'],
  ]
  console.log('\n── Acceptance criteria (audit §8) ──')
  for (const [label, value, pass, target] of checks) {
    const mark = pass == null ? ' ?  ' : pass ? 'PASS' : 'FAIL'
    console.log(`${mark}  ${label.padEnd(34)} ${value.padEnd(24)} target ${target}`)
  }
  console.log(`\nBillable requests: ${s.billableRequests}   Best-Offer rows priced at upper bound: ${pct(s.upperBoundPriceShare)}`)
}

// ── helpers ────────────────────────────────────────────────────────────────

function loadProducts(path) {
  const [head, ...lines] = readFileSync(path, 'utf8').trim().split('\n')
  const keys = head.split(',')
  return lines
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => {
      const cells = l.split(',')
      const p = Object.fromEntries(keys.map((k, i) => [k, (cells[i] || '').trim()]))
      p.benchmark_median = p.benchmark_median ? Number(p.benchmark_median) : null
      return p
    })
}

function pctError(estimate, truth) {
  if (estimate == null || !truth) return null
  return Math.abs(estimate - truth) / truth
}

const ratio = (a, b) => (b ? round2(a / b) : null)
const csv = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function die(msg) {
  console.error(msg)
  process.exit(1)
}

// Offline check of the matching + valuation logic — no network, no API key.
function selftest() {
  const product = { id: 'switch-oled', query: 'nintendo switch oled', must: 'switch;oled', exclude: 'lite', condition: 'used' }
  const comps = [
    ['Nintendo Switch OLED White Console', 245], ['Nintendo Switch OLED Neon', 230],
    ['Switch OLED model w/ dock', 260], ['Nintendo Switch OLED - Mario Red', 255],
    ['Nintendo Switch OLED console only', 220], ['Nintendo Switch OLED FOR PARTS', 90],
    ['Nintendo Switch Lite', 120], ['Switch OLED empty box', 15], ['Nintendo Switch OLED', 900],
  ].map(([title, price]) => ({ title, price, shipping: 0, priceIsUpperBound: false }))

  const r = valuate('selftest', product, comps)
  const expect = (cond, msg) => {
    if (!cond) die(`selftest FAILED: ${msg}\n${JSON.stringify(r, null, 2)}`)
  }
  expect(r.relevantCount === 6, `relevantCount should be 6, got ${r.relevantCount}`)
  expect(r.sampleCount === 5, `outlier $900 should be trimmed, sampleCount ${r.sampleCount}`)
  expect(r.medianPrice === 245, `median should be 245, got ${r.medianPrice}`)
  expect(r.conservativePrice === 230, `p25 should be 230, got ${r.conservativePrice}`)
  expect(r.rejectReasons['excluded:for parts'] === 1, 'for-parts listing should be rejected')
  expect(loadProducts(join(HERE, 'products.csv')).length === 100, 'products.csv should have 100 rows')
  console.log('selftest passed:', { median: r.medianPrice, conservative: r.conservativePrice, confidence: r.confidence, rejected: r.rejectReasons })
}
