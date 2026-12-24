import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  defaultWatermarks,
  loadPersistentWatermarks,
  normalizeConfig,
  resolveConfigPath,
  resolveEffectiveWatermarks,
  savePersistentConfig,
  validateWatermarks,
} from '../src/watermark.js'

test('normalizeConfig keeps defaults and repairs invalid values', () => {
  const cfg = normalizeConfig({ highRatio: 2, lowRatio: -1, maxTokens: 0 })
  assert.equal(cfg.highRatio, DEFAULT_CONFIG.highRatio)
  assert.equal(cfg.lowRatio, DEFAULT_CONFIG.lowRatio)
  assert.equal(cfg.maxTokens, DEFAULT_CONFIG.maxTokens)
  assert.equal(cfg.summaryMaxTokens, DEFAULT_CONFIG.summaryMaxTokens)
  assert.deepEqual(cfg.features, DEFAULT_CONFIG.features)
})

test('normalizeConfig accepts valid overrides', () => {
  const cfg = normalizeConfig({ highRatio: 0.7, lowRatio: 0.3, maxTokens: 2048, allowDisable: true, configPath: '/tmp/custom.json' })
  assert.equal(cfg.highRatio, 0.7)
  assert.equal(cfg.lowRatio, 0.3)
  assert.equal(cfg.maxTokens, 2048)
  assert.equal(cfg.summaryMaxTokens, 1536)
  assert.equal(cfg.allowDisable, true)
  assert.equal(cfg.configPath, '/tmp/custom.json')
})

test('normalizeConfig keeps functional feature switches and safety defaults', () => {
  const cfg = normalizeConfig({ features: { spill: false, audit: false, bogus: false } })
  assert.deepEqual(cfg.features, {
    compaction: true,
    autoContinue: true,
    spill: false,
    audit: false,
  })
  assert.equal('bogus' in cfg.features, false)
  assert.equal(cfg.spillRedactSecrets, true)
  assert.equal(cfg.spillMaxFileBytes, 5_000_000)
  assert.equal(cfg.continueMinTextChars, 8)
  assert.equal(cfg.continueDuplicateMinChars, 32)
})

test('resolveConfigPath expands ~ and defaults to ~/.dsh/context-guard.json', () => {
  assert.equal(resolveConfigPath('', '/home/alice'), path.join('/home/alice', '.dsh', 'context-guard.json'))
  assert.equal(resolveConfigPath('~/guard.json', '/home/alice'), path.join('/home/alice', 'guard.json'))
})

test('defaultWatermarks maps 64K to 45056/22528', () => {
  const pair = defaultWatermarks(65536, DEFAULT_CONFIG)
  assert.deepEqual(pair, { high: 45056, low: 22528 })
})

test('validateWatermarks enforces positive, low < high, and upper bound', () => {
  assert.match(validateWatermarks(0, 100, 65536, DEFAULT_CONFIG), /高水位/)
  assert.match(validateWatermarks(100, 100, 65536, DEFAULT_CONFIG), /必须小于/)
  assert.match(validateWatermarks(60000, 100, 65536, DEFAULT_CONFIG), /超过上限/)
  assert.equal(validateWatermarks(45056, 22528, 65536, DEFAULT_CONFIG), null)
})

test('resolveEffectiveWatermarks priority: session > persistent > ratio', () => {
  const persistent = { highTokens: 40000, lowTokens: 18000, exists: true }
  const fromPersistent = resolveEffectiveWatermarks({ windowTokens: 65536, cfg: DEFAULT_CONFIG, persistent })
  assert.equal(fromPersistent.high, 40000)
  assert.equal(fromPersistent.low, 18000)
  assert.equal(fromPersistent.highSource, 'persistent')
  assert.equal(fromPersistent.lowSource, 'persistent')

  const fromSession = resolveEffectiveWatermarks({
    windowTokens: 65536,
    cfg: DEFAULT_CONFIG,
    persistent,
    session: { high: 36000, low: 12000 },
  })
  assert.equal(fromSession.high, 36000)
  assert.equal(fromSession.low, 12000)
  assert.equal(fromSession.highSource, 'session')
  assert.equal(fromSession.lowSource, 'session')

  const fromRatio = resolveEffectiveWatermarks({ windowTokens: 65536, cfg: DEFAULT_CONFIG, persistent: {} })
  assert.equal(fromRatio.high, 45056)
  assert.equal(fromRatio.low, 22528)
  assert.equal(fromRatio.highSource, 'ratio')
})

test('resolveEffectiveWatermarks falls back with a warning when overrides do not fit a smaller window', () => {
  const resolved = resolveEffectiveWatermarks({
    windowTokens: 32768,
    cfg: DEFAULT_CONFIG,
    persistent: {},
    session: { high: 30000, low: 20000 },
  })
  assert.match(resolved.warning, /已回退默认/)
  assert.ok(resolved.low < resolved.high)
  assert.ok(resolved.high <= 32768)
})

test('persistent config round-trip and corrupt file fallback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-wm-'))
  const file = path.join(dir, 'nested', 'context-guard.json')
  savePersistentConfig(file, DEFAULT_CONFIG, { highTokens: 40000, lowTokens: 18000 })
  const loaded = loadPersistentWatermarks(file)
  assert.equal(loaded.exists, true)
  assert.equal(loaded.highTokens, 40000)
  assert.equal(loaded.lowTokens, 18000)
  assert.equal(loaded.error, undefined)

  fs.writeFileSync(file, '{ not json', 'utf8')
  const corrupt = loadPersistentWatermarks(file)
  assert.equal(corrupt.exists, true)
  assert.match(corrupt.error, /invalid JSON/)

  const missing = loadPersistentWatermarks(path.join(dir, 'missing.json'))
  assert.deepEqual(missing, { exists: false })
  fs.rmSync(dir, { recursive: true, force: true })
})
