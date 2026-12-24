import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AutoContinue,
  CONTINUATION_PROMPT,
  CONTEXT_RECOVERY_PROMPT,
  assessContinuationQuality,
  decideContinue,
  hasRepeatedLine,
  longestCommonSubstringLength,
} from '../src/continue.js'

const limits = { maxCount: 3, maxTotalTokens: 100 }

test('decideContinue skips when not truncated or aborted', () => {
  assert.equal(decideContinue({ reason: { kind: 'stop' }, aborted: false, state: { count: 0, totalTokens: 0 }, outputTokens: 10, limits }).action, 'skip')
  assert.equal(decideContinue({ reason: { kind: 'max-tokens' }, aborted: true, state: { count: 0, totalTokens: 0 }, outputTokens: 10, limits }).reason, 'aborted')
})

test('decideContinue increments count and token totals on max-tokens', () => {
  const decision = decideContinue({ reason: { kind: 'max-tokens' }, aborted: false, state: { count: 1, totalTokens: 40 }, outputTokens: 30, limits })
  assert.equal(decision.action, 'steer')
  assert.deepEqual(decision.nextState, { count: 2, totalTokens: 70 })
})

test('decideContinue enforces maxCount and maxTotalTokens', () => {
  assert.equal(decideContinue({ reason: { kind: 'max-tokens' }, aborted: false, state: { count: 3, totalTokens: 0 }, outputTokens: 1, limits }).reason, 'max-count')
  assert.equal(decideContinue({ reason: { kind: 'max-tokens' }, aborted: false, state: { count: 1, totalTokens: 80 }, outputTokens: 30, limits }).reason, 'max-total-tokens')
})

test('AutoContinue steers once per truncated attempt and resets on a real user message', () => {
  const listeners = new Map()
  const ctx = {
    on(name, fn) {
      listeners.set(name, fn)
      return () => {}
    },
  }
  const statuses = []
  const logs = []
  const auto = new AutoContinue({ limits: { maxCount: 2, maxTotalTokens: 1000 }, log: m => logs.push(m), onStatus: (id, s) => statuses.push({ id, ...s }) })
  auto.attach(ctx)

  const steered = []
  const agent = { session: { id: 'sess-1' }, steer: message => steered.push(message) }
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'abcdefghijkl' } } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 12 } } } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })

  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  assert.equal(steered[0].role, 'user')
  assert.equal(steered[0].content[0].text, CONTINUATION_PROMPT)
  assert.deepEqual(steered[0].source, { kind: 'context-guard-continue', attempt: 1 })
  assert.equal(statuses.at(-1).type, 'continue')
  assert.equal(statuses.at(-1).count, 1)

  listeners.get('session/event')({ id: 'sess-1' }, { type: 'user/message', data: { source: { kind: 'user' } } })
  assert.deepEqual(auto.counters.get('sess-1'), undefined)
  assert.equal(logs.length, 1)
})

test('AutoContinue does not steer for stop or aborted turns and records max-count stop', () => {
  const listeners = new Map()
  const ctx = { on: (name, fn) => listeners.set(name, fn) }
  const statuses = []
  const auto = new AutoContinue({ limits: { maxCount: 1, maxTotalTokens: 1000 }, onStatus: (id, s) => statuses.push(s) })
  auto.attach(ctx)
  const steered = []
  const agent = { session: { id: 'sess-2' }, steer: m => steered.push(m) }

  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 0)

  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } } })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 0)

  auto.counters.set('sess-2', { count: 1, totalTokens: 10 })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 0)
  assert.equal(statuses.at(-1).type, 'continue-stop')
  assert.equal(statuses.at(-1).reason, 'max-count')
})

test('assessContinuationQuality guards empty output, duplicate tails, and repeated lines', () => {
  assert.equal(assessContinuationQuality({ text: 'short', previousTail: '' }).reason, 'empty-output')
  assert.equal(assessContinuationQuality({ text: '   \n  ', previousTail: '' }).reason, 'empty-output')

  const tail = '林婉走进房间，看见桌上放着一封没有署名的信，信封上只有一个小小的墨点。'
  const repeated = assessContinuationQuality({ text: `林婉走进房间，看见桌上放着一封没有署名的信，信封上只有一个小小的墨点。`, previousTail: tail })
  assert.equal(repeated.ok, false)
  assert.equal(repeated.reason, 'duplicate-output')
  assert.ok(repeated.overlap >= 32)

  const fresh = assessContinuationQuality({ text: '她伸手拿起信封，发现背面还有一行被雨水晕开的字迹。', previousTail: tail })
  assert.equal(fresh.ok, true)

  const repeatedLines = '这是一行会重复出现的内容。\n这是一行会重复出现的内容。\n继续。'
  assert.equal(hasRepeatedLine(repeatedLines), true)
  assert.equal(assessContinuationQuality({ text: repeatedLines, previousTail: '' }).reason, 'repeated-line')
  assert.equal(hasRepeatedLine('----- ----- -----\n----- ----- -----\n----- ----- -----'), false)
  assert.ok(longestCommonSubstringLength('abcdef', 'zzcde') >= 3)
})

test('AutoContinue stops the duplicate chain only and resetSession/manual reset clears state', () => {
  const listeners = new Map()
  const ctx = { on: (name, fn) => listeners.set(name, fn) }
  const statuses = []
  const auto = new AutoContinue({
    limits: { maxCount: 3, maxTotalTokens: 1000 },
    minTextChars: 8,
    duplicateMinChars: 32,
    onStatus: (id, status) => statuses.push(status),
  })
  auto.attach(ctx)
  const steered = []
  const agent = { session: { id: 'sess-dup' }, steer: message => steered.push(message) }
  const ending = '林婉走进房间，看见桌上放着一封没有署名的信，信封上只有一个小小的墨点。'

  const emitTruncated = (text) => {
    listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
    listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'text-delta', index: 0, text } } })
    listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 40 } } } })
    listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
    listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  }

  emitTruncated(ending)
  assert.equal(steered.length, 1)

  // Continuation repeats the previous tail: stop and record the reason.
  emitTruncated(ending)
  assert.equal(steered.length, 1)
  assert.equal(statuses.at(-1).type, 'continue-stop')
  assert.equal(statuses.at(-1).reason, 'duplicate-output')

  // The guard only ends that continuation chain: a later fresh turn can
  // auto-continue again (remaining maxCount applies until a real user message).
  emitTruncated('她终于拆开了信封，看见里面只有一张泛黄的旧照片和半张车票。')
  assert.equal(steered.length, 2)
  assert.equal(steered.at(-1).source.attempt, 2)
  assert.equal(statuses.at(-1).type, 'continue')

  // Manual reset clears counters and guard state immediately.
  auto.resetSession('sess-dup')
  assert.equal(auto.counters.get('sess-dup'), undefined)
  assert.equal(auto.streaks.get('sess-dup'), undefined)
  emitTruncated('她拆开信封，看到旧照片和半张车票，背面写着一个地址和日期。')
  assert.equal(steered.length, 3)
  assert.equal(steered.at(-1).source.attempt, 1)
  assert.equal(auto.counters.get('sess-dup').count, 1)

  // A real user message also resets count and guard state.
  listeners.get('session/event')({ id: 'sess-dup' }, { type: 'user/message', data: { source: { kind: 'user' } } })
  assert.equal(auto.counters.get('sess-dup'), undefined)
  assert.equal(auto.streaks.get('sess-dup'), undefined)
})

test('assessContinuationQuality bounds LCS comparison to the configured window', () => {
  const tail = '甲'.repeat(64)
  const fresh = ['abcdefghijklmnopqrstuvwxyz', '0123456789ABCD'].join('') + tail
  assert.equal(assessContinuationQuality({ text: fresh, previousTail: tail, duplicateMinChars: 32 }).reason, 'duplicate-output')
  assert.equal(
    assessContinuationQuality({ text: fresh, previousTail: tail, duplicateMinChars: 32, compareWindowChars: 16 }).ok,
    true,
  )
})

test('decideContinue allows empty output only when context-starvation recovery is enabled', () => {
  const base = {
    reason: { kind: 'max-tokens' },
    aborted: false,
    state: { count: 0, totalTokens: 0 },
    outputTokens: 50,
    limits,
    textChars: 0,
    minTextChars: 8,
  }
  assert.equal(decideContinue(base).reason, 'empty-output')
  assert.equal(decideContinue({ ...base, allowEmptyOutput: true }).action, 'steer')
  assert.equal(decideContinue({ ...base, allowEmptyOutput: true, state: { count: 3, totalTokens: 0 } }).reason, 'max-count')
})

test('AutoContinue refuses to steer a reasoning-only truncated turn', () => {
  const listeners = new Map()
  const ctx = { on: (name, fn) => listeners.set(name, fn) }
  const statuses = []
  const auto = new AutoContinue({ limits: { maxCount: 2, maxTotalTokens: 1000 }, onStatus: (id, status) => statuses.push(status) })
  auto.attach(ctx)
  const steered = []
  const agent = { session: { id: 'sess-empty' }, steer: message => steered.push(message) }
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'thinking without visible output' } } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 0)
  assert.equal(statuses.at(-1).reason, 'empty-output')
})


test('continuation thresholds cover Chinese prose, code, URL tails, and custom duplicate lengths', () => {
  const proseTail = '窗外的雨声渐渐小了下来，桌上的茶已经凉透，他把书签夹回第三十二章。'
  assert.equal(assessContinuationQuality({ text: proseTail, previousTail: proseTail }).reason, 'duplicate-output')
  assert.equal(assessContinuationQuality({ text: '他起身关掉台灯，听见走廊尽头传来脚步声。', previousTail: proseTail }).ok, true)

  const codeTail = '  const rows = items.filter(item => item.ok)\n  for (const row of rows) {\n    render(row)\n  }'
  const codeRepeated = '  const rows = items.filter(item => item.ok)\n  for (const row of rows) {\n    render(row)\n  }'
  assert.equal(assessContinuationQuality({ text: codeRepeated, previousTail: codeTail }).reason, 'duplicate-output')
  assert.equal(assessContinuationQuality({ text: '  if (rows.length === 0) {\n    return renderEmpty()\n  }', previousTail: codeTail }).ok, true)

  const urlTail = 'https://example.com/projects/context-guard/issues/128?from=timeline&token=abc123'
  assert.equal(assessContinuationQuality({ text: urlTail, previousTail: urlTail }).reason, 'duplicate-output')
  assert.equal(assessContinuationQuality({ text: 'https://example.com/docs/getting-started#install', previousTail: urlTail }).ok, true)

  const shortTail = '这是一段刚好超过十二个字的结尾。'
  const shortRepeat = '这是一段刚好超过十二个字的结尾。继续写新内容。'
  assert.equal(assessContinuationQuality({ text: shortRepeat, previousTail: shortTail, duplicateMinChars: 12 }).reason, 'duplicate-output')
})

test('AutoContinue uses one context-starvation recovery steer when reasoning-only truncation happens near the window limit', () => {
  const listeners = new Map()
  const ctx = { on: (name, fn) => listeners.set(name, fn) }
  const statuses = []
  const auto = new AutoContinue({
    limits: { maxCount: 2, maxTotalTokens: 1000 },
    isNearContextLimit: agent => agent.nearLimit === true,
    onStatus: (id, status) => statuses.push(status),
  })
  auto.attach(ctx)
  const steered = []
  const agent = { session: { id: 'sess-starved' }, nearLimit: true, steer: message => steered.push(message) }

  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'thinking at a full context window' } } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })

  assert.equal(steered.length, 1)
  assert.equal(steered[0].content[0].text, CONTEXT_RECOVERY_PROMPT)
  assert.deepEqual(steered[0].source, { kind: 'context-guard-continue', attempt: 1 })
  assert.equal(statuses.at(-1).type, 'continue')
  assert.equal(statuses.at(-1).recovery, true)

  // Once not near the limit, reasoning-only output is still skipped.
  agent.nearLimit = false
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'start' } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: 'thinking only' } } })
  listeners.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  listeners.get('agent/turn-stopping')({ agent, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  assert.equal(statuses.at(-1).reason, 'empty-output')
})
