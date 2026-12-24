/**
 * Tool-output spilling (plan B): oversized tool results are written to
 * `<session cwd>/.dsh-tool-outputs/<sessionId>/<tool>-<timestamp>-<hash8>.txt`
 * and the model-visible content keeps only a head/tail excerpt plus the path.
 *
 * Safety rules:
 * - the spill directory gets a `.gitignore` (`*`) on first write;
 * - files are created with mode 0600 and capped by `spillMaxFileBytes`;
 * - conservative credential patterns are redacted by default;
 * - when the official tool-result-pruner is present, its `thresholdChars` is
 *   the hard trigger cap, and the replacement notice/excerpt is guaranteed to
 *   fit at or below that threshold so pruner never cuts the saved-file path.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SPILL_DIR_NAME = '.dsh-tool-outputs'
export const SPILL_GITIGNORE = '*\n'
const MAX_SPILL_EXCERPT_FIT_GUARD = 1000

/** Make a path segment safe on Windows and POSIX without losing readability. */
export function sanitizeSegment(value, fallback = 'unknown') {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+$/, '_').slice(0, 80)
  return cleaned.length > 0 ? cleaned : fallback
}

/** Combined text length across text blocks. */
export function totalTextChars(content) {
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') total += block.text.length
  }
  return total
}

/** Extract and join all text blocks in content order. */
export function collectText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n')
}

/**
 * Conservatively redact common credential material before persisting a spilled
 * output. This intentionally favors avoiding leaked keys over perfect fidelity;
 * callers can disable it with `spillRedactSecrets: false`.
 * @param {string} text
 * @returns {{ text: string, changed: boolean }}
 */
export function redactSensitiveText(text) {
  if (typeof text !== 'string' || text.length === 0) return { text: typeof text === 'string' ? text : '', changed: false }
  let out = text
  out = out.replace(
    /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
    '-----BEGIN $1-----\n[REDACTED PRIVATE KEY]\n-----END $1-----',
  )
  out = out.replace(
    /(\bAuthorization\s*[:=]\s*)(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1$2 [REDACTED]',
  )
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_TOKEN]')
  out = out.replace(
    /(\b[A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd)[A-Za-z0-9_.-]*\s*[:=]\s*)(["']?)([^\s"'`,;]{12,})\2/gi,
    '$1$2[REDACTED]$2',
  )
  return { text: out, changed: out !== text }
}

/** Write a directory-local `.gitignore` (`*`) once, best-effort. */
export function ensureSpillGitignore(baseDir) {
  const file = path.join(baseDir, '.gitignore')
  try {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, SPILL_GITIGNORE, { encoding: 'utf8', mode: 0o600 })
    }
  } catch {
    // A read-only/locked .gitignore must not break the spill itself.
  }
  return file
}

/** Truncate to at most maxBytes UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text, maxBytes) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return { text, truncated: false }
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let cut = maxBytes
  while (cut > 0 && (bytes[cut] & 0xC0) === 0x80) cut -= 1
  const body = bytes.subarray(0, cut).toString('utf8')
  return {
    text: `${body}\n\n[spill file truncated at spillMaxFileBytes]\n`,
    truncated: true,
  }
}

/** Keep both ends (drive/root or filename) while shortening an overlong path. */
export function shortenPathMiddle(value, maxLength) {
  const text = String(value ?? '')
  if (maxLength <= 0) return ''
  if (text.length <= maxLength) return text
  if (maxLength === 1) return '…'
  const tailLength = Math.max(1, Math.floor((maxLength - 1) * 0.65))
  const headLength = Math.max(0, maxLength - 1 - tailLength)
  return `${text.slice(0, headLength)}…${text.slice(-tailLength)}`
}

/**
 * Build the saved-file / unsaved-result notice. The notice has priority over
 * head/tail excerpts: when it would exceed the pruner threshold, keep the
 * file-path line first and shorten the path/notes instead of letting the
 * pruner cut the path later.
 */
function buildNoticePrefix({ filePath, total, notesText, writeError, limit }) {
  const original = writeError
    ? `[工具输出过大（${total} 字符），写入文件失败：${writeError}；以下为头尾截断${notesText.length > 0 ? `；${notesText.slice(1, -1)}` : ''}]`
    : `[工具输出过大，已保存到文件：${filePath}]${notesText}`
  if (original.length <= limit) return `${original}\n\n`

  const label = writeError ? '[工具输出过大，写入文件失败：' : '[工具输出过大，已保存到文件：'
  const path = String(filePath || '(unknown)')
  const withNotes = writeError ? `；写入失败，已头尾截断${notesText}]` : `${notesText}]`
  let pathBudget = limit - label.length - withNotes.length
  if (pathBudget >= 8) {
    return `${label}${shortenPathMiddle(path, pathBudget)}${withNotes}\n\n`
  }
  const noNotes = writeError ? '；写入失败]' : ']'
  pathBudget = limit - label.length - noNotes.length
  if (pathBudget >= 8) {
    return `${label}${shortenPathMiddle(path, pathBudget)}${noNotes}\n\n`
  }
  return original.slice(0, limit)
}

/**
 * Pure excerpt formatter shared by success and write-failure paths.
 * When `maxChars` is provided (typically the sibling pruner threshold), the
 * returned notice + excerpts are guaranteed to fit within it: the notice and
 * saved-file path are protected, then head/tail excerpts shrink as needed.
 */
export function formatSpillText({
  filePath,
  fullText,
  headChars,
  tailChars,
  writeError,
  maxChars,
  redacted = false,
  truncated = false,
}) {
  const total = fullText.length
  const notes = []
  if (truncated) notes.push('文件已按大小上限截断')
  if (redacted) notes.push('疑似密钥已脱敏')
  const notesText = notes.length > 0 ? `（${notes.join('；')}）` : ''
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : Infinity
  let prefix = buildNoticePrefix({ filePath, total, notesText, writeError, limit })
  if (prefix.length > limit) prefix = prefix.slice(0, limit)
  if (prefix.length >= limit) return prefix

  const compose = (headCount, tailCount) => {
    const head = fullText.slice(0, Math.max(0, headCount))
    const tail = tailCount > 0 ? fullText.slice(Math.max(0, total - tailCount)) : ''
    const omitted = Math.max(0, total - head.length - tail.length)
    const marker = omitted > 0
      ? `\n\n...（中间省略 ${omitted} 字符，完整内容请用文件读取工具查看上述路径）...\n\n`
      : '\n\n'
    return `${prefix}${head}${marker}${tail}`
  }

  let head = Math.min(Math.max(0, headChars), total)
  let tail = Math.min(Math.max(0, tailChars), Math.max(0, total - head))
  let text = compose(head, tail)
  let guard = 0
  while (text.length > limit && (head > 0 || tail > 0) && guard < MAX_SPILL_EXCERPT_FIT_GUARD) {
    guard += 1
    const excess = text.length - limit
    let dropHead = 0
    let dropTail = 0
    if (head > 0 && tail > 0) {
      dropHead = Math.min(head, Math.max(1, Math.ceil(excess / 2)))
      dropTail = Math.min(tail, Math.max(1, Math.ceil(excess / 2)))
    } else if (tail > 0) {
      dropTail = Math.min(tail, Math.max(1, excess))
    } else {
      dropHead = Math.min(head, Math.max(1, excess))
    }
    head -= dropHead
    tail -= dropTail
    text = compose(head, tail)
  }
  return text.length <= limit ? text : prefix
}

/** Replace all text blocks with one replacement text block, keeping non-text blocks. */
export function replaceTextContent(content, replacementText) {
  const nonText = Array.isArray(content) ? content.filter(block => block?.type !== 'text') : []
  return [{ type: 'text', text: replacementText }, ...nonText]
}

/**
 * Attempt to spill one tool result's content.
 * @param {object} options
 * @param {string} options.toolName
 * @param {Array<object>} options.content
 * @param {string} options.cwd
 * @param {string} options.sessionId
 * @param {object} options.config normalized guard config
 * @param {number} [options.now]
 * @param {number} [options.pruneThresholdChars] sibling tool-result-pruner threshold, if mounted
 * @returns {{ content: Array<object> | null, spilled: boolean, path?: string, error?: string, redacted?: boolean, truncated?: boolean }}
 */
export function spillContent({
  toolName,
  content,
  cwd,
  sessionId,
  config,
  now = Date.now(),
  pruneThresholdChars,
}) {
  const prunerLimit = Number.isInteger(pruneThresholdChars) && pruneThresholdChars > 0
    ? pruneThresholdChars
    : undefined
  // Never let a raw result sit in the band that the pruner would trim but our
  // spill would miss: cap the spill trigger by the pruner threshold.
  const triggerThreshold = prunerLimit === undefined
    ? config.spillThresholdChars
    : Math.min(config.spillThresholdChars, prunerLimit)
  if (totalTextChars(content) <= triggerThreshold) return { content: null, spilled: false }

  const collected = collectText(content)
  const redaction = config.spillRedactSecrets !== false
    ? redactSensitiveText(collected)
    : { text: collected, changed: false }
  const fullText = redaction.text

  const safeTool = sanitizeSegment(toolName, 'tool')
  const safeSession = sanitizeSegment(sessionId, 'session')
  const hash = crypto.createHash('sha256').update(fullText).digest('hex').slice(0, 8)
  const fileName = `${safeTool}-${now}-${hash}.txt`
  const baseDir = path.join(cwd, SPILL_DIR_NAME)
  const sessionDir = path.join(baseDir, safeSession)
  const filePath = path.join(sessionDir, fileName)

  let writeError
  let truncated = false
  try {
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(sessionDir, 0o700) } catch {}
    try { fs.chmodSync(baseDir, 0o700) } catch {}
    ensureSpillGitignore(baseDir)
    const capped = truncateUtf8(fullText, config.spillMaxFileBytes)
    truncated = capped.truncated
    fs.writeFileSync(filePath, capped.text, { encoding: 'utf8', mode: 0o600 })
    try {
      cleanupSpillBase(baseDir, {
        currentDir: sessionDir,
        maxFiles: config.spillMaxFiles,
        retentionDays: config.spillRetentionDays,
        now,
      })
    } catch {
      // Cleanup is best-effort and must never fail the spill itself.
    }
  } catch (error) {
    writeError = error?.message ?? String(error)
  }

  const text = formatSpillText({
    filePath,
    fullText,
    headChars: config.spillHeadChars,
    tailChars: config.spillTailChars,
    writeError,
    maxChars: prunerLimit,
    redacted: redaction.changed,
    truncated: writeError === undefined && truncated,
  })
  return {
    content: replaceTextContent(content, text),
    spilled: writeError === undefined,
    path: writeError === undefined ? filePath : undefined,
    error: writeError,
    redacted: redaction.changed,
    truncated: writeError === undefined && truncated,
  }
}

/**
 * Best-effort retention: delete files older than retentionDays, then trim the
 * oldest non-current files until the total count is at most maxFiles. Never
 * touches the current session directory.
 */
export function cleanupSpillBase(baseDir, { currentDir, maxFiles, retentionDays, now = Date.now() }) {
  let dirs
  try {
    dirs = fs.readdirSync(baseDir, { withFileTypes: true }).filter(entry => entry.isDirectory())
  } catch {
    return { removed: 0, kept: 0 }
  }
  const maxAgeMs = retentionDays * 24 * 60 * 60 * 1000
  const candidates = []
  let currentCount = 0
  for (const dirEntry of dirs) {
    const dir = path.join(baseDir, dirEntry.name)
    let files
    try {
      files = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
    } catch {
      continue
    }
    for (const file of files) {
      const fullPath = path.join(dir, file.name)
      let stat
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (path.resolve(dir) === path.resolve(currentDir)) {
        currentCount += 1
        continue
      }
      candidates.push({ fullPath, mtimeMs: stat.mtimeMs, dir })
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let removed = 0
  const survivors = []
  for (const candidate of candidates) {
    if (now - candidate.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(candidate.fullPath)
        removed += 1
      } catch {
        survivors.push(candidate)
      }
    } else {
      survivors.push(candidate)
    }
  }
  let total = currentCount + survivors.length
  let index = 0
  while (total > maxFiles && index < survivors.length) {
    try {
      fs.unlinkSync(survivors[index].fullPath)
      removed += 1
      total -= 1
    } catch {
      // Ignore files we cannot delete; the next spill will retry.
    }
    index += 1
  }
  return { removed, kept: total }
}

/**
 * Plugin-facing hook helper: returns replacement content for a tool result or
 * null when nothing should change.
 */
export function spillToolResult({
  exec,
  result,
  content,
  config,
  logger,
  pruneThresholdChars,
}) {
  try {
    if (exec?.host !== undefined) return null
    const cwd = exec?.agent?.session?.header?.cwd
    const sessionId = exec?.agent?.session?.id
    if (typeof cwd !== 'string' || cwd.length === 0 || sessionId === undefined) return null
    const outcome = spillContent({
      toolName: exec?.name ?? 'tool',
      content,
      cwd,
      sessionId: String(sessionId),
      config,
      pruneThresholdChars,
    })
    if (outcome.content === null) return null
    if (outcome.error) logger?.(`tool output spill failed for ${exec?.name ?? 'tool'}: ${outcome.error}`)
    return outcome.content
  } catch (error) {
    logger?.(`tool output spill hook failed: ${error?.message ?? String(error)}`)
    return null
  }
}
