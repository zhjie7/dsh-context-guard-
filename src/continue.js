/**
 * Auto-continue for output-cap truncation (`finish.reason.kind === 'max-tokens'`).
 *
 * rc.5 exposes no `agent/request-finish`; the terminal finish reason arrives as
 * a chunk on `agent/assistant-stream`, and `agent/turn-stopping` + `agent.steer`
 * is the official way to make a truncated turn continue (see the loop tests).
 *
 * Quality guards (review P1):
 * - skip when the truncated turn produced no/short visible text (reasoning-only),
 *   unless the context is nearly full and the caller explicitly allows one
 *   starvation-recovery continuation after compaction;
 * - compare the first visible sample of a continuation with the previous tail
 *   (longest common substring) to stop repeated endings;
 * - detect adjacent/threefold repeated non-trivial lines;
 * - once triggered, stop the current continuation chain only. A later turn is
 *   allowed to auto-continue again; `/ctx continue reset` can clear the state
 *   manually. LCS is bounded to `continueCompareWindowChars` on both sides.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const CONTINUATION_PROMPT = [
  '你上一段回复因输出长度上限被截断了。请从断开处自然接续，',
  '不要重复已经输出的内容，不要重新开头，不要解释。',
].join('')

export const CONTEXT_RECOVERY_PROMPT = [
  '上一轮因上下文空间不足而被截断，且没有生成可见正文。上下文已自动压缩，',
  '请基于已有进度和工具结果直接继续完成任务，不要重复已经执行过的操作，不要解释。',
].join('')

export const DEFAULT_COMPARE_WINDOW_CHARS = 2048
const TEXT_SAMPLE_LIMIT = DEFAULT_COMPARE_WINDOW_CHARS
const TEXT_TAIL_LIMIT = DEFAULT_COMPARE_WINDOW_CHARS
const MIN_COMPARE_WINDOW_CHARS = 16

/** Remove whitespace so duplicate detection is layout-insensitive. */
export function normalizeForDuplicate(text) {
  return String(text ?? '').replace(/\s+/gu, '')
}

/**
 * Length of the longest common substring of a and b.
 * Callers bound both inputs (auto-continue uses 2K windows); two reusable
 * typed arrays avoid allocating a row per character.
 */
export function longestCommonSubstringLength(a, b) {
  if (!a || !b) return 0
  let first = String(a)
  let second = String(b)
  if (first.length < second.length) [first, second] = [second, first]
  let previous = new Uint32Array(second.length + 1)
  let current = new Uint32Array(second.length + 1)
  let best = 0
  for (let i = 0; i < first.length; i += 1) {
    current.fill(0)
    const code = first.charCodeAt(i)
    for (let j = 0; j < second.length; j += 1) {
      if (code === second.charCodeAt(j)) {
        const value = previous[j] + 1
        current[j + 1] = value
        if (value > best) best = value
      }
    }
    const swap = previous
    previous = current
    current = swap
  }
  return best
}

/** Adjacent identical lines or a non-trivial line repeated 3+ times. */
export function hasRepeatedLine(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length >= 8 && /[\p{L}\p{N}]/u.test(line))
  let previous = ''
  const counts = new Map()
  for (const line of lines) {
    if (line === previous) return true
    previous = line
    const count = (counts.get(line) ?? 0) + 1
    if (line.length >= 12 && count >= 3) return true
    counts.set(line, count)
  }
  return false
}

/**
 * Pure quality gate for one truncated assistant turn.
 * @param {{ text: string, previousTail?: string, minTextChars?: number, duplicateMinChars?: number }} input
 * @returns {{ ok: boolean, reason?: string, overlap?: number }}
 */
export function assessContinuationQuality({
  text,
  previousTail,
  minTextChars = 8,
  duplicateMinChars = 32,
  compareWindowChars = DEFAULT_COMPARE_WINDOW_CHARS,
}) {
  const visible = String(text ?? '').trim()
  if (visible.length < minTextChars) return { ok: false, reason: 'empty-output' }
  if (hasRepeatedLine(visible)) return { ok: false, reason: 'repeated-line' }
  const windowSize = Number.isInteger(compareWindowChars) && compareWindowChars >= MIN_COMPARE_WINDOW_CHARS
    ? compareWindowChars
    : DEFAULT_COMPARE_WINDOW_CHARS
  const normalizedTail = normalizeForDuplicate(previousTail).slice(-windowSize)
  if (normalizedTail.length > 0) {
    const sample = normalizeForDuplicate(visible).slice(0, windowSize)
    const overlap = longestCommonSubstringLength(sample, normalizedTail)
    if (overlap >= duplicateMinChars) return { ok: false, reason: 'duplicate-output', overlap }
  }
  return { ok: true }
}

/**
 * Pure decision helper.
 * @param {object} input
 * @param {{ kind?: string } | undefined} input.reason
 * @param {boolean} input.aborted
 * @param {{ count: number, totalTokens: number }} input.state
 * @param {number} input.outputTokens
 * @param {{ maxCount: number, maxTotalTokens: number }} input.limits
 * @param {number} [input.textChars]
 * @param {number} [input.minTextChars]
 * @param {{ ok: boolean, reason?: string }} [input.quality]
 * @param {string} [input.blockedReason]
 * @param {boolean} [input.allowEmptyOutput] allow a reasoning-only truncated
 *   turn to continue when context starvation is known (after compaction).
 * @returns {{ action: 'steer' | 'skip', nextState: { count: number, totalTokens: number }, reason?: string }}
 */
export function decideContinue({
  reason,
  aborted,
  state,
  outputTokens,
  limits,
  textChars,
  minTextChars,
  quality,
  blockedReason,
  allowEmptyOutput = false,
}) {
  const current = {
    count: Number.isInteger(state?.count) ? state.count : 0,
    totalTokens: Number.isInteger(state?.totalTokens) ? state.totalTokens : 0,
  }
  if (reason?.kind !== 'max-tokens') return { action: 'skip', nextState: current, reason: 'not-truncated' }
  if (aborted) return { action: 'skip', nextState: current, reason: 'aborted' }
  if (current.count >= limits.maxCount) return { action: 'skip', nextState: current, reason: 'max-count' }
  const output = Number.isFinite(outputTokens) && outputTokens > 0 ? Math.ceil(outputTokens) : 0
  if (current.totalTokens + output > limits.maxTotalTokens) {
    return { action: 'skip', nextState: current, reason: 'max-total-tokens' }
  }
  if (blockedReason) return { action: 'skip', nextState: current, reason: blockedReason }
  if (Number.isFinite(textChars) && Number.isFinite(minTextChars) && textChars < minTextChars) {
    if (!allowEmptyOutput) return { action: 'skip', nextState: current, reason: 'empty-output' }
  } else if (quality?.ok === false) {
    return { action: 'skip', nextState: current, reason: quality.reason ?? 'duplicate-output' }
  }
  return {
    action: 'steer',
    nextState: { count: current.count + 1, totalTokens: current.totalTokens + output },
  }
}

export class AutoContinue {
  /**
   * @param {object} options
   * @param {{ maxCount: number, maxTotalTokens: number }} options.limits
   * @param {number} [options.minTextChars]
   * @param {number} [options.duplicateMinChars]
   * @param {(message: string) => void} [options.log]
   * @param {(sessionId: string, status: object) => void} [options.onStatus]
   * @param {(agent: object) => boolean} [options.isNearContextLimit]
   */
  constructor({
    limits,
    minTextChars = 8,
    duplicateMinChars = 32,
    compareWindowChars = DEFAULT_COMPARE_WINDOW_CHARS,
    isNearContextLimit,
    log,
    onStatus,
  }) {
    this.limits = limits
    this.minTextChars = Number.isInteger(minTextChars) && minTextChars >= 0 ? minTextChars : 8
    this.duplicateMinChars = Number.isInteger(duplicateMinChars) && duplicateMinChars > 0
      ? duplicateMinChars
      : 32
    this.compareWindowChars = Number.isInteger(compareWindowChars) && compareWindowChars >= MIN_COMPARE_WINDOW_CHARS
      ? compareWindowChars
      : DEFAULT_COMPARE_WINDOW_CHARS
    this.isNearContextLimit = typeof isNearContextLimit === 'function' ? isNearContextLimit : () => false
    /** @type {WeakMap<object, { reason?: { kind: string }, outputTokens: number, textChars: number, reasoningChars: number, textSample: string, textTail: string, previousTail?: string, consumed: boolean }>} */
    this.attempts = new WeakMap()
    /** @type {Map<string, { count: number, totalTokens: number }>} */
    this.counters = new Map()
    /** @type {Map<string, { awaitingContinuation: boolean, previousTail: string }>} */
    this.streaks = new Map()
    this.log = log ?? (() => {})
    this.onStatus = onStatus ?? (() => {})
  }

  /** Register rc.5 listeners on the plugin context. */
  attach(ctx) {
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      try {
        this.handleFrame(agent, frame)
      } catch (error) {
        this.log(`assistant-stream hook failed: ${error?.message ?? String(error)}`)
      }
    })

    ctx.on('agent/turn-stopping', ({ agent, signal }) => {
      try {
        this.handleTurnStopping(agent, signal)
      } catch (error) {
        this.log(`turn-stopping hook failed: ${error?.message ?? String(error)}`)
      }
    })

    ctx.on('session/event', (session, event) => {
      try {
        if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
          this.resetSession(String(session.id))
        }
      } catch (error) {
        this.log(`session event hook failed: ${error?.message ?? String(error)}`)
      }
    })
  }

  /** Clear counters and the chain guard for one session (real user turn or manual reset). */
  resetSession(sessionId) {
    const id = String(sessionId)
    this.counters.delete(id)
    this.streaks.delete(id)
  }

  newAttempt(agent, sessionId) {
    const streak = this.streaks.get(sessionId)
    return {
      outputTokens: 0,
      textChars: 0,
      reasoningChars: 0,
      textSample: '',
      textTail: '',
      ...(streak?.awaitingContinuation ? { previousTail: streak.previousTail } : {}),
      consumed: false,
    }
  }

  appendVisibleText(attempt, raw) {
    if (typeof raw !== 'string' || raw.length === 0) return
    attempt.textChars += raw.length
    if (attempt.textSample.length < TEXT_SAMPLE_LIMIT) {
      attempt.textSample += raw.slice(0, TEXT_SAMPLE_LIMIT - attempt.textSample.length)
    }
    attempt.textTail = `${attempt.textTail}${raw}`.slice(-TEXT_TAIL_LIMIT)
  }

  handleFrame(agent, frame) {
    const sessionId = String(agent?.session?.id ?? 'unknown')
    if (frame?.type === 'start') {
      this.attempts.set(agent, this.newAttempt(agent, sessionId))
      return
    }
    if (frame?.type !== 'chunk') return
    let attempt = this.attempts.get(agent)
    if (attempt === undefined) {
      attempt = this.newAttempt(agent, sessionId)
      this.attempts.set(agent, attempt)
    }
    const chunk = frame.chunk
    switch (chunk?.type) {
      case 'usage':
        if (Number.isFinite(chunk.usage?.outputTokens)) attempt.outputTokens = chunk.usage.outputTokens
        break
      case 'text-delta':
        this.appendVisibleText(attempt, chunk.text)
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string') attempt.reasoningChars += chunk.text.length
        break
      case 'finish':
        attempt.reason = chunk.reason
        break
      default:
        break
    }
  }

  handleTurnStopping(agent, signal) {
    const attempt = this.attempts.get(agent)
    if (attempt === undefined || attempt.consumed) return
    const reason = attempt.reason
    const sessionId = String(agent.session?.id ?? 'unknown')
    if (reason?.kind !== 'max-tokens') {
      const streak = this.streaks.get(sessionId)
      if (attempt.previousTail !== undefined || streak?.awaitingContinuation) {
        this.streaks.set(sessionId, {
          ...(streak ?? { previousTail: '' }),
          awaitingContinuation: false,
        })
      }
      return
    }

    attempt.consumed = true
    const state = this.counters.get(sessionId) ?? { count: 0, totalTokens: 0 }
    const streak = this.streaks.get(sessionId)
      ?? { awaitingContinuation: false, previousTail: '' }
    const outputTokens = attempt.outputTokens > 0
      ? attempt.outputTokens
      : Math.ceil((attempt.textChars + attempt.reasoningChars) / 3)

    const emptyOutput = attempt.textChars < this.minTextChars
    let recovery = false
    if (emptyOutput) {
      try {
        recovery = this.isNearContextLimit(agent) === true
      } catch {
        recovery = false
      }
    }

    let quality
    if (attempt.previousTail !== undefined) {
      quality = assessContinuationQuality({
        text: attempt.textSample,
        previousTail: attempt.previousTail,
        minTextChars: this.minTextChars,
        duplicateMinChars: this.duplicateMinChars,
        compareWindowChars: this.compareWindowChars,
      })
      if (quality.ok && attempt.textTail.length > 0 && attempt.textTail !== attempt.textSample
        && hasRepeatedLine(attempt.textTail)) {
        quality = { ok: false, reason: 'repeated-line' }
      }
    }

    const decision = decideContinue({
      reason,
      aborted: signal?.aborted === true,
      state,
      outputTokens,
      limits: this.limits,
      textChars: attempt.textChars,
      minTextChars: this.minTextChars,
      quality,
      allowEmptyOutput: recovery,
    })

    if (decision.action !== 'steer') {
      if (decision.reason === 'not-truncated' || decision.reason === 'aborted') {
        if (streak.awaitingContinuation) {
          streak.awaitingContinuation = false
          this.streaks.set(sessionId, streak)
        }
        return
      }
      // The guard only ends the current continuation chain: no further steer
      // is issued for this attempt. A later turn may start a fresh chain; a
      // real user message or /ctx continue reset clears counters explicitly.
      streak.awaitingContinuation = false
      streak.previousTail = ''
      this.streaks.set(sessionId, streak)
      this.log(`auto-continue stopped (${decision.reason}) after ${state.count} continuation(s), ~${state.totalTokens} tokens`)
      this.onStatus(sessionId, {
        type: 'continue-stop',
        reason: decision.reason,
        count: state.count,
        totalTokens: state.totalTokens,
      })
      return
    }

    const message = createUserMessage({
      content: [{ type: 'text', text: recovery && emptyOutput ? CONTEXT_RECOVERY_PROMPT : CONTINUATION_PROMPT }],
      source: { kind: 'context-guard-continue', attempt: decision.nextState.count },
    })
    try {
      agent.steer(message)
    } catch (error) {
      this.log(`auto-continue steer failed: ${error?.message ?? String(error)}`)
      this.onStatus(sessionId, { type: 'continue-error', message: error?.message ?? String(error) })
      return
    }
    this.counters.set(sessionId, decision.nextState)
    this.streaks.set(sessionId, {
      awaitingContinuation: true,
      previousTail: attempt.textTail,
    })
    const recoveryUsed = recovery && emptyOutput
    this.log(`auto-continue #${decision.nextState.count} steered${recoveryUsed ? ' (context-starvation recovery)' : ''} (~${outputTokens} truncated output tokens)`)
    this.onStatus(sessionId, {
      type: 'continue',
      count: decision.nextState.count,
      totalTokens: decision.nextState.totalTokens,
      outputTokens,
      ...(recoveryUsed ? { recovery: true } : {}),
    })
  }
}
