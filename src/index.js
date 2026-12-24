/**
 * dsh-context-guard — one plugin, one entry point.
 *
 * Extends the stock rc.5 BasicCompactionEngine (so it provides `ctx.compaction`
 * inside the preset's compaction group) and, on the same instance, wires:
 *   - dynamic high/low watermarks (session + persistent overrides)
 *   - `/ctx` human commands
 *   - max-tokens auto-continue
 *   - oversized tool-result spilling
 *   - billion-context conflict diagnostics / explicit disable
 *   - tuned summary calls (trimmed input, low temperature, thinking off)
 */
import fs from 'node:fs'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { AutoContinue } from './continue.js'
import { createContextCommand, formatStatus } from './commands.js'
import { computeAdaptiveRetainTokens, findFullCompactionRange } from './compact.js'
import { spillToolResult, SPILL_DIR_NAME } from './spill.js'
import { buildDeterministicSummary, summarizeWithSettings } from './summarize.js'
import {
  DEFAULT_CONFIG,
  loadPersistentWatermarks,
  normalizeConfig,
  resolveConfigPath,
  resolveEffectiveWatermarks,
  savePersistentConfig,
  validateWatermarks,
} from './watermark.js'
import {
  BILLION_SUPPORTED_VERSIONS,
  collectContextPlugins,
  disablePlugin,
  evaluateBillionContextGate,
  findBillionContext,
  findDisableCandidate,
  inspectBillionContextVerdict,
  readBillionContextVersion,
  readPluginInventory,
} from './audit.js'

const BILLION_GATE_CACHE_MS = 5000

function errorMessage(error) {
  return error?.message ?? String(error)
}

export default class ContextGuard extends BasicCompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections', 'commands']

  static Config = Schema.object({
    highRatio: Schema.number().default(DEFAULT_CONFIG.highRatio),
    lowRatio: Schema.number().default(DEFAULT_CONFIG.lowRatio),
    reserveOutputTokens: Schema.number().default(DEFAULT_CONFIG.reserveOutputTokens),
    safetyMarginTokens: Schema.number().default(DEFAULT_CONFIG.safetyMarginTokens),
    maxTokens: Schema.number().default(DEFAULT_CONFIG.maxTokens),
    compactionRetries: Schema.number().default(DEFAULT_CONFIG.compactionRetries),
    maxOverflowRetries: Schema.number().default(DEFAULT_CONFIG.maxOverflowRetries),
    defaultContextWindow: Schema.number().default(DEFAULT_CONFIG.defaultContextWindow),
    maxCount: Schema.number().default(DEFAULT_CONFIG.maxCount),
    maxTotalTokens: Schema.number().default(DEFAULT_CONFIG.maxTotalTokens),
    continueMinTextChars: Schema.number().default(DEFAULT_CONFIG.continueMinTextChars),
    continueDuplicateMinChars: Schema.number().default(DEFAULT_CONFIG.continueDuplicateMinChars),
    continueCompareWindowChars: Schema.number().default(DEFAULT_CONFIG.continueCompareWindowChars),
    spillThresholdChars: Schema.number().default(DEFAULT_CONFIG.spillThresholdChars),
    spillHeadChars: Schema.number().default(DEFAULT_CONFIG.spillHeadChars),
    spillTailChars: Schema.number().default(DEFAULT_CONFIG.spillTailChars),
    spillRetentionDays: Schema.number().default(DEFAULT_CONFIG.spillRetentionDays),
    spillMaxFiles: Schema.number().default(DEFAULT_CONFIG.spillMaxFiles),
    spillRedactSecrets: Schema.boolean().default(DEFAULT_CONFIG.spillRedactSecrets),
    spillMaxFileBytes: Schema.number().default(DEFAULT_CONFIG.spillMaxFileBytes),
    summaryTemperature: Schema.number().default(DEFAULT_CONFIG.summaryTemperature),
    summaryMaxTokens: Schema.number().default(DEFAULT_CONFIG.summaryMaxTokens),
    allowDisable: Schema.boolean().default(DEFAULT_CONFIG.allowDisable),
    configPath: Schema.string().default(DEFAULT_CONFIG.configPath),
    features: Schema.object({
      compaction: Schema.boolean().default(DEFAULT_CONFIG.features.compaction),
      autoContinue: Schema.boolean().default(DEFAULT_CONFIG.features.autoContinue),
      spill: Schema.boolean().default(DEFAULT_CONFIG.features.spill),
      audit: Schema.boolean().default(DEFAULT_CONFIG.features.audit),
    }),
  })

  constructor(ctx, config = {}) {
    const guardConfig = normalizeConfig(config)
    // Pass only stock BasicCompactionConfig keys to the parent. headroomTokens
    // must be 0: rc.5's default 65536 clamps the threshold to zero on a 64K window.
    super(ctx, {
      thresholdRatio: guardConfig.highRatio,
      headroomTokens: 0,
      retainRatio: guardConfig.lowRatio,
      maxTokens: guardConfig.maxTokens,
      compactionRetries: guardConfig.compactionRetries,
      maxOverflowRetries: guardConfig.maxOverflowRetries,
    })

    this.guardConfig = guardConfig
    this.baseConfig = this.config
    this.configPath = resolveConfigPath(guardConfig.configPath)
    this.persistent = loadPersistentWatermarks(this.configPath)
    if (this.persistent.error) this.log(this.persistent.error)

    /** @type {Map<string, { high?: number, low?: number }>} */
    this.sessionOverrides = new Map()
    /** @type {Map<string, string>} */
    this.statusBySession = new Map()
    this.summaryState = { reasoningOffSupported: null, deterministicFallbacks: 0 }
    this.billionGate = {
      checkedAtMs: 0,
      checkedAt: null,
      scanned: false,
      inventoryAvailable: false,
      mainEntry: null,
      version: undefined,
      error: undefined,
      warnedMode: null,
    }

    this.autoContinue = new AutoContinue({
      limits: { maxCount: guardConfig.maxCount, maxTotalTokens: guardConfig.maxTotalTokens },
      minTextChars: guardConfig.continueMinTextChars,
      duplicateMinChars: guardConfig.continueDuplicateMinChars,
      compareWindowChars: guardConfig.continueCompareWindowChars,
      isNearContextLimit: agent => this.isNearContextLimit(agent),
      log: message => this.log(message),
      onStatus: (sessionId, status) => this.recordStatus(sessionId, status),
    })
    if (guardConfig.features.autoContinue) this.autoContinue.attach(ctx)

    // Oversized tool result -> save full text to .dsh-tool-outputs and replace
    // the model-visible content with head/tail + path.
    if (guardConfig.features.spill) {
      ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next()
        try {
          if (decision?.kind !== 'accept') return decision
          // Structured tool outcomes carry `value`. Leave them untouched, as
          // DSH's own spill-policy does: accept decisions may not carry both
          // `value` and `content`, and dropping `value` would corrupt callers
          // that consume the structured result.
          if (Object.hasOwn(decision, 'value')) return decision
          const content = decision.content ?? result?.content
          if (!Array.isArray(content)) return decision
          let pruneThresholdChars
          try {
            const pruner = typeof this.ctx.get === 'function' ? this.ctx.get('toolResultPruner') : undefined
            const threshold = pruner?.config?.thresholdChars
            if (Number.isInteger(threshold) && threshold > 0) pruneThresholdChars = threshold
          } catch {
            // The pruner is optional; spill falls back to its own threshold.
          }
          const replaced = spillToolResult({
            exec,
            result,
            content,
            config: guardConfig,
            logger: message => this.log(message),
            pruneThresholdChars,
          })
          if (replaced === null) return decision
          return { ...decision, content: replaced }
        } catch (error) {
          this.log(`post-execute hook failed: ${errorMessage(error)}`)
          return decision
        }
      })
    }

    // Observe overflow recovery outcomes without replacing the parent's retry
    // logic; the parent's listener already returns { kind: 'retry' }.
    ctx.on('agent/request-error', async (payload, next) => {
      const action = await next()
      try {
        if (payload?.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE && payload?.agent?.session) {
          const sessionId = String(payload.agent.session.id)
          this.recordStatus(sessionId, {
            type: 'overflow',
            recovered: action?.kind === 'retry',
          })
        }
      } catch (error) {
        this.log(`request-error observer failed: ${errorMessage(error)}`)
      }
      return action
    })

    const plugin = this
    ctx.effect(function* registerContextCommand() {
      try {
        yield ctx.commands.register(createContextCommand(plugin))
      } catch (error) {
        // A duplicate /ctx registration must not take the compaction backend down.
        plugin.log(`cannot register /ctx command: ${errorMessage(error)}`)
      }
    }, 'dsh-context-guard /ctx command')
  }

  // ---------------------------------------------------------------------
  // Logging / status helpers
  // ---------------------------------------------------------------------

  log(message) {
    try {
      const logger = this.ctx?.logger
      if (logger && typeof logger.warn === 'function') logger.warn(`[context-guard] ${message}`)
    } catch {
      // Logging must never break the agent loop.
    }
  }

  info(message) {
    try {
      const logger = this.ctx?.logger
      if (logger && typeof logger.info === 'function') logger.info(`[context-guard] ${message}`)
    } catch {
      // Ignore logging failures.
    }
  }

  recordStatus(sessionId, event) {
    let text
    switch (event?.type) {
      case 'continue':
        text = event.recovery
          ? `上下文逼近上限（无可见正文），自动续写 #${event.count}（本次约 ${event.outputTokens} tokens，累计约 ${event.totalTokens}）`
          : `自动续写 #${event.count}（本次约 ${event.outputTokens} tokens，累计约 ${event.totalTokens}）`
        break
      case 'continue-stop': {
        const reasonLabel = {
          'max-count': '达到续写次数上限',
          'max-total-tokens': '达到累计输出 token 上限',
          'empty-output': '本轮没有可见正文，已避免空续写',
          'duplicate-output': '检测到与上段尾部重复，已停止续写',
          'repeated-line': '检测到连续重复行，已停止续写',
        }[event.reason] ?? event.reason
        text = `自动续写停止：${reasonLabel}（已续写 ${event.count} 次，累计约 ${event.totalTokens} tokens）`
        break
      }
      case 'continue-error':
        text = `自动续写失败：${event.message}`
        break
      case 'compact':
        text = `压缩完成：${event.nodes} 条历史，约 ${event.tokens} tokens`
        break
      case 'summary-fallback':
        text = `摘要失败，已使用确定性兜底摘要（${event.message ?? '不调用模型'}）`
        break
      case 'overflow':
        text = event.recovered
          ? '上下文溢出：已压缩并重试'
          : '上下文溢出：未能自动恢复（可尝试 /ctx compact 或检查异常大的单条消息/工具输出）'
        break
      case 'watermark-warning':
        text = `水位配置警告：${event.message}`
        break
      default:
        text = JSON.stringify(event)
    }
    this.statusBySession.set(sessionId, text)
    if (this.statusBySession.size > 500) {
      const oldest = this.statusBySession.keys().next().value
      this.statusBySession.delete(oldest)
    }
  }

  // ---------------------------------------------------------------------
  // Window / watermark resolution
  // ---------------------------------------------------------------------

  async resolveWindow(agent, signal) {
    const session = agent?.session
    // Fast path first: the latest durable request already recorded its window,
    // so pre-step checks avoid an extra adapter round-trip on every step.
    try {
      const pressure = this.ctx.tokenMeter?.contextPressure?.(session)
      if (Number.isInteger(pressure?.contextWindow) && pressure.contextWindow > 0) {
        return { window: pressure.contextWindow, source: '上次请求记录' }
      }
    } catch {
      // Fall through to model resolution.
    }

    const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const config = header?.config
    const target = (
      typeof config?.provider === 'string' && config.provider
      && typeof config?.model === 'string' && config.model
    )
      ? { provider: config.provider, model: config.model }
      : (
          typeof agent?.options?.provider === 'string' && agent.options.provider
          && typeof agent?.options?.model === 'string' && agent.options.model
            ? { provider: agent.options.provider, model: agent.options.model }
            : undefined
        )

    if (target !== undefined && typeof this.ctx.llm?.resolveModelInfo === 'function') {
      try {
        const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
        const windowTokens = info?.context?.contextWindow
        if (Number.isInteger(windowTokens) && windowTokens > 0) {
          return { window: windowTokens, source: `${target.provider}/${target.model}` }
        }
      } catch {
        // Fall through to default.
      }
    }
    return { window: this.guardConfig.defaultContextWindow, source: '默认回退' }
  }

  effectiveFor(agent, windowTokens) {
    const sessionId = String(agent?.session?.id ?? 'unknown')
    const session = this.sessionOverrides.get(sessionId) ?? {}
    return resolveEffectiveWatermarks({
      windowTokens,
      cfg: this.guardConfig,
      persistent: this.persistent,
      session,
    })
  }

  /**
   * True when a truncated turn has almost no output budget left. In that
   * state a reasoning-only `max-tokens` finish is caused by context starvation
   * rather than a reasoning loop, so one continuation after compaction is
   * justified even without visible body text.
   */
  isNearContextLimit(agent) {
    try {
      if (!this.guardConfig.features.compaction) return false
      const session = agent?.session
      if (session === undefined) return false
      const measurement = this.ctx.tokenMeter?.measure?.(session)
      if (!Number.isFinite(measurement?.totalTokens)) return false
      let window
      try {
        const pressure = this.ctx.tokenMeter?.contextPressure?.(session)
        if (Number.isInteger(pressure?.contextWindow) && pressure.contextWindow > 0) {
          window = pressure.contextWindow
        }
      } catch {
        // Fall through to header/default capacity.
      }
      if (!Number.isInteger(window) || window <= 0) {
        const config = session.requestHeader?.()?.config
        if (Number.isInteger(config?.contextWindow) && config.contextWindow > 0) {
          window = config.contextWindow
        }
      }
      if (!Number.isInteger(window) || window <= 0) window = this.guardConfig.defaultContextWindow
      const reserve = Math.max(1024, this.guardConfig.reserveOutputTokens)
      return measurement.totalTokens >= window - reserve
    } catch {
      return false
    }
  }

  getSessionOverride(agent) {
    const sessionId = String(agent?.session?.id ?? 'unknown')
    return this.sessionOverrides.get(sessionId) ?? {}
  }

  setSessionOverride(agent, next) {
    const sessionId = String(agent?.session?.id ?? 'unknown')
    if (next.high === undefined && next.low === undefined) this.sessionOverrides.delete(sessionId)
    else this.sessionOverrides.set(sessionId, next)
  }

  // ---------------------------------------------------------------------
  // Conflict gate
  // ---------------------------------------------------------------------

  /**
   * Refresh whether an enabled billion-context main entry exists. The internal
   * global verdict alone is not enough: if the entry is present while the
   * verdict is missing or unexpected (startup race, version drift), we yield
   * conservatively instead of risking two compaction backends. The scan is
   * cached briefly because compactIfNeeded may run on every agent step.
   */
  async refreshBillionContextGate(force = false) {
    const now = Date.now()
    if (!force && this.billionGate && now - this.billionGate.checkedAtMs < BILLION_GATE_CACHE_MS) {
      return this.billionGate
    }
    // An explicit active verdict is already sufficient to yield; don't scan.
    if (!force && inspectBillionContextVerdict(globalThis).state === 'active') {
      return this.billionGate
    }
    if (this.guardConfig.features.audit === false) {
      this.billionGate = {
        checkedAtMs: now,
        checkedAt: new Date(now).toISOString(),
        scanned: false,
        inventoryAvailable: false,
        mainEntry: null,
        version: undefined,
        error: 'features.audit 已关闭，已跳过插件扫描',
        warnedMode: this.billionGate?.warnedMode ?? null,
      }
      return this.billionGate
    }
    const inventory = await readPluginInventory(this.ctx)
    const mainEntry = inventory.available ? (findBillionContext(inventory.entries) ?? null) : null
    const version = mainEntry ? await readBillionContextVersion(this.ctx, mainEntry) : undefined
    this.billionGate = {
      checkedAtMs: now,
      checkedAt: new Date(now).toISOString(),
      scanned: true,
      inventoryAvailable: inventory.available,
      mainEntry,
      version,
      error: inventory.available ? undefined : inventory.error,
      warnedMode: this.billionGate?.warnedMode ?? null,
    }
    return this.billionGate
  }

  /** Combine the current raw verdict with the last scanned main-entry state. */
  currentBillionGate() {
    const verdict = inspectBillionContextVerdict(globalThis)
    const gate = evaluateBillionContextGate({ verdict, mainEntry: this.billionGate?.mainEntry ?? null })
    return {
      verdict,
      gate,
      checkedAt: this.billionGate?.checkedAt ?? null,
      version: this.billionGate?.version,
      inventoryAvailable: this.billionGate?.inventoryAvailable === true,
    }
  }

  /**
   * Synchronous gate used by compaction paths. It reports true when
   * billion-context is active or when an enabled main entry exists but its
   * internal verdict is missing/unexpected (conservative yield + warning).
   */
  isBlockedByBillionContext() {
    const { verdict, gate } = this.currentBillionGate()
    if (gate.blocked) {
      if (this.billionGate.warnedMode !== gate.mode) {
        this.billionGate.warnedMode = gate.mode
        if (gate.mode === 'active') {
          this.log('billion-context native compression is active; automatic and manual guard compaction yield to it')
        } else {
          this.log(`billion-context main entry is enabled but verdict is ${verdict.rawText} (${verdict.state}); conservatively yielding compaction; run /ctx doctor`)
        }
      }
      return true
    }
    this.billionGate.warnedMode = null
    return false
  }

  // ---------------------------------------------------------------------
  // BasicCompactionEngine overrides
  // ---------------------------------------------------------------------

  async compactIfNeeded(agent, trigger, signal) {
    if (!this.guardConfig.features.compaction) return null
    // Refresh the main-entry presence (bounded cache) before checking the raw
    // verdict, so a missing/unexpected verdict with billion-context installed
    // yields conservatively instead of starting a second compaction backend.
    await this.refreshBillionContextGate()
    if (this.isBlockedByBillionContext()) return null
    const header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
    if (header === undefined) return null

    const { window } = await this.resolveWindow(agent, signal)
    const effective = this.effectiveFor(agent, window)
    if (effective.warning) this.recordStatus(String(agent.session.id), { type: 'watermark-warning', message: effective.warning })

    const base = this.baseConfig ?? this.config
    const { retainRatio: _dropRatio, ...rest } = base
    this.config = {
      ...rest,
      thresholdRatio: effective.high / window,
      headroomTokens: 0,
      retainTokens: effective.low,
      maxTokens: this.guardConfig.maxTokens,
      compactionRetries: this.guardConfig.compactionRetries,
      maxOverflowRetries: this.guardConfig.maxOverflowRetries,
    }

    const result = await super.compactIfNeeded(agent, trigger, signal)
    if (result !== null && result !== undefined) {
      const sessionId = String(agent.session.id)
      this.recordStatus(sessionId, {
        type: 'compact',
        nodes: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0,
        tokens: result.shadowedTokenCount ?? 0,
      })
      this.info(
        `compaction (${trigger}): shadowed ${Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0} nodes `
        + `(~${result.shadowedTokenCount ?? 0} tokens)`,
      )
    }
    return result
  }

  /**
   * Model-switch pressure and the normal pre-step pressure path both enter
   * here. Convert the total-token low watermark into a realistic tail budget
   * (subtracting fixed tools/system overhead), then fall back to compacting the
   * full remaining surface if keeping even the latest step cannot fit.
   */
  async compactPressure(agent, header, signal, requireBelowThreshold) {
    if (!this.guardConfig.features.compaction) return null
    if (this.isBlockedByBillionContext()) return null

    const session = agent?.session
    let thresholdTokens
    try {
      const window = this.resolvePressureWindow(agent, header)
      const effective = this.effectiveFor(agent, window)
      thresholdTokens = effective.high
      const reserved = Number.isInteger(header?.config?.maxTokens) ? header.config.maxTokens : 0
      if (reserved > 0 && window - reserved > 0) {
        thresholdTokens = Math.min(thresholdTokens, window - reserved)
      }
      if (effective.warning) this.recordStatus(String(session.id), { type: 'watermark-warning', message: effective.warning })

      const measurement = this.ctx.tokenMeter?.measure?.(session, header)
      const adaptive = computeAdaptiveRetainTokens({
        session,
        measurement,
        thresholdTokens,
        lowTokens: effective.low,
        summaryMaxTokens: this.guardConfig.summaryMaxTokens,
      })
      if (adaptive !== undefined) {
        const { retainRatio: _dropRatio, ...rest } = this.config
        this.config = {
          ...rest,
          thresholdRatio: effective.high / window,
          headroomTokens: 0,
          retainTokens: adaptive.retainTokens,
          maxTokens: this.guardConfig.maxTokens,
          compactionRetries: this.guardConfig.compactionRetries,
          maxOverflowRetries: this.guardConfig.maxOverflowRetries,
        }
      }
    } catch {
      // Keep the stock pressure path when measurement/history is unavailable
      // (for example a minimal test double or an early pre-request step).
    }

    try {
      return await super.compactPressure(agent, header, signal, requireBelowThreshold)
    } catch (error) {
      if (signal?.aborted) throw error
      const message = errorMessage(error)
      if (!/still above threshold|no safe compaction range/i.test(message)) throw error
      const range = findFullCompactionRange(session)
      if (range === null) throw error

      // If the stock loop already made enough progress before throwing, do not
      // run another summary. Otherwise compact the widest balanced range.
      let current
      try {
        current = this.ctx.tokenMeter?.measure?.(session, header)
      } catch {
        // Proceed with fallback if measurement is unavailable.
      }
      if (Number.isFinite(current?.totalTokens) && Number.isFinite(thresholdTokens)
        && current.totalTokens < thresholdTokens) {
        return null
      }

      this.info(`pressure compaction fallback: compacting full surface range ${range.start}-${range.end}`)
      const fallback = await this.compactRegion(range.start, range.end, agent, signal)
      let finalMeasurement
      try {
        finalMeasurement = this.ctx.tokenMeter?.measure?.(session, header)
      } catch {
        // Treat unknown final pressure as success; the compaction itself committed.
      }
      const stillAbove = Number.isFinite(finalMeasurement?.totalTokens)
        && Number.isFinite(thresholdTokens)
        && finalMeasurement.totalTokens >= thresholdTokens
      if (stillAbove && requireBelowThreshold) {
        throw new Error(`compaction still above threshold after full-surface fallback (${finalMeasurement.totalTokens} >= ${thresholdTokens})`)
      }
      if (stillAbove) {
        this.log(`compaction still above threshold after full-surface fallback (${finalMeasurement.totalTokens} >= ${thresholdTokens}); fixed request overhead may exceed the watermark`)
      }
      return fallback
    }
  }

  /** Best-effort synchronous window lookup for a pressure pass. */
  resolvePressureWindow(agent, header) {
    const config = header?.config
    if (Number.isInteger(config?.contextWindow) && config.contextWindow > 0) return config.contextWindow
    try {
      const pressure = this.ctx.tokenMeter?.contextPressure?.(agent?.session)
      if (Number.isInteger(pressure?.contextWindow) && pressure.contextWindow > 0) return pressure.contextWindow
    } catch {
      // Fall through to default.
    }
    return this.guardConfig.defaultContextWindow
  }

  async summarize(input, agent, signal) {
    let firstError
    try {
      return await summarizeWithSettings({
        ctx: this.ctx,
        config: this.guardConfig,
        agent,
        input,
        signal,
        state: this.summaryState,
        log: message => this.log(message),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      firstError = error
      this.log(`custom summary failed, falling back to stock summarizer: ${errorMessage(error)}`)
    }

    let stockError
    try {
      return await super.summarize(input, agent, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      stockError = error
      this.log(`stock summarizer failed, using deterministic fallback: ${errorMessage(error)}`)
    }

    const fallback = buildDeterministicSummary({
      ctx: this.ctx,
      input,
      agent,
      maxTokens: this.guardConfig.summaryMaxTokens,
    })
    if (fallback === null) throw stockError ?? firstError
    this.summaryState.deterministicFallbacks = (this.summaryState.deterministicFallbacks ?? 0) + 1
    const sessionId = String(agent?.session?.id ?? 'unknown')
    this.recordStatus(sessionId, {
      type: 'summary-fallback',
      message: `原因：${errorMessage(stockError ?? firstError).slice(0, 200)}`,
    })
    this.info('deterministic fallback summary used')
    return fallback
  }

  // ---------------------------------------------------------------------
  // `/ctx` command implementation
  // ---------------------------------------------------------------------

  async getContextStatus(agent, signal) {
    if (!agent?.session) return { error: '/ctx 只能在会话内使用' }
    const { window, source } = await this.resolveWindow(agent, signal)
    const effective = this.effectiveFor(agent, window)
    let totalTokens = 0
    try {
      const measurement = this.ctx.tokenMeter.measure(agent.session)
      if (Number.isFinite(measurement?.totalTokens)) totalTokens = measurement.totalTokens
    } catch (error) {
      return { error: `无法测量当前上下文：${errorMessage(error)}` }
    }
    const sessionId = String(agent.session.id)
    return {
      window,
      windowSource: source,
      totalTokens,
      high: effective.high,
      low: effective.low,
      highSource: effective.highSource,
      lowSource: effective.lowSource,
      reserveOutputTokens: effective.reserveOutputTokens,
      safetyMarginTokens: effective.safetyMarginTokens,
      configPath: this.configPath,
      configIsDefault: this.configPath === resolveConfigPath(''),
      persistentExists: this.persistent.exists === true,
      features: { ...this.guardConfig.features },
      warning: effective.warning ?? this.persistent.error,
      lastStatus: this.statusBySession.get(sessionId),
    }
  }

  async setWatermark(agent, kind, value, save, signal) {
    if (!agent?.session) return { ok: false, text: '/ctx 只能在会话内使用' }
    if (save) {
      const fresh = loadPersistentWatermarks(this.configPath)
      if (fresh.error) return { ok: false, text: `读取现有持久化配置失败：${fresh.error}` }
      this.persistent = fresh
    }
    const { window } = await this.resolveWindow(agent, signal)
    const effective = this.effectiveFor(agent, window)
    const nextHigh = kind === 'high' ? value : effective.high
    const nextLow = kind === 'low' ? value : effective.low
    const error = validateWatermarks(nextHigh, nextLow, window, this.guardConfig, this.persistent)
    if (error) return { ok: false, text: `水位未修改：${error}` }

    const sessionOverride = { ...this.getSessionOverride(agent) }
    if (kind === 'high') sessionOverride.high = value
    else sessionOverride.low = value

    let persistentOverride
    if (save) {
      persistentOverride = {
        ...(Number.isInteger(this.persistent.highTokens) ? { highTokens: this.persistent.highTokens } : {}),
        ...(Number.isInteger(this.persistent.lowTokens) ? { lowTokens: this.persistent.lowTokens } : {}),
      }
      if (kind === 'high') persistentOverride.highTokens = value
      else persistentOverride.lowTokens = value
      const persistentCandidate = { ...this.persistent, ...persistentOverride }
      const candidate = resolveEffectiveWatermarks({
        windowTokens: window,
        cfg: this.guardConfig,
        persistent: persistentCandidate,
      })
      if (candidate.warning) {
        return { ok: false, text: `水位未保存：保存后的持久化水位无效（${candidate.warning}）` }
      }
    }

    if (save) {
      try {
        savePersistentConfig(this.configPath, this.guardConfig, persistentOverride)
        this.persistent = loadPersistentWatermarks(this.configPath)
        if (this.persistent.error) {
          return { ok: false, text: `已写入文件，但重新读取失败：${this.persistent.error}` }
        }
      } catch (writeError) {
        return { ok: false, text: `写入 ${this.configPath} 失败：${errorMessage(writeError)}` }
      }
    }

    this.setSessionOverride(agent, sessionOverride)
    const applied = this.effectiveFor(agent, window)
    const suffix = save ? `，已保存到 ${this.configPath}` : ''
    return {
      ok: true,
      text: `已设置${kind === 'high' ? '高' : '低'}水位为 ${value}${suffix}。当前生效：高 ${applied.high} / 低 ${applied.low}（窗口 ${window}）`,
    }
  }

  async resetWatermarks(agent, save) {
    if (!agent?.session) return { ok: false, text: '/ctx 只能在会话内使用' }
    this.sessionOverrides.delete(String(agent.session.id))
    if (save) {
      try {
        savePersistentConfig(this.configPath, this.guardConfig, {})
        this.persistent = loadPersistentWatermarks(this.configPath)
      } catch (writeError) {
        return { ok: false, text: `写入 ${this.configPath} 失败：${errorMessage(writeError)}` }
      }
    }
    const { window } = await this.resolveWindow(agent)
    const applied = this.effectiveFor(agent, window)
    return {
      ok: true,
      text: `已重置${save ? '会话与持久化覆盖' : '会话覆盖'}。当前生效：高 ${applied.high} / 低 ${applied.low}（窗口 ${window}）`,
    }
  }

  async resetAutoContinue(agent) {
    if (!agent?.session) return { ok: false, text: '/ctx 只能在会话内使用' }
    const sessionId = String(agent.session.id)
    this.autoContinue.resetSession(sessionId)
    this.recordStatus(sessionId, { type: 'continue-reset', message: '手动重置自动续写计数与守卫' })
    return { ok: true, text: '已重置当前会话的自动续写计数与守卫状态（不会清除对话历史）。' }
  }

  async compactFromCommand(agent, signal, commandId) {
    if (!agent?.session) return { kind: 'error', text: '/ctx compact 只能在会话内使用' }
    await this.refreshBillionContextGate(true)
    if (this.isBlockedByBillionContext()) {
      const { verdict, gate } = this.currentBillionGate()
      if (gate.mode === 'active') {
        return {
          kind: 'error',
          text: '检测到 billion-context 正在接管压缩，已停止本插件的自动与手动压缩（其 wire guard 也会拒绝压缩请求）。请继续使用 billion-context；或先禁用 billion-context 并重启 DSH 后再使用 /ctx compact。',
        }
      }
      return {
        kind: 'error',
        text: `检测到已启用的 billion-context 条目，但全局压缩接管标记为 ${verdict.rawText}（${verdict.state}），无法确认其是否接管压缩；本插件已保守让行，手动压缩同样拒绝。请运行 /ctx doctor 查看详情；确认只使用本插件时，请先禁用 billion-context 并重启 DSH（或设置 allowDisable: true 后执行 /ctx disable billion-context）。`,
      }
    }
    try {
      const result = await this.compactNow(agent, signal, commandId)
      if (result === null || result === undefined) {
        return { kind: 'success', text: '当前没有可压缩的历史。' }
      }
      const sessionId = String(agent.session.id)
      this.recordStatus(sessionId, {
        type: 'compact',
        nodes: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0,
        tokens: result.shadowedTokenCount ?? 0,
      })
      return {
        kind: 'success',
        text: `已压缩 ${Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0} 条历史（约 ${result.shadowedTokenCount ?? 0} tokens）。`,
        sourceEventSeq: result.summarySeq,
      }
    } catch (error) {
      if (signal?.aborted) return { kind: 'error', text: '压缩已取消。' }
      return { kind: 'error', text: `压缩失败：${errorMessage(error)}` }
    }
  }

  async inspectDoctor(agent, signal) {
    if (!agent?.session) return { error: '/ctx doctor 只能在会话内使用' }
    const { window, source } = await this.resolveWindow(agent, signal)
    const effective = this.effectiveFor(agent, window)
    const watermarkError = validateWatermarks(effective.high, effective.low, window, this.guardConfig, this.persistent)
    const auditEnabled = this.guardConfig.features.audit
    const inventory = auditEnabled
      ? await readPluginInventory(this.ctx)
      : { available: false, entries: [], error: 'features.audit 已关闭' }
    const billionContext = auditEnabled ? findBillionContext(inventory.entries) : undefined
    const verdict = inspectBillionContextVerdict(globalThis)
    const gate = evaluateBillionContextGate({ verdict, mainEntry: billionContext ?? null })
    const checkedAtMs = Date.now()
    const checkedAt = new Date(checkedAtMs).toISOString()
    const version = billionContext ? await readBillionContextVersion(this.ctx, billionContext) : undefined
    this.billionGate = {
      checkedAtMs,
      checkedAt,
      scanned: auditEnabled,
      inventoryAvailable: inventory.available,
      mainEntry: billionContext ?? null,
      version,
      error: auditEnabled && !inventory.available ? inventory.error : undefined,
      warnedMode: this.billionGate?.warnedMode ?? null,
    }
    const billionContextActive = verdict.state === 'active'
    const billionContextGate = {
      blocked: gate.blocked,
      mode: gate.mode,
      reason: gate.reason,
      verdictState: verdict.state,
      raw: verdict.rawText,
      version: version ?? null,
      checkedAt,
      supportedVersions: BILLION_SUPPORTED_VERSIONS,
    }

    const cwd = agent.session?.header?.cwd
    const spillDir = typeof cwd === 'string' && cwd.length > 0
      ? path.join(cwd, SPILL_DIR_NAME)
      : '(当前会话没有工作目录)'
    let spillDirWritable = false
    let spillDirError
    if (typeof cwd === 'string' && cwd.length > 0) {
      try {
        fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 })
        try { fs.chmodSync(spillDir, 0o700) } catch {}
        const probe = path.join(spillDir, `.write-test-${process.pid}`)
        fs.writeFileSync(probe, 'ok', 'utf8')
        fs.unlinkSync(probe)
        spillDirWritable = true
      } catch (error) {
        spillDirError = errorMessage(error)
      }
    } else {
      spillDirError = '会话没有 cwd'
    }

    return {
      backend: 'dsh-context-guard (BasicCompactionEngine)',
      auto: this.config?.auto !== false && this.guardConfig.features.compaction,
      features: { ...this.guardConfig.features },
      window,
      windowSource: source,
      high: effective.high,
      low: effective.low,
      watermarkError: watermarkError ?? effective.warning,
      spillDir,
      spillDirWritable,
      spillDirError,
      spillGitignore: typeof cwd === 'string' && cwd.length > 0
        ? fs.existsSync(path.join(spillDir, '.gitignore'))
        : false,
      pluginManagerAvailable: inventory.available,
      pluginManagerError: inventory.error,
      billionContext: billionContext ?? null,
      billionContextActive,
      billionContextGate,
      summaryReasoningOff: this.summaryState.reasoningOffSupported,
      summaryFallbacks: this.summaryState.deterministicFallbacks ?? 0,
    }
  }

  async listContextPlugins() {
    if (!this.guardConfig.features.audit) return { available: false, error: 'features.audit 已关闭', entries: [] }
    const inventory = await readPluginInventory(this.ctx)
    if (!inventory.available) return { available: false, error: inventory.error, entries: [] }
    return { available: true, entries: collectContextPlugins(inventory.entries) }
  }

  async disablePluginByQuery(query) {
    if (!this.guardConfig.features.audit) {
      return { ok: false, message: 'features.audit 已关闭，无法读取或修改插件列表。' }
    }
    if (!this.guardConfig.allowDisable) {
      return { ok: false, message: '当前 allowDisable: false（默认只读诊断）。需要在插件配置中显式设为 true 才能禁用其他插件。' }
    }
    const inventory = await readPluginInventory(this.ctx)
    if (!inventory.available) return { ok: false, message: `无法读取插件列表：${inventory.error}` }
    const found = findDisableCandidate(inventory.entries, query)
    if (found.error) return { ok: false, message: found.error }
    return disablePlugin(this.ctx, found.entry)
  }
}

export const name = 'dsh-context-guard'
export { formatStatus }
