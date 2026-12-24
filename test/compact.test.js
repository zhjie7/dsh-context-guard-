import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeAdaptiveRetainTokens,
  findFullCompactionRange,
  summaryReserveTokens,
} from '../src/compact.js'

function makeEvent(seq, type, { toolCalls = 0 } = {}) {
  if (type === 'assistant/message') {
    return {
      seq,
      type,
      data: {
        message: {
          content: Array.from({ length: toolCalls }, () => ({ type: 'tool-call' })),
        },
      },
    }
  }
  return { seq, type, data: {} }
}

function makeSession(events) {
  const bySeq = new Map(events.map(event => [event.seq, event]))
  return {
    surface: { nodes: events.map(event => event.seq) },
    eventAt: seq => bySeq.get(seq),
  }
}

test('summaryReserveTokens includes configured cap plus checkpoint framing', () => {
  assert.equal(summaryReserveTokens(1536), 2048)
  assert.equal(summaryReserveTokens(0), 2048)
  assert.equal(summaryReserveTokens(3000), 3512)
})

test('computeAdaptiveRetainTokens shrinks the tail budget when fixed tools/system overhead consumes the window', () => {
  const session = makeSession([
    makeEvent(1, 'system/message'),
    makeEvent(2, 'user/message'),
    makeEvent(3, 'assistant/message', { toolCalls: 1 }),
    makeEvent(4, 'tool/result'),
    makeEvent(5, 'assistant/message', { toolCalls: 1 }),
    makeEvent(6, 'tool/result'),
    makeEvent(7, 'assistant/message'),
  ])
  const tokens = [2000, 1200, 1000, 2000, 15000, 3000, 1000]
  const measurement = {
    totalTokens: 60000,
    surfaceTokens: tokens.reduce((sum, value) => sum + value, 0),
    nodes: tokens.map((value, index) => ({ seq: index + 1, tokens: value })),
  }
  const adaptive = computeAdaptiveRetainTokens({
    session,
    measurement,
    thresholdTokens: 45056,
    lowTokens: 22528,
    summaryMaxTokens: 1536,
  })
  assert.equal(adaptive.retainTokens, 0)
  assert.equal(adaptive.preferredRetainTokens, 0)
  assert.ok(adaptive.hardRetainTokens > 0)
  assert.equal(adaptive.summaryReserve, 2048)
  assert.ok(adaptive.estimatedPostAtZero < 45056)
})

test('computeAdaptiveRetainTokens keeps a positive tail budget when overhead leaves room under the low watermark', () => {
  const session = makeSession([
    makeEvent(1, 'system/message'),
    makeEvent(2, 'user/message'),
    makeEvent(3, 'assistant/message'),
  ])
  const measurement = {
    totalTokens: 45000,
    surfaceTokens: 30000,
    nodes: [
      { seq: 1, tokens: 1000 },
      { seq: 2, tokens: 14000 },
      { seq: 3, tokens: 15000 },
    ],
  }
  const adaptive = computeAdaptiveRetainTokens({
    session,
    measurement,
    thresholdTokens: 45056,
    lowTokens: 22528,
    summaryMaxTokens: 1536,
  })
  // non-compactable = (45000 - 30000) + 1000 = 16000
  // preferred = 22528 - 16000 - 2048 = 4480
  assert.equal(adaptive.nonCompactableTokens, 16000)
  assert.equal(adaptive.preferredRetainTokens, 4480)
  assert.equal(adaptive.retainTokens, 4480)
})

test('computeAdaptiveRetainTokens requires an aligned surface measurement', () => {
  const session = makeSession([makeEvent(1, 'system/message'), makeEvent(2, 'user/message')])
  assert.equal(computeAdaptiveRetainTokens({
    session,
    measurement: { totalTokens: 100, surfaceTokens: 100, nodes: [] },
    thresholdTokens: 1000,
    lowTokens: 500,
  }), undefined)
})

test('findFullCompactionRange returns the whole non-system surface on complete steps', () => {
  const session = makeSession([
    makeEvent(1, 'system/message'),
    makeEvent(2, 'user/message'),
    makeEvent(3, 'assistant/message', { toolCalls: 1 }),
    makeEvent(4, 'tool/result'),
    makeEvent(5, 'assistant/message'),
  ])
  assert.deepEqual(findFullCompactionRange(session), { start: 2, end: 5 })
})

test('findFullCompactionRange stops before an open tool-call group', () => {
  const session = makeSession([
    makeEvent(1, 'system/message'),
    makeEvent(2, 'user/message'),
    makeEvent(3, 'assistant/message'),
    makeEvent(4, 'assistant/message', { toolCalls: 1 }),
  ])
  assert.deepEqual(findFullCompactionRange(session), { start: 2, end: 3 })
})

test('findFullCompactionRange returns null when only the protected head exists', () => {
  const session = makeSession([makeEvent(1, 'system/message')])
  assert.equal(findFullCompactionRange(session), null)
})
