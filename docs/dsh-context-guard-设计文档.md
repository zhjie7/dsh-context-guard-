# dsh-context-guard 设计文档

> 版本：v0.2.2（第二版评审修订版；对应插件 0.2.1）
> 目标环境：DeepSeek Harness Desktop **0.3.0-rc.5**（Windows）
> 目标模型：本地 llama.cpp + Qwen4-35B-A3B（64K 上下文、推理模式 high）
> 插件形态：**单个 DSH 插件包、单个入口、预设内只挂一行**
>
> v0.2 修订：定位改为**本地 64K 通用 agent 底座**，不再限定纯文字写作；默认预设保留 skills、present 等通用能力；schedule、Office/document、subagent/workflow 按偏好默认不启用，但保留为官方扩展位。
>
> v0.2.1 修订：按《dsh-context-guard v0.2 设计评审意见》补齐 P0/P1 实现与测试，详见文末第 12 节。
>
> v0.2.2 修订：按《第二版评审结论》补齐第三方 verdict 保守让行、续写链重置、摘要 token 预算、pruner 边界与文档一致性，详见文末第 13 节；真实 Windows rc.5 验收仍是 M1 硬门禁。

---

## 1. 要解决的问题

在 DSH 中用本地 64K 模型做长任务时（长文写作、代码任务、资料整理、自动化等），当前的痛点是：

1. **输出被截断后不会自己继续**：模型写满输出上限（`max-tokens`）就停下，要用户反复说“继续”。
2. **上下文满了不会自动恢复**：会话接近 64K 上限时容易请求溢出，上下文压缩的触发点不可控。
3. **超长工具结果挤占上下文**：网页抓取、文件读取、长命令输出一次就能吃掉几千上万 token。
4. **本地模型的小毛病**：推理链偏长；长文/长任务中对指令和约束的遵守不稳定；需要高推理档位，但摘要这类辅助调用不应该跑推理。
5. **现有插件冲突不透明**：`billion-context` 会接管压缩，和原生压缩/我们的压缩不能同时生效，但没有直观诊断。

设计目标就是围绕这些点，做一个只为自己环境定制的轻量插件，不做通用平台；同时保持能力可扩展，不把预设锁死在“只会写文章”上。

### 非目标

- 不内置图片识别 / 视觉桥接（用户已明确放弃，视觉完全不在本插件范围内）。
- 不在插件代码里写入小说专用逻辑、设定锚或风格提示；预设 persona 保持通用 agent 定位。
- 不自动卸载或修改其他插件；插件管理只提供显式诊断和显式操作。
- 不追求兼容 DSH 0.4+；0.4 的事件 API 与 rc.5 不同，后续如有需要再做版本适配。
- 默认预设按当前偏好不启用 `schedule`、Office/document、`subagent`、`workflow`；它们保留为预设级官方扩展位，后续需要时加回官方行即可，不需要改插件代码。

---

## 2. 总体方案：一个插件做完所有事

### 2.1 单插件约束

只做一个包：`dsh-context-guard`。

- `package.json` 只导出一个入口 `"." -> ./src/index.js`。
- 不再拆 `dsh-context-guard/backend` 之类的子插件入口。
- 在 `local-64k` 预设中只出现一行自定义插件配置：`name: 'dsh-context-guard'`，放在预设的 `compaction` 隔离组里，**直接替换**官方的 `dsh-compaction-basic`。
- 这一行同时承担：
  1. `ctx.compaction` 压缩后端（继承 `BasicCompactionEngine`）
  2. 动态水位与 `/ctx` 命令
  3. 自动续写
  4. 工具结果落盘
  5. 插件冲突诊断

> `local-64k` 只是该插件包附带的一份 agent preset 定义（`presets/local-64k.patch.yml`），不是第二个插件。预设里的 persona、tool-fs、skills 等是 DSH 官方自带组件。

### 2.2 为什么能放在 compaction 组里还监听其他事件

官方 `dsh-compaction-basic` 本身就在这个隔离组里监听 `agent/pre-step`、`agent/request-error`、`session/event`。隔离组只隔离 `compaction` 和 `toolResultPruner` 两个服务名，不阻断事件订阅。

我们的单入口插件继承 `BasicCompactionEngine`，在构造函数里额外注册：

- `ctx.commands.register(...)`：`/ctx`
- `ctx.on('agent/assistant-stream', ...)`：抓输出结束原因
- `ctx.on('agent/turn-stopping', ...)`：自动续写
- `ctx.on('tools/post-execute', ...)`：工具结果落盘
- `ctx.on('agent/request-error', ...)`：只用于观测/兜底（溢出恢复由父类处理）

所有回调都包一层 try/catch，保证本插件自身异常不会打断正常对话。

### 2.3 包结构

```text
dsh-context-guard/
├─ package.json                 # dsh.bundle.patch 指向 preset patch；唯一入口 "."
├─ src/
│  ├─ index.js                  # 单插件入口：class ContextGuard extends BasicCompactionEngine
│  ├─ watermark.js              # 水位计算、校验、会话覆盖与持久化
│  ├─ continue.js               # max-tokens 检测与自动续写状态机
│  ├─ spill.js                  # 工具结果落盘与清理
│  ├─ summarize.js              # 摘要输入裁剪 + 低温/关思考的摘要调用
│  ├─ commands.js               # /ctx 子命令路由
│  └─ audit.js                  # 冲突诊断与插件管理
├─ presets/
│  └─ local-64k.patch.yml       # 插入 local-64k 预设，替换 compaction-basic
├─ test/                        # node:test 单元测试
└─ README.md                    # 安装、使用、参数说明
```

纯 ESM JavaScript，不需要编译步骤。`peerDependencies` 指向 DSH 运行时自带的 `@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/cordis` 等包。

---

## 3. 核心机制

### 3.1 上下文水位

#### 默认值（64K 窗口）

| 参数 | 默认值 | 说明 |
|---|---:|---|
| 上下文窗口 `nCtx` | 65536 | 自动读取模型声明的 contextWindow；读不到时回退 65536 并告警 |
| 高水位 `high` | 45056 | 约 68.75%，超过即触发自动压缩 |
| 低水位 `low` | 22528 | 约 34.4%，压缩后保留的最近历史 token 数 |
| 预留输出 `reserveOutputTokens` | 8192 | 校验高水位上限时预留 |
| 安全余量 `safetyMarginTokens` | 2048 | 校验高水位上限时预留 |
| 高水位硬上限 | 55296 | `nCtx - reserveOutput - safetyMargin` |

比例模式下换算：`high = floor(nCtx × highRatio)`，`low = floor(nCtx × lowRatio)`；64K 下默认 `highRatio = 0.6875`、`lowRatio = 0.34375`。配置也可以直接写绝对 token 数，绝对数优先。

#### 换算到 rc.5 压缩引擎

`BasicCompactionEngine` 的压力公式是：

```text
thresholdTokens = min(contextWindow × thresholdRatio, contextWindow - reservedOutputTokens - headroomTokens)
retainTokens    = 低水位
```

本插件在每次调用父类 `compactIfNeeded()` 前，根据当前会话有效水位临时构造引擎配置：

```text
thresholdRatio = high / contextWindow
headroomTokens = 0
retainTokens   = low
maxTokens      = 1536        # 摘要输出上限，必填
compactionRetries = 1
maxOverflowRetries = 2
```

**必须显式覆盖 `headroomTokens: 0`**：rc.5 的默认值是 65536，在 64K 窗口上会把阈值压成 0，导致自动压缩彻底失效。`maxTokens` 在 rc.5 中默认跟随 `headroomTokens`，因此也必须显式给 1536。

#### 校验规则

- `0 < low < high`
- `high <= nCtx - reserveOutputTokens - safetyMarginTokens`
- 修改后立即生效；非法值拒绝修改并保持原值。
- 上下文窗口读取顺序：
  1. `ctx.tokenMeter.contextPressure(session).contextWindow`（上次请求记录的窗口）
  2. `ctx.llm.resolveModelInfo(provider, model, signal)` 返回的窗口
  3. 配置默认 65536

#### 调整方式与优先级

优先级：**会话内覆盖 > 持久化文件 > 预设默认值**。

- `/ctx high 42000`、`/ctx low 20000`：只改当前会话，立即生效。
- `/ctx high 42000 --save`、`/ctx low 20000 --save`：同时写入持久化文件 `~/.dsh/context-guard.json`，下次开新会话仍生效。
- `/ctx reset`：清除当前会话覆盖；`/ctx reset --save` 同时清除持久化覆盖，回到默认值。
- 持久化文件不存在或 JSON 损坏时回退默认值并显示警告，不阻止插件启动。

#### 触发时机

沿用 `BasicCompactionEngine` 自带的 `agent/pre-step` 钩子：

1. 每个模型请求前，用 `ctx.tokenMeter.measure(session).totalTokens` 计算当前压力。
2. 达到高水位后，先执行可选的官方 `tool-result-pruner`（若有），再选择可压缩范围。
3. 调用 `compactRegion()` 将旧历史替换为一条检查点摘要，保留最近 `low` token 的原文（rc.5 的 `retainTokens` 是保留尾部原文）。
4. 压缩后仍高于高水位时最多再压一次（`compactionRetries: 1`）；仍失败则记录警告并继续本轮对话。

### 3.2 自动续写（解决“要不断说继续”）

#### 检测

- 监听 `agent/assistant-stream` 的 chunk 帧；遇到 `frame.chunk.type === 'finish'` 时记录 `frame.chunk.reason.kind` 到 `WeakMap<Agent, FinishReason>`。
- rc.5 里 `max-tokens` 的 step 不会派发工具调用，因此只需判断结束原因，不需要额外判断有没有 tool call。
- 不使用 `agent/request-finish`（那是 0.4 的 API，rc.5 不存在）。

#### 触发

监听 `agent/turn-stopping`：

1. 若记录的上次结束原因不是 `max-tokens`，放行。
2. 若 `signal.aborted`，放行（用户主动取消不续写）。
3. 若本次连续续写次数达到 `maxCount = 3`，或累计续写输出估算达到 `maxTotalTokens = 12288`，放行并在会话中显示一次提示。
4. 否则调用 `agent.steer(createUserMessage(...))` 注入一条续写消息：
   - `source.kind = 'context-guard-continue'`（自定义 `MessageSourceMap` 条目）
   - 文本大意：“你上一段回复因输出长度上限被截断。请从断开处自然接续，不要重复已输出内容，不要重新开头，不要解释。”
   - 不修改用户原始消息，不另起新 turn；`turn-stopping` 收到 steer 后会再跑一步。

#### 计数与重置

- 计数按 agent/会话维护在内存中。
- 收到真正的新用户消息（`session/event` 中 `user/message` 且 `source.kind === 'user'`）时，续写次数和累计量清零。
- 续写产生的消息 source 是 `context-guard-continue`，不会误触发清零。
- 续写输出长度优先取流里的 `usage.outputTokens`；没有 usage 时按字符数 / 3 估算。
- 下次模型正常 `stop`（或 `tool-calls`）后，续写计数在下一轮用户消息前保持，但不会再触发。

#### 质量守卫与续写链重置（v0.2.2）

- 触发条件不变：仅 `finish.reason.kind === 'max-tokens'` 且未取消。
- 质量守卫（只作用于续写尝试）：
  - 可见正文为空或少于 `continueMinTextChars`（默认 8）→ 不续写（纯推理链截断会被跳过）。
  - 续写开头与上一段尾部的最长公共子串长度 ≥ `continueDuplicateMinChars`（默认 32）→ 判为重复。
  - 连续重复行，或同一非平凡行出现 3 次（检查正文前 2048 字与尾部 2048 字）→ 判为重复。
- LCS 窗口：只在上一段尾部 `continueCompareWindowChars`（默认 2048）字与新输出前 `continueCompareWindowChars` 字之间比较，避免长文本 O(n×m) 性能问题。
- 触发守卫后**只停止当前续写链**：本次不再 `steer`，后续新 turn 仍可再次触发自动续写（`maxCount`/`maxTotalTokens` 在真实用户消息前仍继续计数）。
- 重置方式：
  - 真实用户消息（`source.kind === 'user'`）自动清零计数与守卫；
  - `/ctx continue reset` 手动清零当前会话的计数与守卫状态（不清除对话历史）。

### 3.3 工具结果落盘（B 方案）

监听 `tools/post-execute` 瀑布事件，对 `content` 中的文本块检查：

| 参数 | 默认值 |
|---|---:|
| 触发阈值 `spillThresholdChars` | 6000 字符（若挂载 pruner，取 `min(6000, pruner.thresholdChars)`） |
| 保留头部 `spillHeadChars` | 1200 字符 |
| 保留尾部 `spillTailChars` | 1200 字符 |
| 保存目录 | `<session cwd>/.dsh-tool-outputs/<sessionId>/` |
| 文件命名 | `<toolName>-<timestamp>-<contentHash8>.txt` |
| 保留策略 | 7 天 / 最多 200 个文件；当前会话文件不删 |
| 单文件大小上限 `spillMaxFileBytes` | 5,000,000 字节 |
| 默认脱敏 `spillRedactSecrets` | true |

工作目录取 `agent.session.header.cwd`；没有 cwd 或不是本地工具调用时跳过。

#### 与官方 `tool-result-pruner` 的联动算法

`tool-result-pruner` 是 compaction 阶段由 `BasicCompactionEngine` 调用的 service，不是 post-execute 监听器。落盘仍在 `tools/post-execute` 完成，并读取 `ctx.get('toolResultPruner')?.config?.thresholdChars`：

```text
effectiveSpillThreshold = min(spillThresholdChars, pruner.thresholdChars)
替换后总字符数 <= pruner.thresholdChars（挂载 pruner 时；否则受 spill 自身头尾格式约束）
若超限：
  1. 优先保留“已保存到文件：<路径>”提示行（以及脱敏/截断标注）
  2. 收缩头部/尾部摘录
  3. 如果路径本身长于阈值：保留路径首尾，中间用 … 省略（保证不越过阈值）
```

这样 pruner 随后因 `totalChars <= thresholdChars` 跳过，已落盘结果不会被二次裁剪，文件路径始终保留。边界情况（用户把 pruner 阈值调小、spill 阈值调大、提示文本/路径很长）均有单元测试。

替换后的模型可见内容：

```text
[工具输出过大，已保存到文件：<绝对路径>]（疑似密钥已脱敏）（文件已按大小上限截断）

<头部摘录，默认 1200 字符>

...（中间省略 N 字符，完整内容请用文件读取工具查看上述路径）...

<尾部摘录，默认 1200 字符>
```

- 持久化内容：**默认保存脱敏后内容**；只有 `spillRedactSecrets: false` 时才原样保存。脱敏覆盖 Authorization Bearer/Basic/Token、私钥块、`sk-`、`gh*_`、`AKIA...`、key/token/secret/password 赋值（保守匹配）。超过 `spillMaxFileBytes` 时按 UTF-8 边界截断并在文件内标注；替换提示相应写明“疑似密钥已脱敏”或“文件已按大小上限截断”。
- 安全：首次落盘在 `.dsh-tool-outputs/.gitignore` 写入 `*`；目录 `0700`、文件 `0600`（`/ctx doctor` 探测也会把目录权限收紧到 0700）。
- 写文件失败时退回直接头尾截断，并附上错误原因，不中断工具调用。
- 图片等非文本块不动；文本块按总长度计算。
- 清理在每次落盘后顺带执行，只删过期且不属于当前会话的文件。

### 3.4 上下文溢出恢复

rc.5 的溢出处理入口是 `agent/request-error`。`BasicCompactionEngine` 已经实现了：

- 识别 `failure.code === CONTEXT_WINDOW_EXCEEDED_CODE`
- 触发 `compactIfNeeded(agent, 'context-overflow', signal)`
- 记录 `replaceGeneration` 成功变化后返回 `{ kind: 'retry' }`

本插件只做两件事：

1. 把 `maxOverflowRetries` 配成 2（官方默认 1）。
2. 在父类返回/失败后记录诊断日志（`/ctx status` 可看最近一次溢出恢复结果）。

若失败原因是单条超大消息无法通过压缩历史解决，不重试，保留原始错误并记录，提示用户用 `/ctx compact` 或检查异常大的工具输出。

### 3.5 摘要调用调优

继承 `BasicCompactionEngine` 后覆盖 `summarize()`（父类唯一的自定义钩子）：

- **输入裁剪**
  - 删除历史中的图片块。
  - 最近 1 轮 reasoning 保留；更早的 reasoning 块移除。
  - 工具结果超过 2048 字符时按头 1536 / 尾 448 裁剪。
  - 保留 tool call / result 配对，不拆散工具周期。
- **调用参数**
  - `maxTokens = 1536`
  - `temperature = 0.2`
  - 尝试 `reasoningEffort = 'off'`：如果本地 provider 接受 `off` 档位就用；若调用报参数不支持，自动去掉该字段重试一次并记住该 provider 的兼容结果。
- **摘要提示词（通用任务，不针对写作）**
  - 当前目标
  - 已完成的操作与关键决定
  - 关键文件路径 / 数据 / 引用
  - 遇到的错误及最终结论
  - 尚未完成的项和下一步
  - 仍然成立的关键约束、用户设定或偏好，避免摘要逐次丢失约束
- **失败回退**：自定义摘要失败且未取消时，回退父类 `summarize()` 一次；仍失败则使用**确定性兜底**：
  - 不调用模型，提取落盘索引、Windows/POSIX 关键路径、todo 线索、最近 8 条消息（含 assistant 工具调用名）。
  - 预算三重约束：被压缩非 system 文本量的 35%、6000 字符硬上限、`summaryMaxTokens`（默认 1536）token 预算。
  - token 估算取 rc.5 `tokenMeter.estimateMessage`（可用时）与 CJK 保守估算（中文/全角 1 token/字、其余约 4 字/token）的较大值，再加 128 token 框架预留；超限时按比例收缩并重建。
  - 结果形状 `{ summary: [{ type: 'text', text }], provider: 'deterministic-fallback', model: 'extractive-v1' }`，记录状态事件并计入 `/ctx doctor` 的兜底次数。

---

## 4. `/ctx` 命令

只注册一个命令 `/ctx`，避免与已安装 `dsh-context` 的 `/context` 冲突。所有命令直接在会话内执行，不产生模型消息。

| 命令 | 作用 |
|---|---|
| `/ctx` 或 `/ctx status` | 显示当前窗口、有效高/低水位、当前 token 压力与百分比、是否有会话覆盖、最近一次压缩/续写状态 |
| `/ctx high <tokens>` | 设置当前会话高水位（校验并立即生效） |
| `/ctx low <tokens>` | 设置当前会话低水位（校验并立即生效） |
| `/ctx high <tokens> --save` | 设置并写入 `~/.dsh/context-guard.json` |
| `/ctx low <tokens> --save` | 同上 |
| `/ctx reset` | 清除当前会话覆盖；加 `--save` 同时清除持久化覆盖 |
| `/ctx continue reset` | 清除当前会话的自动续写计数与守卫状态（不清除对话历史） |
| `/ctx compact` | 手动触发一次压缩（调用 `ctx.compaction.compactNow`，空闲时可用），返回压缩了多少项、多少 token |
| `/ctx doctor` | 只读检查：当前生效的压缩后端、冲突插件、模型窗口、水位是否合法、落盘目录是否可写 |
| `/ctx plugins` | 列出与上下文相关的已安装插件及启停状态（只读，来自 `pluginManager.listPlugins()`） |
| `/ctx disable <pluginId>` | 仅在 `allowDisable: true` 时允许调用 `pluginManager.setPluginEnabled(id, false)`；不做自动卸载 |

`/ctx` 帮助文本在参数错误时输出。命令 handler 自己捕获异常，返回 `{ kind: 'error', text }`，不向模型抛错。

---

## 5. 预设 `local-64k`：通用本地 agent 起点

文件：`presets/local-64k.patch.yml`，通过 `package.json` 的 `dsh.bundle.patch` 随插件一起挂载。

定位：**本地 64K 通用 agent 预设**，提供完整的基础工具与技能机制；写作只是其中一个使用场景，后续可按需增加其他官方能力。

```yaml
- insert:
    - id: preset-local-64k
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: local-64k
        name: Local 64K
        description: 本地 64K 通用 agent 预设：基础工具、按需 skills、上下文守护与自动续写。
        order: 6
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: You are a capable general-purpose assistant and agent powered by the {{model}} model.
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 16384
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: tool-jobs
            name: '@deepseek-ai/dsh-tool-jobs'
          - id: skill-filesystem
            name: '@deepseek-ai/dsh-skill-filesystem'
            config:
              customSkillDirs:
                - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
          - id: tool-skill
            name: '@deepseek-ai/dsh-tool-skill'
            config:
              catalogDescriptionMaxLength: 500
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: context-guard
                name: dsh-context-guard
                config:
                  # 预设默认值；/ctx --save 可覆盖
                  highRatio: 0.6875
                  lowRatio: 0.34375
                  reserveOutputTokens: 8192
                  safetyMarginTokens: 2048
                  maxTokens: 1536
                  compactionRetries: 1
                  maxOverflowRetries: 2
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
            config:
              fetch: true
              searchTimeoutMs: 60000
          - id: present
            name: '@deepseek-ai/dsh-tool-present'
```

说明：

- **保留的通用能力**：文件读写与搜索、PowerShell/Bash 终端、后台任务、web 搜索与抓取、skills（文件系统提供方 + 按需 `skill` 加载工具）、`present` 交付文件、`ask_user`、`todo`、`agent-instructions`、通用 persona、上下文守护。
- **skill 注册表不在预设里挂**：`@deepseek-ai/dsh-skill` 已由 DSH 基础层（base bundle）挂载；预设只挂 `skill-filesystem` 和 `tool-skill`。重复挂载会冲突。
- **skill 默认扫描目录**：项目 `.dsh/skills`、`.agents/skills`，用户 `~/.dsh/skills`、`~/.agents/skills`，以及 `customSkillDirs` 里指向的 DSH 自带 skills 目录（`dsh-doc` 等）。没有 skill 时不会生成目录消息，不占上下文。
- **不挂 `time-context`**：避免时间信息进入 system prompt 导致前缀变化、降低 llama.cpp 缓存命中；需要时可以作为扩展位加回。
- **不挂 `command-compact`**：压缩入口统一为 `/ctx compact`，少一个重复命令。
- **默认不启用**：`schedule`、`document` / Office、`subagent` / `workflow`、`plan-mode`、`goal`、`tool-plugin-manager`、`tool-plugin-market`、`tool-cordis`。

### 5.1 扩展位（不改插件代码）

`dsh-context-guard` 不绑定 `local-64k`，可以放在任意 preset 的 compaction 组里。需要扩展能力时，在预设的 `plugins` 列表里加回官方行即可：

| 需要的能力 | 加回的官方组件 | 备注 |
|---|---|---|
| 定时任务 | `@deepseek-ai/dsh-tool-schedule` | 宿主需有 `ctx.schedule` 服务 |
| Office / 文档转换 | `@deepseek-ai/dsh-office-kit`、`@deepseek-ai/dsh-skill-office`、`@deepseek-ai/dsh-tool-document` | `document_render` 需要视觉输入 |
| 子 agent / workflow | `delegation` 组内的 `dsh-tool-subagent*`、`dsh-workflow-ptc`、`dsh-tool-workflow` | 当前按偏好不启用 |
| 计划模式 | `@deepseek-ai/dsh-plan-mode` | 放进 `planning` 隔离组 |
| 目标管理 | `@deepseek-ai/dsh-command-goal`、`@deepseek-ai/dsh-tool-goal` | 长任务目标跟踪 |
| 时间上下文 | `@deepseek-ai/dsh-time-context` | 会降低 KV 缓存前缀稳定性 |
| 插件管理工具 | `@deepseek-ai/dsh-plugin-manager/tools` | 我们默认只通过 `/ctx` 管理，不让模型改插件 |

---

## 6. 插件冲突处理

启动及 `/ctx doctor` 时读取 `ctx.get('pluginManager')`（不存在则标记不可用），通过 `listPlugins()` 扫描已启用的 `billion-context` 主条目（排除常驻的 `billion-context/dsh-compaction-gate`），并同步读取 `globalThis.__BILI_DSH_COMPACTION_VERDICT__` 的原始值。主条目扫描结果缓存 5 秒；显式 `active` 无需等待扫描即可让行。

| 情形 | 判定 | 处理 |
|---|---|---|
| `billion-context` 主条目已启用 + verdict === `'active'` | native 压缩接管 | 本插件自动压缩让行；手动 `/ctx compact` 返回明确错误；日志/doctor 告警 |
| 主条目已启用 + verdict 缺失（`undefined`）或非预期值 | 内部契约未初始化/版本漂移，无法确认安全 | **保守让行并告警**：自动压缩暂停、手动 `/ctx compact` 拒绝；doctor 显示原始值并提示禁用 `billion-context` 后重启 |
| 主条目已启用 + verdict 为 `off`/`inactive`/`disabled`/`false` | 识别为非激活 | 本插件压缩照常工作 |
| 未检测到已启用主条目（仅常驻 gate、native 被禁或未安装），且 verdict 非 active | 无冲突 | 本插件压缩照常工作，不会两边都不工作 |
| `features.audit=false` | 不扫描插件列表 | 仅全局 `verdict==='active'` 会让行；缺失/非预期不做保守让行（默认 `audit=true` 时生效） |
| `dsh-context` | 兼容：只读上下文仪表盘，占用 `/context` 命令 | 保留；我们使用 `/ctx`，无命令名冲突 |
| `dsh-cost-meter` / `dshmarket` | 无直接冲突 | 保留 |
| `@liustack/modlens` | 无压缩冲突；只是视觉桥 | 保留，不参与 |

已核对版本范围：`billion-context` 0.1.x（实际解包核对 0.1.219）。`/ctx doctor` 显示 verdict 原始值（状态）、来源条目与版本（`listBundles()` 可得时，否则“版本未知”）、检测时间与已核对范围。若升级到范围外版本，verdict 可能变为非预期值，此时走保守让行而不是并行压缩。

其他原则：

- 默认 `allowDisable: false`：只做只读诊断，不提供任何写权限的插件管理。
- 不自动卸载、不自动禁用任何其他插件。
- 冲突检测失败（`pluginManager` 不可用）不影响核心功能；若 raw verdict 为 active 仍让行，否则按无主条目处理，并在 `/ctx doctor` 显示“无法检查”。

---

## 7. 状态与持久化

### 7.1 内存状态

按会话 / agent 保存：

- 会话级水位覆盖：`{ high?, low? }`
- 自动续写计数：`{ count, totalTokens }`
- 续写链状态：`{ awaitingContinuation, previousTail（最多 2048 字） }`；守卫触发只清当前链，不永久禁用
- 最近结束原因（`WeakMap<Agent, FinishReason>`）
- billion-context 门控缓存：最近一次主条目扫描结果、来源版本、检测时间与告警去重状态
- 最近一次压缩/溢出/续写的结果摘要（供 `/ctx status` 显示）
- 摘要 provider 是否支持 `reasoningEffort: 'off'` 的缓存

### 7.2 持久化文件

位置：`~/.dsh/context-guard.json`（可用配置项 `configPath` 覆盖）。注意默认位置**跨 profile 共享**；`/ctx status` 与 README 均显示此提示，若多 profile 窗口不同，建议用 `configPath` 指向 profile 内路径；是否把默认位置改到 profile 目录仍待用户拍板。

```json
{
  "version": 1,
  "watermarks": {
    "highRatio": 0.6875,
    "lowRatio": 0.34375,
    "reserveOutputTokens": 8192,
    "safetyMarginTokens": 2048
  },
  "spill": {
    "thresholdChars": 6000,
    "headChars": 1200,
    "tailChars": 1200,
    "retentionDays": 7,
    "maxFiles": 200
  },
  "autoContinue": {
    "maxCount": 3,
    "maxTotalTokens": 12288
  }
}
```

写入采用原子写（临时文件 + rename）；文件损坏时忽略并回退默认，不删除原文件，方便用户手工修复。

工具输出落盘文件保存在各会话工作目录下的 `.dsh-tool-outputs/`，不属于插件全局状态。

---

## 8. 失败处理与安全边界

- 所有事件回调、命令 handler 外层捕获异常，只记录 `[context-guard]` 前缀日志，绝不让插件异常打断对话。
- 自动续写只在 `max-tokens` 且未取消时触发；用户主动停止、网络错误、工具调用步骤均不触发。
- 溢出重试最多 2 次；压缩失败不会无限重试。
- 落盘失败时退回截断，不丢失工具调用本身。
- 不访问网络；不写 DSH 配置、不改 profile YAML；持久化文件只写 `context-guard.json` 和 `.dsh-tool-outputs/`。
- 插件管理只在显式命令且 `allowDisable: true` 时调用 `setPluginEnabled`；永远不调用卸载接口。

---

## 9. 测试计划

### 单元测试（node:test，纯函数为主）

- 水位：比例换算、绝对覆盖、校验规则、优先级、损坏配置回退。
- 自动续写：结束原因判断、次数上限、累计 token 上限、用户消息重置、abort 不续写。
- 落盘：阈值判断、头尾拼接格式、写文件失败回退、文件命名与清理策略。
- 摘要裁剪：reasoning 保留最近 1 轮、图片移除、工具结果头尾裁剪、tool 配对不破坏。
- 冲突：模拟 `pluginManager.listPlugins()` 返回不同插件组合，检查告警与 `allowDisable` 门控。
- 命令：`/ctx` 子命令解析、参数校验、错误文本。

### 手动验收（Windows DSH Desktop 0.3.0-rc.5）

1. 安装本地 bundle 后，预设列表出现 `Local 64K`，预设内只有一行自定义插件 `dsh-context-guard`。
2. `/ctx status` 显示 64K / 45056 / 22528；`/ctx high 42000` 后立即显示新值；重启后恢复默认；`--save` 后重启保留。
3. 让模型连续输出直到触发 `max-tokens`，确认自动续写 1~3 次且无重复开头。
4. 构造长会话超过高水位，确认自动压缩保留最近约 22K 历史，继续对话正常。
5. 用 `tool-web` 抓长网页或读大文件，确认结果落盘、上下文只保留头尾。
6. 把自定义 skill 放进 `~/.dsh/skills`，确认会话目录出现该 skill，且模型可以按需加载；没有 skill 时不产生目录消息。
7. 让模型生成文件后调用 `present`，确认界面出现交付文件卡片。
8. 模拟上下文溢出错误，确认最多重试 2 次并恢复。
9. 安装 `billion-context` 的情况下启动，`/ctx doctor` 明确报告冲突，且不自动禁用任何插件。

---

## 10. 实施里程碑

### M1：可用第一版

- 单入口插件骨架、`package.json`、`local-64k` 预设 patch（含 skills、present 等通用工具）。
- 继承 `BasicCompactionEngine`，动态水位、固定默认水位、`highRatio / lowRatio` 换算。
- `/ctx`、`/ctx status`、`/ctx high/low/reset`、`/ctx compact`、`/ctx doctor`。
- 自动续写、工具结果落盘、溢出重试配置。

### M2：摘要与打磨

- 自定义 `summarize()`：输入裁剪、temperature 0.2、`reasoningEffort: 'off'` 尝试与回退、通用摘要模板。
- 落盘清理、持久化文件 `--save`、配置损坏回退。
- `/ctx plugins`、`/ctx disable`（`allowDisable` 门控）。

### M3：观测与恢复体验

- `/ctx status` 显示缓存命中率、最近压缩耗时、最近续写次数。
- 更细的压缩失败诊断与用户可读提示。

---

## 11. 默认策略（已确认）

1. **持久化配置文件位置**：默认 `~/.dsh/context-guard.json`，与 DSH 自身的 `~/.dsh` 配置目录保持一致；可用配置项 `configPath` 覆盖。注意默认文件**跨 profile 共享**，`/ctx status` 已提示；是否改成当前 profile 目录待用户确认。
2. **`/ctx disable` 的写权限**：默认 `allowDisable: false`（只读诊断优先，和官方插件管理工具的保守授权姿态一致）；需要时再手动在配置里打开。
3. **`tool-result-pruner`**：保留官方默认配置 `thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`。落盘触发阈值与 pruner 联动：取 `min(spillThresholdChars, pruner.thresholdChars)`，替换文本压到不超过 pruner 阈值，使 pruner 因 `totalChars <= thresholdChars` 跳过，避免二次裁剪丢失文件路径。
4. **压缩/水位参数不使用官方默认**：rc.5 官方默认 `headroomTokens: 65536`、`maxTokens` 跟随 headroom、`thresholdRatio: 0.8`、`retainRatio: 0.16`，在 64K 窗口下会把阈值压没或只剩约 13K 余量，必须按本插件的水位策略覆盖为 `high = 45056`、`low = 22528`、`headroomTokens: 0`、`maxTokens: 1536`。除此之外能沿用官方的参数（如 `compactionRetries: 1`）沿用官方默认；`maxOverflowRetries` 显式设为 2。
5. **功能开关 `features`**：`compaction / autoContinue / spill / audit` 默认全 `true`。关闭 `compaction` 只停本插件自动压缩与溢出恢复，**不会回退官方 `dsh-compaction-basic` 自动压缩**；手动 `/ctx compact` 仍可用，`/ctx status` 与 `/ctx doctor` 必须给出明确警告。关闭 `autoContinue`/`spill` 不注册对应监听器；关闭 `audit` 跳过插件列表扫描、`/ctx plugins`、`/ctx disable`，仅 `verdict=active` 会让行。
6. **续写质量守卫（v0.2.2 修订）**：默认 `continueMinTextChars: 8`、`continueDuplicateMinChars: 32`、`continueCompareWindowChars: 2048`；只停止当前续写链，后续新 turn 仍可续写，`/ctx continue reset` 可手动清零当前会话计数与守卫。

---

## 附录：rc.5 API 依据

| 用途 | rc.5 实际接口 |
|---|---|
| 输出结束原因 | `agent/assistant-stream` 帧中的 `{ type: 'chunk', chunk: { type: 'finish', reason } }`，截断为 `reason.kind === 'max-tokens'` |
| 自动续写 | `agent/turn-stopping` 串行事件中调用 `agent.steer(createUserMessage(...))`；官方 `loop.spec.ts` 有同类测试 |
| 溢出恢复 | `agent/request-error`；`failure.code === CONTEXT_WINDOW_EXCEEDED_CODE` 时返回 `{ kind: 'retry' }` |
| 压缩后端 | `CompactionEngine` 抽象类；继承 `@deepseek-ai/dsh-compaction-basic` 默认导出，覆盖 `compactIfNeeded()` / `summarize()`，父类提供 `thresholdRatio` / `headroomTokens` / `retainTokens` / `maxTokens` / `maxOverflowRetries` |
| 工具结果改写 | `tools/post-execute` 返回 `{ kind: 'accept', content: [...] }` |
| 会话工作目录 | `agent.session.header.cwd` |
| Token 计量 | `ctx.tokenMeter.measure(session).totalTokens`；窗口可用 `ctx.tokenMeter.contextPressure(session).contextWindow` |
| 摘要请求参数 | `ctx.llm.stream({ temperature, maxTokens, reasoningEffort, ... })` |
| 命令注册 | `ctx.commands.register({ name: 'ctx', description, handler })` |
| 插件管理 | `ctx.get('pluginManager')` 的 `listPlugins()`、`listBundles()`、`setPluginEnabled(id, enabled)` |
| skill 机制 | 宿主基础层已挂载 `@deepseek-ai/dsh-skill`；预设只挂 `@deepseek-ai/dsh-skill-filesystem` 与 `@deepseek-ai/dsh-tool-skill` |
| 包/预设装载 | `package.json` 的 `dsh.bundle.patch` 指向 `presets/local-64k.patch.yml`，其中插入 `@deepseek-ai/dsh-agent-preset` 行 |

---

## 12. v0.2 评审落实记录（插件 0.2.0）

> 历史记录。其中续写守卫、摘要预算、功能开关提示、冲突兜底等细节已在 v0.2.2 修订，以第 13 节为准。

### 12.1 P0

- **P0-1 自定义 `source.kind`**：核对 rc.5 `createUserMessage` 仅做 `structuredClone` + `deepFreeze`，`user/message` 的 source 只要求 `kind` 为非空字符串。契约测试验证 `{ source: { kind: 'context-guard-continue', attempt } }` 创建成功、消息被冻结且字段保留；UI 将非 `user` kind 视为注入上下文。真实桌面端持久化/重载/UI 待实测。
- **P0-2 `finish.reason.kind`**：rc.5 `FinishReasonMap` 为 `'max-tokens'`（deepseek adapter 将 `max_tokens`、pi-ai 将 `length` 映射到它）；插件判断与测试统一用 `max-tokens`，契约测试直接读取已安装类型声明校验。
- **P0-3 `billion-context` 冲突**：解包 `billion-context@0.1.219` 确认 `bili-compaction-gate` 常驻（即使 `bili-native` 被禁也保留），其禁用匹配仅官方 `@deepseek-ai/dsh-compaction-basic` 与 `@deepseek-ai/dsh-command-compact`，不会禁用本插件预设行。因此门控权威信号改为 `globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active'`（同步读取，不用 15 秒插件列表缓存）；激活时自动压缩让行、`/ctx compact` 返回明确错误；未激活时本插件继续工作。`findBillionContext` 排除 gate 条目，`/ctx doctor` 区分“检测到条目”与“native 已激活”。补充启动顺序测试。

### 12.2 P1

- **落盘 vs 官方 pruner**：核对 rc.5 `tool-result-pruner` 是 compaction 阶段由 `BasicCompactionEngine` 调用的 service（`pruneSession` 在压力压缩和溢出恢复前执行），不是 post-execute 监听器。落盘仍在 `tools/post-execute`；读取 `toolResultPruner.config.thresholdChars` 联动阈值与替换长度，pruner 判定 `totalChars <= thresholdChars` 跳过。
- **自动续写质量守卫**：0.2.0 新增 `continueMinTextChars: 8`、`continueDuplicateMinChars: 32`，检测空/过短可见正文（reasoning-only 不续写）、与上段尾部最长公共子串重叠 ≥32 字、连续重复行/同一非平凡行出现 3 次；**v0.2.2 已修订为只停止当前续写链、比较窗口 2048 字并支持 `/ctx continue reset`，详见 13.3**。
- **摘要确定性兜底**：`summarize()` 顺序为调优摘要 → 官方 `super.summarize` → `buildDeterministicSummary`。兜底不调模型：提取落盘索引、Windows/POSIX 关键路径、todo 线索、最近 8 条消息（含 assistant 工具调用名），按 shadowed 文本量 35% 且上限 6000 字符预算输出，结果形状 `{ summary: [{ type: 'text', text }], provider: 'deterministic-fallback', model: 'extractive-v1' }`，记录状态事件与 `/ctx doctor` 次数。
- **`!!js` baseUrl**：rc.5 官方 `standard/ptc/cordis` 预设使用同一 `process.getBuiltinModule(...).createRequire(baseUrl)` 表达式，`ctx.baseUrl` 在 `packages/boot/app-boot/src/index.ts` 绑定；保留该表达式并在预设中加详细注释，契约测试锁定。真实 Desktop 启动待实测。
- **功能开关**：配置新增 `features: { compaction, autoContinue, spill, audit }`，默认全 `true`。关闭 `compaction` 只停自动压缩，手动 `/ctx compact` 仍可用；关闭 `autoContinue`/`spill` 不注册对应监听器；关闭 `audit` 跳过 pluginManager 扫描、`/ctx plugins`、`/ctx disable`，但 `billion-context` 全局 verdict 让行仍保留。`/ctx status`、`/ctx doctor` 显示开关状态。
- **落盘安全**：首次落盘在 `.dsh-tool-outputs/.gitignore` 写入 `*`；目录 0700、文件 0600；新增 `spillRedactSecrets: true`，对 Authorization Bearer/Basic/Token、私钥块、`sk-`、`gh*_`、`AKIA...`、key/token/secret/password 赋值做保守脱敏，并在替换提示中标注“疑似密钥已脱敏”；新增 `spillMaxFileBytes: 5_000_000`，超出按 UTF-8 边界截断并标注；清理规则仍不删当前会话目录。预设及 doctor 报告 `.gitignore` 状态。
- **持久化位置**：暂保留默认 `~/.dsh/context-guard.json` 全局共享，`/ctx status` 增加“默认跨 profile 共享，可用 configPath 指定”说明，README 已同步；是否改成 profile 目录仍待用户拍板。
- **测试**：新增 `test/contracts.test.js`（自定义 source、Schema 嵌套默认值、预设夹具、`max-tokens` 类型契约）并补齐落盘脱敏/权限/gitignore/pruner 阈值耦合/文件截断、续写重复与空正文、确定性摘要、features 开关、`billion-context` verdict 与启动顺序测试；同时修复 `normalizeConfig` 中 `summaryMaxTokens` 误回退到 `maxTokens` 的旧 bug。当前 **65 项测试全部通过**。

### 12.3 M1 真实环境硬门禁（尚未完成）

以下事项在真实 Windows DSH Desktop 0.3.0-rc.5 完成前，**不能把自动测试通过视为 P0 完全关闭**：

- [ ] 自定义 `source.kind` 在桌面端的创建、会话持久化、重载、UI 渲染，以及不会被误判为“真正用户消息”清零续写计数。
- [ ] `!!js baseUrl` 表达式在真实 Desktop 启动路径中实际求值成功。
- [ ] 与 `billion-context` 共存的真实启动顺序，以及 verdict 缺失 / active / inactive 三种情况下的行为。
- [ ] 落盘替换文本经过官方 `tool-result-pruner` 时确实跳过，路径提示不丢失。
- [ ] Windows 下文件权限、`.gitignore`、脱敏、5 MB 截断、清理策略。
- [ ] 长会话性能：续写 2K LCS 窗口、确定性摘要 token 预算、压缩耗时。
- [ ] `features.compaction=false` 的行为与用户提示。
- [ ] llama.cpp 实际 `contextWindow` 与 `defaultContextWindow` 对齐。
- [ ] 持久化文件是否从全局 `~/.dsh/context-guard.json` 改为当前 profile 目录（待用户拍板）。

---

## 13. 第二版评审修订记录（插件 0.2.1）

### 13.1 新风险 1：第三方 verdict 内部契约兜底

- 新增 `inspectBillionContextVerdict`：把 `globalThis.__BILI_DSH_COMPACTION_VERDICT__` 分为 `active` / `missing`（`undefined`）/ `inactive`（`off`、`inactive`、`disabled`、`false`）/ `unexpected` 四态，并保留可打印的原始值。
- 新增 `evaluateBillionContextGate({ verdict, mainEntry })`：
  - `active`：始终让行；
  - 主条目已启用 + `missing`/`unexpected`：保守让行（`conservative-missing` / `conservative-unexpected`）并告警；
  - 主条目已启用 + `inactive`：本插件继续；
  - 无已启用主条目（仅常驻 gate、native 被禁或未安装）：本插件继续（除非 raw active）。
- 主条目存在性通过 `readPluginInventory()` + `findBillionContext()` 扫描，结果缓存 5 秒；显式 active 不等待扫描。`compactIfNeeded` 刷新后判断；`compactPressure` 使用同一缓存同步判断；`compactFromCommand` 强制刷新并区分 active 与保守让行错误文案。
- 版本范围：`BILLION_SUPPORTED_VERSIONS = '0.1.x（已在 0.1.219 解包核对）'`。`/ctx doctor` 通过 `readBillionContextVersion()`（`entry.version` 或 `pluginManager.listBundles()`）取来源版本，并输出 verdict 原始值/状态、来源条目与版本、检测时间、已核对范围。
- `features.audit=false` 的边界：跳过插件列表扫描，因此只做 raw `active` 让行，不做缺失/非预期保守让行（默认 `audit=true` 生效）。
- 测试：四态分类、保守门控矩阵、版本读取、启动顺序（插件条目存在但 verdict 缺失 → 保守让行；active → 让行；非预期 → 保守让行；inactive → 恢复；native 禁用仅 gate → 恢复）、`compactPressure` 保守让行、doctor 字段。

### 13.2 文档一致性

- 第 3.3 节：改为“默认保存脱敏后内容；`spillRedactSecrets: false` 才原样”；补 `spillMaxFileBytes` 截断标注与替换提示说明；补 pruner 联动公式、路径优先保留规则与边界行为。
- 第 6 节：按“主条目 + verdict 四态 + 保守让行”重写，加入版本范围、doctor 字段、`audit=false` 边界与查询失败处理。
- 第 11 节：`tool-result-pruner` 条目已指向 3.3 联动规则；新增功能开关与续写守卫默认策略。
- 第 7 节：补充续写链状态、billion 门控缓存与持久化跨 profile 提示。

### 13.3 续写守卫改为“当前链停止 + 可重置”

- 移除会跨 turn 持久化的 `blockedReason`：守卫触发时仅清 `awaitingContinuation` 与 `previousTail`，不再阻止后续新 turn 自动续写；`maxCount`/`maxTotalTokens` 仍在真实用户消息前计数。
- 新增 `AutoContinue.resetSession()` 与 `/ctx continue reset`（`parseContextArgs` 返回 `continueReset`，命令调用 `plugin.resetAutoContinue(agent)`），清当前会话计数与守卫并记录 `continue-reset` 状态。
- `TEXT_SAMPLE_LIMIT`/`TEXT_TAIL_LIMIT` 提升到默认 2048；`assessContinuationQuality` 用 `continueCompareWindowChars`（默认 2048，可配置，最小 16）截取上一段尾部窗口与新输出前窗口后做 LCS；`longestCommonSubstringLength` 改用可复用两行 TypedArray 减少分配。
- 阈值 `continueMinTextChars`（默认 8）、`continueDuplicateMinChars`（默认 32）保持可配置；新增中文散文、代码、URL、自定义阈值与窗口边界测试。

### 13.4 确定性摘要 token 预算

- 新增 `estimateConservativeTokens`（CJK/全角 1 token/字，其余约 4 字/token）与 `estimateDeterministicSummaryTokens`（取 `tokenMeter.estimateMessage` 与保守估算的较大值，再加 128 token 框架预留）。
- `buildDeterministicSummary({ ctx, input, maxTokens })`：字符预算仍为 `min(6000, 35% 文本量)` 作为上限，同时以 `maxTokens`（由 `summaryMaxTokens` 传入，默认 1536）做迭代收缩；`index.summarize()` 透传 `summaryMaxTokens`；`ctx.tokenMeter` 可用时使用，不可用时回退长度/4 + 8。
- 测试：默认与紧预算（`maxTokens: 400`）下估算 token 不超过预算、mock `tokenMeter` 场景、CJK 估算高于同长度 ASCII。

### 13.5 功能开关与 pruner 边界

- `features.compaction=false`：`/ctx status`、`/ctx doctor` 增加明确警告“不会回退官方 dsh-compaction-basic 自动压缩；溢出恢复能力下降；手动 /ctx compact 仍可用”；README 与设计文档同步。
- `formatSpillText` 新增 `shortenPathMiddle` 与 `buildNoticePrefix`：超限时先保护“已保存到文件：<路径>”提示行与脱敏/截断标注，再收缩头尾；路径自身超限时保留首尾、中间 `…`；最终替换文本严格 `<= maxChars`（pruner 阈值）。`spillContent` 在落盘后对 base/session 目录执行 `chmod 0700`，`inspectDoctor` 探测目录同样收紧到 0700。
- 测试：`maxChars: 140` 长路径保留标注与文件名、`maxChars: 56` 极小阈值仍不超限、小 pruner 阈值（160）+ 大 spill 阈值（5000）触发且替换文本含真实路径、目录 0700 权限。

### 13.6 验证结果与仍未关闭项

- `npm test`：**73 项全部通过**。
- 重新打包 `dsh-context-guard-0.2.1.tgz`，在全新临时目录安装 rc.5 peer 依赖后完成导出、Schema 默认值、预设文件冒烟。
- 仍未执行真实 Windows DSH Desktop 验收；M1 硬门禁清单见 12.3。持久化默认位置最终拍板仍未完成。
