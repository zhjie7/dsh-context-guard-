/**
 * Adaptive compaction helpers.
 *
 * Stock compaction retains a fixed `retainTokens` tail priced against the
 * conversation surface only. On local models the fixed request scaffolding
 * (tools + system message) can already be a large share of the window, so a
 * low watermark expressed as a fraction of the whole window may be smaller
 * than that fixed overhead. Retaining `low` tokens of history then makes it
 * impossible to ever get below the pressure threshold, and the stock loop
 * eventually throws after compacting only a tiny prefix.
 *
 * The helper below converts the total-token watermark into a realistic
 * surface-tail budget by subtracting the non-compactable overhead and the
 * summary reserve. The full-range fallback is used when even retaining the
 * most recent completed step would leave the request above the threshold.
 */

/** Estimated cost of the replacement checkpoint node (summary text + framing). */
export function summaryReserveTokens(summaryMaxTokens = 1536) {
  const cap = Number.isFinite(summaryMaxTokens) && summaryMaxTokens > 0 ? Math.ceil(summaryMaxTokens) : 1536
  return cap + 512
}

/** Tool-call balance delta contributed by one surface event. */
function toolCallDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content
    if (Array.isArray(content)) return content.filter(block => block?.type === 'tool-call').length
    return 0
  }
  if (event?.type === 'tool/result') return -1
  return 0
}

/**
 * Compute the surface-tail budget passed to stock range selection.
 *
 * @param {object} input
 * @param {object} input.session
 * @param {object} input.measurement tokenMeter.measure() result
 * @param {number} input.thresholdTokens pressure threshold (total tokens)
 * @param {number} input.lowTokens desired post-compaction total tokens
 * @param {number} [input.summaryMaxTokens]
 * @returns {undefined | {
 *   retainTokens: number,
 *   nonCompactableTokens: number,
 *   summaryReserve: number,
 *   preferredRetainTokens: number,
 *   hardRetainTokens: number,
 *   estimatedPostAtZero: number,
 * }}
 */
export function computeAdaptiveRetainTokens({
  session,
  measurement,
  thresholdTokens,
  lowTokens,
  summaryMaxTokens = 1536,
}) {
  const total = Number(measurement?.totalTokens)
  const surface = Number(measurement?.surfaceTokens)
  const pricedNodes = measurement?.nodes
  const surfaceNodes = session?.surface?.nodes
  if (!Number.isFinite(total) || !Number.isFinite(surface)
    || !Array.isArray(pricedNodes) || !Array.isArray(surfaceNodes)
    || pricedNodes.length === 0 || pricedNodes.length !== surfaceNodes.length
    || typeof session?.eventAt !== 'function') {
    return undefined
  }

  let firstIdx = 0
  try {
    if (session.eventAt(surfaceNodes[0])?.type === 'system/message') firstIdx = 1
  } catch {
    return undefined
  }
  if (firstIdx >= surfaceNodes.length) return undefined

  let protectedTokens = 0
  for (let i = 0; i < firstIdx; i += 1) {
    const tokens = Number(pricedNodes[i]?.tokens)
    if (Number.isFinite(tokens)) protectedTokens += tokens
  }

  // Everything that stays in the request regardless of which history range we
  // compact: provider/tool scaffolding outside the surface plus the protected
  // system message at surface node 0.
  const nonCompactableTokens = Math.max(0, total - surface) + protectedTokens
  const summaryReserve = summaryReserveTokens(summaryMaxTokens)
  const low = Number.isFinite(lowTokens) ? Math.max(0, lowTokens) : 0
  const threshold = Number.isFinite(thresholdTokens) ? Math.max(0, thresholdTokens) : 0
  const preferredRetainTokens = Math.max(0, low - nonCompactableTokens - summaryReserve)
  const hardRetainTokens = Math.max(0, threshold - nonCompactableTokens - summaryReserve)
  return {
    // When low is unreachable, 0 still makes stock selection keep the most
    // recent balanced step. If that alone does not fit under the threshold,
    // compactPressure falls back to compacting the remaining range as well.
    retainTokens: Math.min(preferredRetainTokens, hardRetainTokens),
    nonCompactableTokens,
    summaryReserve,
    preferredRetainTokens,
    hardRetainTokens,
    estimatedPostAtZero: nonCompactableTokens + summaryReserve,
  }
}

/**
 * Find the widest inclusive non-system surface range ending on a
 * tool-pairing-balanced boundary. Used as the final pressure fallback when
 * keeping even the latest step cannot bring the request below threshold.
 *
 * @param {object} session
 * @returns {{ start: number, end: number } | null}
 */
export function findFullCompactionRange(session) {
  const surfaceNodes = session?.surface?.nodes
  if (!Array.isArray(surfaceNodes) || surfaceNodes.length === 0 || typeof session?.eventAt !== 'function') {
    return null
  }
  let firstIdx = 0
  try {
    if (session.eventAt(surfaceNodes[0])?.type === 'system/message') firstIdx = 1
  } catch {
    return null
  }
  if (firstIdx >= surfaceNodes.length) return null

  let openToolCalls = 0
  let lastBalancedIdx = -1
  const balancedAfter = []
  try {
    for (let i = 0; i < surfaceNodes.length; i += 1) {
      openToolCalls += toolCallDelta(session.eventAt(surfaceNodes[i]))
      if (openToolCalls < 0) return null
      balancedAfter[i] = openToolCalls === 0
      if (openToolCalls === 0) lastBalancedIdx = i
    }
  } catch {
    return null
  }

  if (lastBalancedIdx < firstIdx) return null
  // Prefer compacting the whole remaining surface. If a step is still open at
  // the tail, stop at its last completed balanced boundary instead of
  // splitting a tool-call/result pair.
  const endIdx = openToolCalls === 0 ? surfaceNodes.length - 1 : lastBalancedIdx
  if (endIdx < firstIdx || balancedAfter[endIdx] !== true) return null
  return { start: surfaceNodes[firstIdx], end: surfaceNodes[endIdx] }
}
