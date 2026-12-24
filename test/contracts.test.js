import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import ContextGuard from '../src/index.js'
import { CONTINUATION_PROMPT } from '../src/continue.js'

test('rc.5 contract: custom source.kind survives createUserMessage and deepFreeze', () => {
  const message = createUserMessage({
    content: [{ type: 'text', text: CONTINUATION_PROMPT }],
    source: { kind: 'context-guard-continue', attempt: 2 },
  })
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'context-guard-continue', attempt: 2 })
  assert.deepEqual(message.content, [{ type: 'text', text: CONTINUATION_PROMPT }])
  assert.equal(Object.isFrozen(message), true)
})

test('rc.5 contract: FinishReasonMap literally declares max-tokens', () => {
  const typesPath = new URL('../node_modules/@deepseek-ai/dsh-llm/lib/types/types.d.ts', import.meta.url)
  const types = fs.readFileSync(typesPath, 'utf8')
  assert.match(types, /'max-tokens':\s*\{\s*kind:\s*'max-tokens';/)
})

test('rc.5 contract: Config schema materializes defaults including nested features', () => {
  const defaults = ContextGuard.Config({})
  assert.equal(defaults.highRatio, 0.6875)
  assert.equal(defaults.lowRatio, 0.34375)
  assert.equal(defaults.summaryMaxTokens, 1536)
  assert.equal(defaults.spillMaxFileBytes, 5_000_000)
  assert.equal(defaults.spillRedactSecrets, true)
  assert.equal(defaults.continueCompareWindowChars, 2048)
  assert.deepEqual(defaults.features, {
    compaction: true,
    autoContinue: true,
    spill: true,
    audit: true,
  })
  const partial = ContextGuard.Config({ features: { spill: false } })
  assert.deepEqual(partial.features, {
    compaction: true,
    autoContinue: true,
    spill: false,
    audit: true,
  })
})

test('preset fixture keeps the single guard entry, pruner, and documented baseUrl expression', () => {
  const preset = fs.readFileSync(new URL('../presets/local-64k.patch.yml', import.meta.url), 'utf8')
  assert.match(preset, /id: preset-local-64k/)
  assert.match(preset, /id: local-64k/)
  assert.match(preset, /name: dsh-context-guard/)
  assert.match(preset, /id: tool-result-pruner/)
  assert.match(preset, /features:\n\s+compaction: true/)
  assert.match(preset, /thresholdChars: 8192/)
  assert.equal(preset.includes("name: '@deepseek-ai/dsh-compaction-basic'"), false)
  assert.match(preset, /process\.getBuiltinModule\('node:module'\)\.createRequire\(baseUrl\)/)
  assert.match(preset, /entry-tree context where baseUrl is/)
})
