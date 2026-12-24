import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SPILL_DIR_NAME,
  cleanupSpillBase,
  collectText,
  ensureSpillGitignore,
  formatSpillText,
  redactSensitiveText,
  replaceTextContent,
  sanitizeSegment,
  spillContent,
  spillToolResult,
  totalTextChars,
} from '../src/spill.js'
import { DEFAULT_CONFIG } from '../src/watermark.js'

const cfg = {
  ...DEFAULT_CONFIG,
  spillThresholdChars: 30,
  spillHeadChars: 8,
  spillTailChars: 8,
}

test('sanitizeSegment keeps safe characters and avoids empty names', () => {
  assert.equal(sanitizeSegment('pwsh:sess/1'), 'pwsh_sess_1')
  assert.equal(sanitizeSegment('...'), '_')
  assert.equal(sanitizeSegment('', 'fallback'), 'fallback')
})

test('text helpers join text blocks and ignore non-text blocks', () => {
  const content = [
    { type: 'text', text: 'abc' },
    { type: 'image', attachmentId: 'img' },
    { type: 'text', text: 'def' },
  ]
  assert.equal(totalTextChars(content), 6)
  assert.equal(collectText(content), 'abc\n\ndef')
  assert.deepEqual(replaceTextContent(content, 'X'), [
    { type: 'text', text: 'X' },
    { type: 'image', attachmentId: 'img' },
  ])
})

test('formatSpillText shows the path and head/tail excerpts', () => {
  const full = '0123456789abcdefghijklmnopqrstuvwxyz'
  const text = formatSpillText({ filePath: 'C:/x/out.txt', fullText: full, headChars: 5, tailChars: 5 })
  assert.match(text, /C:\/x\/out\.txt/)
  assert.match(text, /01234/)
  assert.match(text, /vwxyz/)
  assert.match(text, /省略 26 字符/)
  const failed = formatSpillText({ filePath: 'x', fullText: full, headChars: 5, tailChars: 5, writeError: 'EACCES' })
  assert.match(failed, /写入文件失败：EACCES/)
})

test('spillContent writes the full text and replaces content above the threshold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-spill-'))
  const full = 'A'.repeat(50)
  const outcome = spillContent({
    toolName: 'pwsh',
    content: [{ type: 'text', text: full }],
    cwd: dir,
    sessionId: 'session/1',
    config: cfg,
  })
  assert.equal(outcome.spilled, true)
  assert.ok(outcome.path.startsWith(path.join(dir, SPILL_DIR_NAME)))
  assert.equal(fs.readFileSync(outcome.path, 'utf8'), full)
  assert.match(outcome.content[0].text, /已保存到文件/)
  assert.equal(outcome.content[0].text.includes('A'.repeat(40)), false)

  const small = spillContent({
    toolName: 'pwsh',
    content: [{ type: 'text', text: 'short' }],
    cwd: dir,
    sessionId: 'session/1',
    config: cfg,
  })
  assert.equal(small.content, null)
  assert.equal(small.spilled, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('cleanupSpillBase removes expired and excess old files but preserves the current session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-clean-'))
  const oldDir = path.join(dir, 'old')
  const currentDir = path.join(dir, 'current')
  fs.mkdirSync(oldDir, { recursive: true })
  fs.mkdirSync(currentDir, { recursive: true })
  const now = Date.now()
  const oldFile = path.join(oldDir, 'a.txt')
  const recentFile = path.join(oldDir, 'b.txt')
  const currentFile = path.join(currentDir, 'c.txt')
  for (const file of [oldFile, recentFile, currentFile]) fs.writeFileSync(file, 'x')
  const oldTime = new Date(now - 10 * 24 * 60 * 60 * 1000)
  fs.utimesSync(oldFile, oldTime, oldTime)

  const result = cleanupSpillBase(dir, { currentDir, maxFiles: 2, retentionDays: 7, now })
  assert.equal(result.removed, 1)
  assert.equal(fs.existsSync(oldFile), false)
  assert.equal(fs.existsSync(recentFile), true)
  assert.equal(fs.existsSync(currentFile), true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('spillToolResult reads cwd/session from exec and tolerates missing cwd', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-hook-'))
  const logs = []
  const content = [{ type: 'text', text: 'B'.repeat(100) }]
  const replaced = spillToolResult({
    exec: { name: 'bash', agent: { session: { id: 'sess-1', header: { cwd: dir } } } },
    result: {},
    content,
    config: cfg,
    logger: message => logs.push(message),
  })
  assert.ok(Array.isArray(replaced))
  assert.match(replaced[0].text, /已保存到文件/)

  const skipped = spillToolResult({
    exec: { name: 'bash', agent: { session: { id: 'sess-1', header: {} } } },
    result: {},
    content,
    config: cfg,
  })
  assert.equal(skipped, null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('formatSpillText honors maxChars while always preserving the saved-file banner', () => {
  const full = '0123456789'.repeat(1000)
  const filePath = 'C:/work/.dsh-tool-outputs/s/tool-1.txt'
  const text = formatSpillText({
    filePath,
    fullText: full,
    headChars: 6000,
    tailChars: 6000,
    maxChars: 8192,
    redacted: true,
  })
  assert.ok(text.length <= 8192)
  assert.ok(text.startsWith(`[工具输出过大，已保存到文件：${filePath}]`))
  assert.match(text, /疑似密钥已脱敏/)
  assert.match(text, /中间省略/)

  const failure = formatSpillText({
    filePath: 'x',
    fullText: 'abcdefghij',
    headChars: 5,
    tailChars: 5,
    writeError: 'EACCES',
    maxChars: 200,
    truncated: true,
  })
  assert.ok(failure.length <= 200)
  assert.match(failure, /写入文件失败：EACCES/)
  assert.match(failure, /文件已按大小上限截断/)
})

test('spillContent creates a .gitignore and reads/writes files with private permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-ignore-'))
  const outcome = spillContent({
    toolName: 'pwsh',
    content: [{ type: 'text', text: 'A'.repeat(60) }],
    cwd: dir,
    sessionId: 'sess-1',
    config: cfg,
  })
  assert.equal(outcome.spilled, true)
  const base = path.join(dir, SPILL_DIR_NAME)
  const ignoreFile = ensureSpillGitignore(base)
  assert.equal(fs.readFileSync(ignoreFile, 'utf8'), '*\n')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(outcome.path).mode & 0o777, 0o600)
    assert.equal(fs.statSync(ignoreFile).mode & 0o777, 0o600)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('spillContent redacts common credentials and notes it in the model-visible text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-secret-'))
  const fakeBearer = 'abcdefghijklmnop1234567890'
  const fakeApiKey = 'super-secret-value-123456'
  const fakeSk = ['sk', 'abcdefghijklmnopqrstuvwxyz'].join('-')
  const fakeAws = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
  const secretText = [
    `Authorization: Bearer ${fakeBearer}`,
    `api_key="${fakeApiKey}"`,
    `openai ${fakeSk}`,
    `aws ${fakeAws}`,
  ].join('\n')
  const outcome = spillContent({
    toolName: 'bash',
    content: [{ type: 'text', text: secretText }],
    cwd: dir,
    sessionId: 'sess-secret',
    config: { ...cfg, spillThresholdChars: 10, spillRedactSecrets: true },
  })
  assert.equal(outcome.spilled, true)
  assert.equal(outcome.redacted, true)
  const saved = fs.readFileSync(outcome.path, 'utf8')
  assert.equal(saved.includes(fakeBearer), false)
  assert.equal(saved.includes(fakeApiKey), false)
  assert.equal(saved.includes(fakeSk), false)
  assert.equal(saved.includes(fakeAws), false)
  assert.match(saved, /\[REDACTED/)
  assert.match(outcome.content[0].text, /疑似密钥已脱敏/)

  const plain = redactSensitiveText('normal output without credentials')
  assert.equal(plain.changed, false)
  assert.equal(plain.text, 'normal output without credentials')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('spillContent yokes its trigger and replacement to the sibling pruner threshold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-pruner-'))
  const wideCfg = {
    ...DEFAULT_CONFIG,
    spillThresholdChars: 20000,
    spillHeadChars: 6000,
    spillTailChars: 6000,
    spillRedactSecrets: false,
  }
  const atThreshold = spillContent({
    toolName: 'bash',
    content: [{ type: 'text', text: 'C'.repeat(8192) }],
    cwd: dir,
    sessionId: 'sess-p',
    config: wideCfg,
    pruneThresholdChars: 8192,
  })
  // <= pruner threshold: must not spill, because pruner will also skip it.
  assert.equal(atThreshold.content, null)

  const above = spillContent({
    toolName: 'bash',
    content: [{ type: 'text', text: 'D'.repeat(9000) }],
    cwd: dir,
    sessionId: 'sess-p',
    config: wideCfg,
    pruneThresholdChars: 8192,
  })
  assert.equal(above.spilled, true)
  assert.ok(above.content[0].text.length <= 8192)
  assert.ok(above.content[0].text.includes(above.path))
  assert.equal(fs.readFileSync(above.path, 'utf8'), 'D'.repeat(9000))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('spillContent truncates persisted files at spillMaxFileBytes and reports it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-big-'))
  const small = {
    ...DEFAULT_CONFIG,
    spillThresholdChars: 10,
    spillHeadChars: 2,
    spillTailChars: 2,
    spillRedactSecrets: false,
    spillMaxFileBytes: 40,
  }
  const full = '长文本内容'.repeat(60)
  const outcome = spillContent({
    toolName: 'bash',
    content: [{ type: 'text', text: full }],
    cwd: dir,
    sessionId: 'sess-big',
    config: small,
  })
  assert.equal(outcome.spilled, true)
  assert.equal(outcome.truncated, true)
  const saved = fs.readFileSync(outcome.path, 'utf8')
  assert.match(saved, /\[spill file truncated at spillMaxFileBytes\]/)
  assert.ok(saved.length < full.length)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(outcome.path)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(path.dirname(path.dirname(outcome.path))).mode & 0o777, 0o700)
  }
  assert.match(outcome.content[0].text, /文件已按大小上限截断/)
  fs.rmSync(dir, { recursive: true, force: true })
})


test('formatSpillText never exceeds maxChars, protects the path notice, and trims head/tail first', () => {
  const longPath = `C:\\Users\\tester\\very-long-workspace-name\\${'nested-folder\\'.repeat(12)}chapter-notes.txt`
  const text = formatSpillText({
    filePath: longPath,
    fullText: 'X'.repeat(5000),
    headChars: 1200,
    tailChars: 1200,
    maxChars: 140,
    redacted: true,
    truncated: true,
  })
  assert.ok(text.length <= 140)
  assert.match(text, /^\[工具输出过大，已保存到文件：/)
  assert.match(text, /chapter-notes\.txt/)
  assert.match(text, /疑似密钥已脱敏/)
  assert.match(text, /文件已按大小上限截断/)

  const tiny = formatSpillText({
    filePath: longPath,
    fullText: 'Y'.repeat(5000),
    headChars: 1200,
    tailChars: 1200,
    maxChars: 56,
  })
  assert.ok(tiny.length <= 56)
  assert.match(tiny, /^\[工具输出过大/)

  // Small pruner threshold + larger user spill threshold: trigger is capped at
  // the pruner threshold and the replacement stays within it with the path.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-guard-pruner-small-'))
  const outcome = spillContent({
    toolName: 'bash',
    content: [{ type: 'text', text: 'Z'.repeat(500) }],
    cwd: dir,
    sessionId: 'sess-small-pruner',
    config: { ...DEFAULT_CONFIG, spillThresholdChars: 5000, spillHeadChars: 1200, spillTailChars: 1200, spillRedactSecrets: false },
    pruneThresholdChars: 160,
  })
  assert.equal(outcome.spilled, true)
  assert.ok(outcome.content[0].text.length <= 160)
  assert.ok(outcome.content[0].text.includes(outcome.path))
  fs.rmSync(dir, { recursive: true, force: true })
})
