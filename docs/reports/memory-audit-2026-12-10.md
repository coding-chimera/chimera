# Chimera 内存占用深度审计报告（面向数百 Agent 并行架构）

- **审计日期**：2026-12-10
- **代码基线**：`cdf0634c0f`（`main`）
- **实测环境**：Bun `1.4.4`（macOS arm64），独立隔离 XDG 临时目录，`OPENCODE_DISABLE_MODELS_FETCH=1`，每步检查点显式执行 `Bun.gc(true)` 后读取 `process.memoryUsage()` 与 `bun:jsc` `heapStats()`
- **目标负载口径**：单 `chimera` Server 进程并发运行数百个 Agent 会话（以 `N = 300` 为基准），同时覆盖跨目录 / 多 worktree `Instance` 场景
- **配套改进计划**：[memory-optimization-plan.md](../plans/memory-optimization-plan.md)

---

## 1. 执行摘要与实测 / 估算总账

### 1.1 核心结论

Chimera 当前的内存模型是按「**少量重型交互会话**」演进而来的，尚不具备单进程支撑 **200–500 个并行 Agent** 的内存收敛能力：

1. **空载基线偏高且存在双 Runtime 翻倍 Bug**：单入口静态导入 847/892 个源码文件、常驻 10,012 模型目录（6.6 MiB JS 对象字面量）、以及默认 `effect-httpapi` 服务端在 `listenHttpApi` 传入独立 `Layer.makeMemoMapUnsafe()`，导致全部 ~55 个服务、模型缓存与实例管理协程在进程内**完整构造两遍**，空载启动即占 **250–350 MB RSS**。
2. **原生 SQLite 连接 1:1 膨胀与 64 槽抖动悬崖**：`Session.writers` 在会话 `busy` 时跳过 `cap = 32` 淘汰逻辑，300 个并发 Agent 会同时打开 **300 条独立可写 `rusqlite::Connection`**（~630 MiB 纯 SQLite 私有页缓存）并各持一份 `HistoryReplica`；而 `SessionDataPlane.histories` 固定 `cap = 64` 仅以在调帧 `active === 0` 淘汰，正在等 LLM I/O 的会话被不断踢出再在 `spawn_blocking` 重建（且重建中豁免淘汰导致突发高达 236–300 条并发只读连接），加之 macOS `malloc_zone_pressure_relief` 存在缺参 ABI UB 且全链路零 `PRAGMA shrink_memory`。
3. **单 Agent 等待态 JS 堆 6–7 份副本（~8.6× 放大）与闭包泄漏**：`SessionPrompt.runLoop` 在等 LLM 流式响应及阻塞等待子代理期间，堆上同时钉住 6–7 份完整对话历史（含纯浪费的 `historyPrefixCache.text`、AI SDK `DefaultStreamTextResult.recordedRequest.body`、Codex WebSocket `lastRequest`、以及 `ctx.extra.readDedupMessages` 全量快照），且后台 `task`/`orchestrate` 通知协程直接闭包捕获 `ctx`，导致父会话进入 idle 后仍长期钉住整份历史。
4. **长跑无界泄漏与 >200 任务悬崖**：`ReadTool.readDedup`、`LSPClient.files`、`ChimeraPromptContext.turnCache`、`ToolRegistry.toolLists`、`Session.writerLocks`、`EditTool.locks` 等结构永不淘汰；`BackgroundJob.list()` 在累计完成超过 200 个子代理后每次调用退化为全表扫描 + 全量 `JSON.parse`；`SubagentModelSchedulingRuntime.currentSnapshot()` 在每次委派代理每步无缓存重建并经 NAPI 深拷贝整棵 JSON DOM。

### 1.2 Bun 1.4.4 实测基线与增量剖面

> 以下数据为隔离目录冷启动实测（`OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_FILEWATCHER=1`、无外部 MCP/LSP/CodeGraph 索引）。

| 测量节点 | RSS | JS Heap (`heapUsed`) | External (`ext`) | 对象数 (`objectCount`) | 增量归因 |
|---|---:|---:|---:|---:|---|
| `00` 空 Bun 进程 | 32.4–35.4 MB | 6.7 MB | 1.4 MB | 75,036 | Bun + JSC 运行时基线 |
| `01` + `effect` / `zod` / `hono` / `ai` / `drizzle` | 44.8 MB | 14.6 MB | 3.0 MB | 177,268 | 核心框架本身很轻（RSS 仅 +10 MB） |
| `02` + `models-snapshot.js`（6.55 MiB） | **93.0 MB** | 28.1 MB | 10.0 MB | 325,414 | 仅 ESM 解析 10,012 模型即 **+48.2 MB RSS**（+13.5 MB Heap），且 ESM 缓存永不释放 |
| `03` + `AppRuntime` 静态全图（无 `ModelsDev.get()`） | 166.7–179.9 MB | 56.8 MB | 9.7 MB | 860,517 | 静态可达 847/892 文件；独立测得 `@modelcontextprotocol/sdk` +8.8 MB、`playwright-core` +25.2 MB（好在已懒加载）、`@ai-sdk/*` 家族合计 ~+35 MB |
| `04` + `ModelsDev.get()`（329 provider / 10,012 model） | **231.9 MB** | 81.7 MB | 19.3 MB | 1,148,659 | 归一化全量模型目录再 **+65.2 MB RSS / +24.9 MB Heap** |
| `05` + 启动 1 个空目录 `Instance`（零会话） | **251.3–311.5 MB** | 87.5–91.8 MB | 22.5–23.8 MB | 1,205,060 | 13 个热启动服务 + 9 内置插件 + 8 个 `PubSub(8192)` + `Provider.state` |
| `06` + 连续加载 10 个空目录后 `InstanceStore.disposeAll()` | 298.8 MB → **283.0 MB** | 108.5 → **97.0 MB** | 28.0 → **28.1 MB** | 1,221,520 | 全部实例销毁 + `Bun.gc(true)` 后仍比启动前净留 **+51.1 MB RSS / +15.3 MB Heap** 棘轮 |
| `07` + 单实例写入 64 个极小会话（20 轮 / 共 80 KB/会话 ≈ 5 MB 原始文本） | **314.6 MB** | 90.3 MB | 25.0 MB | 1,171,657 | JS Heap 仅增 +1.9 MB，**原生 RSS 暴涨 +77.2 MB**（~1.2 MB/会话，恰好触及 `HISTORIES` `cap = 64` 截断点） |
| `08` + 模拟 300 并发会话载荷（40 msg/会话、`MessageV2` + `ModelMessage` + HTTP `JSON.stringify`）脱离作用域并 `Bun.gc(true)` | 144.7 → **127.3 MB** | 72.5 → **31.7 MB** | 33.0 → **6.8 MB** | 805,155 → 422,826 | 纯 JS 会话数据在脱离引用后可被 GC，但原生 RSS 仍留 +26.2 MB 页面未归还 OS |

### 1.3 `N = 300` 并发 Agent 单进程内存账单（估算合成）

> 口径假设：16 核机器，单活跃 `Instance`（或少量目录），开启原生 `chimera-session-data`；**典型会话**为未压缩窗口 `H = 200 KB`、已读 `R = 1,500` 行、`body = 200 KB`；**重度会话**为 `H = 1 MB`、`R = 10,000` 行、`body = 1 MB`。

| 内存组成部分 | 典型场景（`N = 300`） | 重度场景（`N = 300`） | 伸缩特征与主导文件 |
|---|---:|---:|---|
| 进程静态基线 + 双 MemoMap 翻倍（含 2× `ModelsDev`） | 300–450 MB | 300–450 MB | `O(1)` 但存在 2× 翻倍 Bug（`server.ts:292`） |
| 原生 `SessionWriter`（300 条独立 RW 连接 + 300 份稀疏副本） | ~650 MB | ~960 MB | `busy` 绕过 `cap = 32`（`session.ts:1214`） |
| 原生 `HISTORIES`（64 条 RO 连接 + 64 份副本） | ~146 MB | ~211 MB | 固定 `cap = 64`（`data-plane.ts:377`），>64 持续抖动 |
| 共享 `chimera.db` `mmap_size`（计入 RSS） | ≤256 MB *(16.25 GB VMA)* | ≤256 MB *(16.25 GB VMA)* | 1 主库 + 64 读连接各映射 256 MiB |
| 300 个活跃/等待态 Agent 的 JS 堆副本（~8.6× `H` + 工具 schema） | **~630 MB** | **~2.70 GB** | 6–7 份完整历史（`prompt.ts` / `llm.ts` / `ai`） |
| `chimera-transport`（开启时：`RequestPlan.body` 钉死 + `ByteQueue` + TLS 池） | ~90–160 MB | ~350–420 MB | `request.rs:536, 652-774` + `buffer.rs:20` |
| 长跑无界泄漏（`ReadTool.readDedup` 等，随累计会话递增） | ~54 MB *(随历史会话递增)* | ~360 MB *(随历史会话递增)* | `tool/read.ts:416` 等无上限 Map |
| 瞬时突发峰值（`HISTORIES` 抖动重建 + `scheduleView` + `updatePart` 3×） | +0.3–0.8 GB | +0.5–1.5 GB | `data-plane.ts:402` + `napi.rs:64` + `session.ts:1445` |
| CodeGraph + 审计存储（单活跃项目，若开启） | +110–350 MB | +350 MB – 2+ GB | `provenance.ts` + `store.ts` + `resolver_ctx.rs` |
| **进程总 RSS 量级（不含独立子进程）** | **~2.0 – 3.2 GB** | **~5.0 – 8.5+ GB** | **16 GiB 物理内存极易触顶与频繁 GC/换页** |

---

## 2. 原生数据面与 SQLite 层深度剖析

涉及目录：`chimera-session-data/src/`、`chimera-transport/src/`、`crates/chimera-schedule-core/src/`、`packages/chimera/src/storage/`、`packages/chimera/src/session/{session.ts,data-plane.ts}`。

> 三个原生 Rust crate 均未声明自定义 `#[global_allocator]`，全部分配走 OS C 分配器（macOS `libmalloc` / Linux `glibc malloc`），而 JS/Bun 对象走 `mimalloc` / JSC 堆。捆绑 `libsqlite3-sys 0.38.2` 编译期默认 `page_size = 4096`、`cache_size = -2000` KiB（≈ **1.95 MiB**）、`mmap_size = 0`、`temp_store = 1 (FILE)`、`wal_autocheckpoint = 1000` 页、`rusqlite` 默认 `StatementCache` 上限 = **16**。

### 2.1 全仓 SQLite 连接与 PRAGMA 清单

| # | 连接角色 | 打开位置（`file:line`） | 数量上限 | 显式设置的 PRAGMA | 未设置而回落的值 | Stmt 缓存 |
|---|---|---|---|---|---|---|
| 1 | **主库 `chimera.db`**（native 模式走 `sqlite_bridge`，否则 `bun:sqlite` / `node:sqlite`） | `packages/chimera/src/storage/db.ts:180-186`、`db.bun.ts:68-71`、`db-bridge.ts:378-388`、`chimera-session-data/src/sqlite_bridge.rs:281-285,600` | **1** 进程单例 | `WAL`、`NORMAL`、`busy_timeout=5000`、`cache_size=-16000`（**15.6 MiB**）、`mmap_size=268435456`（**256 MiB**）、`foreign_keys=ON`、`journal_size_limit=64 MiB`、5 分钟 PASSIVE checkpoint | `temp_store=FILE`、`wal_autocheckpoint=1000` | LRU **256**（`sqlite_bridge.rs:85`） |
| 1a | *一次性 JSON 迁移*（直接修改主库句柄） | `packages/chimera/src/storage/json-migration.ts:48-51` | 复用主库 | `synchronous=OFF`、`cache_size=10000`（**~39.1 MiB**）、`temp_store=MEMORY`，**迁移后从不还原** | — | 同上 |
| 2 | **`chimera-session-data` `SessionWriter`**（RW 打开 `chimera.db`） | `chimera-session-data/src/writer.rs:98-104`、`lib.rs:362-383`、`packages/chimera/src/session/session.ts:1262` | 名义 cap **32**（`CHIMERA_SESSION_WRITER_CAP`），**`busy` 时绕过到 `N`（如 300）** | `WAL`、`NORMAL`、`busy_timeout=5000`、`foreign_keys=ON` | `cache_size=-2000`（**1.95 MiB**）、`mmap_size=0`、`journal_size_limit=-1` | 16（未使用 `prepare_cached`） |
| 3 | **`chimera-session-data` `HistoryReplica` 常驻只读**（RO 打开 `chimera.db`） | `chimera-session-data/src/history.rs:574-595` | cap **64**（`CHIMERA_SESSION_HISTORY_CAP`）；压测降容至 **8** | **仅设 `mmap_size=268435456`（256 MiB）**（`history.rs:11,589`） | `cache_size=-2000`（**1.95 MiB**）、`busy_timeout=0` | **16**（`prepare_cached`） |
| 3a | **`HistoryReplica::rebuild` 临时连接**（RO 打开 `chimera.db`） | `chimera-session-data/src/history.rs:1104` | 突发可达 **236–300** 条并发 | **无** | `cache_size=-2000`（**1.95 MiB**）、`mmap_size=0` | 临时 `prepare` |
| 4 | **`model-telemetry`** | `packages/chimera/src/agent/model-telemetry.ts:16,1344,1478,1703` | **0 额外连接** | 复用主库 `Database.use` / `transaction` | — | — |
| 5 | **CodeGraph RW `ProjectGraphState`**（`.chimera/codegraph.db`） | `packages/chimera/src/graph/db/index.ts:109-128,246`、`chimera/provenance.ts:245` | LRU **32**（10 分钟空闲 TTL） | `busy_timeout=5000`、`fk=ON`、`cache_size=-16384`（**16 MiB**）、`mmap_size=32 MiB`、`WAL`、`NORMAL`、`journal_size_limit=64 MiB` | `wal_autocheckpoint=1000` | `QueryBuilder.stmts`（~39 条） |
| 5a | **CodeGraph `checkpointConn` 边车** | `packages/chimera/src/graph/db/index.ts:150,583-589` | ≤1 / RW 图库 | `busy_timeout=5000` | `cache_size=-2000`（**1.95 MiB**） | 临时 |
| 6 | **CodeGraph RO 连接池** | `packages/chimera/src/chimera/read-only-pool.ts:95-99,138-140` | **4 / 项目**（60s 空闲 TTL） | `cache_size=-4096`（**4 MiB**）、`mmap_size=32 MiB`、`query_only=ON` | `page_size=4096` | `QueryBuilder.stmts` |
| 7 | **Chimera Overlay Store 连接池** | `packages/chimera/src/chimera/store.ts:843-876` | LRU **16**（`ro\|rw` + path，**无空闲 TTL**） | **未传 `cacheSizeMB: 4`**（`store.ts:862`），每条吃满 **16 MiB cache + 32 MiB mmap** | 同 #5 | `WeakMap` 缓存 |
| 8 | **`codegraph-kernel` `StoreConn` & `CtxConn`**（Rust） | `codegraph-kernel/src/store.rs:1176-1198`、`resolver_ctx.rs:819-855` | 1+1 / 活跃可写图 | `busy_timeout=5000`、`fk=ON`、`WAL`、`NORMAL` | `cache_size=-2000`（**1.95 MiB**）、`mmap_size=0` | **16** + `CtxConn` 9 个 LRU 缓存 |

### 2.2 四大原生层内存问题

1. **每活跃会话 1 条私有写连接 + `busy` 绕过 `cap = 32` + L2 压测雪崩**
   - 每个 `SessionWriter`（`chimera-session-data/src/writer.rs:90, 100`）都持有独立 `rusqlite::Connection`，即使没有设置大 `cache_size`，SQLite 默认 `-2000 KiB` 页缓存 + lookaside + pager/WAL 元数据也占 **~2.1 MiB 绝对私有匿名内存**。
   - `enforceWriterCap`（`packages/chimera/src/session/session.ts:1196-1223`）在 L1214 跳过所有非空闲会话（`if (current.type !== "idle") continue`）。**300 个并发活跃 Agent 会把 300 条 RW 连接全部钉在内存里（仅 SQLite 页缓存就 ~630 MiB），而 SQLite WAL 写入本质是全局串行的，没有任何吞吐收益。**
   - **L2 压测回调 Bug**：`InstanceStore` 触发 L2 内存修剪（`instance-store.ts:591-592` → `session.ts:1346-1354`）时，作用域内没有 `InstanceRef`，`status.get()` 抛错并降级为 `{ type: "idle" }`（`session.ts:1212-1214`），直接把 300 个活跃 writer 瞬间裁到 4 个；下一轮 296 个会话各自在 **JS 主线程同步执行 `writerNew`** 重建连接并全表扫描 `HistoryReplica::rebuild`。
2. **`HISTORIES` 64 槽抖动 + 并发重建风暴 + 2× 副本 + 3× JSON 解析**
   - `HISTORIES`（`packages/chimera/src/session/data-plane.ts:364-411`）硬限 `cap = 64` 且只检查 `entry.active === 0 && entry.rebuilding === undefined`。300 个并发会话中正在等 LLM I/O 的会话因 `active === 0` 不断被淘汰；紧接着每次 `updateMessage` / `updatePart`（`session.ts:1433, 1475`）又触发 `historyRebuild` 在 Tokio `spawn_blocking` 线程池重开 RO SQLite 连接并全表扫描哈希。因 `rebuilding !== undefined` 豁免淘汰（`data-plane.ts:402`），突发写入可同时冲出 **236–300 条并发重建连接**。
   - 每条常驻 `HistoryReplica`（`history.rs:589`）额外开启 `PRAGMA mmap_size = 256 MiB`。虽然物理页框与主库共享（≤256 MiB，计入进程 RSS），但虚拟地址空间达到 **`65 × 256 MiB = 16.25 GiB VMA`**（4 KiB 页 Linux 下光内核页表就占 ~32 MiB）。
   - **副本重复与 CPU/堆抖动**：每个活跃会话同时在 `SessionWriter.replica`（`writer.rs:92`）和 `HISTORIES`（`lib.rs:206`）保存 **2 份稀疏 `HistoryReplica`**（约 75 KiB / 40 msg 会话，1.1 MiB / 500 msg 会话）；单次 `updatePart` 经过 3 次 `serde_json::from_str::<Value>` + `canonical_json` 分配来计算 SHA-256；`project_sparse_compacted`（`history.rs:1006`）每 50 条消息分页还对已累积 `Vec<Value>` 执行一次 `.clone()`。
3. **macOS `malloc_zone_pressure_relief` 缺参 ABI UB + 零 `PRAGMA shrink_memory`**
   - `chimera-session-data/src/lib.rs:742-754` 声明：
     ```rust
     fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void);
     malloc_zone_pressure_relief(malloc_default_zone());
     ```
     Apple `<malloc/malloc.h>` 实际签名为 `size_t malloc_zone_pressure_relief(malloc_zone_t *zone, size_t goal)`（`goal = 0` 才表示尽可能释放）。缺第 2 参数属于未定义行为，`x1`/`rsi` 寄存器的残留值会让释放逻辑静默失效。
   - 同时，主库（`db.ts`）与 `chimera-session-data` 从未调用 `PRAGMA shrink_memory` / `sqlite3_db_release_memory`，所有未关闭连接的 `pcache1` 与 lookaside 永不回吐；加上 `spawn_blocking` 多线程分配造成 C heap chunk 碎片化，少量长期存活的 `BTreeMap` 节点即可钉住整块 arena。
4. **`chimera-transport` 钉死已发请求体 + 三套独立 Tokio 运行时**
   - 开启 `experimental.rust_transport` 时，`chimera-transport/src/request.rs:536` 在构造 reqwest 请求时 `body.clone()`（瞬时 2×），而 `run_inner`（`request.rs:652-774`）在进入 `while let Some(item) = stream.next().await` 前**从未 `drop(current)`**，导致 300 条并发 SSE 流会把 **60–300 MiB 早已发完的 prompt 请求体**钉在 Rust 堆里直至流结束（另加 `256 KiB × 300 = 75 MiB` `ByteQueue` 环形缓冲与每连接高达 512 个 idle TLS socket）。`profile.rs:68` 的全局 `PROFILES` `Vec` 只增不删，在多 Instance 重载时持续追加。
   - **三份 Tokio 运行时并行常驻**：`chimera-session-data`、`chimera-transport`、`crates/chimera-schedule-core` 三个 `.node` cdylib 各自初始化独立多核 Tokio 运行时（16 核机器上合计 **48 个常驻 worker 线程** + 3 套上限 512 的阻塞池，仅栈虚拟内存即 ~96 MiB）。
5. **`chimera-schedule-core` NAPI 6 阶段 JSON/DOM 拷贝放大**
   - `crates/chimera-schedule-core/src/napi.rs:64-99` 与 `lib.rs:68-74` 执行：`JS JSON.stringify` → NAPI `String` → `serde_json::from_str::<Value>`（`preserve_order` `IndexMap`）→ **`serde_json::from_value(input.clone())` 全棵 `Value` DOM 深拷贝** → 反序列化业务结构 → 回转 `Value` → `serde_json::to_string` → NAPI `String` → `JS JSON.parse`，单次调用产生 **10–15× 输入体积**的瞬时堆抖动。

### 2.3 原生层 `1 / 50 / 300` 并发内存对照表（不含 JS 堆与 CodeGraph）

| 原生内存项 | 1 Agent | 50 Agents | 300 Agents |
|---|---:|---:|---:|
| 固定底座（主 DB 私有缓存 + 3× Tokio 48 线程 + `.node` 镜像 + TLS 配置） | ~38 MiB | ~38 MiB | ~38 MiB |
| `SessionWriter` SQLite 私有页缓存（~2.1 MiB/条，busy 绕过 cap=32） | 2.1 MiB | 105 MiB | **630 MiB** |
| `SessionWriter` 稀疏 `HistoryReplica`（75 KiB – 1.1 MiB/条） | 0.1–1.1 MiB | 3.8–55 MiB | **22.5–330 MiB** |
| `HISTORIES` RO SQLite 缓存 + Stmt（~2.2 MiB/条，cap=64） | 2.2 MiB | 110 MiB | 141 MiB |
| `HISTORIES` 稀疏 `HistoryReplica`（cap=64） | 0.1–1.1 MiB | 3.8–55 MiB | 4.8–70 MiB |
| `chimera-transport`（若开启：`ByteQueue` + 钉死 `RequestPlan.body` + TLS/h2） | 0.6–1.4 MiB | 28–68 MiB | **160–418 MiB** |
| **稳态私有原生小计（transport 开 / 关）** | **43–46 MiB** | **289–431 / 261–363 MiB** | **~1.00–1.63 GiB / 0.84–1.21 GiB** |
| 共享 `mmap_size` 文件页（计入 RSS） | ≤256 MiB | ≤256 MiB | ≤256 MiB *(16.25 GiB VMA)* |
| 突发重建与序列化峰值增量（`HISTORIES` 抖动 + `send()` clone + `scheduleView`） | +1–5 MiB | +15–120 MiB | **+0.5–1.5 GiB** |

---

## 3. 会话循环、活跃 Agent JS 堆与工具执行层

涉及目录：`packages/chimera/src/session/`、`packages/chimera/src/tool/`。

### 3.1 单个活跃 / 等待态 Agent 的 6–7 份并发历史副本

在 `SessionPrompt.runLoop`（`packages/chimera/src/session/prompt.ts:3181-3542`）中，无论 Agent 处于 **等待 LLM 流式返回**（`yield* handle.process(...)`, L3535）还是 **同步工具阻塞等待子代理**（`task` / `chimera_swarm` / `orchestrate` → `waitOwnerQuiescent`），外层循环帧与工具作用域都在堆上存活，导致 **6–7 份完整对话历史同时驻留（按 JSON 原文 `H` 计约 8.6× JS 堆，步进发包瞬时达 ~11.6×）**：

| # | 堆上存活副本 | 持有位置（`file:line`） | 等 LLM 时存活 | 等子代理时存活 | 典型放大倍数（相对 `H`） |
|---|---|---|---|---|---|
| 1 | `scan.messages` 与 `msgs`（`MessageV2.WithParts[]`） | `prompt.ts:3190-3191`（远端压缩 text 分支 L3218 覆盖 `msgs` 但 `scan` 仍钉住首份）+ L1312 工具闭包 | 是 | 是 | ~2.2× `H` |
| 2 | `historyPrefixCache.modelMsgs` + `splitModelMsgs.current` | `prompt.ts:289, 3181, 3493` | 是 | 是 | ~1.8× `H` |
| 3 | **`historyPrefixCache.text`**（完整 `JSON.stringify(history)`） | `prompt.ts:260, 286, 290`（仅给 `prompt-stats.ts:113,123` 算 `.length` 与 `Buffer.byteLength`） | 是 | 是 | **1.0× `H`（纯浪费，N=300 浪费 60–300 MB）** |
| 4 | `LLM.run` `messages` + 系统提示词数组 | `llm.ts:350-378, 826-841` | 是 | 是 | 共享引用 + ~0.1 MB |
| 5 | `ProviderTransform.message` 克隆消息数组 | `llm.ts:835` → `transform.ts:63, 511-557`（`sdkKey !== providerID` 时全量重建每条消息与 part） | 是 | 是 | ~1.8× `H` |
| 6 | AI SDK `DefaultStreamTextResult.recordedRequest.body` / Codex `body` | `node_modules/ai/dist/index.mjs:6583,6703`（`streamText` 在流与全部工具期间钉死 `part.request`）+ `codex-responses.ts:228-261` | 是 | 是 | ~1.8× `H` |
| 7 | 瞬时发包：`JSON.stringify(body)` + `UIMessage[]` 中间数组 + `PromptStats` | `message-v2.ts:848-1151`、`prompt-stats.ts:112-118`、`compaction.ts:527` | 发包峰值 | 否 | 瞬时 +3.0× `H` |

**跨状态单 Agent JS 堆占用公式**（`H` = 窗口 JSON 大小，`S` = system/instructions ≈ 50 KB，`T` = tool schemas ≈ 200 KB，`R` = `readDedup` 已读行数 × ~120 B）：

| Agent 生命周期状态 | 公式 | 典型 Agent（`H=200 KB, R=1,500`） | 重度 Agent（`H=1 MB, R=10,000`） |
|---|---|---:|---:|
| 步进构造 / 发包瞬时峰值 | `~11.6H + S + T` | ~2.7 MB | ~12.0 MB |
| 阻塞等待 LLM 流式返回 | `~8.6H + S + T` | **~2.1 MB** | **~9.0 MB** |
| 前台阻塞等待子代理完成（`waitOwnerQuiescent`） | `~8.6H + S + T + 0.1 MB` | **~2.2 MB**（不含子代理自身） | **~9.1 MB**（不含子代理自身） |
| 父已 idle 但后台 `task`/`orchestrate` 未结束 *(闭包泄漏)* | `~2.2H`（`orchestrate` 另含 `T`） | ~0.44 MB（本应为 0） | ~2.2 MB（本应为 0） |
| 完全 idle *(无界 Map 残留)* | `120B × R + ~5 KB` | ~0.19 MB 永久残留 | ~1.21 MB 永久残留 |

### 3.2 关键泄漏与工具 / 流式放大点

1. **`ctx.extra.readDedupMessages` 击穿消息裁剪 + 后台闭包捕获（`prompt.ts:1312`）**：
   - `toolContextMessages(messages)`（`prompt.ts:1295`）专门把传入工具的 `ctx.messages` 精简为文件读取记录，但 L1312 又把完整未裁剪的 `readDedupMessages: messages` 塞进 `ctx.extra`，所有工具的 `execute` 闭包随之钉住整份 `msgs`。
   - 后台 `task`（`src/tool/task.ts:362-402, 488`）和后台 `orchestrate`（`src/tool/orchestrate.ts:344-362`）的通知协程仅仅为了读取 `ctx.sessionID` 而直接闭包捕获整个 `ctx`，导致父会话即使已结束进入 idle，整份 `msgs` 仍被钉死到所有后台任务完成。
2. **前台 `orchestrate` `logPublisher` 协程永久泄漏（`src/tool/orchestrate.ts:189, 241-252, 381-383`）**：
   - `scope` 取自应用级 `ToolRegistry.layer` 作用域（L189）；`logPublisher` fork 到该永久 scope 后（L249），`Fiber.interrupt(logPublisher)`（L383）没有包裹在 `Effect.ensuring` 中。一旦 `program` 抛错或被中断，`logPublisher` 永久卡死在 `Queue.take(logQueue)`（L245），永久泄漏 `ctx`（含整份父 `msgs`）、`progress`、`logs` 与 `params.code`。
3. **每步重建 ~50 个工具包装与深拷贝 JSON Schema（`prompt.ts:1399-1463`、`transform.ts:1437-1529`）**：
   - 每个 Agent 的每一步都循环重建全部工具 wrapper（含 MCP 工具）；在 Gemini / Kimi 等模型上深拷贝全部 ~50 个 JSON Schema，且即便已通过 `tool_search` 延迟披露的工具仍会在每步被转换并存入 `deferredSchemas` 挂在 `nativeToolSearch` 上；`instructionsCache`（`AGENTS.md` 等，~15–80 KB）按会话 fiber 缓存，300 并发复制 300 份。
4. **持久化消息 / 元数据滚雪球**：
   - **`edit` 工具**（`src/tool/edit.ts:437-443, 508-514`）：每次编辑把**整文件每一行**的 `beforeLineIDs` 与 `afterLineIDs` 以及两份完整 diff（`metadata.diff` + `metadata.filediff.patch`）永久写入 `PartTable`；`apply_patch.ts:206-214` 与 `ast_edit.ts:2347-2406` 同样双写 diff。
   - **`read` 大 PDF**（`src/tool/read.ts:28, 689`）：图片会在 `processor.ts:704` 被压缩，但最大 32 MiB 的 PDF 以 **~42.7 MiB base64** 永久留在 `attachments`，再乘以 6 份历史副本，仅 10 个并发读大 PDF 的 Agent 即可拉高 **1–2.5 GB**。
   - **`session.updatePart` 3× 峰值 + `shell` 高频写库 + `!cmd` 无界累加**：`session.updatePart`（`session.ts:1445-1489`）每写必做 `structuredClone(part)` + 2× `JSON.stringify`；`shell.ts:545-571` 对每个 stdout/stderr 数据块读库+写库+发 Bus（携带最高 30 KB `last`）；`prompt.ts:2090, 2140-2144` 用户 `!cmd` 走 `output += chunk` 无上限增长；启用 `memory` 时 `processor.ts:911-929` 每 token 做 $O(T^2)$ 拼接；AI SDK 内部 `DefaultStreamTextResult` 仍对每个 token 执行 `activeText.text += part.text` 并累积全量 `recordedContent`。

---

## 4. 多代理编排、调度开销与无界泄漏 / 并发悬崖清单

涉及目录：`packages/chimera/src/agent/`、`packages/chimera/src/orchestrate/`、`packages/chimera/src/tool/{task,swarm,orchestrate}.ts`。

### 4.1 `BackgroundJob.list()` >200 任务悬崖

- `BackgroundJob`（`packages/chimera/src/agent/background-job.ts:437, 460, 472, 580-596, 698-709`）内存只淘汰已投递完成任务超过 `DEFAULT_SETTLED_LIVE_MAX = 200` 的条目，但**从未从 `durableIDs` 集合移除已淘汰 ID**，且 `pruneDurableJobs()`（上限 500 行）**仅在实例启动时跑一次**（L460）。
- **第 201 个子代理被淘汰后，`Array.from(known).every((id) => liveIDs.has(id))`（L591）永久为 `false`**。此后每次 `list()`——包括**每个 Agent 每一步 LLM 循环**（`prompt.ts:691`）、每次 `task`/`swarm` 前置检查、`SessionActivity` 检查、`waitOwnerQuiescent` 30 秒唤醒——都会触发 `SELECT * FROM background_job` 并对历史每一行完整 `JSON.parse(row.data)`（每行内含未截断的完整 `<task_result>` 输出）。
- 内存中本身也保留最多 200 个已完成 + 全部未投递任务的三份 `output` 引用（`info.output`、`job.output.text`、`done` `Deferred`），且每次状态变更全量 `new Map(jobs)` 拷贝。

### 4.2 每步零缓存的模型调度全量重建与 `orchestrate` 进程开销

1. **零缓存调度重建**：`general` 子代理默认拥有 `task: "allow"`（`agent.ts:173`），因此在深度 `< 3` 时**所有 root 与 `general` 子代理的每一步**都在 `prompt.ts:675-678`（以及每次 `orche.agent({ workload })`、`task`、`chimera_swarm`）直接调用无缓存的 `scheduling.currentSnapshot()`（`subagent-model-scheduling-runtime.ts:43-90`）：
   - 对全部可用路由做 3 遍对象/variants 克隆；
   - 读盘解析并校验 `subagent-routing.json`；
   - 同步查询 SQLite `ModelTelemetry.read(50)` 并逐行做 `canonicalJson` + SHA-256 校验（`model-telemetry.ts:1218-1246`）；
   - `JSON.stringify` 经 NAPI 传入 `chimera-schedule-core` 做双次 DOM 转换再 `JSON.parse` 返回（TS fallback 路径 `subagent-model-scheduling.ts:372-403` 更是 `O(M^2)` 扩展运算）。
   - 同时，`task`/`swarm` 派发调 `routing.recordDelegation()` 会递增 `revision`，顺带把 `ToolRegistry.toolLists` / `taskDescriptions` 缓存全部击穿失效。
2. **`orchestrate` 进程模型与批处理放大**：
   - 每次调用 `orchestrate` 都会冷起 1 个独立 Bun OS 进程（`--orch-child`，`orchestrate/runtime.ts:413-424`）；其内部的 `orche.agent` / `orche.batch` 通过 stdio NDJSON 回宿主机，在宿主机进程内用 `SubagentDispatch` 执行。
   - `host-bindings.ts:540-592` 在 `orche.batch` 获取信号量前一次性预渲染全部 `N` 个 prompt 并分配 `N` 个 Promise，返回前先 `JSON.parse(JSON.stringify(results))` 再序列化写入无界的 `inbox = Queue.unbounded()`；前台 `orchestrate.ts:224, 255-266` 每次子代理起止都序列化整张 `progress` Map 产生 $O(N^2)$ 元数据写放大；后台 `swarm` 留存未再被读取的 `childRuns` 映射，前台 `swarm` 把结果在 `metadata` 与 `output` 双份序列化。
   - **当前硬并发闸**：`delegation.background_concurrent = 16`（超额即报错拒绝）、`chimera_swarm` 并发上限 `16`、`delegation.max_concurrent = 128`（`config/delegation.ts:8,10`）。

### 4.3 全仓无界集合与低上限（<300）抖动悬崖汇总

#### A. 无界 Map / Set（无上限、无 TTL、不随会话清理）

| 位置 | 作用域 | 持有内容与增长特征 |
|---|---|---|
| `packages/chimera/src/tool/read.ts:416-422, 258-297` | 实例级 | `readDedup.sessions`：每会话保留读过文件的全部 `line#hash -> ReadAnchorSource`（~120 B/行），`sessions.delete` **从未被调用**。300 会话各读 1 万行即永久泄漏 **360 MB** |
| `packages/chimera/src/lsp/client.ts:163-165, 306, 654-720` | 实例/LSP 客户端 | `files[path].text` 永久缓存所有 touch 过文件的**完整源码文本**（永不发 `textDocument/didClose`），伴随无界 `pushDiagnostics`/`pullDiagnostics`/`published` |
| `packages/chimera/src/chimera/prompt-context.ts:569, 605` | 进程级 | `turnCache` `Map<SessionID, { turnID, revision, context }>` 无上限、不随 `Session.remove` 清理 |
| `packages/chimera/src/tool/registry.ts:140-141, 487-584` | 实例级 | `toolLists` & `taskDescriptions` 无淘汰上限，且直接持有旧 `revision.providers` 强引用，导致 `Provider` 刷新后旧模型目录无法释放 |
| `packages/chimera/src/session/session.ts:1136, 1162` | 进程级 | `writerLocks`（永不删键）与 `writers` 的 `null` 墓碑（`dropWriter` 写入后永不 `delete`） |
| `packages/chimera/src/tool/edit.ts:80-90` | 进程级 | `locks = new Map<string, Semaphore>()` 按每个编辑过的绝对路径永久积累 |
| `packages/chimera/src/session/prompt.ts:1033-1041` | 实例级 | `goalResumeArmed` `Set<SessionID>` 随生命周期会话单调增长 |
| `packages/chimera/src/project/instance-store.ts:274-282` | 进程级 | `evictionLocks`（不随实例销毁删除）与 `session.ts:1298` `footprintCache` |
| `packages/chimera/src/graph/resolution/frameworks/expo-router.ts:593` & `import-resolver.ts:283` | 进程级 | 模块级 `tables`（保留完整 `Node[]`）与 `cppIncludeDirCache` 永不清空 |
| `packages/chimera/src/provider/auth.ts:114, 180, 190` | 实例级 | `pending` OAuth 映射在回调完成后未删除条目 |
| `chimera-transport/src/profile.rs:68, 128-139` | 进程级 | `PROFILES: Vec<Arc<TlsProfile>>` 只增不删（与 per-Instance `transportProfiles` 叠加） |

#### B. 小于 300 并发的固定上限（300 并发必然持续 thrash）

| 缓存结构 | 位置 | 上限与策略 | 在 `N = 300` 下的失效行为 |
|---|---|---|---|
| `SessionDataPlane.histories` | `data-plane.ts:364-411` | **64** / LRU | 等待 LLM 的代理被淘汰后立刻触发全量 SQLite 重建，突发冲破上限至 300 |
| `BackgroundJob.state.jobs` | `background-job.ts:177,591` | **200** 已投递 | 第 201 个完成触发全表 `SELECT *` + 全量 `JSON.parse` 悬崖 |
| `runtimeContextStoreCache` | `prompt.ts:350, 611-667` | **256** / **FIFO** | 非 LRU + <300，接近 100% miss，每步打 `WorkBriefTable`、`stat` 与 `messages(20)` |
| `ToolSearch.revealCache` | `tool-search.ts:398-439` | **256** / LRU | 每步击穿两次 SQLite `ToolRevealTable` 查询 |
| `CodexResponses.webSocketSessions` | `codex-responses.ts:106-123` | **256** / LRU | 每条留存完整 `lastRequest`（50–250 MB），**且淘汰时未调用 `oldest.socket.close()` 泄漏真实 WebSocket** |

---

## 5. 启动基线、双 MemoMap、CodeGraph 与多 Instance 乘数

### 5.1 双 MemoMap 与全量静态基线

1. **Default Server 构造两套完整 Runtime（55 个服务翻倍）**：
   - `chimera serve` / `web` 先经 `effectCmd` 在共享 `memoMap` 初始化全套 `AppLayer`（~55 个服务）；随后默认后端 `effect-httpapi` 的 `listenHttpApi`（`packages/chimera/src/server/server.ts:292`）与带 `--cors` 的 `webHandler`（`httpapi/server.ts:239-246`）传入**全新的 `Layer.makeMemoMapUnsafe()`**，仅仅为了重新读取 `ConfigProvider.fromEnv()`，把 55 个服务、2 套 `ModelsDev`（两份 10,012 模型缓存 + 2 个 60 分钟刷新协程）、2 套 `InstanceStore`（+ 2 个 60s sweep 协程）、2 套 34 个 `InstanceState` 与 2 套 `Bus` 全部再实例化一遍；监听 4096 端口失败回退 0 端口时还会再重建一轮。
   - 另有 `ConfigService.defaultLayer` getter（`effect/config-service.ts:50-59`）每次访问返回新 Layer 破坏 `memoMap` 去重；`acp/service.ts:601,607` 的 `ManagedRuntime.make(...).runSync(...)` 从未调用 `.dispose()`。
2. **10,012 模型目录常驻与重复全量转换**：
   - `models-snapshot.js`（6.55 MiB）+ `ModelsDev.get()` 共占 ~112 MB RSS；每新建一个 `Instance`，`Provider.state`（`provider.ts:1676`）就全量映射 10,012 模型并计算 `variants()`（+7.7 MB 瞬时堆），且 `findKnownModelMetadata`（`provider.ts:1503-1513`）对每个已配置模型都展平一次 10,012 元素数组；**每次 HTTP `GET /provider`**（`httpapi/handlers/provider.ts:22-33` 与 `routes/instance/provider.ts:40-53`）同样现场转换全部 329 个 provider / 10,012 个模型。
3. **单入口全量导入**：`src/index.ts` 在解析 `--version` / `--help` / `graph` 前已静态求值 847/892 个源码文件（连无头 `serve`/`web` 也加载 `@opentui/*`、`hono-openapi`、172 处启动期 Effect→Zod 转换以及模块顶层 `createRoutes()`）。

### 5.2 CodeGraph 与多 Worktree / Instance 乘数

1. **CodeGraph Rust `CtxConn` 无字节上限（`codegraph-kernel/src/resolver_ctx.rs:200-260, 850-851, 921-954`）**：
   - 与 TS 侧限制 `32 MiB` 字节不同，Rust `CtxConn` 的 `file_cache` 和 `lines_cache` 仅按条目各限制 `1,000`（单文件最大 `1 MiB`），大仓库下可膨胀至 **2 GiB 原生堆**，且 `shrink()` 不会清空它们。
2. **CodeGraph 多层缓存与 Overlay Store 未接入回收**：
   - 单活跃项目根在 offload 模式下同时打开主线程 RO（16M cache + 32M mmap）、写线程 worker（16M + 2M + 2M + 2M cache + 32M mmap）、RO 池 4 条（4×4M）、Chimera overlay store 池（`chimera/store.ts:862` 漏传 `cacheSizeMB: 4`，每条吃 16M cache 且**无空闲 TTL、未接入 instance disposer**）合计 **~86 MiB SQLite 页缓存**，外加最多 `4 × 64 MiB = 256 MiB` 的 `projectionCaches`（`graph/index.ts:123`）。当前仓库的 `.chimera/codegraph.db` 磁盘体积本身已达 7.3 GB。
3. **多 Worktree / 多 `Instance` 乘数（`project/bootstrap.ts:49-70`）**：
   - 在 `InstanceStore` 中，count cap 与压力驱逐默认关闭，WebUI 心跳每 90 秒保活打开目录。若数百 Agent 分布在多个 worktree 上，每个 `Instance` 都会热启动：
     - **全仓文件树缓存**（`file/index.ts:344-419`：每实例启动执行 `rg --files` 并缓存全仓路径，10 万文件仓库 ≈ 15–30 MB/实例，且存在共享 `cachedScan` 与挂在进程 scope 的 bug）；
     - **8–11 个 `PubSub.sliding(8192)`**（实测 131.2 KB/个 = **1.05–1.44 MB/实例**，其中未使用的 `ShareNext` 默认创建 5 个 = 656 KB）；
     - **不设空闲回收的 OS 子进程**：热启动本地 MCP 子进程（`mcp/index.ts`）、按需启动后永不空闲回收的 LSP 语言服务器（200 MB–2 GB/个）、以及无空闲关闭/无会话关闭钩子的 Chromium/Playwright（`browser/runtime.ts:221-372`，仅 `browser_close` 才关 tab）。
4. **300 并发流式 SSE 合并失效**：`/global/event`（`server/global-event-stream.ts:280-284`）在收到任何非 `message.part.delta` 事件（如 `message.part.updated`、`session.updated`、工具状态更新）时会立刻对全部 300 条挂起流执行 `flush()`，导致 40ms token 合并崩溃；同时 `AsyncQueue.push()`（`util/queue.ts:26`）溢出时使用 `Array.shift()`（`O(1024)` 搬移），放大 CPU 与 GC 抖动。

---

## 6. 复现与采样口径说明

本报告全部数值测量均可通过隔离 XDG 环境变量复现（仅读取本地代码与内存采样，不连接外部模型网关）：

```sh
XDG_DATA_HOME=/tmp/chimera-mem/data \
XDG_CONFIG_HOME=/tmp/chimera/config \
XDG_CACHE_HOME=/tmp/chimera/cache \
XDG_STATE_HOME=/tmp/chimera/state \
OPENCODE_DISABLE_MODELS_FETCH=1 \
bun -e '...' # 在各检查点调用 Bun.gc(true) 后记录 process.memoryUsage() 与 require("bun:jsc").heapStats()
```

涉及核心源码验证清单：
- 启动与 Runtime：`packages/chimera/src/index.ts`、`packages/chimera/src/composition/app-runtime.ts`、`packages/chimera/src/server/server.ts`、`packages/chimera/src/project/{instance-store.ts,bootstrap.ts}`、`packages/chimera/src/effect/{instance-state.ts,config-service.ts}`
- 模型目录与传输：`packages/chimera/src/provider/{models.ts,provider.ts,transform.ts,http-cfs.ts}`、`chimera-transport/src/{request.rs,buffer.rs,runtime.rs,profile.rs}`
- 会话循环与数据面：`packages/chimera/src/session/{prompt.ts,prompt-stats.ts,processor.ts,llm.ts,codex-responses.ts,session.ts,data-plane.ts}`、`chimera-session-data/src/{lib.rs,writer.rs,history.rs,sqlite_bridge.rs}`
- 多代理与调度：`packages/chimera/src/agent/{background-job.ts,subagent-dispatch.ts,worker-batch.ts,subagent-model-scheduling-runtime.ts,subagent-model-scheduling.ts,model-telemetry.ts}`、`packages/chimera/src/orchestrate/{runtime.ts,host-bindings.ts,child-main.ts}`、`packages/chimera/src/tool/{task.ts,swarm.ts,orchestrate.ts,read.ts,edit.ts,shell.ts,registry.ts}`、`crates/chimera-schedule-core/src/{lib.rs,napi.rs}`
- 图与服务端：`packages/chimera/src/chimera/{provenance.ts,prompt-context.ts,store.ts,read-only-pool.ts}`、`codegraph-kernel/src/{store.rs,resolver_ctx.rs}`、`packages/chimera/src/lsp/client.ts`、`packages/chimera/src/browser/runtime.ts`、`packages/chimera/src/server/global-event-stream.ts`
