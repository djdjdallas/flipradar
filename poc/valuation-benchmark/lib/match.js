// Relevance filter: decides whether a sold listing is a true comparable for a
// benchmark product. Deterministic on purpose — this is what we are measuring.

// Listings that are almost never a comparable for a working, complete item.
const GLOBAL_EXCLUDES = [
  'for parts', 'not working', 'broken', 'as is', 'as-is', 'read description',
  'box only', 'empty box', 'case only', 'no console', 'manual only',
  'replacement', 'shell', 'skin', 'decal', 'charger only', 'cable only',
  'lot of', 'bundle lot', 'wholesale', 'reproduction', 'repro',
]

const norm = (s) => ` ${String(s || '').toLowerCase().replace(/[^a-z0-9.+]+/g, ' ')} `

/**
 * product.must: "switch;oled" — every group must match; "a|b" within a group = any of.
 * product.exclude: extra exclusion terms separated by ";".
 */
export function isComparable(title, product) {
  const t = norm(title)
  const has = (term) => t.includes(norm(term))

  const mustGroups = splitList(product.must)
  for (const group of mustGroups) {
    if (!group.split('|').some(has)) return { ok: false, reason: `missing:${group}` }
  }

  const excludes = [...GLOBAL_EXCLUDES, ...splitList(product.exclude)]
  const hit = excludes.find(has)
  if (hit) return { ok: false, reason: `excluded:${hit}` }

  return { ok: true }
}

function splitList(s) {
  return String(s || '').split(';').map((x) => x.trim()).filter(Boolean)
}
