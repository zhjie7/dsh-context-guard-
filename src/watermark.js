/**
 * Watermark defaults, validation, resolution, and the tiny persistent config
 * file used by `/ctx ... --save`.
 *
 * Pure functions accept plain numbers/objects so they can be unit-tested
 * without a DSH runtime. Filesystem helpers live at the bottom.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONTEXT_WINDOW = 65536

/** Default config: tuned for a 64K local llama.cpp window. */
export const DEFAULT_CONFIG = Object.freeze({
  highRatio: 0.6875, // 45056 / 65536
  lowRatio: 0.34375, // 22528 / 65536
  reserveOutputTokens: 8192,
  safetyMarginTokens: 2048,
  maxTokens: 1536,
  compactionRetries: 1,
  maxOverflowRetries: 2,
  defaultContextWindow: DEFAULT_CONTEXT_WINDOW,

  // Auto-continue ("max-tokens" continuation)
  maxCount: 3,
  maxTotalTokens: 12288,
  // Skip auto-continue when the truncated turn produced no/short visible text
  // (for example, reasoning-only output) or when the continuation repeats the
  // previous tail / repeats a line.
  continueMinTextChars: 8,
  continueDuplicateMinChars: 32,
  continueCompareWindowChars: 2048,

  // Tool result spill
  spillThresholdChars: 6000,
  spillHeadChars: 1200,
  spillTailChars: 1200,
  spillRetentionDays: 7,
  spillMaxFiles: 200,
  spillRedactSecrets: true,
  spillMaxFileBytes: 5_000_000,

  // Summary tuning
  summaryTemperature: 0.2,
  summaryMaxTokens: 1536,

  // Conflict management: read-only by default.
  allowDisable: false,

  // Functional kill switches. They allow degrading one failure domain without
  // removing the plugin (diagnostics and manual `/ctx compact` stay available).
  features: Object.freeze({
    compaction: true,
    autoContinue: true,
    spill: true,
    audit: true,
  }),

  // Empty means ~/.dsh/context-guard.json (shared across profiles; set an
  // explicit path to keep per-profile watermarks).
  configPath: '',
})

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

/**
 * Normalize plugin-row config into the flat guard config. Unknown keys are
 * ignored; invalid values fall back to defaults instead of preventing the
 * plugin from activating.
 * @param {Record<string, unknown>} [raw]
 */
export function normalizeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULT_CONFIG }
  cfg.highRatio = finiteNumber(source.highRatio, cfg.highRatio)
  cfg.lowRatio = finiteNumber(source.lowRatio, cfg.lowRatio)
  if (!(cfg.highRatio > 0 && cfg.highRatio < 1)) cfg.highRatio = DEFAULT_CONFIG.highRatio
  if (!(cfg.lowRatio > 0 && cfg.lowRatio < cfg.highRatio)) cfg.lowRatio = DEFAULT_CONFIG.lowRatio
  cfg.reserveOutputTokens = nonNegativeInteger(source.reserveOutputTokens, cfg.reserveOutputTokens)
  cfg.safetyMarginTokens = nonNegativeInteger(source.safetyMarginTokens, cfg.safetyMarginTokens)
  cfg.maxTokens = positiveInteger(source.maxTokens, cfg.maxTokens)
  cfg.compactionRetries = nonNegativeInteger(source.compactionRetries, cfg.compactionRetries)
  cfg.maxOverflowRetries = nonNegativeInteger(source.maxOverflowRetries, cfg.maxOverflowRetries)
  cfg.defaultContextWindow = positiveInteger(source.defaultContextWindow, cfg.defaultContextWindow)
  cfg.maxCount = positiveInteger(source.maxCount, cfg.maxCount)
  cfg.maxTotalTokens = positiveInteger(source.maxTotalTokens, cfg.maxTotalTokens)
  cfg.continueMinTextChars = nonNegativeInteger(source.continueMinTextChars, cfg.continueMinTextChars)
  cfg.continueDuplicateMinChars = positiveInteger(source.continueDuplicateMinChars, cfg.continueDuplicateMinChars)
  cfg.continueCompareWindowChars = positiveInteger(source.continueCompareWindowChars, cfg.continueCompareWindowChars)
  cfg.spillThresholdChars = positiveInteger(source.spillThresholdChars, cfg.spillThresholdChars)
  cfg.spillHeadChars = nonNegativeInteger(source.spillHeadChars, cfg.spillHeadChars)
  cfg.spillTailChars = nonNegativeInteger(source.spillTailChars, cfg.spillTailChars)
  cfg.spillRetentionDays = positiveInteger(source.spillRetentionDays, cfg.spillRetentionDays)
  cfg.spillMaxFiles = positiveInteger(source.spillMaxFiles, cfg.spillMaxFiles)
  cfg.spillRedactSecrets = typeof source.spillRedactSecrets === 'boolean' ? source.spillRedactSecrets : cfg.spillRedactSecrets
  cfg.spillMaxFileBytes = positiveInteger(source.spillMaxFileBytes, cfg.spillMaxFileBytes)
  cfg.summaryTemperature = finiteNumber(source.summaryTemperature, cfg.summaryTemperature)
  if (cfg.summaryTemperature < 0 || cfg.summaryTemperature > 2) cfg.summaryTemperature = DEFAULT_CONFIG.summaryTemperature
  cfg.summaryMaxTokens = positiveInteger(source.summaryMaxTokens, cfg.summaryMaxTokens)
  cfg.allowDisable = typeof source.allowDisable === 'boolean' ? source.allowDisable : cfg.allowDisable
  cfg.configPath = typeof source.configPath === 'string' ? source.configPath : cfg.configPath
  cfg.features = {}
  const rawFeatures = source.features && typeof source.features === 'object' ? source.features : {}
  for (const key of Object.keys(DEFAULT_CONFIG.features)) {
    cfg.features[key] = typeof rawFeatures[key] === 'boolean' ? rawFeatures[key] : DEFAULT_CONFIG.features[key]
  }
  return cfg
}

/** Expand a leading `~` and resolve the default guard config path. */
export function resolveConfigPath(configPath = '', homedir = os.homedir()) {
  if (!configPath) return path.join(homedir, '.dsh', 'context-guard.json')
  if (configPath === '~') return homedir
  if (configPath.startsWith('~/') || configPath.startsWith('~\\')) {
    return path.join(homedir, configPath.slice(2))
  }
  return path.resolve(configPath)
}

/**
 * Load persistent watermark overrides. Any I/O or JSON problem is reported,
 * never thrown: the plugin falls back to preset defaults.
 * @param {string} configPath
 * @returns {{ highTokens?: number, lowTokens?: number, highRatio?: number, lowRatio?: number, reserveOutputTokens?: number, safetyMarginTokens?: number, exists: boolean, error?: string }}
 */
export function loadPersistentWatermarks(configPath) {
  let text
  try {
    text = fs.readFileSync(configPath, 'utf8')
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { exists: false }
    return { exists: false, error: `cannot read ${configPath}: ${error?.message ?? String(error)}` }
  }
  let doc
  try {
    doc = JSON.parse(text)
  } catch (error) {
    return { exists: true, error: `invalid JSON in ${configPath}: ${error?.message ?? String(error)}` }
  }
  const wm = doc && typeof doc === 'object' && doc.watermarks && typeof doc.watermarks === 'object' ? doc.watermarks : {}
  const out = { exists: true }
  if (Number.isInteger(wm.highTokens) && wm.highTokens > 0) out.highTokens = wm.highTokens
  if (Number.isInteger(wm.lowTokens) && wm.lowTokens > 0) out.lowTokens = wm.lowTokens
  if (typeof wm.highRatio === 'number' && wm.highRatio > 0 && wm.highRatio < 1) out.highRatio = wm.highRatio
  if (typeof wm.lowRatio === 'number' && wm.lowRatio > 0 && wm.lowRatio < 1) out.lowRatio = wm.lowRatio
  if (Number.isInteger(wm.reserveOutputTokens) && wm.reserveOutputTokens >= 0) out.reserveOutputTokens = wm.reserveOutputTokens
  if (Number.isInteger(wm.safetyMarginTokens) && wm.safetyMarginTokens >= 0) out.safetyMarginTokens = wm.safetyMarginTokens
  return out
}

/** Build a complete, self-describing persistent document. */
export function buildPersistentDocument(cfg, overrides = {}) {
  const watermarks = {
    highRatio: cfg.highRatio,
    lowRatio: cfg.lowRatio,
    reserveOutputTokens: cfg.reserveOutputTokens,
    safetyMarginTokens: cfg.safetyMarginTokens,
  }
  if (Number.isInteger(overrides.highTokens) && overrides.highTokens > 0) watermarks.highTokens = overrides.highTokens
  if (Number.isInteger(overrides.lowTokens) && overrides.lowTokens > 0) watermarks.lowTokens = overrides.lowTokens
  return {
    version: 1,
    watermarks,
    spill: {
      thresholdChars: cfg.spillThresholdChars,
      headChars: cfg.spillHeadChars,
      tailChars: cfg.spillTailChars,
      retentionDays: cfg.spillRetentionDays,
      maxFiles: cfg.spillMaxFiles,
    },
    autoContinue: {
      maxCount: cfg.maxCount,
      maxTotalTokens: cfg.maxTotalTokens,
    },
  }
}

/** Atomically write the persistent config (temp file + rename). */
export function savePersistentConfig(configPath, cfg, overrides = {}) {
  const doc = buildPersistentDocument(cfg, overrides)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const tmp = `${configPath}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, configPath)
}

/** Effective reserve / margin values (persistent file may override). */
export function effectiveReserve(cfg, persistent = {}) {
  return {
    reserveOutputTokens: persistent.reserveOutputTokens ?? cfg.reserveOutputTokens,
    safetyMarginTokens: persistent.safetyMarginTokens ?? cfg.safetyMarginTokens,
  }
}

/** Hard upper bound for the high watermark on a given window. */
export function maxAllowedHigh(windowTokens, cfg, persistent = {}) {
  const { reserveOutputTokens, safetyMarginTokens } = effectiveReserve(cfg, persistent)
  return windowTokens - reserveOutputTokens - safetyMarginTokens
}

/** Default high/low for a window under the configured ratios. */
export function defaultWatermarks(windowTokens, cfg, persistent = {}) {
  const highRatio = persistent.highRatio ?? cfg.highRatio
  const lowRatio = persistent.lowRatio ?? cfg.lowRatio
  const high = Math.min(Math.floor(windowTokens * highRatio), maxAllowedHigh(windowTokens, cfg, persistent))
  let low = Math.floor(windowTokens * lowRatio)
  if (low >= high) low = Math.max(1, Math.floor(high / 2))
  return { high, low }
}

/** Validate a proposed or resolved watermark pair. */
export function validateWatermarks(high, low, windowTokens, cfg, persistent = {}) {
  if (!Number.isInteger(high) || high <= 0) return '高水位必须是正整数'
  if (!Number.isInteger(low) || low <= 0) return '低水位必须是正整数'
  if (low >= high) return `低水位（${low}）必须小于高水位（${high}）`
  const maxHigh = maxAllowedHigh(windowTokens, cfg, persistent)
  if (high > maxHigh) {
    return `高水位（${high}）超过上限 ${maxHigh}（窗口 ${windowTokens} - 预留输出 - 安全余量）`
  }
  return null
}

/**
 * Resolve the effective pair for one session:
 * session override > persistent absolute override > persistent ratio > config ratio.
 *
 * If an out-of-window custom value is inherited (for example after switching
 * to a smaller model), it falls back to defaults and reports a warning rather
 * than letting the engine fail every step.
 */
export function resolveEffectiveWatermarks({ windowTokens, cfg, persistent = {}, session = {} }) {
  const reserve = effectiveReserve(cfg, persistent)
  const ratioHigh = Math.floor(windowTokens * (persistent.highRatio ?? cfg.highRatio))
  const ratioLow = Math.floor(windowTokens * (persistent.lowRatio ?? cfg.lowRatio))
  const highSource = Number.isInteger(session.high) ? 'session'
    : Number.isInteger(persistent.highTokens) ? 'persistent' : 'ratio'
  const lowSource = Number.isInteger(session.low) ? 'session'
    : Number.isInteger(persistent.lowTokens) ? 'persistent' : 'ratio'
  let high = highSource === 'session' ? session.high : highSource === 'persistent' ? persistent.highTokens : ratioHigh
  let low = lowSource === 'session' ? session.low : lowSource === 'persistent' ? persistent.lowTokens : ratioLow

  let warning
  let error = validateWatermarks(high, low, windowTokens, cfg, persistent)
  if (error) {
    const fallback = defaultWatermarks(windowTokens, cfg, persistent)
    warning = `水位配置在当前 ${windowTokens} 窗口下不可用（${error}），已回退默认 ${fallback.high}/${fallback.low}`
    high = fallback.high
    low = fallback.low
    error = validateWatermarks(high, low, windowTokens, cfg, persistent)
    if (error) {
      high = Math.max(1, Math.floor(windowTokens * DEFAULT_CONFIG.highRatio))
      low = Math.max(1, Math.floor(windowTokens * DEFAULT_CONFIG.lowRatio))
      warning += `；再次回退默认比例 ${high}/${low}`
    }
  }
  return {
    high,
    low,
    highSource,
    lowSource,
    reserveOutputTokens: reserve.reserveOutputTokens,
    safetyMarginTokens: reserve.safetyMarginTokens,
    warning,
  }
}
