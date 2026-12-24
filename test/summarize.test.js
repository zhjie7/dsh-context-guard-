import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TOOL_RESULT_HEAD,
  TOOL_RESULT_TAIL,
  TOOL_RESULT_TEXT_LIMIT,
  appendSummaryInstruction,
  buildDeterministicSummary,
  estimateConservativeTokens,
  estimateDeterministicSummaryTokens,
  extractDeterministicClues,
  looksLikeReasoningParamFailure,
  resolveSummaryTarget,
  summarizeWithSettings,
  trimSummaryInput,
  trimSummaryMessages,
} from '../src/summarize.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/watermark.js'

async function* streamChunks(text = 'summary text') {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function agentFor(provider = 'local', model = 'qwen4') {
  return {
    session: {
      id: 'session-1',
      requestHeader: () => ({ config: { provider, model } }),
      toolHistory: () => [],
    },
    options: {},
  }
}

test('trimSummaryMessages strips images, old reasoning, and trims tool results', () => {
  const longTool = 'x'.repeat(TOOL_RESULT_TEXT_LIMIT + 100)
  const messages = [
    { role: 'assistant', content: [{ type: 'reasoning', text: 'old thinking' }, { type: 'text', text: 'answer 1' }] },
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachmentId: 'img-1' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'latest thinking' }, { type: 'tool-call', id: 'call-1', name: 'read' }] },
    { role: 'tool', content: [{ type: 'text', text: longTool }] },
  ]
  const trimmed = trimSummaryMessages(messages)
  assert.deepEqual(trimmed[0].content, [{ type: 'text', text: 'answer 1' }])
  assert.deepEqual(trimmed[1].content, [{ type: 'text', text: 'look' }])
  assert.equal(trimmed[2].content[0].text, 'latest thinking')
  const toolText = trimmed[3].content[0].text
  assert.ok(toolText.startsWith('x'.repeat(TOOL_RESULT_HEAD)))
  assert.ok(toolText.endsWith('x'.repeat(TOOL_RESULT_TAIL)))
  assert.match(toolText, /chars omitted/)
  assert.equal(trimSummaryInput({ messages }).messages.length, 4)
})

test('appendSummaryInstruction keeps the existing prefix and adds one user turn', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  const out = appendSummaryInstruction(messages)
  assert.equal(out.length, 2)
  assert.equal(out[0], messages[0])
  assert.equal(out[1].role, 'user')
  assert.match(out[1].content[0].text, /CONTEXT CHECKPOINT COMPACTION/)
})

test('resolveSummaryTarget prefers request header, then agent options', () => {
  assert.deepEqual(resolveSummaryTarget(agentFor('p1', 'm1')), { provider: 'p1', model: 'm1' })
  assert.deepEqual(resolveSummaryTarget({ session: { requestHeader: () => undefined }, options: { provider: 'p2', model: 'm2' } }), { provider: 'p2', model: 'm2' })
  assert.equal(resolveSummaryTarget({ session: {}, options: {} }), undefined)
})

test('looksLikeReasoningParamFailure recognizes reasoning parameter errors', () => {
  assert.equal(looksLikeReasoningParamFailure(new Error('unknown field reasoning_effort')), true)
  assert.equal(looksLikeReasoningParamFailure(new Error('HTTP 400 bad request: thinking unsupported')), true)
  assert.equal(looksLikeReasoningParamFailure(new Error('socket hang up')), false)
})

test('summarizeWithSettings requests low-temperature thinking-off summary and returns stock shape', async () => {
  const calls = []
  const config = normalizeConfig({ ...DEFAULT_CONFIG, summaryTemperature: 0.2, summaryMaxTokens: 1536 })
  const ctx = {
    llm: {
      async *stream(options) {
        calls.push(options)
        yield* streamChunks('summary text')
      },
    },
  }
  const state = { reasoningOffSupported: null }
  const result = await summarizeWithSettings({
    ctx,
    config,
    agent: agentFor(),
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'conversation' }] }] },
    state,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'local')
  assert.equal(calls[0].model, 'qwen4')
  assert.equal(calls[0].temperature, 0.2)
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal(calls[0].maxTokens, 1536)
  assert.equal(calls[0].purpose, 'compaction')
  assert.equal(state.reasoningOffSupported, true)
  assert.deepEqual(result.summary, [{ type: 'text', text: 'summary text' }])
  assert.equal(result.llmStreamCall, true)
  assert.equal(result.provider, 'local')
  assert.equal(result.model, 'qwen4')
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 3 })
})

test('summarizeWithSettings retries without reasoningEffort when rejected and remembers it', async () => {
  const calls = []
  const ctx = {
    llm: {
      async *stream(options) {
        calls.push(options)
        if (options.reasoningEffort !== undefined) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'unknown field reasoning_effort: unsupported', retryable: false } } }
          return
        }
        yield* streamChunks('fallback summary')
      },
    },
  }
  const config = normalizeConfig({})
  const state = { reasoningOffSupported: null }
  const first = await summarizeWithSettings({ ctx, config, agent: agentFor(), input: { messages: [] }, state })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal('reasoningEffort' in calls[1], false)
  assert.equal(state.reasoningOffSupported, false)
  assert.equal(first.summary[0].text, 'fallback summary')

  await summarizeWithSettings({ ctx, config, agent: agentFor(), input: { messages: [] }, state })
  assert.equal(calls.length, 3)
  assert.equal('reasoningEffort' in calls[2], false)
})

test('summarizeWithSettings fails without a route and surfaces truncation', async () => {
  await assert.rejects(
    summarizeWithSettings({
      ctx: { llm: { async *stream() {} } },
      config: normalizeConfig({}),
      agent: { session: { requestHeader: () => undefined }, options: {} },
      input: { messages: [] },
      state: { reasoningOffSupported: null },
    }),
    /no routed provider\/model/,
  )

  const ctx = {
    llm: {
      async *stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  }
  await assert.rejects(
    summarizeWithSettings({
      ctx,
      config: normalizeConfig({}),
      agent: agentFor(),
      input: { messages: [] },
      state: { reasoningOffSupported: false },
    }),
    /truncated at the token cap/,
  )
})

test('extractDeterministicClues collects Windows/POSIX paths, spill indexes, and todos', () => {
  const clues = extractDeterministicClues([
    { role: 'system', content: [{ type: 'text', text: 'do not collect C:\\system\\secret.md' }] },
    {
      role: 'user',
      content: [{
        type: 'text',
        text: '请改 C:\\work\\novel\\chapter1.md 和 ./src/story.js\n- [ ] 补完结尾\n- [x] 写完开头\n待办：检查人物设定',
      }],
    },
    {
      role: 'tool',
      content: [{ type: 'text', text: '[工具输出过大，已保存到文件：C:\\work\\.dsh-tool-outputs\\s\\bash-1.txt]\n原始输出' }],
    },
  ])
  assert.ok(clues.paths.some(p => p === 'C:\\work\\novel\\chapter1.md'))
  assert.ok(clues.paths.some(p => p.includes('src/story.js')))
  assert.equal(clues.paths.some(p => p.includes('system')), false)
  assert.deepEqual(clues.spills, ['C:\\work\\.dsh-tool-outputs\\s\\bash-1.txt'])
  assert.ok(clues.todos.some(t => t.includes('[ ] 补完结尾')))
  assert.ok(clues.todos.some(t => t.includes('待办：检查人物设定')))
})

test('buildDeterministicSummary produces a model-free bounded checkpoint', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT SHOULD STAY OUT' }] },
    { role: 'user', content: [{ type: 'text', text: `请继续写 C:\\work\\novel\\chapter1.md，注意人物语气。\n- [ ] 补完结尾\n${'背景设定。'.repeat(120)}` }] },
    { role: 'tool', content: [{ type: 'text', text: `[工具输出过大，已保存到文件：C:\\work\\.dsh-tool-outputs\\s\\bash-1.txt]\n${'数据'.repeat(200)}` }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: '1', name: 'read' }, { type: 'tool-call', id: '2', name: 'write' }, { type: 'text', text: '已完成前半部分。' }] },
  ]
  const result = buildDeterministicSummary({ input: { messages } })
  assert.equal(result.provider, 'deterministic-fallback')
  assert.equal(result.model, 'extractive-v1')
  assert.equal('llmStreamCall' in result, false)
  assert.equal('rawOutput' in result, false)
  const text = result.summary[0].text
  assert.match(text, /上下文压缩·确定性摘要/)
  assert.match(text, /C:\\work\\novel\\chapter1\.md/)
  assert.match(text, /落盘索引/)
  assert.match(text, /bash-1\.txt/)
  assert.match(text, /待办线索/)
  assert.match(text, /补完结尾/)
  assert.match(text, /工具调用：read, write/)
  assert.equal(text.includes('SYSTEM PROMPT SHOULD STAY OUT'), false)

  const huge = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `第${i}条很长的历史内容：${'故事'.repeat(200)}` }],
  }))
  const bounded = buildDeterministicSummary({ input: { messages: huge } })
  const rawChars = huge.reduce((sum, m) => sum + m.content[0].text.length, 0)
  assert.ok(bounded.summary[0].text.length <= 6000)
  assert.ok(bounded.summary[0].text.length < rawChars * 0.4)
  assert.ok(estimateDeterministicSummaryTokens(bounded.summary[0].text) <= 1536)

  const tight = buildDeterministicSummary({ input: { messages: huge }, maxTokens: 400 })
  assert.ok(estimateDeterministicSummaryTokens(tight.summary[0].text) <= 400)
  assert.ok(tight.summary[0].text.length < bounded.summary[0].text.length)

  const veryTight = buildDeterministicSummary({ input: { messages: huge }, maxTokens: 200 })
  assert.ok(estimateDeterministicSummaryTokens(veryTight.summary[0].text) <= 200)
  assert.equal(veryTight.summary[0].text.includes('上下文压缩·确定性摘要'), true)

  const tokenMeter = { estimateMessage: message => 20 + Math.ceil(message.content[0].text.length / 4) }
  const metered = buildDeterministicSummary({ ctx: { tokenMeter }, input: { messages: huge }, maxTokens: 500 })
  assert.ok(estimateDeterministicSummaryTokens(metered.summary[0].text, tokenMeter) <= 500)
  assert.ok(estimateConservativeTokens('中文中文中文中文') > estimateConservativeTokens('abcdefghijklmnop'))

  assert.equal(buildDeterministicSummary({ input: { messages: [{ role: 'system', content: [{ type: 'text', text: 'only system' }] }] } }), null)
})
