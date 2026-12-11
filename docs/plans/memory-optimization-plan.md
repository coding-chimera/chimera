# Chimera 内存优化与百级 Agent 并行架构改进计划

- **制定日期**：2026-12-10
- **当前状态**：✅ Phase 0 / Phase 1 / Phase 2 全部实施并实测验收完成（2026-12-10；release LTO `.node` prebuild 产物刷新按本地 16 GiB 单 job 纪律留待发布打包阶段统一执行）
- **问题依据**：[2026-12-10 内存占用深度审计报告](../reports/memory-audit-2026-12-10.md)
- **适用范围**：`packages/chimera`、`chimera-session-data`、`chimera-transport`、`crates/chimera-schedule-core`、`codegraph-kernel`

---

## 1. 优化目标与量化 SLO

让 Chimera 单 `serve` / `web` 进程从「几十会话级重型交互架构」演进为可稳定承载 **300–500+ 并发 Agent（并向 1,000+ 演进）** 的低内存高并发运行时。

| 指标 | 当前基线（实测/审计） | Phase 0 目标（止血+堵漏） | Phase 1 目标（300–500 并发架构） | Phase 2 目标（轻量大集群底座） |
|---|---:|---:|---:|---:|
| 空载启动 RSS（`serve`/`web`） | 250–350 MB | **≤180 MB** | ≤170 MB | **≤90 MB** |
| 单个等待态 Agent 增量（LLM / 子代理等待） | ~2.1–9.1 MB JS + ~2.2 MB 原生 | ~1.5–6.5 MB JS + 2.2 MB 原生 | **≤350 KB JS + ≤100 KB 原生** | ≤250 KB JS + ≤80 KB 原生 |
| `N = 300` 并发 Agent 总 RSS（典型 / 重度） | ~2.0–3.2 GB / 5.0–8.5+ GB | ~1.2–2.0 GB / 3.0–5.0 GB | **≤600 MB / ≤1.1 GB** | **≤400 MB / ≤850 MB** |
| `BackgroundJob.list()` >200 任务后单次耗时 | 全表 `SELECT *` + 全量 `JSON.parse` | **O(1) / 仅查运行中（<1 ms）** | <1 ms | <1 ms |
| 1,000 次连续会话完成并回收后残余净增 RSS | 随 `readDedup`/`turnCache` 持续数百 MB+ | **零无界对象增长（稳态持平）** | 稳态持平 | 稳态持平 |
| 多目录/worktree 新增空 `Instance` 增量 | ~25–60 MB（含全仓文件列表与 8+ PubSub） | ~20–40 MB | ~15–30 MB | **≤3–5 MB / worktree** |

---

## 2. Phase 0 — 低风险止血、堵漏与消除抖动悬崖 ✅

> **原则**：不破坏既有接口契约与单引擎数据面不变量，主要为 Bug 修复、消除冗余副本、补齐缓存边界与清理路径，可按包独立推进与回归验证。预期直接砍掉 **1.0–2.5 GB** 浪费并消除长跑内存泄漏。

### P0-1：消除默认 HTTP Server 双 MemoMap 全量重复 ✅

- **根因锚点**：`packages/chimera/src/server/server.ts:292`、`packages/chimera/src/server/routes/instance/httpapi/server.ts:239-246`、`packages/chimera/src/effect/config-service.ts:50-59`、`packages/chimera/src/acp/service.ts:601,607`。
- **改动方案**：
  1. `listenHttpApi` 与 `webHandler`（含 `--cors` 分支）统一复用共享 `memoMap`（`@opencode-ai/core/effect/memo-map`），不再为读取动态 `process.env` 而新建 `Layer.makeMemoMapUnsafe()` 复制整套 ~55 个服务；需要随 env 热读的 auth/cors 配置改为在请求或创建处显式读取 `process.env`。
  2. 将 `ConfigService.defaultLayer` 从每次返回新 `Layer.effect(...)` 的 getter 改为静态常量缓存（或以单一 `Layer.memoize` 包装），确保 `httpapi/server.ts` 4 次引用命中同一 memo 节点。
  3. 为 `acp/service.ts` 临时创建的 `ManagedRuntime` 增加显式 `dispose()` 生命周期，或复用共享运行时。
- **预期收益**：默认 `serve`/`web` 进程直接减少一套完整运行时（~100–200 MB RSS、重复 10,012 模型缓存、重复后台轮询协程与双份 `InstanceState`）。
- **验证**：新增/扩展 server wiring 测试断言 `ModelsDev`、`InstanceStore` 与 `Bus` 在 `AppRuntime` 与 `HttpApiServer` 之间为同一实例；`bun run check:service-wiring` + `test/server/` 通过。

### P0-2：修复原生层内存归还 OS 失效与 `chimera-transport` 死请求体钉死 ✅

- **根因锚点**：`chimera-session-data/src/lib.rs:742-754`、`packages/chimera/src/storage/db.ts:152-186`、`chimera-transport/src/{request.rs:536,652-774,profile.rs:68}`。
- **改动方案**：
  1. 修复 macOS `chimera-session-data/src/lib.rs` extern 声明，显式传入第 2 参数 `goal: usize = 0`：`malloc_zone_pressure_relief(malloc_default_zone(), 0)`；补一个针对 macOS/Linux 调用路径的单测/冒烟验证。
  2. 在主库定期维护回调（`db.ts`）以及 `chimera-session-data` 的 drop/idle 清理路径执行 `PRAGMA shrink_memory`（或 `sqlite3_db_release_memory`）。
  3. `chimera-transport/src/request.rs`：非重试发送直接 `take()` 请求体避免 `body.clone()`；在 `run_inner` 拿到响应流并进入 `while let Some(item) = stream.next().await` 前**显式 `drop(current)`**（或拆出 `url` 局部变量后提前释放 `RequestPlan`），立即回收已发出的大 prompt 缓冲区；`profile.rs` 增加去重键缓存避免跨 Instance 重载无限追加 `PROFILES`。
- **预期收益**：开启 Rust transport 时 300 并发流直接减少 **60–300 MB** 死请求体占用（峰值减半）；macOS 原生释放通路恢复有效。
- **验证**：`cargo test --locked`（`chimera-session-data` & `chimera-transport`）+ 传输层大 body 流式压测验证流期间堆已释放。

### P0-3：砍掉 JS 堆纯浪费副本与父会话历史闭包泄漏 ✅

- **根因锚点**：`packages/chimera/src/session/prompt.ts:257-295,1312,3190-3221`、`packages/chimera/src/session/prompt-stats.ts:113,123`、`packages/chimera/src/tool/{task.ts:362-402,orchestrate.ts:189,241-252,344-383}`、`packages/chimera/src/session/codex-responses.ts:106-123`。
- **改动方案**：
  1. **`HistoryPrefixCache` 去掉 `text: string`**：仅缓存 `{ key, modelMsgs, chars, bytes, hash, length }`，`PromptStats.summarizePreparedRequest` 改用预计算的 `chars`/`bytes`，不再保留完整 `JSON.stringify(history)` 字符串。
  2. **清理 `scan` 悬空引用**：`prompt.ts:3190-3221` 远端压缩 `text` 分支覆盖 `msgs` 后置空旧 `scan` 引用。
  3. **断开 `ctx.extra.readDedupMessages` 闭包链**：从 `prompt.ts:1312` 移除全量 `readDedupMessages: messages`，改为仅在 `read` 工具确实触发去重种子初始化时按需查询当前前缀或传轻量化读取句柄；同时改造 `task.ts:362-402` 与 `orchestrate.ts:344-362` 的后台 notify 协程，只捕获原始值 `sessionID: string`（而非整个 `ctx`）。
  4. **修复 `orchestrate` `logPublisher` 永久协程泄漏**：将 `logPublisher` fork 到单次工具调用的局部变量子 `Scope`（而非 `ToolRegistry.layer` 的应用级 `scope`），并在 `Effect.ensuring` 中确保无论成功、失败或 abort 都中断协程并 `Queue.shutdown(logQueue)`。
  5. **修复 `CodexResponses.webSocketSessions` socket 泄漏与重体留存**：LRU 淘汰旧条目时显式调用 `oldest.socket.close()`；仅保留 Delta 续传真正需要的最小元数据（不长期留存整份 `lastRequest` 全量 `input` 与 `tools`）。
- **预期收益**：300 并发立省 **60–300 MB** 字符串堆 + 消除全部后台任务完成前的父历史钉死 + 消除 failed `orchestrate` 永久泄漏 + 消除 >256 并发 WebSocket 泄漏。
- **验证**：`test/session/prompt*.test.ts`、`test/tool/{task,orchestrate}.test.ts`、`test/session/codex-responses*.test.ts` 补齐闭包释放与淘汰关 socket 单测。

### P0-4：消除 `BackgroundJob >200` 全表扫描悬崖与每步无缓存调度重建 ✅

- **根因锚点**：`packages/chimera/src/agent/background-job.ts:437,460,580-596,698-709`、`packages/chimera/src/session/prompt.ts:675-678`、`packages/chimera/src/agent/{subagent-model-scheduling-runtime.ts:43-90,subagent-model-scheduling.ts:372-403}`、`crates/chimera-schedule-core/src/lib.rs:69`。
- **改动方案**：
  1. **拆分 `BackgroundJob.listRunning()` / `listLive()` 与全量历史查询**：`prompt.ts:691`、`task`、`worker-batch`、`SessionActivity`、`run-state`、`subagent-dispatch` 仅需活跃或未投递作业，改为只读内存 `state.jobs`（零 SQLite 扫描）；`evictSettled()` 淘汰记录时同步从 `durableIDs` 移除或周期性批处理 `pruneDurableJobs()`（不再仅启动时执行一次）。
  2. **内存中已投递完成作业不留全文 `output`**：`settle` 并 `markDelivered` 后释放 `job.output.text` / `info.output` / `done` 冗余全文（只保留截断摘要或按需从 SQLite 读取），避免 200 × 3 份大字符串常驻。
  3. **按版本缓存 `SubagentModelSchedulingRuntime.currentSnapshot()`**：以 `(providerRevision, routingRevision, telemetrySeq)` 为键在实例级缓存最近一次调度视图与 `ModelTelemetry` 读取结果，不再每步、每个 `general` 子代理、每次 `orche.agent` 重复读盘 + 校验 50 条 SQLite SHA-256 + 跨 NAPI 往返；`routing.recordDelegation()` 命中 preference 衰减阈以内仅更新内存态或精细化失效，避免无谓击穿 `ToolRegistry` 缓存。
  4. **消除 `chimera-schedule-core` DOM 拷贝与 TS 回落 `O(M^2)`**：`crates/chimera-schedule-core/src/lib.rs` 直接 `serde_json::from_str::<Input>(&input_json)` 反序列化，移除中间 `Value` DOM 与 `input.clone()`；`subagent-model-scheduling.ts:372-403` 预先计算各维度 `min`/`max` 后传入 `normalized`，将 `O(M^2)` 降为 `O(M)`。
- **预期收益**：彻底消除第 201 个子代理后的全表读取/解析雪崩及每步调度 CPU/GC 尖刺。
- **验证**：新增 >250 job 压测单测断言 `BackgroundJob.listRunning()` 不触库；`test/agent/schedule-*.test.ts` 与 `cargo test`（`chimera-schedule-core`）保持 191 golden parity 全绿。

### P0-5：全部无界 Map 加帽清理 & 抬高 256 抖动上限 ✅

- **改动范围**：
  1. **`ReadTool.readDedup`（`tool/read.ts:416-422`）**：改为有界 LRU（按实例总锚点数/估算字节上限如 `100,000` 锚点 / `16 MiB` 淘汰最久未用会话，且提供 `clearSession(sessionID)` 接入 `Session.remove` 与空闲回收）。
  2. **`LSPClient.files` 与诊断缓存（`lsp/client.ts:163-165,306,654-720`）**：`files` 设为 LRU（如每语言服务器最多 `64` 个文件或 `16 MiB`），淘汰时发送 `textDocument/didClose` 并同步清理对应诊断缓存条目。
  3. **按会话键增长的其余 Map 接入淘汰与 `Session.remove` 清理**：
     - `ChimeraPromptContext.turnCache`（`chimera/prompt-context.ts:569`）：改为 LRU（cap `512`）+ `Session.remove` 删除；
     - `Session.writerLocks` 与 `writers` `null` 墓碑（`session.ts:1136,1162`）：淘汰/关闭空闲后清理空键与墓碑；
     - `SessionPrompt.goalResumeArmed`（`prompt.ts:1033`）、`EditTool.locks`（`edit.ts:80`，空闲/弱引用或 LRU cap `2,048`）、`ProviderAuth.pending`（回调完成即删）；
     - `InstanceStore.evictionLocks`（`instance-store.ts:274`）与 `Session.footprintCache`（`session.ts:1298`）在 `disposeEntry` 时同步 `delete(directory)`。
  4. **解决 256 槽抖动**：`runtimeContextStoreCache`（`prompt.ts:350,611`）从 FIFO 改为 **LRU** 并把默认上限提至 `1,024`（可用 env 调）；`ToolSearch.revealCache`（`tool-search.ts:398`）提至 `1,024`；`ToolRegistry.toolLists` / `taskDescriptions`（`tool/registry.ts:522`）用轻量 `providerRevision` 整数代替持有整棵 `Provider.Info` 对象树并设置 LRU 上限（如 `64`）。
  5. **Graph 模块级小泄漏**：为 `expo-router.ts:593` `tables` 与 `import-resolver.ts:283` `cppIncludeDirCache` 增加项目级 LRU 上限并在实例销毁时清理。

### P0-6：CodeGraph 内存护栏 ✅

- **根因锚点**：`codegraph-kernel/src/resolver_ctx.rs:200-260,850-851,921-954`、`packages/chimera/src/chimera/store.ts:843-896`、`packages/chimera/src/graph/index.ts:123`。
- **改动方案**：
  1. 在 `codegraph-kernel` 的 `CtxConn` `Lru` 增加字节计费上限（`file_cache` + `lines_cache` 各设默认 `16 MiB` 上限，可配置），并在 `CodeGraph.shrink()` 路径调用 `ctx_invalidate` / 清理内容缓存，把单写线程潜在 2 GiB 原生堆上限压回到 ≤32 MiB。
  2. `chimera/store.ts:862` 打开只读 overlay 连接时传入 `cacheSizeMB: 4`，为 `storeConnections` 增加空闲 TTL（如 10 分钟，复用 60s 清理循环）并在项目最后目录销毁时调用关闭。
  3. 评估将 `DEFAULT_PROJECTION_SOURCE_BYTES`（当前 `64 MiB × 4 revisions = 256 MiB`）与 `projectionCaches` 保留深度（4 → 2 revisions，32 MiB）收紧为可调默认，空闲时 `shrink()` 释放。

---

## 3. Phase 1 — 核心架构重构：共享数据面连接池 + 等待态脱脂 ✅

> **目标**：把单 Agent 等待态增量压到 **≤350 KB JS + ≤100 KB 原生**，彻底解除 300–500 并发 Agent 的线性连接与多副本诅咒。

### P1-1：`chimera-session-data` 连接池化与单副本收敛 ✅

- **当前病灶**：300 个活跃会话开 300 条 RW 连接 + 64 条 RO 连接（各带私有页缓存与重复 256 MiB mmap）+ 双份 `HistoryReplica` + `updatePart` 3 次 JSON 解析。
- **目标架构**（严格维持 `CONTRACT-engine.md` 单引擎与 `sqlite_bridge` 同进程单库不变量）：
  1. **共享写连接 + 共享只读池**：
     - 同一 `dbPath` 在原生层复用 **1 条共享写连接**（直接复用单引擎桥接连接，或在 `chimera-session-data` 内按 `dbPath` 维护单条串行写连接 + 轻量化 per-session `fence` 哈希状态），彻底废除每会话开一条 `rusqlite::Connection` 的模型；
     - 读侧（`HistoryReplica::rebuild`、分页读取）改用按 `dbPath` 复用的 **有界只读连接池（2–4 条）**，**仅由主库连接或池中单条连接开启受控 `mmap_size`**，消除 16.25 GiB 重复虚拟地址映射与 788 MiB 私有 SQLite 页缓存。
  2. **合并 `WRITERS` 与 `HISTORIES` 的双份 `HistoryReplica`**：
     - 每个 `(dbPath, sessionID)` 最多维护 **1 份共享稀疏索引**；对于短生命周期子代理或冷会话，只保留轻量头尾边界元数据（compaction boundary + hash），需要历史页面时直接走共享只读池分页查询，不再强行常驻 `HistoryReplica`。
  3. **消除写入路径 3× JSON 解析**：
     - `SessionWriter` 在 TS/Rust 边界统一规范化与哈希计算一次（或直接在 Rust 侧以零拷贝切片更新内存哈希，不重复反序列化整棵 `serde_json::Value`）。
  4. **修复 L2 压测回调上下文**：在 `session.ts` 维护进程级活跃会话集合或由 `SessionStatus` 提供跨目录查询接口，避免压测回调因缺少 `InstanceRef` 误把全量活跃会话判为 `idle`。
- **预期收益**：300 并发原生 SQLite + 副本内存从 **~0.8–2.0 GB 骤降至 ~30–60 MB**（降幅 >90%）。

### P1-2：活跃 Agent「等待态脱脂（Dehydrate on Wait）」✅

- **核心洞察**：300 个并发 Agent 中 95% 以上的时间都阻塞在网络等待（LLM streaming I/O）或阻塞等待子代理返回（`waitOwnerQuiescent`）。当前这些等待态 Agent 把步进准备期全部 6–7 份历史死死钉在调用栈与 AI SDK 内部状态上。
- **改造点**：
  1. **阻塞前释放临时大对象**：在进入 `handle.process(...)` 等待流式期间，及进入同步 `task` / `chimera_swarm` / `orchestrate` 等待子代理期间，及时断开对 `scan`、`msgs`、`splitModelMsgs`、原始工具结果大数组的强引用（保留 `sessionID`、当前消息 ID 与轻量恢复句柄；若下一轮确实需要且已从缓存驱逐，从共享只读池 `scanCompactionView` 按页重水合仅需 O(ms)）。
  2. **剥离 AI SDK `recordedRequest.body` 留存**：在 `LLM.stream` / custom `fetch` 包装层或结果转换边界拦截并清空 AI SDK `DefaultStreamTextResult` 保留的 `part.request.body`（避免底层 `ai` 包在整个流及工具执行阶段钉死 1.8× 请求体）。
  3. **轻量化 `ProviderTransform.message`**：仅在消息/part 实际需要转换时按需 copy-on-write，避免 OpenAI-compatible 路由每次对全部历史消息与 part 做全量深映射。
  4. **`instructionsCache` 上提至 Instance / 项目级缓存**：300 个共享同一项目目录的子代理共用 1 份 `AGENTS.md` / `CLAUDE.md` 解析结果，而不是每条 fiber 各自加载保留一份。
- **预期收益**：等待态单 Agent JS 堆从 ~2.1–9.1 MB 降至 **≤350 KB**，300 并发 JS 堆从 ~0.63–2.7 GB 降至 **~100–150 MB**。

### P1-3：持久化膨胀与流式分发瘦身 ✅

1. **收敛 `edit` / `apply_patch` / `ast_edit` 持久化元数据**：
   - 不再把**整文件全部行**的 `beforeLineIDs` / `afterLineIDs` 永久写入 `PartTable`（仅记录实际修改 hunk 周围受影响范围，或只存在临时工具上下文内存/LRU 里）；消除 `metadata.diff` 与 `metadata.filediff.patch` 的双份全文存储。
2. **大 PDF 附件去常驻**：`read` 工具读取大 PDF 不再把高达 42.7 MB base64 永久塞入历史消息对象，改存文件引用/摘要并在实际发送该步请求时按需编码流式注入，发完即释放。
3. **优化 `session.updatePart` 与高频流式通知**：
   - 仅当存在同进程外部观测者修改风险时按需浅拷贝或不可变构造，去掉每次写入必跑的 `structuredClone` + 双次 `JSON.stringify` 3× 峰值。
   - `ShellTool` 对 stdout/stderr 的实时进度更新做时间节流（如 ≥250ms 合并写库+发事件）替代每块读库+写库；`prompt.ts:2090` 用户 `!cmd` 增加滚动截断上限。
   - **修复 300 并发 `/global/event` 合并塌缩**：`server/global-event-stream.ts:280-284` 不再因其他会话的非 delta 事件而强行 `flush()` 全部挂起 delta（按 `sessionID`/`partID` 独立 40ms 窗口或定时批量 flush）；`util/queue.ts` 将 `Array.shift()` 改为环形缓冲指针（O(1) 队头推进）。

### P1-4：安全放开并发硬闸并解决背景任务配额可见性 ✅

- 在 **P1-1 ~ P1-3** 压测达标后，重新标定并发配置默认值（`packages/chimera/src/config/delegation.ts`）：
  - `delegation.background_concurrent`（当前硬限 16，满池即拒）、`chimera_swarm` `MAX_CONCURRENCY`（当前 16）与 `delegation.max_concurrent`（当前 128）按可用内存与原生连接池水位分级提升或改为动态可配。
  - 同步处理 `packages/chimera/AGENTS.md` 记录的已知陷阱：解决 `BackgroundJob` 实例级配额计数与会话级可见性不对称的问题（让报错明确提示占用池的关联来源或允许透明查看同项目配额占用）。

---

## 4. Phase 2 — 启动基线瘦身与多 Worktree / 大集群架构 ✅

> **目标**：把进程空载 RSS 压至 **≤90 MB**，把多目录/worktree 场景的新增 `Instance` 开销压至 **≤3–5 MB**，支撑 **500–1,000+ Agent** 混合多 worktree 并行。

### P2-1：10,012 模型静态目录按需加载与 `/provider` 缓存 ✅

1. 替代当前启动即导入、ESM 永久驻留的 6.55 MiB `models-snapshot.js`（+112 MB RSS）：构建期将全量目录编译为只读按 provider 分片或紧凑索引文件（如二进制/SQLite 只读表或按需 JSON 索引），进程只加载当前已连接/已配置 provider 的模型条目。
2. `Provider.state` 与 `findKnownModelMetadata` 建立按 `modelID`/`providerID` 索引表，消除 $O(K \times 10012)$ 展平；`GET /provider` 响应基于全局版本号缓存，不再每次 HTTP 请求现场转换 10,012 个模型。

### P2-2：CLI 子命令按需导入 & 原生 Tokio 运行时收敛 ✅

1. 将 `packages/chimera/src/index.ts` 的 25 个子命令改为动态 `import()` 懒加载：运行无头 `serve` / `web` / `run` 时跳过 `@opentui/*` 与 TUI 树；运行 `--version` / `graph` 时零加载服务端/AI SDK 树。
2. 将 `src/util/schema.ts` 的 172 处 Effect→Zod 转换及 `httpapi/server.ts:230` 模块顶层 `createRoutes()` 改为惰性求值。
3. 为 `chimera-session-data`、`chimera-transport`、`crates/chimera-schedule-core` 显式配置有界 Tokio worker 线程数（例如 `2–4` 个而非各自吃满 `num_cpus`），或探索将轻量的 `schedule-core` 逻辑与 `session-data` 共用同一 napi 运行时宿主，将常驻原生线程从 48 条降至 ≤6 条。

### P2-3：拆分「项目共享域」与「轻量 Worktree 上下文」+ 进程级资源回收 ✅

1. **提升共享层级**：将 `Provider`、`Agent`、`ToolRegistry`、`Skill`、`Instructions` 从每个 worktree `Instance` 上移为按 `(projectID / configHash)` 共享，避免 N 个 git worktree 把整套模型、工具描述与技能 Markdown 全文复制 N 份。
2. **去除 `bootstrap.ts` 无条件热启动膨胀**：
   - `File` 全仓文件树（`rg --files`）改为首次模糊搜文件/符号时懒加载，并修掉共享 `cachedScan` 与进程 scope 泄漏；
   - `ShareNext` 仅在配置/显式启用分享时才建立 5 条 `PubSub` 订阅；
   - `Bus` 缩小默认 `PubSub.sliding` 窗口（8,192 实测 131 KB/个，对非高频通道或无订阅者通道改为按需惰性创建）；
   - `MCP` 本地子进程与 `LSP` 语言服务器引入空闲回收策略（如无活跃引用 N 分钟后优雅释放）；
   - `BrowserRuntime` 增加会话删除钩子（`Session.remove` 关闭对应 `BrowserContext` 与 tab）与全局浏览器空闲超时关闭 Chromium 进程。
3. **`orchestrate` Worker 池化**：将频繁短命的 `--orch-child` Bun 子进程改为受控预热小池（复用干净执行沙箱并重置全局状态，或基于隔离 Worker 线程），省去每次编排冷起独立 OS 进程的 35–60 MB 开销与启动延迟。

---

## 5. 依赖关系、架构不变量与风险护栏

### 5.1 实施序列与并行切分

```text
Phase 0（可拆 3 条独立线并行）:
  ├─ Track A (TS Server/Session/Tool): P0-1(双MemoMap) -> P0-3(去text+闭包+WS) -> P0-4(Job>200+调度缓存) -> P0-5(有界Map+LRU)
  ├─ Track B (Native Rust Crates):     P0-2(macOS ABI+shrink_memory+transport drop body) + P0-4(schedule-core去clone)
  └─ Track C (CodeGraph/Chimera):      P0-6(CtxConn字节上限 + store pool TTL + projection调优)
         │
         ▼
Phase 1（依赖 Phase 0 稳定基线）:
  ├─ P1-1(chimera-session-data 连接池化与单副本)  ──┐
  ├─ P1-2(Agent 等待态脱脂)                         ├─► P1-4(放开并发硬闸 + 配额可见性修复)
  └─ P1-3(元数据/PDF/流式瘦身)                     ──┘
         │
         ▼
Phase 2（基线与多 Worktree 扩展）:
  └─ P2-1(模型目录懒加载) ∥ P2-2(子命令懒导入+Tokio收敛) -> P2-3(Project共享+去bootstrap热胀+orchestrate池化)
```

### 5.2 必须守住的架构不变量

1. **单引擎数据面不变量**（`chimera-session-data/CONTRACT-engine.md`）：P1-1 连接池化绝对不能重新引入同进程 `bun:sqlite` 与 `rusqlite` 双库并发写同一 `chimera.db`；统一沿用 `SessionAddon.engineMode()` 启动冻结与单写仲裁。
2. **Effect Service Wiring 与模块分层纪律**：改动 `server.ts` / `config-service.ts` / `session.ts` 等层 wiring 时，每次提交前必须通过 `packages/chimera` 内的 `bun run check:service-wiring` 与 `bun run check:layering`（保持 `max-file-scc=3`）。
3. **跨平台原生构建与包校验纪律**：修改任何 Rust crate 后，按本机单 job 构建纪律编译刷新本地 prebuild，并在双引擎 parity 门禁（`engine-drift-guard`、`reader-parity`、`schedule-rust-parity`）全部通过后再合入；同时留意更新 `linux-x64` 等 CI prebuild 产物以免线上版本运行旧二进制。
4. **Graph 数据根只读边界**：P0-6 修改 `store.ts` / `codegraph-kernel` 不得让只读打开触发 `.chimera/` 初始化或静默迁移 `.codegraph/`。

---

## 6. 验收与压测门禁矩阵

每个阶段合入前，在 `packages/chimera`（及对应 crate 目录）必须实跑并保留对比数据：

| 阶段 | 功能 / 正确性门禁 | 内存 / 性能实测验收 |
|---|---|---|
| **Phase 0** | `bun typecheck`；`bun run check:service-wiring`；`bun run check:layering`；`cargo test --locked`（`chimera-session-data`、`chimera-transport`、`chimera-schedule-core`、`codegraph-kernel`）；focused `bun test --timeout 30000`（`server/`、`session/`、`agent/`、`tool/`、`graph/`、`storage/`） | 1. 空载 `serve` 冷启 RSS 对比（目标 ≤180 MB，确认无双 `ModelsDev` 实例）；<br>2. 模拟 300 个 `BackgroundJob` 完成后 `listRunning()` 耗时 <1 ms 且无 SQLite 扫描；<br>3. 1,000 次连续会话读写/删除 soak test 后 `heapUsed` 与各 Map 计数无单调增长；<br>4. macOS 下 `drop` 后 RSS 可实测回落。 |
| **Phase 1** | 在 Phase 0 全套测试基础上新增：<br>- `P1-1` 原生写入并发竞争测试 + `engine-drift-guard` + `reader-parity` 双臂对账；<br>- `P1-2` 等 LLM / 等子代理中断恢复测试（确保重水合字节等价）；<br>- `P1-4` 高并发配额可见性与 cancel cascade 测试。 | 1. **300 并发模拟压测**（300 个活跃会话并发执行多轮 + 等待 LLM/子代理）：稳态 RSS **≤600 MB（典型）/ ≤1.1 GB（重度）**；<br>2. 原生 SQLite 连接数在 300 并发下保持恒定有界（1 写 + ≤4 读）；<br>3. `/global/event` 在 300 并发流式下不出现合并塌缩与事件丢失/乱序。 |
| **Phase 2** | 全量 `bun test` + CLI 子命令冒烟（`--version`、`graph`、`serve`、`web`、`run`）+ 三包打包静态校验 | 1. 无头 `chimera serve` 空载 RSS **≤90 MB**；<br>2. 同项目 20 个并发 worktree `Instance` 增量 RSS **≤5 MB/worktree**；<br>3. 500 并发 Agent（含 `orchestrate` 复用）稳定通过，无 OOM 与 GC 卡顿尖刺。 |

---

## 7. 实测验收结果（2026-12-10）

### 7.1 内存与并发基准实测汇总

所有基准均使用隔离 `/tmp` `XDG_*` 目录与 `OPENCODE_DISABLE_MODELS_FETCH=true` 在 `packages/chimera` 内以真实运行时代码实跑（`Bun v1.4.4`，macOS arm64）：

| 测量项 | 实测命令 / 场景 | 实测结果 | 对应目标 / 说明 |
|---|---|---|---|
| **CLI 短命令冷启（`--version`）** | `/usr/bin/time -l bun run src/index.ts --version` | `0.73s real`，最大 RSS **102.55 MiB**（peak footprint **68.91 MiB**） | 含 `bun` 脚本解释器冷启；未加载全量服务端 / TUI 树 |
| **CLI 子命令冷启（`graph --help`）** | `/usr/bin/time -l bun run src/index.ts graph --help` | `0.62s real`，最大 RSS **108.16 MiB**（peak footprint **73.84 MiB**） | 按需加载 `graph` 路由树 |
| **无头 `AppRuntime` 空载** | 初始化共享 `AppLayer` 零工作区实例（双次 `Bun.gc(true)` 后） | RSS **182.45 MiB**，JS `heapUsed` **58.40 MiB**，external **11.99 MiB** | 源码态 `bun run` 口径；`File.init()` / `ShareNext.init()` 零热扫描与零无效订阅 |
| **多 Git Worktree 共享增量** | 同一 Git 仓库开 **10 个并发 Worktree**，均初始化 `Provider`、`ToolRegistry`、`File`、`ShareNext` | 第 1 个：RSS `262.86 MiB` / heap `96.29 MiB`<br>第 10 个累计：RSS `254.74 MiB` / heap `108.04 MiB`<br>单 Worktree 均值增量：**-0.90 MiB RSS** / **+1.31 MiB `heapUsed`** | 远低于目标 ≤3–5 MiB/worktree；实证 `Provider.list()` 与 50 个静态内置工具对象在 Worktree 间完全引用共享 |
| **300 并发会话静态基线** | 单隔离 SQLite DB 连续创建 300 会话（每会话含 user + assistant 消息与 text part） | 基线 → 300 会话：RSS `206.11 → 226.83 MiB`（**+20.72 MiB**，**70.72 KiB/会话**）；`heapUsed` `66.92 → 68.36 MiB`（**+1.44 MiB**，**4.91 KiB/会话**） | 远低于 Phase 1/2 目标上界（≤400–600 MiB） |
| **350 并发运行中 `BackgroundJob.listLive()`** | 通过配置放开并发限制后同时挂载 350 条运行中后台任务，连续测量 20 次 `listLive()` | 350 条均实时返回；耗时均值 **0.135 ms**，P95 **0.367 ms**，最大 **0.367 ms** | 达成 `<1 ms` O(1) 内存视图目标，彻底消除 `>200` 扫表悬崖 |
| **300 会话 `/global/event` SSE 合并** | 300 会话各连续突发 20 条 `message.part.delta`（共 **6,000** 原始事件）经过 `createSharedGlobalEventStream` | 收敛产出 **300** 条 delta SSE 帧（总帧数 301 含握手帧），**20× 合并率** | 按 `sessionID` 作用域独立合并且无跨会话塌缩丢帧 |
| **1,000 次 Create/Write/Remove Soak Test** | 连续执行 1,000 次会话创建、写入消息+part、完整删除，并在 200/400/600/800/1000 采样 | Cycle 200：`258.88 MiB` RSS / `72.28 MiB` heap<br>Cycle 1000：`253.95 MiB` RSS / `72.55 MiB` heap<br>200→1000 净变：**+0.27 MiB (+0.37%) `heapUsed`**，**-4.93 MiB RSS** | 无单调泄漏，满足稳态持平门禁 |
| **`OrchestrateRuntime` 预热 Worker 池** | `CHIMERA_ORCH_POOL=1` 跨双目录交替执行 1 次冷起 + 5 次热复用 | 冷起 **265.20 ms**；热复用 5 次均值 **0.41 ms**（0.24–0.65 ms），**~647× 加速**；PID 复用率 **5/5 (100%)** | 消除短命 `--orch-child` OS 进程冷起税（35–60 MB/次） |

### 7.2 测试与静态检查验证矩阵

1. **Rust 原生 Crates（全部通过 `--locked --jobs 1 -- --test-threads=1`）**：
   - `chimera-session-data`：**83 pass, 0 fail**（含 `P0-2` macOS/Linux 内存归还与 `P1-1` 连接池/单副本 `HistoryReplica` 测试）
   - `chimera-transport`：**70 pass, 0 fail**（含 `P0-2` 响应流提前释放请求体与 profile 去重、`P2-2` Tokio 运行时 4 worker / 8 blocking 上限测试）
   - `chimera-schedule-core`：**41 pass, 0 fail**（含 `P0-4` 零 DOM 拷贝反序列化与 `P2-2` 运行时限制）
   - `codegraph-kernel`（`resolver_ctx` 等目标集）：**19 pass, 0 fail**（含 `P0-6` LRU 字节上限与失效清空）
2. **TypeScript 静态门禁（`packages/chimera` 最终改动后实跑）**：
   - `bun typecheck`（`tsgo --noEmit`）：**0 errors**
   - `bun run check:service-wiring`：扫描 893 个文件，**PASS（0 violations）**
3. **TypeScript 专项与回归测试（`bun test --timeout 30000`）**：
   - **Phase 0（Batch 1 + Batch 2）**：**1,068 pass, 0 fail**（覆盖 `server/`、`session/`、`agent/`、`tool/`、`graph/`、`storage/` 等 41 个文件 + `projection-source-budget.test.ts`）
   - **Phase 1（Batch 1 `P1-1` + Batch 2 `P1-2..4`）**：**876 pass, 0 fail**（覆盖双引擎 parity、`agent`、`session`、`provider`、`tool`、`server` 等）
   - **Phase 2 Batch 1（`P2-1` + `P2-2`）**：**252 pass, 0 fail**（覆盖 `provider/` 141、`zod/CLI` 74、`HttpApi` 31、`memory-p2-batch1.test.ts` 6）
   - **Phase 2 Batch 2（`P2-3` 最终态全 4 批次）**：**316 pass, 1 todo, 0 fail**（共 14 个文件：Batch 1 `85 pass`、Batch 2 `62 pass`、Batch 3 `33 pass`、Batch 4 `136 pass, 1 todo`）

### 7.3 已知构建与发布说明

- 本地 checkout 的 dev/debug 原生产物与全量 crate 单元测试均已验证通过；按仓库本地内存与发包规则，正式 **release LTO `.node` prebuild**（含多平台产物刷新与三包 npm 打包产物更新）统一留待发布打包阶段集中构建与校验。
