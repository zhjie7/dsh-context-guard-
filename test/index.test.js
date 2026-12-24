import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import ContextGuard, { name as pluginName } from '../src/index.js'
import { formatStatus } from '../src/commands.js'
import { SPILL_DIR_NAME } from '../src/spill.js'
import { CONTINUATION_PROMPT } from '../src/continue.js'

function makeServices(overrides = {}) {
  const commands = []
  const llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 65536 } }),
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok summary' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok summary' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    ...overrides.llm,
  }
  const tokenMeter = {
    measure: () => ({ totalTokens: 1234 }),
    contextPressure: () => ({ contextWindow: 65536 }),
    ...overrides.tokenMeter,
  }
  const sessions = { flush: async () => {}, ...overrides.sessions }
  const sessionProjections = {
    register: () => Promise.resolve({ stateOf: () => ({}) }),
    ...overrides.sessionProjections,
  }
  const commandsService = {
    register(definition) {
      commands.push(definition)
      return () => {}
    },
    ...overrides.commands,
  }
  return { llm, tokenMeter, sessions, sessionProjections, commandsService, commands }
}

function createGuard(config = {}, overrides = {}) {
  const ctx = new Context()
  const services = makeServices(overrides)
  const listeners = new Map()
  const originalOn = ctx.on
  ctx.on = function captureOn(name, fn) {
    if (!listeners.has(name)) listeners.set(name, [])
    listeners.get(name).push(fn)
    return originalOn.call(this, name, fn)
  }

  ctx.reflect.provide('llm', services.llm)
  ctx.reflect.provide('tokenMeter', services.tokenMeter)
  ctx.reflect.provide('sessions', services.sessions)
  ctx.reflect.provide('sessionProjections', services.sessionProjections)
  ctx.reflect.provide('commands', services.commandsService)
  if (overrides.pluginManager !== undefined) ctx.reflect.provide('pluginManager', overrides.pluginManager)
  if (overrides.extraProvide !== undefined) {
    for (const [name, value] of Object.entries(overrides.extraProvide)) ctx.reflect.provide(name, value)
  }
  const plugin = new ContextGuard(ctx, config)
  return { ctx, plugin, services, listeners, commands: services.commands }
}

function makeAgent(cwd, { id = 'session-1' } = {}) {
  const steered = []
  return {
    steered,
    session: {
      id,
      header: { cwd },
      requestHeader: () => ({ config: { provider: 'local', model: 'qwen4' } }),
      toolHistory: () => [],
    },
    options: {},
    steer: message => steered.push(message),
  }
}

test('index exports one plugin class and registers /ctx on construction', async () => {
  assert.equal(pluginName, 'dsh-context-guard')
  assert.equal(typeof ContextGuard, 'function')
  assert.ok(ContextGuard.prototype instanceof BasicCompactionEngine)
  const { commands } = createGuard()
  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'ctx')
  assert.equal(typeof commands[0].handler, 'function')
})

test('compactIfNeeded applies 64K dynamic watermarks and honors session and persistent overrides', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-int-'))
  const configPath = path.join(dir, 'guard.json')
  const original = BasicCompactionEngine.prototype.compactIfNeeded
  const seen = []
  try {
    BasicCompactionEngine.prototype.compactIfNeeded = async function (agent, trigger) {
      seen.push({ trigger, config: { ...this.config } })
      return null
    }
    const { plugin } = createGuard({ configPath })
    const agent = makeAgent(dir)
    const signal = new AbortController().signal

    await plugin.compactIfNeeded(agent, 'pressure', signal)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].config.thresholdRatio, 45056 / 65536)
    assert.equal(seen[0].config.headroomTokens, 0)
    assert.equal(seen[0].config.retainTokens, 22528)
    assert.equal('retainRatio' in seen[0].config, false)
    assert.equal(seen[0].config.maxTokens, 1536)
    assert.equal(seen[0].config.compactionRetries, 1)
    assert.equal(seen[0].config.maxOverflowRetries, 2)

    const high = await plugin.setWatermark(agent, 'high', 40000, false, signal)
    assert.equal(high.ok, true)
    await plugin.compactIfNeeded(agent, 'pressure', signal)
    assert.equal(seen.at(-1).config.thresholdRatio, 40000 / 65536)
    assert.equal(seen.at(-1).config.retainTokens, 22528)

    const low = await plugin.setWatermark(agent, 'low', 15000, false, signal)
    assert.equal(low.ok, true)
    await plugin.compactIfNeeded(agent, 'pressure', signal)
    assert.equal(seen.at(-1).config.retainTokens, 15000)
    assert.equal(seen.at(-1).config.thresholdRatio, 40000 / 65536)

    const saved = await plugin.setWatermark(agent, 'high', 42000, true, signal)
    assert.equal(saved.ok, true)
    assert.equal(fs.existsSync(configPath), true)

    const fresh = createGuard({ configPath })
    const freshAgent = makeAgent(dir, { id: 'session-2' })
    const freshEffective = fresh.plugin.effectiveFor(freshAgent, 65536)
    assert.equal(freshEffective.high, 42000)
    assert.equal(freshEffective.highSource, 'persistent')

    const reset = await fresh.plugin.resetWatermarks(freshAgent, true)
    assert.equal(reset.ok, true)
    assert.equal(fresh.plugin.effectiveFor(freshAgent, 65536).high, 45056)
  } finally {
    BasicCompactionEngine.prototype.compactIfNeeded = original
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveWindow falls back from empty pressure to model resolution and default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-window-'))
  const agent = makeAgent(dir)
  const signal = new AbortController().signal
  const viaModel = createGuard({}, { tokenMeter: { contextPressure: () => ({}) } }).plugin
  const status = await viaModel.getContextStatus(agent, signal)
  assert.equal(status.window, 65536)
  assert.equal(status.windowSource, 'local/qwen4')

  const viaDefault = createGuard({ defaultContextWindow: 32768 }, {
    tokenMeter: { contextPressure: () => ({}) },
    llm: { resolveModelInfo: async () => ({ context: {} }) },
  }).plugin
  const fallback = await viaDefault.getContextStatus(agent, signal)
  assert.equal(fallback.window, 32768)
  assert.match(fallback.windowSource, /默认回退/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('billion-context gate yields on active, missing, or unexpected verdict with a main entry; inactive/no-main allows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-conflict-'))
  const originalNeeded = BasicCompactionEngine.prototype.compactIfNeeded
  const originalNow = BasicCompactionEngine.prototype.compactNow
  let autoCalls = 0
  let manualCalls = 0
  const previousVerdict = globalThis.__BILI_DSH_COMPACTION_VERDICT__
  try {
    BasicCompactionEngine.prototype.compactIfNeeded = async function () { autoCalls += 1; return null }
    BasicCompactionEngine.prototype.compactNow = function () {
      manualCalls += 1
      return Promise.resolve(null)
    }
    const pluginManager = {
      entries: [
        { entryId: 'bili-native', moduleName: 'billion-context', enabled: true },
        { entryId: 'bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate', enabled: true },
      ],
      listPlugins: async () => pluginManager.entries,
      listBundles: async () => [{ name: 'billion-context', version: '0.1.219' }],
    }
    const { plugin } = createGuard({}, { pluginManager })
    const agent = makeAgent(dir)
    const signal = new AbortController().signal

    // Startup order: main entry visible, verdict not initialized yet. This is
    // not provably safe, so compaction yields conservatively and warns.
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    assert.equal(await plugin.compactIfNeeded(agent, 'pressure', signal), null)
    assert.equal(autoCalls, 0)
    const manualMissing = await plugin.compactFromCommand(agent, signal, 'cmd-missing')
    assert.equal(manualMissing.kind, 'error')
    assert.match(manualMissing.text, /保守让行/)
    assert.match(manualMissing.text, /undefined（missing）/)
    assert.equal(manualCalls, 0)

    const doctorMissing = await plugin.inspectDoctor(agent, signal)
    assert.equal(doctorMissing.billionContextActive, false)
    assert.equal(doctorMissing.billionContextGate.blocked, true)
    assert.equal(doctorMissing.billionContextGate.mode, 'conservative-missing')
    assert.equal(doctorMissing.billionContextGate.verdictState, 'missing')
    assert.equal(doctorMissing.billionContextGate.raw, 'undefined')
    assert.equal(doctorMissing.billionContextGate.version, '0.1.219')
    assert.match(doctorMissing.billionContextGate.checkedAt, /^\d{4}-/)

    // Unexpected raw value from a changed third-party version: also yield.
    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'v2-active'
    assert.equal(await plugin.compactIfNeeded(agent, 'pressure', signal), null)
    assert.equal(autoCalls, 0)
    const doctorWeird = await plugin.inspectDoctor(agent, signal)
    assert.equal(doctorWeird.billionContextGate.mode, 'conservative-unexpected')
    assert.equal(doctorWeird.billionContextGate.raw, '"v2-active"')

    // Explicit active: yield with the original clear manual-compact error.
    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'active'
    assert.equal(await plugin.compactIfNeeded(agent, 'pressure', signal), null)
    assert.equal(autoCalls, 0)
    const manualActive = await plugin.compactFromCommand(agent, signal, 'cmd-active')
    assert.equal(manualActive.kind, 'error')
    assert.match(manualActive.text, /billion-context 正在接管压缩/)
    assert.equal(manualCalls, 0)

    // Recognized inactive value: the main entry is present but not owning
    // compaction, so our engine resumes.
    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'off'
    await plugin.compactIfNeeded(agent, 'pressure', signal)
    assert.equal(autoCalls, 1)

    // Missing verdict with native disabled (gate-only entry): no main entry,
    // so our engine works again instead of being stuck yielded forever.
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    pluginManager.entries = [
      { entryId: 'bili-native', moduleName: 'billion-context', enabled: false },
      { entryId: 'bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate', enabled: true },
    ]
    await plugin.refreshBillionContextGate(true)
    await plugin.compactIfNeeded(agent, 'pressure', signal)
    assert.equal(autoCalls, 2)
  } finally {
    if (previousVerdict === undefined) delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    else globalThis.__BILI_DSH_COMPACTION_VERDICT__ = previousVerdict
    BasicCompactionEngine.prototype.compactIfNeeded = originalNeeded
    BasicCompactionEngine.prototype.compactNow = originalNow
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('model-switch compactPressure also respects the billion-context verdict', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-switch-'))
  const original = BasicCompactionEngine.prototype.compactPressure
  const previousVerdict = globalThis.__BILI_DSH_COMPACTION_VERDICT__
  let calls = 0
  try {
    BasicCompactionEngine.prototype.compactPressure = async function () {
      calls += 1
      return null
    }
    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'active'
    const blocked = createGuard().plugin
    const agent = makeAgent(dir)
    const header = { config: { provider: 'local', model: 'qwen4' } }
    const signal = new AbortController().signal
    assert.equal(await blocked.compactPressure(agent, header, signal, true), null)
    assert.equal(calls, 0)

    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    const free = createGuard().plugin
    await free.compactPressure(agent, header, signal, true)
    assert.equal(calls, 1)
  } finally {
    if (previousVerdict === undefined) delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    else globalThis.__BILI_DSH_COMPACTION_VERDICT__ = previousVerdict
    BasicCompactionEngine.prototype.compactPressure = original
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('model-switch compactPressure yields conservatively for a cached main entry with missing verdict', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-switch-missing-'))
  const original = BasicCompactionEngine.prototype.compactPressure
  const previousVerdict = globalThis.__BILI_DSH_COMPACTION_VERDICT__
  let calls = 0
  try {
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    BasicCompactionEngine.prototype.compactPressure = async function () { calls += 1; return null }
    const pluginManager = {
      listPlugins: async () => [{ entryId: 'bili-native', moduleName: 'billion-context', enabled: true }],
    }
    const { plugin } = createGuard({}, { pluginManager })
    const agent = makeAgent(dir)
    const header = { config: { provider: 'local', model: 'qwen4' } }
    const signal = new AbortController().signal
    await plugin.refreshBillionContextGate(true)
    assert.equal(await plugin.compactPressure(agent, header, signal, true), null)
    assert.equal(calls, 0)

    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = 'inactive'
    assert.equal(await plugin.compactPressure(agent, header, signal, true), null)
    assert.equal(calls, 1)
  } finally {
    if (previousVerdict === undefined) delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
    else globalThis.__BILI_DSH_COMPACTION_VERDICT__ = previousVerdict
    BasicCompactionEngine.prototype.compactPressure = original
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('/ctx status, doctor, plugins, disable gates, and command handler work end to end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-cmd-'))
  const pluginManager = {
    entries: [{ entryId: 'b', moduleName: 'billion-context', enabled: true }],
    listPlugins: async () => pluginManager.entries,
    listBundles: async () => [{ name: 'billion-context', version: '0.1.219' }],
    async setPluginEnabled(entryId, enabled) {
      pluginManager.entries = pluginManager.entries.map(e => (e.entryId === entryId ? { ...e, enabled } : e))
      return {}
    },
  }
  const previousVerdict = globalThis.__BILI_DSH_COMPACTION_VERDICT__
  delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
  const { plugin, commands, services } = createGuard({ allowDisable: false }, { pluginManager })
  const agent = makeAgent(dir)
  const signal = new AbortController().signal

  const status = await plugin.getContextStatus(agent, signal)
  const statusText = formatStatus(status)
  assert.match(statusText, /65536 tokens（上次请求记录）/)
  assert.match(statusText, /1234 tokens/)
  assert.match(statusText, /高水位：45056/)
  assert.match(statusText, /低水位：22528/)

  const doctor = await plugin.inspectDoctor(agent, signal)
  assert.equal(doctor.window, 65536)
  assert.equal(doctor.high, 45056)
  assert.equal(doctor.spillDirWritable, true)
  assert.equal(doctor.pluginManagerAvailable, true)
  assert.equal(doctor.billionContext.moduleName, 'billion-context')
  assert.equal(doctor.billionContextActive, false)
  assert.equal(doctor.billionContextGate.blocked, true)
  assert.equal(doctor.billionContextGate.mode, 'conservative-missing')
  assert.equal(doctor.billionContextGate.verdictState, 'missing')
  assert.equal(doctor.billionContextGate.raw, 'undefined')
  assert.equal(doctor.billionContextGate.version, '0.1.219')
  assert.match(doctor.billionContextGate.checkedAt, /^\d{4}-/)
  assert.match(doctor.billionContextGate.supportedVersions, /0\.1\.219/)
  assert.deepEqual(doctor.features, { compaction: true, autoContinue: true, spill: true, audit: true })
  assert.equal(doctor.spillGitignore, false)
  assert.equal(fs.existsSync(path.join(dir, SPILL_DIR_NAME)), true)

  const listed = await plugin.listContextPlugins()
  assert.equal(listed.available, true)
  assert.deepEqual(listed.entries.map(e => e.entryId), ['b'])

  const denied = await plugin.disablePluginByQuery('billion-context')
  assert.equal(denied.ok, false)
  assert.match(denied.message, /allowDisable/)

  const raw = await commands[0].handler({ commandId: 'c1', agent, rawInput: 'status', attachments: [], signal })
  assert.equal(raw.kind, 'success')
  assert.match(raw.text, /dsh-context-guard 状态/)

  const missing = await commands[0].handler({ commandId: 'c2', agent, rawInput: 'nope', attachments: [], signal })
  assert.equal(missing.kind, 'error')
  assert.equal(services.commands.length, 1)
  if (previousVerdict !== undefined) globalThis.__BILI_DSH_COMPACTION_VERDICT__ = previousVerdict
  fs.rmSync(dir, { recursive: true, force: true })
})

test('disable gate allows explicit disable only when configured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-disable-'))
  const pluginManager = {
    entries: [{ entryId: 'b', moduleName: 'billion-context', enabled: true }],
    listPlugins: async () => pluginManager.entries,
    async setPluginEnabled(entryId, enabled) {
      pluginManager.entries = pluginManager.entries.map(e => (e.entryId === entryId ? { ...e, enabled } : e))
      return {}
    },
  }
  const { plugin } = createGuard({ allowDisable: true }, { pluginManager })
  const result = await plugin.disablePluginByQuery('billion-context')
  assert.equal(result.ok, true)
  assert.equal(pluginManager.entries[0].enabled, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('tools/post-execute spills large results, preserves structured decision.value, and leaves non-accept decisions alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-tool-'))
  const wrapped = createGuard()
  const post = wrapped.listeners.get('tools/post-execute').at(-1)
  const big = [{ type: 'text', text: 'Z'.repeat(7000) }]
  const exec = { name: 'bash', agent: { session: { id: 'session-1', header: { cwd: dir } } } }
  const result = { isError: false, content: big }

  const accepted = await post(exec, result, async () => ({ kind: 'accept' }))
  assert.equal(accepted.kind, 'accept')
  assert.match(accepted.content[0].text, /已保存到文件/)
  assert.equal(fs.existsSync(path.join(dir, SPILL_DIR_NAME)), true)

  const structured = { kind: 'accept', value: { ok: true } }
  const withValue = await post(exec, result, async () => structured)
  assert.deepEqual(withValue, structured)
  assert.equal(Object.hasOwn(withValue, 'content'), false)

  const block = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] }
  const blocked = await post(exec, result, async () => block)
  assert.equal(blocked, block)

  const small = await post(exec, { isError: false, content: [{ type: 'text', text: 'small' }] }, async () => ({ kind: 'accept' }))
  assert.deepEqual(small, { kind: 'accept' })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('auto-continue hooks steer on max-tokens and reset only on real user messages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-continue-'))
  const { ctx, plugin } = createGuard()
  const agent = makeAgent(dir)
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', index: 0, text: '这是一段被截断的正文内容，需要继续写下去。' } } })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 64 } } } })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } } })
  ctx.emit('agent/turn-stopping', { agent, signal: new AbortController().signal })
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].content[0].text, CONTINUATION_PROMPT)
  assert.equal(plugin.autoContinue.counters.get('session-1').count, 1)

  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start' } })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } } })
  ctx.emit('agent/turn-stopping', { agent, signal: new AbortController().signal })
  assert.equal(agent.steered.length, 1)

  ctx.emit('session/event', { id: 'session-1' }, { type: 'user/message', data: { source: { kind: 'user' } } })
  assert.equal(plugin.autoContinue.counters.has('session-1'), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('summarize uses tuned llm.stream path and falls back to the stock hook on non-param failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-summary-'))
  const calls = []
  const { plugin } = createGuard({}, {
    llm: {
      async *stream(options) {
        calls.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'tuned summary' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'tuned summary' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  const agent = makeAgent(dir)
  const signal = new AbortController().signal
  const result = await plugin.summarize({ messages: [{ role: 'user', content: [{ type: 'text', text: 'chat' }] }] }, agent, signal)
  assert.equal(result.summary[0].text, 'tuned summary')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].reasoningEffort, 'off')
  assert.equal(calls[0].temperature, 0.2)
  assert.equal(calls[0].maxTokens, 1536)

  const failing = createGuard({}, {
    llm: {
      async *stream() {
        throw new Error('adapter exploded')
      },
    },
  })
  const original = BasicCompactionEngine.prototype.summarize
  try {
    BasicCompactionEngine.prototype.summarize = async function () {
      return { summary: [{ type: 'text', text: 'stock fallback' }] }
    }
    const fallback = await failing.plugin.summarize({ messages: [] }, makeAgent(dir), signal)
    assert.equal(fallback.summary[0].text, 'stock fallback')
  } finally {
    BasicCompactionEngine.prototype.summarize = original
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('tools/post-execute yokes spill to a mounted toolResultPruner and keeps the path intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-pruner-int-'))
  const wrapped = createGuard(
    { spillThresholdChars: 20000, spillHeadChars: 6000, spillTailChars: 6000, spillRedactSecrets: false },
    { extraProvide: { toolResultPruner: { config: { thresholdChars: 8192 } } } },
  )
  const post = wrapped.listeners.get('tools/post-execute').at(-1)
  const big = [{ type: 'text', text: 'P'.repeat(9000) }]
  const exec = { name: 'bash', agent: { session: { id: 'session-pruner', header: { cwd: dir } } } }
  const accepted = await post(exec, { isError: false, content: big }, async () => ({ kind: 'accept' }))
  assert.equal(accepted.kind, 'accept')
  const text = accepted.content[0].text
  assert.ok(text.length <= 8192)
  assert.match(text, /已保存到文件/)
  const savedPath = fs.readdirSync(path.join(dir, SPILL_DIR_NAME, 'session-pruner')).find(name => name.endsWith('.txt'))
  assert.ok(savedPath)
  assert.ok(text.includes(savedPath))
  assert.equal(fs.existsSync(path.join(dir, SPILL_DIR_NAME, '.gitignore')), true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('features switches disable compaction, auto-continue, spill, and audit without unloading the plugin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-features-'))
  const originalNeeded = BasicCompactionEngine.prototype.compactIfNeeded
  let autoCalls = 0
  try {
    BasicCompactionEngine.prototype.compactIfNeeded = async function () { autoCalls += 1; return null }
    const pluginManager = {
      listPlugins: async () => [
        { entryId: 'bili-native', moduleName: 'billion-context', enabled: true },
        { entryId: 'bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate', enabled: true },
      ],
    }
    const wrapped = createGuard({
      allowDisable: true,
      features: { compaction: false, autoContinue: false, spill: false, audit: false },
    }, { pluginManager })
    const agent = makeAgent(dir)
    const signal = new AbortController().signal

    assert.equal(await wrapped.plugin.compactIfNeeded(agent, 'pressure', signal), null)
    assert.equal(autoCalls, 0)

    assert.equal(wrapped.listeners.get('tools/post-execute'), undefined)
    assert.equal(wrapped.listeners.get('agent/assistant-stream'), undefined)

    const doctor = await wrapped.plugin.inspectDoctor(agent, signal)
    assert.equal(doctor.auto, false)
    assert.deepEqual(doctor.features, { compaction: false, autoContinue: false, spill: false, audit: false })
    assert.equal(doctor.pluginManagerAvailable, false)
    assert.match(doctor.pluginManagerError, /features\.audit/)
    assert.equal(doctor.billionContext, null)
    assert.equal(doctor.billionContextGate.mode, 'none')
    assert.equal(doctor.billionContextGate.verdictState, 'missing')
    assert.equal(doctor.billionContextGate.blocked, false)

    assert.equal((await wrapped.plugin.listContextPlugins()).available, false)
    assert.match((await wrapped.plugin.disablePluginByQuery('billion-context')).message, /features\.audit 已关闭/)

    // Manual `/ctx compact` stays available as a recovery path even when
    // automatic compaction is disabled.
    const originalNow = BasicCompactionEngine.prototype.compactNow
    let manualCalls = 0
    try {
      BasicCompactionEngine.prototype.compactNow = function () { manualCalls += 1; return Promise.resolve(null) }
      const manual = await wrapped.plugin.compactFromCommand(agent, signal, 'cmd-feature')
      assert.equal(manual.kind, 'success')
      assert.equal(manualCalls, 1)
    } finally {
      BasicCompactionEngine.prototype.compactNow = originalNow
    }
  } finally {
    BasicCompactionEngine.prototype.compactIfNeeded = originalNeeded
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('summarize uses deterministic fallback when both tuned and stock summarizers fail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-fallback-'))
  const previousVerdict = globalThis.__BILI_DSH_COMPACTION_VERDICT__
  if (previousVerdict === undefined) delete globalThis.__BILI_DSH_COMPACTION_VERDICT__
  const { plugin } = createGuard({}, {
    llm: {
      async *stream() {
        throw new Error('adapter exploded')
      },
    },
  })
  const original = BasicCompactionEngine.prototype.summarize
  try {
    BasicCompactionEngine.prototype.summarize = async function () {
      throw new Error('stock adapter also exploded')
    }
    const agent = makeAgent(dir)
    const signal = new AbortController().signal
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'system head' }] },
      {
        role: 'user',
        content: [{
          type: 'text',
          text: `请继续写 C:\\work\\novel\\chapter1.md，注意人物语气。\n- [ ] 补完结尾\n${'背景设定。'.repeat(200)}`,
        }],
      },
      {
        role: 'tool',
        content: [{ type: 'text', text: `[工具输出过大，已保存到文件：C:\\work\\.dsh-tool-outputs\\s\\bash-1.txt]\n${'数据'.repeat(200)}` }],
      },
      { role: 'assistant', content: [{ type: 'tool-call', id: '1', name: 'read' }, { type: 'text', text: '已完成前半部分。' }] },
    ]
    const result = await plugin.summarize({ messages }, agent, signal)
    assert.equal(result.provider, 'deterministic-fallback')
    assert.equal(result.model, 'extractive-v1')
    assert.equal('llmStreamCall' in result, false)
    const text = result.summary[0].text
    assert.match(text, /上下文压缩·确定性摘要/)
    assert.match(text, /chapter1\.md/)
    assert.match(text, /bash-1\.txt/)
    assert.match(text, /补完结尾/)
    assert.equal(plugin.summaryState.deterministicFallbacks, 1)
    assert.match(plugin.statusBySession.get('session-1'), /确定性兜底摘要/)

    const doctor = await plugin.inspectDoctor(agent, signal)
    assert.equal(doctor.summaryFallbacks, 1)
  } finally {
    BasicCompactionEngine.prototype.summarize = original
    if (previousVerdict !== undefined) globalThis.__BILI_DSH_COMPACTION_VERDICT__ = previousVerdict
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test('/ctx continue reset clears continuation counters and guard without clearing status history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-continue-reset-'))
  const { plugin, commands } = createGuard()
  const agent = makeAgent(dir)
  plugin.autoContinue.counters.set('session-1', { count: 2, totalTokens: 80 })
  plugin.autoContinue.streaks.set('session-1', { awaitingContinuation: true, previousTail: 'tail' })
  const result = await commands[0].handler({
    commandId: 'cmd-continue-reset',
    agent,
    rawInput: 'continue reset',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已重置当前会话的自动续写计数与守卫状态/)
  assert.equal(plugin.autoContinue.counters.get('session-1'), undefined)
  assert.equal(plugin.autoContinue.streaks.get('session-1'), undefined)
  assert.match(plugin.statusBySession.get('session-1'), /手动重置自动续写/)

  const outside = await commands[0].handler({ commandId: 'cmd-out', agent: {}, rawInput: 'continue reset', attachments: [], signal: new AbortController().signal })
  assert.equal(outside.kind, 'error')
  fs.rmSync(dir, { recursive: true, force: true })
})
