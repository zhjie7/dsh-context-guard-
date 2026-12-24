import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createContextCommand,
  formatDoctor,
  formatPlugins,
  formatStatus,
  parseContextArgs,
} from '../src/commands.js'

test('parseContextArgs covers all subcommands and rejections', () => {
  assert.deepEqual(parseContextArgs(''), { action: 'status' })
  assert.deepEqual(parseContextArgs(' status '), { action: 'status' })
  assert.deepEqual(parseContextArgs('high 40000'), { action: 'high', value: 40000, save: false })
  assert.deepEqual(parseContextArgs('low 20000 --save'), { action: 'low', value: 20000, save: true })
  assert.deepEqual(parseContextArgs('reset --save'), { action: 'reset', save: true })
  assert.deepEqual(parseContextArgs('continue reset'), { action: 'continueReset' })
  assert.match(parseContextArgs('continue').error, /用法：\/ctx continue reset/)
  assert.match(parseContextArgs('continue pause').error, /用法：\/ctx continue reset/)
  assert.deepEqual(parseContextArgs('compact'), { action: 'compact' })
  assert.deepEqual(parseContextArgs('doctor'), { action: 'doctor' })
  assert.deepEqual(parseContextArgs('plugins'), { action: 'plugins' })
  assert.deepEqual(parseContextArgs('disable billion-context'), { action: 'disable', query: 'billion-context' })
  assert.match(parseContextArgs('high').error, /缺少/)
  assert.match(parseContextArgs('high abc').error, /正整数/)
  assert.match(parseContextArgs('high 10 --bad').error, /未知参数/)
  assert.match(parseContextArgs('status extra').error, /不接受参数/)
  assert.match(parseContextArgs('wat').error, /未知子命令/)
})

test('formatStatus renders window, occupancy, watermarks, warning, last event', () => {
  const text = formatStatus({
    window: 65536,
    windowSource: 'local/qwen4',
    totalTokens: 16384,
    high: 45056,
    low: 22528,
    highSource: 'ratio',
    lowSource: 'session',
    reserveOutputTokens: 8192,
    safetyMarginTokens: 2048,
    configPath: 'C:/Users/me/.dsh/context-guard.json',
    persistentExists: false,
    warning: 'careful',
    lastStatus: '压缩完成',
  })
  assert.match(text, /65536 tokens（local\/qwen4）/)
  assert.match(text, /16384 tokens（25.0%）/)
  assert.match(text, /高水位：45056（68.8%，来源：比例默认）/)
  assert.match(text, /低水位：22528（34.4%，来源：会话覆盖）/)
  assert.match(text, /警告：careful/)
  assert.match(text, /最近事件：压缩完成/)

  const compactionOff = formatStatus({
    window: 65536,
    totalTokens: 1,
    high: 45056,
    low: 22528,
    highSource: 'ratio',
    lowSource: 'ratio',
    configPath: 'x',
    features: { compaction: false, autoContinue: true, spill: true, audit: true },
  })
  assert.match(compactionOff, /压缩=off/)
  assert.match(compactionOff, /不会回退官方 dsh-compaction-basic 自动压缩/)
  assert.match(compactionOff, /溢出恢复能力下降/)
})

test('formatDoctor and formatPlugins render conflicts and entries', () => {
  const doctor = formatDoctor({
    auto: true,
    features: { compaction: true, autoContinue: true, spill: true, audit: true },
    window: 65536,
    windowSource: 'default',
    high: 45056,
    low: 22528,
    spillDir: 'C:/work/.dsh-tool-outputs',
    spillDirWritable: true,
    spillGitignore: true,
    pluginManagerAvailable: true,
    billionContext: { moduleName: 'billion-context' },
    billionContextActive: true,
    summaryReasoningOff: false,
    summaryFallbacks: 1,
  })
  assert.match(doctor, /冲突：billion-context native 压缩正在运行/)
  assert.match(doctor, /不会出现双压缩冲突/)
  assert.match(doctor, /功能开关：压缩=on，续写=on，落盘=on，审计=on/)
  assert.match(doctor, /reasoningEffort=off/)
  assert.match(doctor, /落盘目录：C:\/work\/\.dsh-tool-outputs（可写；\.gitignore：已存在）/)
  assert.match(doctor, /摘要兜底：已使用确定性兜底摘要 1 次/)

  const conservative = formatDoctor({
    auto: true,
    features: { compaction: true, autoContinue: true, spill: true, audit: true },
    window: 65536,
    high: 45056,
    low: 22528,
    spillDir: 'x',
    spillDirWritable: true,
    pluginManagerAvailable: true,
    billionContext: { moduleName: 'billion-context' },
    billionContextActive: false,
    billionContextGate: {
      blocked: true,
      mode: 'conservative-missing',
      verdictState: 'missing',
      raw: 'undefined',
      version: '0.1.219',
      checkedAt: '2026-12-24T04:00:00.000Z',
      supportedVersions: '0.1.x（已在 0.1.219 解包核对）',
    },
  })
  assert.match(conservative, /已保守让行并告警/)
  assert.match(conservative, /verdict 原始值=undefined（missing）/)
  assert.match(conservative, /来源=billion-context@0\.1\.219/)
  assert.match(conservative, /检测时间=2026-12-24T04:00:00\.000Z/)
  assert.match(conservative, /已核对范围=0\.1\.x/)

  const compactionOff = formatDoctor({
    auto: true,
    features: { compaction: false, autoContinue: true, spill: true, audit: true },
    window: 65536,
    high: 45056,
    low: 22528,
    spillDir: 'x',
    spillDirWritable: true,
    pluginManagerAvailable: true,
  })
  assert.match(compactionOff, /不会回退官方 dsh-compaction-basic 自动压缩/)

  const inactive = formatDoctor({
    auto: true,
    window: 65536,
    high: 45056,
    low: 22528,
    spillDir: 'x',
    spillDirWritable: true,
    pluginManagerAvailable: true,
    billionContext: { moduleName: 'billion-context' },
    billionContextActive: false,
  })
  assert.match(inactive, /native 压缩标记未激活/)
  assert.match(inactive, /本插件压缩保持启用/)

  const auditOff = formatDoctor({
    auto: true,
    features: { compaction: true, autoContinue: true, spill: true, audit: false },
    window: 65536,
    high: 45056,
    low: 22528,
    spillDir: 'x',
    spillDirWritable: true,
    pluginManagerAvailable: false,
    billionContextActive: false,
  })
  assert.match(auditOff, /features\.audit 已关闭/)

  const plugins = formatPlugins([
    { entryId: 'a', moduleName: 'billion-context', enabled: true },
    { entryId: 'b', moduleName: 'dsh-context', enabled: false, readOnlyReason: 'built-in' },
  ])
  assert.match(plugins, /billion-context（a）\[enabled\]/)
  assert.match(plugins, /dsh-context（b）\[disabled，只读：built-in\]/)
  assert.match(formatPlugins([]), /没有发现/)
})

test('createContextCommand dispatches to plugin methods and maps ok/error', async () => {
  const calls = []
  const plugin = {
    getContextStatus: async () => ({ window: 65536, totalTokens: 1, high: 2, low: 1, highSource: 'ratio', lowSource: 'ratio' }),
    setWatermark: async (...args) => { calls.push(['set', ...args]); return { ok: true, text: 'set-ok' } },
    resetWatermarks: async (...args) => { calls.push(['reset', ...args]); return { ok: true, text: 'reset-ok' } },
    resetAutoContinue: async (...args) => { calls.push(['continueReset', ...args]); return { ok: true, text: 'continue-reset-ok' } },
    compactFromCommand: async (...args) => { calls.push(['compact', ...args]); return { kind: 'success', text: 'compact-ok' } },
    inspectDoctor: async () => ({ auto: true, window: 65536, high: 2, low: 1, spillDir: 'x', spillDirWritable: true, pluginManagerAvailable: true }),
    listContextPlugins: async () => ({ available: true, entries: [] }),
    disablePluginByQuery: async () => ({ ok: false, message: 'disabled-not-allowed' }),
  }
  const command = createContextCommand(plugin)
  assert.equal(command.name, 'ctx')
  assert.equal(typeof command.input?.hint, 'string')
  assert.ok(command.input.hint.length > 0)
  const signal = new AbortController().signal
  const base = { commandId: 'cmd-1', agent: {}, signal, rawInput: '' }
  assert.equal((await command.handler(base)).kind, 'success')
  assert.deepEqual(await command.handler({ ...base, rawInput: 'high 40000 --save' }), { kind: 'success', text: 'set-ok' })
  assert.deepEqual(calls[0].slice(0, 4), ['set', {}, 'high', 40000])
  assert.equal(calls[0][4], true)
  assert.equal(calls[0][5], signal)
  assert.deepEqual(await command.handler({ ...base, rawInput: 'reset' }), { kind: 'success', text: 'reset-ok' })
  assert.equal(calls[1][2], false)
  assert.deepEqual(await command.handler({ ...base, rawInput: 'continue reset' }), { kind: 'success', text: 'continue-reset-ok' })
  assert.equal(calls[2][0], 'continueReset')
  assert.equal(calls[2][1], base.agent)
  assert.deepEqual(await command.handler({ ...base, rawInput: 'compact' }), { kind: 'success', text: 'compact-ok' })
  assert.equal(calls[3][3], 'cmd-1')
  assert.equal((await command.handler({ ...base, rawInput: 'disable billion-context' })).kind, 'error')
  assert.equal((await command.handler({ ...base, rawInput: 'bad' })).kind, 'error')
  const multi = await command.handler({ ...base, rawInput: 'status\n/ctx doctor' })
  assert.equal(multi.kind, 'error')
  assert.match(multi.text, /只能执行一个 \/ctx 命令/)
})
