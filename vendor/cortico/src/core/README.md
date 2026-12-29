Owner: `src/core/core.ts`, `src/core/types.ts`, `src/core/loop.ts`, `src/core/generation.ts`, `src/core/evidence.ts`, `src/core/generation-scope.ts`, `src/core/tool-log.ts`, `src/core/log-context.ts`, `src/core/util.ts`, `src/core/bus.ts`, `src/protocol/open-responses/context.ts`

# src/core

Core 管理 session、事件流与模型调用的生命周期，包括事件投递、调度、上下文交接、工具执行、
容量限制、错误隔离和 Provider。Persona 定义上下文语义；Core 使用的事件封装、错误和截断记号
在 `markers.ts` 中定义。

## 文件

| 文件 | 职责 |
|---|---|
| `types.ts` | 全部契约:`Persona`、`World`、`WorldHost`、`CoreApi`、事件、工具、日志、配置类型 |
| `core.ts` | Core 装配，`Persona` / `CoreApi` 的边界 |
| `loop.ts` | 主 session 的模型调用循环、事件投递、上下文交接执行 |
| `generation-scope.ts` | session 实例的 generation token、取消等待与终态 |
| `bus.ts` | `WakeBus`：合批事件总线、四种触发模式、FIFO 顺序、暂停与投递闸门 |
| `fork.ts` | 临时 session 的工具循环 |
| `session.ts`、`sessions.ts` | 常驻 session 的追加式上下文；各 session 的状态与用量记录 |
| `event-store.ts` | 按 run 分片的 JSONL 事件库,cursor 跨 run 全局单调 |
| `state.ts`、`run.ts`、`timers.ts` | `core-state.json`;run 目录;通用持久定时器 |
| `transcript.ts`、`tool-log.ts`、`usage-log.ts` | 主 session 副本、工具调用记录、用量记录 |
| `cost.ts`、`billing.ts`、`generation.ts` | 消耗汇总、计费余额、`ResponseClient` 与计量口径 |
| `evidence.ts` | generation 来源附件验证、出站可见性记录与精确 response attempt join |
| `prefix.ts`、`template.ts` | system 前缀装配、环境提示词三层覆盖、模板渲染 |
| `truncate.ts`、`markers.ts`、`blobs.ts` | 上下文压缩、结构记号、附件句柄(`log:` / `mem:`) |
| `config.ts`、`config-schema.ts` | `CORE_DEFAULTS`、深合并、配置项声明 |
| `instance-lock.ts`、`language.ts`、`secrets.ts` | 单实例锁、WebUI 语言、按名取密钥 |
| `log-context.ts`、`ipc-logger.ts`、`util.ts` | 日志关联字段、子进程日志回传、Logger 与 token 估算 |

## Core 类

构造时创建事件库、session、状态、定时器和日志，先调用 `persona.attach(core)`，再调用
`persona.declareSessions()`。声明中必须恰有一个同时设置 `receivesEvents` 和 `persistent`，否则抛错。
公开成员：`store`、`bus`、`session`、`state`、`timers`、`loop`、`llm`、`sessions`、`providers`、
`sessionDecls`;`spawnFork`、`resolveBlob` / `internBlobs`、`setWorldVisible`、`activeSpec` /
`activeProviderEntry`、`mountWorld` / `unmountWorld`、`start` / `stop`。
`CoreDeps.onWorldPush(worldId, type)` 在 World 经宿主推出事件时调用,装配层用它对照 World 的自描述。

`requireCompleteEvidence` 默认关闭。开启后,主 session 与 fork 只提供摘要位于 `trustedToolSchemaDigests` 的工具,并在派发前核验序列化正文、工具调用与回执关联及当前来源;映射不完整时拒绝请求。发送后，主 session 与 fork 在执行工具和保留响应前再次核验来源与唯一的响应关联；来源失效或响应关联不完整时丢弃输出。开启严格策略时，流式事件在响应关联完成后投递，工具不提前执行。已发送请求和已经开始的工具操作无法由此撤回。Core 的 provider 路由只绑定 `trustedProviderModules` 中的模块。直接注入的 `llm` 由装配层负责保证执行 `onRequestReady`。`worldPromptTrust`、`worldEventTrust` 和 `toolTextTrust` 由装配层提供;World 自报的摘要不是信任根。

World 事件的来源附件在入库前由 Persona 的来源验证器复核；无效声明不会写入事件。Deferred 渲染结果可携带来源附件和分段来源映射，World 自报的 `user-input` 与 `core-generated` 映射不会被接受。已验证的 Memory 片段携带附件以便重启时重新读回。

`WorldHost.modelFacts` 每次调用按当前端点读取。`activeProvider` 为空或端点没有模型时 `accepts`
返回 false,`activeProvider` 指向不存在的端点时抛错。

Persona 通过 `CoreApi` 访问：`injectInternal` / `injectDeferred` / `injectExternal`、
`requestContextHandoff`、`spawnFork` / `spawnForkWithOutcome`、`sessionInfo`、`invalidateGeneration`、`llm`、`timers`、`deliveryGate`、
`generationEvidence`、`handoffOutcome`、`personaState` / `savePersonaState`、`toolsTagged`、`blob`、`log`。

## Session generation

Core 为每个主 session 进程实例和每个 fork 实例发放独立随机 token。Persona 可从 `SessionInfo.generation`
读取当前 token，再用 `invalidateGeneration` 提交带幂等键的取消请求；同一 Core 实例内，相同 session、旧 token
与幂等键重试会得到相同结果。Core 会先关掉旧 token 的 dispatch 和写回入口，再中断 provider 请求及工具。
只有所有在途 provider 请求和工具都到达终态时才返回 `acknowledged`；期限内未收束时返回 `unknown` 并附新的
当前 token。已提交 assistant 工具调用的 session 帧会由 Core 写入取消回执以保持配对。

工具的 `generationSignal` 与 Core 的 `shutdownSignal` 分开。`interruptible` 工具的合成 `signal` 会包含这两种取消，
需要判断原因时应查看各自的原始信号。旧 Persona 可忽略可选 generation 字段；没有该 Core API 时按 `unsupported` 处理。
`spawnForkWithOutcome` 区分已完成的正文（包括空正文）、取消及其 `acknowledged` / `unknown` 状态，以及 Core 关机。

## 来源曝光

Persona 注入、事件和工具回执可携带 `EvidenceAttachment`，标记精确的 UTF-16 正文区间。每条附件包含完整的
`(bankId, endpoint, documentId)` 元组、校验 epoch 与回执、revision 与校验状态、来源内容摘要和可见区间摘要。
Core 不保存第二份来源正文。来源只在区间摘要有效、对应输入项进入模型请求且文本出现在序列化 provider 请求体时，
才计入 `generationEvidence(sessionId).exposedSources`。缺失、过期、冲突或未观察到的映射均保留为显式状态；
`exposedSources` 为空不能证明没有依赖来源。`actualEvidenceUsed` 始终为 `unknown`。

每个请求 envelope 记录 session generation token、provider generation 与 attempt id、response id、输出 tool call id
和工具回执引用。response join 按 id 完全相等且仅有一条匹配记录。证据账本只驻留进程内，每个 session 最多保存 200 条，
最多保存 64 个 session，不保留请求体。

## 总线与唤醒

`WakeBus` 提供 `preempt`、`interrupt`、`flush`、`debounce`、`piggyback` 五种触发模式。
`preempt` 与 `interrupt` 投递后通知主循环,取消范围由主循环裁决;`promote` 把排队项改为立即触发。
debounce 的计划投递时刻为 `min(首件时刻 + maxBatchAgeMs, max(首件时刻 + minBatchAgeMs,
末件时刻 + quietGapMs))`；计数达到 `maxBatchSize` 时立即投递。
计数包含外部即时事件与候选，不包含内部事件、延迟渲染项或 piggyback 项。
piggyback 只入队，随后续唤醒一起投递。

操作者的 `paused` 和 Persona 的 `DeliveryGate` 控制投递；操作者暂停的优先级更高。
`nextBatch()` 仅支持一个消费者，每次按 FIFO 顺序取走整批。`batching` 使用共享配置引用，
更新后的值在下一次入队时参与计算。

投递水位 `lastDeliveredCursor` 持久化，队列不持久化。重启时补投水位之后的外部事件,跳过有
`core.withdrawal` 撤回记录的事件；
已被候选处理结果引用的原始归档不重复投递。内部事件仅在当次运行投递。清空分片或跳过损坏行
留下的游标空位没有可投递内容，不阻止水位推进。

## 主循环

每次唤醒处理一批事件，可进行多轮模型调用。`SessionDecl.rounds()` 提供
`{ soft, hard, softHint? }`：到 soft 轮时将 `softHint` 追加到最后一条工具回执；到 hard 轮时
记录 warn 并结束本批。`endsTurn` 工具和自然结束共用结束处理；本批结束时尚未处理的事件
退回总线，进入下一批。WebUI 的前缀重载与清空 session 在批次边界执行：正在处理批次时等该批
结束，空闲时立即；并发请求复用同一事务。

`preempt` 取消尚未外化的模型轮,`interrupt` 取消模型轮(已外化的输出保留)或停止 `interruptible`
工具、跳过本轮尚未开始的调用。两者取消后在同一批内接收新事件并开始下一轮,被取消的轮计入轮数,
不调用 `onTurnEnded`;到达时没有可取消的轮,事件在下一次模型请求前送入。

一批正文归档后，Core 调用 `Persona.onDelivery` 并等待它返回的 Promise,不设期限。完成前
`injectInternal` 的内容排在这批的内部行末尾、外部正文之前;完成后的注入进入总线。

状态 0、429 或 5xx 的模型调用失败，可保留已记录的输出和工具回执，按 `ResubmitPolicy` 重试。
默认允许连续重试 2 次、每批最多 4 次，退避为 2 秒、10 秒；上下文超限、抢占、关机或轮数
达到硬上限时不重试。

`MainLoop` 维护 `RunPhase`:`delivering`(写入一批事件,含等待 `onDelivery`)、`model`、`tools`、
`backoff`(带 `retryAt`)、`handoff`,其余时刻是 `idle`;一批的轮次结束即回到 `idle`,批末钩子在
`idle` 下运行。`running` 按开始顺序列出执行中的工具,含流式提前执行的调用。state 或 round 改变、
工具开始或结束时同步通知可见 World 的 `onRunPhase` 与 WebUI 的订阅,异常记 warn;`getStatus().phase`
返回当前值。暂停与投递闸门不进入 `RunPhase`,由 `paused`、`scheduleBlocked` 报告。

参数不是合法 JSON 时返回 `TOOL_FAILED_BAD_ARGS`，不执行工具；未知工具返回 `UNKNOWN_TOOL`；
handler 抛错，或返回值既不是字符串也不是带字符串 text 的对象，都转为失败回执。流式生成时 `EagerDispatch` 可提前执行完整的工具调用，遵守
`barrierAfter` 顺序，并按 call id 配对结果。回执超过 8000 字符时记录 warn。

## 上下文

`hardTokens = max(0, contextWindowOf(spec) − (spec.maxTokens ?? 0))`。
`contextWindowOf` 取 provider 探测值与手动 `contextWindow` 的较小者；两者均未知时不按窗口裁剪。
超过上限时，主循环在轮次边界结束本批，并在批末强制交接；上游报告输入超限时也请求交接。
上一批已按计数强制交接、之后计数检查仍越过同一上限时不交接,记一条 error,这个上限下不再按计数收束或强制交接;
计数检查回到上限内或上限改变时恢复。上游超限与手动交接不影响这条记录。

`Persona.onHandoff(snapshot, { hardTokens })` 返回 `{ tail, trim? }`。Core 重建 system 前缀，
按 `hardTokens − estimate(prefix)` 限制保留上下文，其中 prefix 包括 system 前缀和 Persona 的合成
开头(`sessionHead()`)。Core 校验工具调用配对，并重置 session。
阶段预算与保留比例由 Persona 决定，模型配置来自当前 provider。

含来源附件或由 Persona 标记为 protected 的交接使用 `Persona.prepareHandoff(snapshot, context)`。
`context` 固定 session id、generation token、candidate snapshot id 和来源映射。Prepare 只暂存文件与事件；
system 前缀构建完成后，Core 再验证 generation 和同步 `commitGuard`，随后调用同步 `commit`、重置 session
并投递候选 injections。Protected handoff 要求来源映射 complete 且 guard 存在；缺少 guard、来源不完整、
guard 拒绝或准备期间 token 变化都会返回明确 outcome，并调用 `discard` 清理候选。没有来源附件的旧
`onHandoff` 继续可用；含来源附件的快照需要 Persona 提供 staged prepare 才能提交。

## 错误隔离

装配层将 World 构造失败限制在该 World。`start()` 抛错时不挂载；`stop()` 失败或超时会记录
结果并继续卸载。`onOpening`、`onDelivery`、`onBatchEnd`、`onTurnEnded`、`onIdle` 异常记录
warn；`onHandoff` 异常记录 error 并使用默认交接策略。其他钩子的异常由调用方处理。
读取 `webUi()` 失败时省略该 World 的环境段，继续构建前缀。主循环异常退出时记录 event 为 `loop-exit` 的 error
并停止定时器，进程不退出;宿主按这个 event 决定是否重启。启动器处理未捕获的进程异常并执行关机流程。

`instanceIsRunning(dataDir)` 只读检查实例锁对应进程是否存活，沿用锁接管时的陈旧记录判定(开机时刻、可执行文件名)，不获取或更改锁。
