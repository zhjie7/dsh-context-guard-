# dsh-context-guard

为 **DeepSeek Harness（DSH）0.3.x + 本地 64K 模型（如 llama.cpp + Qwen4-35B-A3B）** 定制的单插件上下文守护方案。

一个 npm 包、一个入口 `src/index.js`、一个 `/ctx` 命令；同时附带 `local-64k` 通用 agent 预设，不拆分入口，也不自动卸载或禁用其他插件。

当前版本：**0.2.3**（修复工具结果落盘对结构化 `value` 的兼容性；包含 0.2.2 的 `/ctx` 命令拦截与 64K 窗口对齐修复）。

## 0.2.3 修复

- **结构化工具结果保护**：当 `tools/post-execute` 的 `accept` 决策自带 `value` 时跳过落盘，与 DSH 官方 `spill-policy` 的行为一致，避免替换 `content` 时丢弃结构化 `value`。普通 `read` / `pwsh` 等文本结果仍按原规则落盘。
- **真实 DSH 0.3.0-rc.5 环境验证备注**：
  - 空白新会话里只有 `/ctx` 命令、还没有任何正常对话轮次时，DSH 的对话视图不会激活，命令卡片不显示；先发一条普通消息再运行 `/ctx` 即可看到结果。
  - 自动续写成功完成后，DSH 仍会保留该轮 `turn/end.reason = max-tokens`，因此界面可能继续显示“已达到输出 token 上限”的提示；模型输出已经自动接续完成，可忽略该提示。
  - 如果输出在纯推理阶段耗尽上限（可见正文少于 `continueMinTextChars`，默认 8 字符），自动续写会主动跳过，避免推理循环。

## 0.2.2 修复

- **`/ctx status` 被当作普通消息发给模型**：DSH 的 Web UI 只有在命令定义声明 `input` 时才会拦截并执行带参数的命令（`/ctx status`、`/ctx doctor` 等）；0.2.1 的 `ctx` 定义漏了 `input.hint`，服务端虽然注册成功，但 GUI 回车时把整行发给了模型。0.2.2 为 `/ctx` 补上 `input.hint`，并让粘贴多行 `/ctx` 命令时返回明确提示，要求逐条发送。
- **64K 水位被模型信息覆盖成 1M**：如果本地 provider 的模型条目没有显式声明 `contextWindow`，DSH 的 pi-ai 适配层会按 `1000000` 估算，导致水位按 1M 算（687500/343750）。必须在 profile 的 `cordis.patch.yml` 对应模型下写明 `contextWindow: 65536`；本插件的 `defaultContextWindow: 65536` 只在模型信息缺失时才生效。

## 功能

- **动态压缩水位**：默认 64K 窗口下高水位 **45056**（`highRatio: 0.6875`）/ 低水位 **22528**（`lowRatio: 0.34375`），可用 `/ctx high`、`/ctx low` 调整；`--save` 写入 `~/.dsh/context-guard.json`，重启后仍生效。
- **上下文满/溢出处理**：继承 rc.5 官方 `BasicCompactionEngine`，自动压力压缩 + 溢出重试（`maxOverflowRetries: 2`）。四个功能域都有独立开关（`features.compaction / autoContinue / spill / audit`），关闭单个功能不需要卸载插件。**注意**：关闭 `compaction` 只会停用本插件的自动压缩与溢出恢复，**不会回退官方 `dsh-compaction-basic` 自动压缩**，手动 `/ctx compact` 仍可用；`/ctx status` 与 `/ctx doctor` 会给出明确警告。
- **输出截断自动续写**：流式结束时若 `finish.reason.kind === 'max-tokens'`，自动 `steer` 一条续写提示。默认最多 **3 次**、累计上限 **12288 tokens**；真实用户消息到达时清零。**质量守卫**：空/过短可见正文（例如只有推理链）、与上一段尾部重叠 ≥32 字、重复行/同一行出现 3 次，都会停止**当前续写链**并记入状态事件；LCS 比较限制在尾部/新输出各 2048 字窗口（可配置），不会永久禁用后续自动续写，可用 `/ctx continue reset` 手动清除当前会话计数与守卫状态。
- **超大工具结果落盘**：工具执行后在 `tools/post-execute` 把超限文本写入 `<会话 cwd>/.dsh-tool-outputs/<会话>/<工具>-<时间>-<哈希>.txt`，模型只看到路径、头尾摘录和脱敏/截断说明。目录 `0700`、文件 `0600`、自动写 `.gitignore *`；默认对 Bearer/Basic/Token、私钥块、`sk-`、`gh*_`、`AKIA...`、key/token/secret/password 赋值做保守脱敏，单文件超过 5 MB 时按 UTF-8 边界截断；7 天 / 最多 200 个文件的滚动清理（不删当前会话）。
- **摘要调用优化**：压缩前裁剪输入（去掉图片、只保留最近一条推理、工具结果头 1536 / 尾 448），摘要调用使用 `temperature: 0.2`、`maxTokens: 1536`，优先 `reasoningEffort: 'off'`；provider 拒绝该参数时重试不带该参数，再失败回退官方摘要器。**纯本地确定性兜底**：两次模型摘要都失败时不再依赖模型，提取落盘索引、Windows/POSIX 关键路径、todo 线索和最近 8 条消息（含工具调用名）。字符硬上限 6000，同时按 `summaryMaxTokens`（默认 1536）做 token 预算：用 rc.5 `tokenMeter.estimateMessage` 加 CJK 保守估算（中文/全角按 1 字 1 token、其余约 4 字 1 token）并预留 128 token 框架余量，超限自动收缩，确保检查点不超过摘要输出预算。
- **插件冲突诊断与让行**：`/ctx doctor` 检查窗口、水位、落盘目录、安全项和冲突。以 `billion-context` 主条目是否存在 + 全局标记 `globalThis.__BILI_DSH_COMPACTION_VERDICT__` 的原始值共同判断：`active` 时让行；检测到已启用的主条目但标记**缺失或非预期**时保守让行并告警（防止第三方内部契约变化或启动竞态导致双压缩）；明确为 `inactive/off` 或主条目未启用（如仅剩常驻 gate）时本插件继续工作。`/ctx doctor` 显示 verdict 原始值、状态、来源条目/版本、检测时间与已核对版本范围。
- **自带 `local-64k` 通用预设**：保留通用 agent 工具（文件读写/搜索、PowerShell/Bash、jobs、ask-user、todo、web 搜索、`present`）和 skills（`skill-filesystem` + `tool-skill`）；压缩组用本插件替换官方 `compaction-basic`，并保留官方 `tool-result-pruner` 默认配置（8192/4096/1024）。不包含 schedule、Office/document、subagent/workflow、视觉工具。

## 0.2 评审落实摘要

| 评审项 | 处置与验证 |
| --- | --- |
| P0-1 自定义 `source.kind` | 用 rc.5 实际 `createUserMessage` 契约测试验证 `{ type: 'user/message', source: { kind: 'context-guard-continue', attempt } }` 可创建、被 `deepFreeze` 且字段保留；UI 将非 `user` kind 视为注入上下文。 |
| P0-2 `finish.reason.kind` | 锁定为 rc.5 `FinishReasonMap` 的 `'max-tokens'`（不是 `max_tokens`/`length`）；契约测试直接校验已安装类型声明与续写判断。 |
| P0-3 `billion-context` 冲突 | 解包 `billion-context@0.1.219` 核对：gate 常驻、只禁用官方 `compaction-basic`/`command-compact`，不碰本插件预设行；优先读取全局 native verdict，0.2.1 进一步加入主条目存在时的缺失/非预期保守让行（见上表）。 |
| P1 落盘与 `tool-result-pruner` 的关系 | 落盘留在 `tools/post-execute`；读取 `toolResultPruner.config.thresholdChars`，落盘触发阈值取 `min(spillThresholdChars, prunerThreshold)`，替换文本强制不超过 pruner 阈值，已落盘结果不会被 pruner 二次裁剪、路径保留。 |
| P1 自动续写质量守卫 | 新增 `continueMinTextChars: 8`、`continueDuplicateMinChars: 32`、尾部重叠与重复行检测；推理链-only 截断不续写；0.2.1 改为只停止当前续写链并支持 `/ctx continue reset`。 |
| P1 摘要确定性兜底 | 三段式：调优摘要 → 官方摘要器 → 无模型确定性检查点（`provider: 'deterministic-fallback'`，`model: 'extractive-v1'`，无 `llmStreamCall`/`rawOutput` 字段），记录事件与 doctor 次数。 |
| P1 `!!js` baseUrl | 核对 rc.5 官方 `standard/ptc/cordis` 预设使用同一表达式；保留 `process.getBuiltinModule(...).createRequire(baseUrl)` 并在预设与契约测试中说明作用域和移除方式。尚未在真实 Desktop 启动中实测。 |
| P1 功能开关 | `features: { compaction, autoContinue, spill, audit }` 默认全 `true`。关闭 `compaction` 停自动压缩与溢出恢复、不会回退官方后端，手动 `/ctx compact` 仍可用并在 status/doctor 告警；关闭 `autoContinue`/`spill` 不注册对应监听器；关闭 `audit` 跳过插件扫描、`/ctx plugins`、`/ctx disable`，仅全局 verdict=active 会让行（保守让行需插件扫描，见下方冲突处理说明）。 |
| P1 落盘安全 | 首次写 `.dsh-tool-outputs/.gitignore`（`*`）；目录 `0700`、文件 `0600`；`spillRedactSecrets` 默认开启；`spillMaxFileBytes: 5_000_000` 按 UTF-8 边界截断并提示。 |
| P1 持久化位置 | 保留默认 `~/.dsh/context-guard.json`（**跨 profile 共享**）；`/ctx status` 增加提示，可用 `configPath` 指定 profile 内路径。是否把默认位置改到当前 profile 目录仍待你拍板。 |
| P1 测试 | 新增 `test/contracts.test.js`，并补齐落盘、续写、摘要、开关、冲突启动顺序等测试；0.2.0 时 65 项全部通过；0.2.1 扩展到 **73 项全部通过**。 |

## 第二版评审修订（0.2.1）

| 评审意见 | 0.2.1 处置 |
| --- | --- |
| `__BILI_DSH_COMPACTION_VERDICT__` 是未文档化内部契约 | 增加 `inspectBillionContextVerdict` / `evaluateBillionContextGate`：区分 `active` / `missing` / `inactive` / `unexpected`；主条目存在但 verdict 缺失或非预期时保守让行并告警；`/ctx doctor` 显示原始值、来源版本、检测时间；记录已核对版本范围 `0.1.x（已在 0.1.219 解包核对）`；补充启动顺序、缺失、非预期、主条目禁用测试。 |
| 第 6 节与第 12 节冲突描述不一致 | 设计文档第 6 节已按现行“主条目 + verdict 三态/保守让行”重写；README 同步。 |
| 落盘“原样保存”与脱敏/截断矛盾 | 设计文档第 3.3 改为“默认保存脱敏后内容；`spillRedactSecrets: false` 才原样；超过 `spillMaxFileBytes` 按 UTF-8 边界截断并标注；替换提示中注明脱敏/截断”。 |
| 续写守卫“阻止到用户消息”偏严 | 改为只停止当前续写链，后续新 turn 可再次自动续写；新增 `/ctx continue reset`；LCS 限制尾部窗口 2048 与新输出前 2048（`continueCompareWindowChars` 可调）；补充中文/代码/URL/自定义阈值测试。 |
| 确定性摘要字符预算可能超 token 预算 | 增加 token 预算：`tokenMeter.estimateMessage` + CJK 保守估算 + 框架预留 128，按 `summaryMaxTokens` 自动收缩，6000 字符只作硬上限；补充紧预算与 mock tokenMeter 测试。 |
| `features.compaction=false` 语义不清 | 文档、`/ctx status`、`/ctx doctor` 明确：关闭后自动压缩停用且不会回退官方后端，溢出恢复能力下降，手动 `/ctx compact` 仍可用；补充状态/ doctor 文本测试。 |
| pruner 联动算法未写入 3.3、缺边界 | 设计文档第 3.3 写入完整公式；替换提示优先保留路径行，超限时先收缩头尾，路径本身超限才中间省略；任何情况下替换文本 `<= pruner.thresholdChars`；补充“小 pruner 阈值 + 大 spill 阈值 + 长路径”边界测试。 |
| 持久化位置 | 仍保留默认 `~/.dsh/context-guard.json`（跨 profile 共享），`/ctx status` 与 README 显式提示，可用 `configPath` 指定 profile 内路径；最终是否改默认位置待你拍板。 |
| 真实 Windows rc.5 验证 | 仍未执行，已整理为文末 **M1 硬门禁清单**；在这些实机项完成前，不把 73 项自动测试通过等同于 P0 在真实桌面端完全关闭。 |

## 兼容性

- DSH：`0.3.0-rc.5` ～ `0.3.x`（`<0.4.0`）。**不兼容 0.4.x**，因为内部压缩事件/API 在 0.4 已变化。
- Node：`>=24.0.0`（DSH Desktop 0.3.0-rc.5 自带 Node 24 即可；当前开发机 Node 22 仅产生 `EBADENGINE` 警告，测试正常）。
- 已用从 npm 安装的 rc.5 实际包 `@deepseek-ai/dsh-compaction-basic@0.3.0-rc.5`、`@deepseek-ai/dsh-llm@0.3.0-rc.5`、`@deepseek-ai/schemastery@3.20.1` 运行单元测试与 Cordis 构造集成测试（73 项全过）。真实桌面端行为仍需在你的 DSH Desktop 中做一次实际对话验证（见文末清单）。

## 安装

### 从 tarball 安装（推荐）

1. **完全退出 DSH Desktop**（包括托盘/后台进程）。首次使用前先正常打开一次 Desktop，让它初始化 `%USERPROFILE%\.dsh\profiles\desktop`。
2. 在能够调用 `dsh` 的终端里执行（`<路径>` 换成本地实际路径）：

```powershell
dsh plugin --profile desktop add "file:C:/Users/<你>/Downloads/dsh-context-guard-0.2.3.tgz"
```

如果拿到的是解压后的插件目录，也可以在该目录内执行：

```powershell
dsh plugin --profile desktop add .
```

3. 检查 profile 的 `cordis.patch.yml`：本地 provider 的模型条目必须显式写 `contextWindow: 65536`（DSH 的 pi-ai 适配层对未声明的模型默认按 1,000,000 窗口估算，会让压缩水位失效）。
4. 重新打开 DSH Desktop。新建会话时在 Agent 预设里选择 **Local 64K**（id：`local-64k`），模型选择你现有的本地 llama.cpp 模型路由。

> 从 0.1.0 / 0.2.0 / 0.2.1 / 0.2.2 升级：先完全退出 Desktop，再执行同样的 `dsh plugin --profile desktop add "file:.../dsh-context-guard-0.2.3.tgz"` 覆盖安装并重启。已有的 `~/.dsh/context-guard.json` 水位覆盖会继续生效。
>
> `dsh plugin` 会把带 `dsh.bundle.patch` 的包自动加入 profile 的 bundle 层栈并安装依赖；如果提示找不到 `dsh` 命令，请使用 DSH Desktop 自带的 CLI（或与 Desktop 版本一致的 `dsh`）。也可以用 `pnpm` 手动在 profile 目录安装：`pnpm add file:C:/.../dsh-context-guard-0.2.3.tgz`，再确认 profile 的 `package.json` 中 `dsh.profile.bundles` 已包含 `dsh-context-guard`。

### 验证安装

在 `local-64k` 会话里输入：

```text
/ctx status
/ctx doctor
```

`/ctx status` 应显示窗口 65536、高水位 45056、低水位 22528、功能开关状态和持久化文件说明；`/ctx doctor` 应显示后端为 `dsh-context-guard (BasicCompactionEngine)`、落盘目录可写、`.gitignore` 已覆盖（首次落盘前可能为“未创建”）、冲突状态为“未检测到”或明确说明让行。

## `/ctx` 命令

| 命令 | 作用 |
| --- | --- |
| `/ctx` 或 `/ctx status` | 查看窗口、当前占用、生效水位及来源、功能开关、默认持久化位置说明、最近一次压缩/续写/落盘事件 |
| `/ctx high <tokens>` | 仅当前会话设置高水位 |
| `/ctx high <tokens> --save` | 设置并写入 `~/.dsh/context-guard.json`（或 `configPath`），后续会话生效 |
| `/ctx low <tokens> [--save]` | 设置低水位（压缩后保留的最近历史目标） |
| `/ctx reset [--save]` | 清除会话覆盖；`--save` 同时清除持久化覆盖 |
| `/ctx continue reset` | 清除当前会话的自动续写计数与守卫状态（不清除对话历史） |
| `/ctx compact` | 手动压缩一次旧历史；若 `billion-context` native 压缩已激活或保守让行则返回明确错误 |
| `/ctx doctor` | 检查窗口/水位/落盘目录/安全项/插件冲突/摘要兜底次数 |
| `/ctx plugins` | 列出上下文相关插件及启停状态（`features.audit=false` 时不可用） |
| `/ctx disable <pluginId>` | 显式禁用插件；**仅当 `allowDisable: true` 时允许**，默认拒绝 |

水位规则：`0 < low < high`，且 `high <= 窗口 - 预留输出 - 安全余量`。调高或调低任一水位时若与另一方冲突会直接拒绝并给出原因；如果窗口变小导致已保存的覆盖值不合法，会自动回退默认比例并给出警告。

## 配置项（预设里的插件行 `config`）

```yaml
- id: context-guard
  name: dsh-context-guard
  config:
    highRatio: 0.6875          # 64K 下默认高水位 45056
    lowRatio: 0.34375          # 64K 下默认低水位 22528
    reserveOutputTokens: 8192  # 校验高水位上限时预留
    safetyMarginTokens: 2048
    maxTokens: 1536            # 压缩摘要调用输出上限
    compactionRetries: 1
    maxOverflowRetries: 2
    features:                  # 四个功能域独立开关，默认全开
      compaction: true         # 仅控制本插件自动压缩/溢出恢复；不回退官方后端；手动 /ctx compact 仍可用
      autoContinue: true
      spill: true
      audit: true              # 关闭后跳过插件扫描、/ctx plugins、/ctx disable
    # 以下为可选项，默认值如下：
    # defaultContextWindow: 65536
    # maxCount: 3             # 自动续写最大次数
    # maxTotalTokens: 12288   # 自动续写累计 token 上限
    # continueMinTextChars: 8 # 可见正文过短不续写
    # continueDuplicateMinChars: 32 # 与上段尾部重叠达到该长度判为重复
    # continueCompareWindowChars: 2048 # LCS 比较的尾部/新输出窗口大小
    # spillThresholdChars: 6000
    # spillHeadChars: 1200
    # spillTailChars: 1200
    # spillRetentionDays: 7
    # spillMaxFiles: 200
    # spillRedactSecrets: true
    # spillMaxFileBytes: 5000000
    # summaryTemperature: 0.2
    # summaryMaxTokens: 1536
    # allowDisable: false
    # configPath: ''          # 空 = ~/.dsh/context-guard.json（跨 profile 共享）
```

- 水位优先级：**会话覆盖（`/ctx` 不带 `--save`） > 持久化覆盖（`~/.dsh/context-guard.json` 里的 `highTokens`/`lowTokens`） > 预设比例默认**。
- 持久化文件位置：默认 `~/.dsh/context-guard.json`，**多个 profile 共享**。如果你有多个 profile 且希望各自独立，给插件行设置 `configPath`（支持 `~` 展开和绝对路径）。
- 如需允许 `/ctx disable`，在 profile 的 preset patch 里把 `context-guard` 行加上 `allowDisable: true` 并重启；默认不会自动禁用任何插件。

## 冲突处理

- **如何判断**：扫描 `pluginManager` 找已启用的 `billion-context` 主条目（排除常驻的 `billion-context/dsh-compaction-gate`），并同步读取 `globalThis.__BILI_DSH_COMPACTION_VERDICT__` 的原始值。插件会缓存主条目扫描结果 5 秒；显式 `active` 无需等待扫描即可让行。
- **`verdict === 'active'`**：本插件自动压缩直接让行，`/ctx compact` 返回明确错误，由 `billion-context` 接管 wire 压缩。
- **主条目已启用，但 verdict 缺失（`undefined`）或为非预期值**：无法确认第三方内部契约，**保守让行并告警**（自动压缩暂停、手动 `/ctx compact` 拒绝），提示查看 `/ctx doctor` 或禁用 `billion-context` 后重启。这是为了防止 `billion-context` 版本变化或启动竞态时出现两个压缩后端同时工作。
- **verdict 明确为 `off` / `inactive` / `disabled` / `false`**，或主条目未启用（例如 `bili-native` 被禁、只剩常驻 gate 条目）：本插件照常压缩，不会出现两边都不工作。
- **`/ctx doctor` 诊断**：显示冲突状态，并输出 `verdict 原始值（状态）`、来源条目与版本（`pluginManager.listBundles()` 可提供时，否则显示“版本未知”）、检测时间、已核对版本范围 `0.1.x（已在 0.1.219 解包核对）`。
- **已核对范围**：`billion-context` 0.1.x（实际解包核对版本为 0.1.219）。如果升级到范围外版本，verdict 可能变为非预期值，此时会走保守让行而不是直接并行压缩。
- **`features.audit = false` 的边界**：审计关闭时不扫描插件列表，只依据全局 verdict 的 `active` 让行；缺失/非预期值无法判断主条目是否存在，因此不会做保守让行。默认 `audit: true` 下保守让行生效。
- 默认 `allowDisable: false`，只读诊断；只有显式开启后 `/ctx disable <entryId|moduleName>` 才会调用宿主 `pluginManager.setPluginEnabled(..., false)`。
- `dsh-context` 的 `/context` 命令名与本插件的 `/ctx` 不冲突。

## 工具结果落盘

- 位置：`<会话 cwd>/.dsh-tool-outputs/<sanitized sessionId>/<toolName>-<timestamp>-<sha256前8位>.txt`。
- 触发阈值与替换预算联动：若挂载了 `toolResultPruner`，`effectiveSpillThreshold = min(spillThresholdChars, pruner.config.thresholdChars)`；替换后总字符数保证 `<= pruner.thresholdChars`（未挂载 pruner 时按 `spillThresholdChars` 自然截取头尾）。**若超限：先保留“已保存到文件：<路径>”提示行，再收缩头/尾摘录；如果路径本身长于阈值，则保留路径首尾、中间以 `…` 省略**，避免 pruner 二次裁剪掉路径。pruner 随后因 `totalChars <= thresholdChars` 跳过。
- 持久化内容：默认**脱敏后内容**（`spillRedactSecrets: true`）；只有显式设置 `spillRedactSecrets: false` 才原样保存。超过 `spillMaxFileBytes`（默认 5 MB）按 UTF-8 边界截断并在文件中标注；替换提示会在发生时分别注明“疑似密钥已脱敏”“文件已按大小上限截断”。
- 替换文本：`[工具输出过大，已保存到文件：...]` + 头 1200 字符 + 省略提示 + 尾 1200 字符；非文本块（图片等）保留。
- 安全：首次落盘在 `.dsh-tool-outputs/.gitignore` 写入 `*`；目录 `0700`、文件 `0600`；脱敏覆盖 Authorization Bearer/Basic/Token、私钥块、`sk-`、`gh*_`、`AKIA...`、key/token/secret/password 赋值（保守匹配，可能误伤含这些词名的普通文本）。
- 写入失败时不抛错，回退为直接头尾截断并说明失败原因。
- 清理只针对其他会话目录，绝不删除当前会话目录；默认保留 7 天 / 最多 200 个文件（当前会话内的文件不参与数量截断）。

## 自动续写说明

- 监听 `agent/assistant-stream` 收集 `text-delta`（`chunk.text`）与终止帧；仅 `reason.kind === 'max-tokens'` 触发，`stop`/`tool-calls`/`aborted` 不触发。
- 在 `agent/turn-stopping` 中调用 `agent.steer(createUserMessage(...))`，消息 source 为 `{ kind: 'context-guard-continue', attempt: N }`；不会被当成用户输入。
- 质量守卫：
  - 可见正文为空或少于 `continueMinTextChars`（默认 8）→ 不续写（纯推理链截断会被跳过）。
  - 续写开头与上一段尾部存在长度 ≥ `continueDuplicateMinChars`（默认 32）的最长公共子串 → 判为重复，阻止当前续写链。比较窗口由 `continueCompareWindowChars` 控制（默认 2048），只取上一段尾部 2048 字与新输出前 2048 字做 LCS，避免长文本 O(n×m) 开销。
  - 连续重复行，或同一非平凡行出现 3 次（检查正文前 2048 字与尾部 2048 字）→ 判为重复，阻止当前续写链。
- 触发守卫后记录 `continue-stop` 状态事件并停止**当前续写链**，不会永久禁用自动续写：后续新 turn 仍可再次触发；真实用户消息（`source.kind === 'user'`）清零计数与守卫，也可随时用 `/ctx continue reset` 手动清零当前会话。
- 达到 `maxCount` 或累计输出超过 `maxTotalTokens` 后停止，并在 `/ctx status` 的“最近事件”里显示。
- 输出 token 取流式 `usage.outputTokens`，缺失时按可见字符数 / 3 估算。

## 摘要优化与兜底

1. 调优摘要：裁剪图片/旧推理、截短工具结果；`temperature: 0.2`、`maxTokens: 1536`；优先 `reasoningEffort: 'off'`，若 provider 报参数不支持则自动去掉该参数重试并记住。
2. 官方摘要器 `super.summarize`：调优路径失败后回退。
3. 确定性兜底 `buildDeterministicSummary`：前两步都失败时**不调用模型**，生成文本检查点，内容包括落盘索引、Windows/POSIX 路径、todo 线索、最近 8 条消息（含工具调用名）。预算同时受三者约束：被压缩文本量的 35%、6000 字符硬上限、`summaryMaxTokens`（默认 1536）token 预算。token 估算取 rc.5 `tokenMeter.estimateMessage`（若可用）与 CJK 保守估算（中文/全角 1 token/字、其余约 4 字/token）的较大值，再加 128 token 框架预留；超限时按比例收缩并重建，确保检查点不超过摘要输出预算。结果形状为 `{ summary: [{ type: 'text', text }], provider: 'deterministic-fallback', model: 'extractive-v1' }`，并记录状态事件、在 `/ctx doctor` 显示兜底次数。

## 开发与测试

在插件目录：

```bash
npm install          # 需要能访问 npm 上公开的 @deepseek-ai/* 0.3.0-rc.5 包
npm test
```

当前 `npm test`：**73 项全部通过**。覆盖水位优先级与持久化、落盘/清理/脱敏/权限/gitignore/截断/pruner 阈值联动、摘要裁剪与推理参数回退、确定性摘要、自动续写决策与质量守卫、`features` 开关、`billion-context` verdict 与启动顺序、`/ctx` 命令解析、rc.5 契约（`createUserMessage` 自定义 source、Schema 默认值、`max-tokens`、预设夹具）以及真实 Cordis Context + rc.5 `BasicCompactionEngine` 构造/动态水位集成路径；0.2.1 新增 verdict 四态与保守让行、`/ctx continue reset`、LCS 窗口、中文/代码/URL 阈值、摘要 token 预算、pruner 小阈值/长路径边界等测试。

## 已知限制与 M1 真实环境硬门禁

- 仅适配 DSH 0.3.x（rc.5 为开发基准）；升级到 0.4 后需要按新 API 重做。
- 本插件不包含图片生成能力，也不挂视觉/读图模块；摘要会剥离图片块。
- `features.audit=false` 时跳过插件扫描，仅 `verdict=active` 会让行，不做缺失/非预期保守让行。
- 以下实机项尚未完成；**在真实 Windows DSH Desktop 0.3.0-rc.5 上通过前，P0 不算完全关闭，不能用 73 项 `node:test` 代替验收**：
  - [ ] 自定义 `source.kind` 在桌面端的创建、会话持久化、重载、UI 渲染，以及不会被误判为真正用户消息清零续写计数。
  - [ ] `!!js baseUrl` 表达式在真实 Desktop 启动路径中实际求值成功。
  - [ ] 与 `billion-context` 共存的启动顺序，以及 verdict 缺失 / `active` / `inactive` 三种情况下的行为。
  - [ ] 落盘替换文本经过官方 `tool-result-pruner` 时确实跳过，路径提示不丢失。
  - [ ] Windows 下文件权限（0700/0600）、`.gitignore`、脱敏、5 MB 截断与清理策略。
  - [ ] 长会话性能：续写 2K LCS 窗口、确定性摘要 token 预算、压缩耗时。
  - [ ] `features.compaction=false` 时的行为与用户提示。
  - [ ] llama.cpp 实际 `contextWindow` 与 `defaultContextWindow`（65536）对齐。
- 建议按以下顺序验收：
  1. 新建 `local-64k` 会话，`/ctx status`、`/ctx doctor` 正常；确认 doctor 输出 verdict 原始值、来源版本、检测时间。
  2. 让回复因 `max-tokens` 截断，确认自动续写触发；模拟重复续写触发守卫后，用 `/ctx continue reset` 确认计数清零；发送新用户消息也清零。
  3. 用一个大输出工具确认落盘目录生成文件、`.gitignore` 存在、模型看到路径，且 pruner 未把路径裁掉；再试 / 查看小 pruner 阈值下路径提示仍保留。
  4. 重启 Desktop 再开同一会话，确认会话历史和自定义 source 消息不报错。
  5. 安装 `billion-context` 时分别验证：native 启用且 verdict active、native 禁用（仅 gate）且 verdict 缺失、模拟 verdict 非预期值；运行 `/ctx doctor` 和 `/ctx compact`，确认让行/保守让行/恢复符合预期。
  6. 关闭 `features.compaction` 后确认 `/ctx status`、`/ctx doctor` 有警告，`/ctx compact` 仍可手动执行。
- 若 llama.cpp 实际 `-c` 窗口不是 65536，请把预设的 `defaultContextWindow` 或模型路由的窗口信息对齐，否则水位会按错误的窗口计算。
- 工具结果落盘使用 UTF-8 写入文件，不受 Windows 终端代码页影响。

## License

MIT
