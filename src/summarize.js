/**
 * Summarizer tuning for compaction: trim noisy input, request a low-temperature
 * summary with thinking off when the provider accepts it, and keep the exact
 * `ctx.llm.stream()` envelope shape expected by BasicCompactionEngine.
 */
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'

export const TOOL_RESULT_TEXT_LIMIT = 2048
export const TOOL_RESULT_HEAD = 1536
export const TOOL_RESULT_TAIL = 448

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

const COMPACTION_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Include:',
  '- Current goal and key decisions made',
  '- Completed actions and their results',
  '- Important context, constraints, user preferences, or standing instructions that remain valid',
  '- Key file paths, data, examples, or references needed to continue',
  '- Errors encountered and their final conclusions',
  '- What remains to be done and clear next steps',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  `- If the conversation contains an earlier ${SUMMARY_OPEN_TAG} block, preserve facts that are still true and merge newer information into it instead of copying it forward.`,
  '',
].join('\n')

/** Append the summary directive as the final user message (keeps the warm prefix). */
export function appendSummaryInstruction(messages) {
  return [
    ...messages,
    { role: 'user', content: [{ type: 'text', text: COMPACTION_INSTRUCTION }] },
  ]
}

function trimToolText(text) {
  if (text.length <= TOOL_RESULT_TEXT_LIMIT) return text
  const head = text.slice(0, TOOL_RESULT_HEAD)
  const tail = text.slice(Math.max(0, text.length - TOOL_RESULT_TAIL))
  const omitted = Math.max(0, text.length - head.length - tail.length)
  return `${head}\n...[${omitted} chars omitted in summary input]...\n${tail}`
}

/**
 * Trim the replayed conversation prefix used for summarization:
 * - strip image blocks (no vision dependency),
 * - keep reasoning only from the latest assistant message that has it,
 * - truncate overlong tool results (head 1536 / tail 448),
 * - never alter user/assistant text or tool-call blocks.
 *
 * Tool call/result pairing is preserved because messages and tool-call blocks
 * themselves are never removed.
 * @param {readonly object[]} messages
 * @returns {object[]}
 */
export function trimSummaryMessages(messages) {
  if (!Array.isArray(messages)) return []
  let latestReasoningIndex = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'assistant' && Array.isArray(message.content)
      && message.content.some(block => block?.type === 'reasoning')) {
      latestReasoningIndex = i
      break
    }
  }

  return messages.map((message, index) => {
    if (!message || !Array.isArray(message.content)) return message
    const content = []
    let strippedImage = false
    for (const block of message.content) {
      if (block?.type === 'image') {
        strippedImage = true
        continue
      }
      if (block?.type === 'reasoning' && index !== latestReasoningIndex) continue
      if (block?.type === 'text' && message.role === 'tool' && typeof block.text === 'string') {
        content.push({ ...block, text: trimToolText(block.text) })
        continue
      }
      content.push(block)
    }
    if (content.length === 0 && message.content.length > 0) {
      content.push({ type: 'text', text: strippedImage ? '[image omitted]' : '[earlier reasoning omitted]' })
    }
    return { ...message, content }
  })
}

/** Trim the whole summarization input. */
export function trimSummaryInput(input) {
  return { ...input, messages: trimSummaryMessages(input.messages ?? []) }
}

/** Route used for the summary: latest durable request header, else agent options. */
export function resolveSummaryTarget(agent) {
  const header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
  const config = header?.config
  if (typeof config?.provider === 'string' && config.provider && typeof config?.model === 'string' && config.model) {
    return { provider: config.provider, model: config.model }
  }
  const options = agent?.options
  if (typeof options?.provider === 'string' && options.provider && typeof options?.model === 'string' && options.model) {
    return { provider: options.provider, model: options.model }
  }
  return undefined
}

function summaryText(blocks) {
  if (!Array.isArray(blocks)) return []
  if (blocks.some(block => block?.type === 'image')) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
}

function finishError(finish) {
  switch (finish?.kind) {
    case 'error':
    case 'aborted':
      return LlmError.fromFailure(finish.failure)
    case 'max-tokens': {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
      error.code = 'MAX_TOKENS'
      return error
    }
    case undefined:
      return new Error('summarization stream ended without a finish reason')
    default:
      return undefined
  }
}

/** Rough check for a provider rejecting reasoning_effort / reasoning parameters. */
export function looksLikeReasoningParamFailure(error) {
  const message = String(error?.message ?? error ?? '')
  return /reason|thinking|effort|unsupported|invalid|unknown field|bad request|\b400\b/i.test(message)
}

async function runSummaryCall(ctx, { config, agent, input, target, signal, reasoningOff }) {
  const assembler = new BlockAssembler()
  const messages = appendSummaryInstruction(input.messages ?? [])
  const options = {
    provider: target.provider,
    model: target.model,
    messages,
    toolHistory: typeof agent?.session?.toolHistory === 'function' ? agent.session.toolHistory() : undefined,
    ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
    maxTokens: config.summaryMaxTokens,
    temperature: config.summaryTemperature,
    sessionId: agent?.session?.id,
    purpose: 'compaction',
    ...(signal === undefined ? {} : { signal }),
    ...(reasoningOff ? { reasoningEffort: 'off' } : {}),
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: target.provider,
    model: target.model,
    maxTokens: config.summaryMaxTokens,
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
  }
}

/**
 * Run the tuned summary call. Throws on any failure; the caller decides
 * whether to fall back to the stock summarizer.
 * @param {object} options
 * @param {object} options.ctx plugin context (needs ctx.llm.stream)
 * @param {object} options.config normalized guard config
 * @param {object} options.agent
 * @param {{ messages: object[], tools?: object[] }} options.input
 * @param {AbortSignal} [options.signal]
 * @param {{ reasoningOffSupported: boolean | null }} options.state
 * @param {(message: string) => void} [options.log]
 */
export async function summarizeWithSettings({ ctx, config, agent, input, signal, state, log }) {
  const target = resolveSummaryTarget(agent)
  if (target === undefined) throw new Error('no routed provider/model available for summarization')
  const trimmed = trimSummaryInput(input)

  if (state.reasoningOffSupported !== false) {
    try {
      const result = await runSummaryCall(ctx, { config, agent, input: trimmed, target, signal, reasoningOff: true })
      state.reasoningOffSupported = true
      return result
    } catch (error) {
      if (signal?.aborted) throw error
      if (!looksLikeReasoningParamFailure(error)) throw error
      log?.(`summary reasoningEffort=off was rejected (${error?.message ?? String(error)}); retrying without it`)
      try {
        const result = await runSummaryCall(ctx, { config, agent, input: trimmed, target, signal, reasoningOff: false })
        state.reasoningOffSupported = false
        return result
      } catch (retryError) {
        throw retryError
      }
    }
  }
  return runSummaryCall(ctx, { config, agent, input: trimmed, target, signal, reasoningOff: false })
}

/** Re-exported for tests that want to check the framing details. */
export const _internals = { SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG, COMPACTION_INSTRUCTION }

// ---------------------------------------------------------------------------
// Deterministic (model-free) fallback summary
// ---------------------------------------------------------------------------

export const DETERMINISTIC_SUMMARY_MAX_CHARS = 6000
export const DETERMINISTIC_SUMMARY_MAX_TOKENS = 1536
export const DETERMINISTIC_FRAMING_RESERVE_TOKENS = 128
export const DETERMINISTIC_MIN_CHARS = 48
export const DETERMINISTIC_RECENT_MESSAGES = 8
const DETERMINISTIC_PATHS_LIMIT = 16
const DETERMINISTIC_TODOS_LIMIT = 10

function textBlocksOf(message) {
  if (!Array.isArray(message?.content)) return []
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
}

function messageText(message) {
  return textBlocksOf(message).join('\n').trim()
}

function toolNames(message) {
  if (!Array.isArray(message?.content)) return []
  return message.content
    .filter(block => block?.type === 'tool-call' && typeof block.name === 'string')
    .map(block => block.name)
}

function cleanPathCandidate(value) {
  return String(value ?? '').trim().replace(/[.,;:，。；：]+$/u, '')
}

/** Extract key file paths, spill indexes, and todo clues from messages. */
export function extractDeterministicClues(messages) {
  const paths = []
  const spills = []
  const todos = []
  const seenPaths = new Set()
  const seenSpills = new Set()
  const addPath = (value, sink, seen) => {
    const cleaned = cleanPathCandidate(value)
    if (cleaned.length < 2 || cleaned.length > 220 || seen.has(cleaned)) return
    seen.add(cleaned)
    sink.push(cleaned)
  }
  for (const message of messages) {
    if (!message || message.role === 'system') continue
    const text = messageText(message)
    if (!text) continue
    for (const match of text.matchAll(/已保存到文件：([^\]\n]+)/gu)) {
      addPath(match[1], spills, seenSpills)
    }
    for (const match of text.matchAll(/[A-Za-z]:[\\/][^\s"'<>|，。；、)\]]+/gu)) {
      if (!seenSpills.has(cleanPathCandidate(match[0]))) addPath(match[0], paths, seenPaths)
    }
    for (const match of text.matchAll(/(?:^|[\s"'`(])((?:\/(?!\/)|\.{1,2}\/)[A-Za-z0-9._\-/]+)/gu)) {
      if (!seenSpills.has(cleanPathCandidate(match[1]))) addPath(match[1], paths, seenPaths)
    }
    for (const match of text.matchAll(/(?:^|[\s"'`(])([A-Za-z0-9_./\\-]+\.(?:md|txt|json|jsonl|js|mjs|ts|tsx|py|yaml|yml|toml|ini|cfg|log|csv|go|rs|java|cpp|h|css|html|sh|ps1|bat))(?=$|[\s"'`),.;:])/gmu)) {
      if (!seenSpills.has(cleanPathCandidate(match[1]))) addPath(match[1], paths, seenPaths)
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.length > 240) continue
      if (/^(?:[-*]\s*)?\[(?: |x|X)\]\s+\S/u.test(trimmed) || /^(?:TODO|待办)\s*[:：]?/iu.test(trimmed)) {
        if (!todos.includes(trimmed)) todos.push(trimmed)
      }
    }
  }
  return {
    paths: paths.slice(0, DETERMINISTIC_PATHS_LIMIT),
    spills: spills.slice(0, DETERMINISTIC_PATHS_LIMIT),
    todos: todos.slice(0, DETERMINISTIC_TODOS_LIMIT),
  }
}

function recentMessageLines(messages) {
  const lines = []
  for (const message of messages.slice(-DETERMINISTIC_RECENT_MESSAGES)) {
    if (!message || message.role === 'system') continue
    const parts = []
    const text = messageText(message)
    if (text) parts.push(text.replace(/\s+/gu, ' ').slice(0, 120))
    if (message.role === 'assistant') {
      const names = toolNames(message)
      if (names.length > 0) parts.push(`[工具调用：${names.slice(0, 4).join(', ')}]`)
    }
    if (parts.length === 0) continue
    const role = message.role === 'tool' ? 'tool' : message.role === 'assistant' ? 'assistant' : 'user'
    lines.push(`- ${role}: ${parts.join(' ').slice(0, 150)}`)
  }
  return lines
}

/**
 * Conservative token estimate used alongside rc.5's tokenMeter: CJK/full-width
 * characters are budgeted at one token each, other characters at four per
 * token. This covers cases where the 4-chars/token heuristic undercounts
 * Chinese text.
 */
export function estimateConservativeTokens(text) {
  let cjk = 0
  let other = 0
  for (const char of String(text ?? '')) {
    const code = char.codePointAt(0)
    const wide = (code >= 0x2E80 && code <= 0x9FFF)
      || (code >= 0xAC00 && code <= 0xD7AF)
      || (code >= 0xF900 && code <= 0xFAFF)
      || (code >= 0xFE30 && code <= 0xFE4F)
      || (code >= 0xFF00 && code <= 0xFFEF)
      || (code >= 0x20000 && code <= 0x2FA1F)
    if (wide) cjk += 1
    else other += 1
  }
  return cjk + Math.ceil(other / 4)
}

/**
 * Estimate the replacement checkpoint message cost (preamble + tags reserved)
 * using the host tokenMeter when available and the conservative estimate as a
 * floor.
 */
export function estimateDeterministicSummaryTokens(text, tokenMeter) {
  const value = String(text ?? '')
  let meterTokens
  if (tokenMeter && typeof tokenMeter.estimateMessage === 'function') {
    try {
      meterTokens = tokenMeter.estimateMessage({ role: 'user', content: [{ type: 'text', text: value }] })
    } catch {
      meterTokens = undefined
    }
  }
  if (!Number.isFinite(meterTokens) || meterTokens <= 0) {
    meterTokens = Math.ceil(value.length / 4) + 8
  }
  return Math.max(meterTokens, estimateConservativeTokens(value)) + DETERMINISTIC_FRAMING_RESERVE_TOKENS
}

/**
 * Build a deterministic, model-free checkpoint from the shadowed region.
 * Keeps key file paths, spill indexes, todo clues, and recent messages within
 * a character budget proportional to the shadowed text and a token budget
 * bounded by `maxTokens` (defaults to summaryMaxTokens). Returns null when
 * there is no non-system message content to summarize.
 * @param {object} options
 * @param {object} [options.ctx]
 * @param {{ messages?: object[] }} options.input
 * @param {object} [options.agent]
 * @param {number} [options.maxTokens]
 */
export function buildDeterministicSummary({ ctx, input, agent: _agent, maxTokens = DETERMINISTIC_SUMMARY_MAX_TOKENS }) {
  const allMessages = Array.isArray(input?.messages) ? input.messages : []
  const messages = allMessages.filter(message => message && message.role !== 'system')
  if (messages.length === 0) return null

  const rawChars = messages.reduce((total, message) => total + messageText(message).length, 0)
  const tokenBudget = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : DETERMINISTIC_SUMMARY_MAX_TOKENS
  const tokenMeter = ctx?.tokenMeter ?? (typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : undefined)
  const clues = extractDeterministicClues(messages)
  const recent = recentMessageLines(messages)

  const buildText = (maxChars) => {
    const header = [
      '[上下文压缩·确定性摘要]',
      '（模型摘要不可用，以下为本地规则提取，不调用模型）',
    ]
    const lines = [...header]
    let length = lines.join('\n').length
    const append = (line, lineLimit = Infinity) => {
      const budget = Math.min(maxChars - length - 1, lineLimit)
      if (budget <= 8) return false
      const value = line.length <= budget ? line : `${line.slice(0, Math.max(0, budget - 1))}…`
      lines.push(value)
      length += value.length + 1
      return true
    }

    if (clues.spills.length > 0) {
      if (append('落盘索引：')) {
        for (const item of clues.spills) if (!append(`- ${item}`)) break
      }
    }
    if (clues.paths.length > 0) {
      if (append('关键路径：')) {
        for (const item of clues.paths) if (!append(`- ${item}`)) break
      }
    }
    if (clues.todos.length > 0) {
      if (append('待办线索：')) {
        for (const item of clues.todos) if (!append(`- ${item}`)) break
      }
    }
    if (recent.length > 0 && append('最近消息：')) {
      // Give every recent line a fair share so the newest assistant turn and its
      // tool call names are not starved by a long earlier user message.
      const remaining = maxChars - length - 1
      const perLine = Math.max(24, Math.floor(remaining / recent.length) - 1)
      for (const item of recent) if (!append(item, perLine)) break
    }
    if (lines.length === header.length) append('- [无可提取文本]')

    let text = lines.join('\n')
    if (text.length > maxChars) text = text.slice(0, maxChars)
    return text
  }

  let maxChars = Math.min(
    DETERMINISTIC_SUMMARY_MAX_CHARS,
    Math.max(80, Math.floor(rawChars * 0.35) - 80),
  )
  let text = buildText(maxChars)
  let estimate = estimateDeterministicSummaryTokens(text, tokenMeter)
  let iterations = 0
  while (estimate > tokenBudget && maxChars > DETERMINISTIC_MIN_CHARS && iterations < 8) {
    iterations += 1
    const ratio = tokenBudget / estimate
    const next = Math.max(DETERMINISTIC_MIN_CHARS, Math.min(maxChars - 1, Math.floor(text.length * ratio * 0.95)))
    maxChars = next
    text = buildText(maxChars)
    estimate = estimateDeterministicSummaryTokens(text, tokenMeter)
  }
  return {
    summary: [{ type: 'text', text }],
    provider: 'deterministic-fallback',
    model: 'extractive-v1',
  }
}
