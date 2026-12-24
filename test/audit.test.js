import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BILLION_SUPPORTED_VERSIONS,
  collectContextPlugins,
  disablePlugin,
  evaluateBillionContextGate,
  findBillionContext,
  findDisableCandidate,
  getPluginManager,
  inspectBillionContextVerdict,
  isBillionContextVerdictActive,
  readBillionContextVersion,
  readPluginInventory,
} from '../src/audit.js'

const entries = [
  { entryId: 'billion', moduleName: 'billion-context', enabled: true },
  { entryId: 'guard', moduleName: 'dsh-context-guard', enabled: true },
  { entryId: 'modlens', moduleName: '@liustack/modlens', enabled: false },
  { entryId: 'other', moduleName: 'some-other-plugin', enabled: true },
]

test('findBillionContext finds only enabled billion-context rows', () => {
  assert.equal(findBillionContext(entries).entryId, 'billion')
  assert.equal(findBillionContext([{ entryId: 'b', moduleName: 'billion-context', enabled: false }]), undefined)
  assert.equal(findBillionContext(undefined), undefined)
})

test('findBillionContext ignores the always-on compaction gate entry when bili-native is off', () => {
  const gateOnly = [
    { entryId: 'bili-native', moduleName: 'billion-context', enabled: false },
    { entryId: 'bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate', enabled: true },
  ]
  assert.equal(findBillionContext(gateOnly), undefined)
  const both = [
    { entryId: 'bili-compaction-gate', moduleName: 'billion-context/dsh-compaction-gate', enabled: true },
    { entryId: 'bili-native', moduleName: 'billion-context', enabled: true },
  ]
  assert.equal(findBillionContext(both).entryId, 'bili-native')
})

test('isBillionContextVerdictActive reads the native runtime flag authoritatively', () => {
  assert.equal(isBillionContextVerdictActive({}), false)
  assert.equal(isBillionContextVerdictActive({ __BILI_DSH_COMPACTION_VERDICT__: 'active' }), true)
  assert.equal(isBillionContextVerdictActive({ __BILI_DSH_COMPACTION_VERDICT__: 'off' }), false)
  assert.equal(isBillionContextVerdictActive(null), false)
})

test('collectContextPlugins filters related entries and preserves read-only reason', () => {
  const collected = collectContextPlugins([...entries, { entryId: 'ro', moduleName: 'dsh-context', enabled: true, readOnlyReason: 'built-in' }])
  assert.deepEqual(collected.map(e => e.entryId), ['billion', 'guard', 'modlens', 'ro'])
  assert.equal(collected.at(-1).readOnlyReason, 'built-in')
})

test('getPluginManager and readPluginInventory handle missing or failing managers', async () => {
  assert.equal(getPluginManager({ get: () => undefined }), undefined)
  assert.deepEqual(await readPluginInventory({ get: () => undefined }), {
    available: false,
    entries: [],
    error: 'pluginManager 服务不可用',
  })
  const failing = { get: () => ({ listPlugins: async () => { throw new Error('boom') } }) }
  assert.deepEqual(await readPluginInventory(failing), { available: false, entries: [], error: 'boom' })
  const working = { get: () => ({ listPlugins: async () => entries }) }
  assert.deepEqual(await readPluginInventory(working), { available: true, entries })
})

test('findDisableCandidate handles exact, unique substring, ambiguity, and self-protection', () => {
  assert.equal(findDisableCandidate(entries, 'billion').entry.entryId, 'billion')
  assert.equal(findDisableCandidate(entries, 'BILLION').entry.entryId, 'billion')
  assert.match(findDisableCandidate(entries, 'context-guard').error, /自身/)
  assert.match(findDisableCandidate(entries, 'nope').error, /未找到/)
  assert.match(findDisableCandidate(entries, 'context').error, /多个/)
  assert.match(findDisableCandidate(entries, '').error, /请提供/)
})

test('disablePlugin requires a writable entry and calls setPluginEnabled', async () => {
  const calls = []
  const manager = {
    setPluginEnabled: async (id, enabled) => {
      calls.push([id, enabled])
      return { restartReason: 'reload' }
    },
  }
  const ctx = { get: () => manager }
  const ok = await disablePlugin(ctx, { entryId: 'billion', moduleName: 'billion-context' })
  assert.equal(ok.ok, true)
  assert.match(ok.message, /已禁用 billion-context/)
  assert.deepEqual(calls, [['billion', false]])

  const readOnly = await disablePlugin(ctx, { entryId: 'x', moduleName: 'x', readOnlyReason: 'builtin' })
  assert.equal(readOnly.ok, false)
  assert.match(readOnly.message, /只读条目/)
})

test('inspectBillionContextVerdict classifies active, missing, inactive, and unexpected raw values', () => {
  assert.deepEqual(inspectBillionContextVerdict({ __BILI_DSH_COMPACTION_VERDICT__: 'active' }), {
    state: 'active', raw: 'active', rawText: '"active"',
  })
  assert.equal(inspectBillionContextVerdict({}).state, 'missing')
  assert.equal(inspectBillionContextVerdict({}).rawText, 'undefined')
  assert.equal(inspectBillionContextVerdict({ __BILI_DSH_COMPACTION_VERDICT__: 'off' }).state, 'inactive')
  assert.equal(inspectBillionContextVerdict({ __BILI_DSH_COMPACTION_VERDICT__: false }).state, 'inactive')
  const weird = inspectBillionContextVerdict({ __BILI_DSH_COMPACTION_VERDICT__: 'v2-active' })
  assert.equal(weird.state, 'unexpected')
  assert.equal(weird.rawText, '"v2-active"')
})

test('evaluateBillionContextGate yields conservatively only when a main entry exists with an untrusted verdict', () => {
  const main = { entryId: 'bili-native', moduleName: 'billion-context', enabled: true }
  const verdict = value => inspectBillionContextVerdict({ __BILI_DSH_COMPACTION_VERDICT__: value })
  assert.deepEqual(evaluateBillionContextGate({ verdict: verdict('active'), mainEntry: null }), {
    blocked: true, mode: 'active', reason: 'verdict-active',
  })
  assert.equal(evaluateBillionContextGate({ verdict: verdict(undefined), mainEntry: main }).mode, 'conservative-missing')
  assert.equal(evaluateBillionContextGate({ verdict: verdict(undefined), mainEntry: main }).blocked, true)
  assert.equal(evaluateBillionContextGate({ verdict: verdict('v2-active'), mainEntry: main }).mode, 'conservative-unexpected')
  assert.equal(evaluateBillionContextGate({ verdict: verdict(undefined), mainEntry: null }).blocked, false)
  assert.equal(evaluateBillionContextGate({ verdict: verdict('off'), mainEntry: main }).blocked, false)
  assert.equal(evaluateBillionContextGate({ verdict: verdict('inactive'), mainEntry: main }).mode, 'inactive')
  assert.match(BILLION_SUPPORTED_VERSIONS, /0\.1\.219/)
})

test('readBillionContextVersion prefers entry version and falls back to bundle metadata', async () => {
  assert.equal(await readBillionContextVersion({ get: () => undefined }, { version: '0.1.220' }), '0.1.220')
  const ctxWithBundles = {
    get: () => ({
      listBundles: async () => [
        { name: 'billion-context', version: '0.1.219' },
        { name: 'billion-context/dsh-compaction-gate', version: '9.9.9' },
      ],
    }),
  }
  assert.equal(await readBillionContextVersion(ctxWithBundles, { entryId: 'bili-native', moduleName: 'billion-context' }), '0.1.219')
  const failing = { get: () => ({ listBundles: async () => { throw new Error('nope') } }) }
  assert.equal(await readBillionContextVersion(failing, { entryId: 'b' }), undefined)
  assert.equal(await readBillionContextVersion({ get: () => undefined }, { entryId: 'b' }), undefined)
})
