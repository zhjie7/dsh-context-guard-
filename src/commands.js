/**
 * `/ctx` command grammar, formatting, and registration factory.
 * All commands are human-only: they never add a model message.
 */
export const USAGE = [
  '用法：',
  '  /ctx [status]                    查看窗口、水位、当前占用',
  '  /ctx high <tokens> [--save]      设置高水位（--save 同时持久化）',
  '  /ctx low <tokens> [--save]       设置低水位（--save 同时持久化）',
  '  /ctx reset [--save]              清除会话覆盖；--save 同时清除持久化覆盖',
  '  /ctx continue reset              清除当前会话的自动续写计数与守卫状态',
  '  /ctx compact                     手动压缩一次旧历史',
  '  /ctx doctor                      检查冲突、窗口、水位、落盘目录',
  '  /ctx plugins                     列出上下文相关插件及启停状态',
  '  /ctx disable <pluginId>          显式禁用指定插件（需 allowDisable: true）',
].join('\n')

function parsePositiveInt(text) {
  if (!/^[0-9]+$/.test(String(text ?? ''))) return null
  const value = Number(text)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Parse raw `/ctx` input.
 * @param {string} rawInput
 * @returns {{ action: string, value?: number, save?: boolean, query?: string, error?: string }}
 */
export function parseContextArgs(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return { action: 'status' }
  const action = tokens[0].toLowerCase()
  const rest = tokens.slice(1)

  if (action === 'status' || action === 'compact' || action === 'doctor' || action === 'plugins') {
    if (rest.length > 0) return { action, error: `/${action} 不接受参数` }
    return { action }
  }
  if (action === 'high' || action === 'low') {
    if (rest.length === 0) return { action, error: `缺少 ${action} 水位数值` }
    const value = parsePositiveInt(rest[0])
    if (value === null) return { action, error: `${action} 水位必须是正整数 token 数` }
    let save = false
    for (const flag of rest.slice(1)) {
      if (flag === '--save') save = true
      else return { action, error: `未知参数：${flag}` }
    }
    return { action, value, save }
  }
  if (action === 'reset') {
    let save = false
    for (const flag of rest) {
      if (flag === '--save') save = true
      else return { action, error: `未知参数：${flag}` }
    }
    return { action, save }
  }
  if (action === 'disable') {
    if (rest.length !== 1) return { action, error: '/ctx disable 需要且只接受一个插件 id' }
    return { action, query: rest[0] }
  }
  if (action === 'continue') {
    if (rest.length !== 1 || rest[0].toLowerCase() !== 'reset') {
      return { action, error: '用法：/ctx continue reset' }
    }
    return { action: 'continueReset' }
  }
  return { action: 'help', error: `未知子命令：${tokens[0]}` }
}

function sourceLabel(source) {
  switch (source) {
    case 'session': return '会话覆盖'
    case 'persistent': return '持久化覆盖'
    case 'ratio': return '比例默认'
    default: return String(source ?? '未知')
  }
}

/** Human-readable `/ctx status` output. */
export function formatStatus(status) {
  const pct = Number.isFinite(status.totalTokens) && status.window > 0
    ? `${((status.totalTokens / status.window) * 100).toFixed(1)}%`
    : '?'
  const highPct = status.window > 0 ? `${((status.high / status.window) * 100).toFixed(1)}%` : '?'
  const lowPct = status.window > 0 ? `${((status.low / status.window) * 100).toFixed(1)}%` : '?'
  const lines = [
    'dsh-context-guard 状态',
    `上下文窗口：${status.window} tokens（${status.windowSource ?? '未知来源'}）`,
    `当前占用：${status.totalTokens} tokens（${pct}）`,
    `高水位：${status.high}（${highPct}，来源：${sourceLabel(status.highSource)}）`,
    `低水位：${status.low}（${lowPct}，来源：${sourceLabel(status.lowSource)}）`,
    `预留输出：${status.reserveOutputTokens}；安全余量：${status.safetyMarginTokens}`,
    `持久化配置：${status.configPath}${status.persistentExists ? '' : '（未创建）'}${status.configIsDefault ? '（默认跨 profile 共享，可用 configPath 指定）' : ''}`,
  ]
  if (status.features) {
    lines.push(`功能开关：${formatFeatures(status.features)}`)
  }
  if (status.features?.compaction === false) {
    lines.push('警告：自动压缩已关闭，且不会回退官方 dsh-compaction-basic 自动压缩；溢出恢复能力下降，手动 /ctx compact 仍可用。')
  }
  if (status.warning) lines.push(`警告：${status.warning}`)
  if (status.lastStatus) lines.push(`最近事件：${status.lastStatus}`)
  return lines.join('\n')
}

function formatFeatures(features = {}) {
  const onOff = value => (value === false ? 'off' : 'on')
  return `压缩=${onOff(features.compaction)}，续写=${onOff(features.autoContinue)}，落盘=${onOff(features.spill)}，审计=${onOff(features.audit)}`
}

/** Human-readable `/ctx doctor` report. */
export function formatDoctor(report) {
  const lines = ['dsh-context-guard 检查']
  lines.push(`压缩后端：${report.backend ?? 'dsh-context-guard'}（auto: ${report.auto ? 'on' : 'off'}）`)
  if (report.features) lines.push(`功能开关：${formatFeatures(report.features)}`)
  if (report.features?.compaction === false) {
    lines.push('警告：自动压缩已关闭，且不会回退官方 dsh-compaction-basic 自动压缩；溢出恢复能力下降，手动 /ctx compact 仍可用。')
  }
  lines.push(`模型窗口：${report.window} tokens（${report.windowSource ?? '未知来源'}）`)
  lines.push(`水位：高 ${report.high} / 低 ${report.low}${report.watermarkError ? `（${report.watermarkError}）` : ' 正常'}`)
  lines.push(`落盘目录：${report.spillDir}（${report.spillDirWritable ? '可写' : `不可写：${report.spillDirError ?? '未知原因'}`}；.gitignore：${report.spillGitignore ? '已存在' : '尚未创建'}）`)

  const gate = report.billionContextGate
  const active = gate ? gate.mode === 'active' : report.billionContextActive === true
  if (active) {
    lines.push('冲突：billion-context native 压缩正在运行；本插件自动/手动压缩均已让行，由 billion-context 接管压缩，不会出现双压缩冲突。')
  } else if (gate && gate.blocked && (gate.mode === 'conservative-missing' || gate.mode === 'conservative-unexpected')) {
    const why = gate.mode === 'conservative-missing'
      ? '全局 verdict 缺失'
      : `全局 verdict 是非预期值 ${gate.raw}`
    lines.push(`冲突：检测到已启用的 billion-context 条目，但${why}（版本契约可能变化或尚未初始化）；本插件已保守让行并告警：自动压缩暂停，手动 /ctx compact 拒绝。可查看下方检测详情，或禁用 billion-context 并重启 DSH 后再使用本插件压缩。`)
  } else if (report.features?.audit === false) {
    lines.push('插件列表：features.audit 已关闭，已跳过插件扫描与冲突诊断（仅全局 verdict=active 会让行）')
  } else if (report.billionContext) {
    lines.push(`冲突：插件列表中检测到 ${report.billionContext.moduleName} 条目，但 native 压缩标记未激活（可能已禁用或 kill-switch）；本插件压缩保持启用。`)
  } else if (!report.pluginManagerAvailable) {
    lines.push(`插件列表：不可用（${report.pluginManagerError ?? 'pluginManager 未挂载'}）`)
  } else {
    lines.push('冲突：未发现 billion-context')
  }

  if (gate) {
    const source = report.billionContext?.moduleName ?? '未检测到已启用主条目'
    const version = gate.version ? `@${gate.version}` : '（版本未知）'
    lines.push(`billion-context 检测：verdict 原始值=${gate.raw}（${gate.verdictState}）；来源=${source}${version}；检测时间=${gate.checkedAt ?? '未知'}；已核对范围=${gate.supportedVersions ?? '未知'}`)
  }
  if (report.summaryReasoningOff === false) lines.push('摘要调用：provider 不接受 reasoningEffort=off，已自动回退不带该参数')
  if (report.summaryFallbacks > 0) lines.push(`摘要兜底：已使用确定性兜底摘要 ${report.summaryFallbacks} 次`)
  return lines.join('\n')
}

/** Human-readable `/ctx plugins` output. */
export function formatPlugins(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '没有发现上下文相关的插件条目。'
  const lines = ['上下文相关插件：']
  for (const entry of entries) {
    const state = entry.enabled ? 'enabled' : 'disabled'
    const ro = entry.readOnlyReason ? `，只读：${entry.readOnlyReason}` : ''
    lines.push(`- ${entry.moduleName}（${entry.entryId}）[${state}${ro}]`)
  }
  return lines.join('\n')
}

/**
 * Create the `/ctx` CommandDefinition wired to plugin methods.
 * @param {object} plugin the ContextGuard instance
 */
export function createContextCommand(plugin) {
  return {
    name: 'ctx',
    description: 'Context guard: watermarks, compaction, auto-continue diagnostics',
    // DSH's Web UI only intercepts a command with arguments when the
    // definition declares `input`; without it, `/ctx status` is sent to the
    // model as ordinary chat text. Keep the hint short for the composer.
    input: {
      hint: '[status|doctor|compact|plugins|high N|low N|reset]',
    },
    handler: async (invocation) => {
      try {
        const rawInput = String(invocation.rawInput ?? '')
        // The composer submits one command line per message; a pasted block
        // of several /ctx lines must not be silently mangled into bad args.
        if (/\n/.test(rawInput.trim()) && /(^|\n)\s*\/ctx\b/i.test(rawInput)) {
          return { kind: 'error', text: '每条消息只能执行一个 /ctx 命令，请分行逐条发送。' }
        }
        const parsed = parseContextArgs(rawInput)
        if (parsed.error) return { kind: 'error', text: `${parsed.error}\n${USAGE}` }
        switch (parsed.action) {
          case 'status': {
            const status = await plugin.getContextStatus(invocation.agent, invocation.signal)
            if (status.error) return { kind: 'error', text: status.error }
            return { kind: 'success', text: formatStatus(status) }
          }
          case 'high':
          case 'low': {
            const result = await plugin.setWatermark(invocation.agent, parsed.action, parsed.value, parsed.save === true, invocation.signal)
            return { kind: result.ok ? 'success' : 'error', text: result.text }
          }
          case 'reset': {
            const result = await plugin.resetWatermarks(invocation.agent, parsed.save === true)
            return { kind: result.ok ? 'success' : 'error', text: result.text }
          }
          case 'continueReset': {
            const result = await plugin.resetAutoContinue(invocation.agent)
            return { kind: result.ok ? 'success' : 'error', text: result.text }
          }
          case 'compact':
            return plugin.compactFromCommand(invocation.agent, invocation.signal, invocation.commandId)
          case 'doctor': {
            const report = await plugin.inspectDoctor(invocation.agent, invocation.signal)
            if (report.error) return { kind: 'error', text: report.error }
            return { kind: 'success', text: formatDoctor(report) }
          }
          case 'plugins': {
            const result = await plugin.listContextPlugins()
            if (!result.available) return { kind: 'error', text: `无法读取插件列表：${result.error ?? 'pluginManager 不可用'}` }
            return { kind: 'success', text: formatPlugins(result.entries) }
          }
          case 'disable': {
            const result = await plugin.disablePluginByQuery(parsed.query)
            return { kind: result.ok ? 'success' : 'error', text: result.message }
          }
          default:
            return { kind: 'error', text: USAGE }
        }
      } catch (error) {
        return { kind: 'error', text: `/ctx 执行失败：${error?.message ?? String(error)}` }
      }
    },
  }
}
