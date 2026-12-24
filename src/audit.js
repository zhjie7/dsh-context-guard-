/**
 * Read-only plugin inventory diagnostics plus the explicit, opt-in disable
 * operation used by `/ctx doctor`, `/ctx plugins`, and `/ctx disable`.
 */
const BILLION_CONTEXT = /billion-context/i
const BILLION_CONTEXT_GATE = /dsh-compaction-gate/i
const CONTEXT_RELATED = /billion-context|dsh-context|context-guard|dsh-cost-meter|dshmarket|modlens/i

/**
 * Global flag set by billion-context's native DSH entry (0.1.219) when it is
 * actually intercepting requests. The separate `bili-compaction-gate` entry
 * stays mounted even when bili-native is disabled, so the gate entry alone is
 * not a conflict signal; this verdict is the authoritative runtime signal.
 */
export const BILLION_VERDICT_KEY = '__BILI_DSH_COMPACTION_VERDICT__'

/** Versions whose global verdict behaviour was inspected directly in the package. */
export const BILLION_SUPPORTED_VERSIONS = '0.1.x（已在 0.1.219 解包核对）'

function safeRawText(value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Classify the raw global verdict. `active` is the one value billion-context
 * sets when intercepting; `undefined` is missing (version mismatch or startup
 * race); recognized inactive values mean its native compression is off; every
 * other value is unexpected and treated conservatively.
 */
export function inspectBillionContextVerdict(target = globalThis) {
  let raw
  try {
    raw = target?.[BILLION_VERDICT_KEY]
  } catch {
    raw = undefined
  }
  if (raw === 'active') return { state: 'active', raw, rawText: safeRawText(raw) }
  if (raw === undefined) return { state: 'missing', raw, rawText: 'undefined' }
  if (raw === false || raw === 'off' || raw === 'inactive' || raw === 'disabled') {
    return { state: 'inactive', raw, rawText: safeRawText(raw) }
  }
  return { state: 'unexpected', raw, rawText: safeRawText(raw) }
}

/** Pure helper kept for callers that only need the strict active check. */
export function isBillionContextVerdictActive(target = globalThis) {
  return inspectBillionContextVerdict(target).state === 'active'
}

/**
 * Decide whether the guard must yield compaction.
 *
 * - `active`: always yield.
 * - main billion-context entry present + `inactive`: safe to run ours.
 * - main entry present + `missing`/`unexpected`: the internal global contract
 *   may have changed or not initialized yet, so yield conservatively.
 * - no enabled main entry (gate-only, disabled native, or absent): run ours
 *   unless the raw verdict still says active.
 */
export function evaluateBillionContextGate({ verdict, mainEntry }) {
  const state = verdict?.state ?? 'missing'
  if (state === 'active') return { blocked: true, mode: 'active', reason: 'verdict-active' }
  if (!mainEntry) return { blocked: false, mode: 'none', reason: 'no-main-entry' }
  if (state === 'inactive') return { blocked: false, mode: 'inactive', reason: 'verdict-inactive' }
  if (state === 'unexpected') return { blocked: true, mode: 'conservative-unexpected', reason: `verdict-unexpected:${verdict?.rawText ?? 'undefined'}` }
  return { blocked: true, mode: 'conservative-missing', reason: 'verdict-missing' }
}

/** Best-effort bundle version for diagnostics; undefined when host hides it. */
export async function readBillionContextVersion(ctx, entry) {
  if (typeof entry?.version === 'string' && entry.version.length > 0) return entry.version
  const manager = getPluginManager(ctx)
  if (!manager || typeof manager.listBundles !== 'function') return undefined
  try {
    const bundles = await manager.listBundles()
    if (!Array.isArray(bundles)) return undefined
    const match = bundles.find(bundle => (
      BILLION_CONTEXT.test(String(bundle?.name ?? ''))
      && !BILLION_CONTEXT_GATE.test(String(bundle?.name ?? ''))
    ))
    const version = match?.version ?? match?.installTarget?.version
    return typeof version === 'string' && version.length > 0 ? version : undefined
  } catch {
    return undefined
  }
}

/** Extract a readable module/package label from a pluginManager entry. */
export function entryLabel(entry) {
  return String(entry?.moduleName ?? entry?.entryId ?? 'unknown')
}

/**
 * Find an enabled billion-context main entry. The auxiliary
 * `billion-context/dsh-compaction-gate` entry is intentionally excluded: it is
 * designed to stay active even when bili-native is disabled, and its presence
 * does not mean billion-context owns request compaction.
 */
export function findBillionContext(entries) {
  if (!Array.isArray(entries)) return undefined
  return entries.find(entry => (
    entry?.enabled !== false
    && BILLION_CONTEXT.test(entryLabel(entry))
    && !BILLION_CONTEXT_GATE.test(entryLabel(entry))
  ))
}

/** Context-related entries for `/ctx plugins` (enabled and disabled, for clarity). */
export function collectContextPlugins(entries) {
  if (!Array.isArray(entries)) return []
  return entries
    .filter(entry => CONTEXT_RELATED.test(entryLabel(entry)))
    .map(entry => ({
      entryId: entry.entryId,
      moduleName: entry.moduleName,
      enabled: entry.enabled !== false,
      readOnlyReason: entry.readOnlyReason,
    }))
}

/** Resolve the optional pluginManager service; undefined when this profile has none. */
export function getPluginManager(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('pluginManager') : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the plugin inventory. The service is optional, so every failure becomes
 * `{ available: false, error }` instead of breaking a command or a step.
 */
export async function readPluginInventory(ctx) {
  const manager = getPluginManager(ctx)
  if (!manager || typeof manager.listPlugins !== 'function') {
    return { available: false, entries: [], error: 'pluginManager 服务不可用' }
  }
  try {
    const entries = await manager.listPlugins()
    return { available: true, entries: Array.isArray(entries) ? entries : [] }
  } catch (error) {
    return { available: false, entries: [], error: error?.message ?? String(error) }
  }
}

/**
 * Find an unambiguous plugin entry for an explicit `/ctx disable <query>`.
 * Accepts exact entryId, exact moduleName, or a case-insensitive substring.
 */
export function findDisableCandidate(entries, query) {
  if (!Array.isArray(entries)) return { error: '没有可用的插件列表' }
  const q = String(query ?? '').trim()
  if (!q) return { error: '请提供插件 id，例如 /ctx disable billion-context' }
  if (/context-guard/i.test(q)) return { error: '不能通过本插件禁用 dsh-context-guard 自身' }
  const exact = entries.filter(entry => entry?.entryId === q || entry?.moduleName === q)
  if (exact.length === 1) return { entry: exact[0] }
  if (exact.length > 1) return { error: `匹配到多个插件，请用 entryId 精确指定：${exact.map(entryLabel).join(', ')}` }
  const loose = entries.filter(entry => entryLabel(entry).toLowerCase().includes(q.toLowerCase()))
  if (loose.length === 1) return { entry: loose[0] }
  if (loose.length === 0) return { error: `未找到匹配 "${q}" 的插件` }
  return { error: `匹配到多个插件，请用更精确的 id：${loose.map(entryLabel).join(', ')}` }
}

/**
 * Disable one plugin through pluginManager. Only called by the command layer
 * after the explicit allowDisable gate; never invoked automatically.
 */
export async function disablePlugin(ctx, entry) {
  const manager = getPluginManager(ctx)
  if (!manager || typeof manager.setPluginEnabled !== 'function') {
    return { ok: false, message: 'pluginManager 服务不可用' }
  }
  if (entry.readOnlyReason) {
    return { ok: false, message: `${entryLabel(entry)} 为只读条目（${entry.readOnlyReason}），无法通过插件管理禁用` }
  }
  try {
    const result = await manager.setPluginEnabled(entry.entryId, false)
    const restart = result?.restartReason ? `（需要重启：${result.restartReason}）` : ''
    return { ok: true, message: `已禁用 ${entryLabel(entry)}${restart}` }
  } catch (error) {
    return { ok: false, message: `禁用失败：${error?.message ?? String(error)}` }
  }
}
