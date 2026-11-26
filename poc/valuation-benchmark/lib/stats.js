// Pure statistics helpers. No I/O.

export function quantile(sorted, q) {
  if (sorted.length === 0) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

export const median = (sorted) => quantile(sorted, 0.5)

// Drop outliers outside 1.5 * IQR. Keeps everything when the sample is tiny.
export function trimOutliers(values) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length < 5) return sorted
  const q1 = quantile(sorted, 0.25)
  const q3 = quantile(sorted, 0.75)
  const iqr = q3 - q1
  return sorted.filter((v) => v >= q1 - 1.5 * iqr && v <= q3 + 1.5 * iqr)
}

export const round2 = (n) => (n == null ? null : Math.round(n * 100) / 100)
