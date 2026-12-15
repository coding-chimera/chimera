# CONTRACT-engine.md — 单引擎 SQL 桥 + writer 同实例契约

Status: **IMPLEMENTED（2026-12-07，Phase 2 拓扑 A 第一级 / Rust 侧）**。`sqlite_bridge.rs`
已从 `codegraph-kernel` 迁入本 crate（`chimera-session-data`），与 `writer_*` / `history_*`
同处一个 cdylib。TS 侧接线（loader/互斥仲裁/aux handle）属后续级别，不在本文件范围。

关联文档：

- `verification/single-engine/DESIGN.md`（§1.2 拓扑 A、§1.5 ABI、§2 A13、§7 实施清单）。
- `chimera-session-data/CONTRACT-reader.md`（同 crate reader 面的契约先例与格式）。
- `chimera-session-data/src/lib.rs`（`contract_info()` / `writer_*` 导出）。
- `chimera-session-data/src/sqlite_bridge.rs`（桥实现与 `BRIDGE_CAPABILITIES`）。

## 0. 范围与非目标

**范围内**

1. 桥（`sqlite_bridge_*`，同步）、writer/history（`writer_*` / `history_*`，同步 + async）与 CodeGraph SQLite 面（`store_*` / `ctx_*` / `resolve_*`，同步）同属**一个** `chimera-session-data` addon，共享**唯一** bundled SQLite 库实例。
2. 引擎 ABI 的版本/能力协商面（`abi_major=1` / `abi_minor=0` + capability 表，fail-closed）。
3. 单引擎不变量：主库、per-session writers、history readers、CodeGraph store/ctx/resolver、audit/v2 DB 与 CLI 维护全在同一个 `libsqlite3-sys` 静态注册表内。
4. panic 边界：同步导出必须显式 `#[napi(catch_unwind)]`；async 由 tokio runtime 保护；profile 显式 `panic = "unwind"`。
5. 双 dlopen 防范：所有面解析并校验同一规范化 `.node` 路径。

## 1. 引擎 ABI

### 1.1 版本

| 面 | 常量 / 字段 | 值 |
|---|---|---|
| 桥契约 | `SQLITE_BRIDGE_ABI_VERSION` | `1` |
| 桥契约 | `SQLITE_BRIDGE_VERSION` | `"1.0.0"` |
| crate 契约 | `contract_info().abi_major` / `.abi_minor` | `1` / `0` |

- 版本号独立编号，不做语义合并；加载方对 `abi_major` 做**相等**校验，失配即 fail-closed。
- 新增 capability / 新增可选导出是 additive，**不 bump** `abi_major`；删字段、改类型、
  改数组顺序语义才需要新版本面。

### 1.2 Capability

桥契约面（`sqliteBridgeContractInfo()`，`BRIDGE_CAPABILITIES`）：

| capability | 语义 |
|---|---|
| `open` | 打开一个桥连接 handle |
| `exec` | 多语句批量执行（迁移 DDL） |
| `run` | `{ changes, lastInsertRowid }`（bun:sqlite `Statement.run`） |
| `get` | 单行对象或 null |
| `all` | 列名键对象数组 |
| `values` | 位置数组行 |
| `transaction` | `begin(behavior)` / `commit` / `rollback`，嵌套 JOIN 外层事务 |
| `pragma` | pragma 读/写分流 |
| `close` | 幂等关闭（drop 连接与 prepare cache） |
| `packed-read` | 可选 packed 读 wire（`sqliteBridgeAllPacked` / `ValuesPacked`） |
| `open-flags` | 支持 read-only / create 标志打开（`sqliteBridgeOpenWithFlags`） |
| `safe-integers` | 支持 64-bit `BigInt` 整数返回模式（`sqliteBridge*Bigint`） |
| `prepare-check` | 支持提前编译检查语句合法性并预热缓存（`sqliteBridgePrepareCheck`） |
| `engine.sql.v1` | **单引擎标记**：全运行时 SQL 连接同属一个 cdylib / 一个 SQLite 实例 |

crate 契约面（`contract_info()`）包含 `tool-output.spool.v1`、`reader.*`、`writer.*`、`graph.store.v1`、`graph.ctx.v1`、`graph.resolve.v1`。

## 2. 单引擎不变量（TCB）

**不变量**：本 addon 内所有 SQL 连接（`sqlite_bridge`、per-session writer、history reader、CodeGraph `store`/`ctx`/`resolver`）共享**同一个** `rusqlite` → `libsqlite3-sys` bundled 实例。因此 per-file 连接计数、WAL 写锁、checkpoint/最后连接清理都由**同一份** SQLite 静态状态协调（DESIGN A2/A4/A6）。

强制手段：

- 桥与图库模块物理位于本 crate（`src/sqlite_bridge.rs`、`src/store.rs`、`src/resolver_ctx.rs`、`src/resolver.rs`），`codegraph-kernel` 零 `rusqlite` 依赖，成为纯 CPU/tree-sitter/buffer 内核。
- 本 crate `rusqlite` 依赖**精确钉**为 `=0.40.2`（`features = ["bundled"]`）。
- 单引擎 ≠ 单连接：引擎内多连接同属一个库实例，由 SQLite 自行协调。

**违反后果**：若桥与 writer 落到两份 addon / 两份 bundled SQLite，则同进程两套库实例
共写一个 WAL 库，正是 DESIGN T1 的损坏路径。本不变量是 T2 的前提，不是性能优化。

## 3. panic 边界

- **同步导出**（`sqlite_bridge_*` / `writer_*` / `history_*` / `contract_info` 等）：
  必须显式标注 `#[napi(catch_unwind)]`。napi-derive 的 catch_unwind 是 **opt-in**；
  未标注时 panic 会穿过 `extern "C"` 边界并按 Rust FFI unwinding 规则 **abort 进程**。
  标注后 panic 转成 JS 异常，桥 handle 的 `PoisonOnDrop` 同时把该 handle 永久毒化
  （fail-closed：后续调用返回结构化错误，绝不静默重开第二引擎）。
- **async 导出**：由 napi 的 tokio runtime 在 future poll 外包 `catch_unwind` 保护，
  panic 变成 promise reject，无需逐函数标注。
- **profile**：两个 crate 的 `[profile.release]` 显式钉 `panic = "unwind"`，防止
  workspace profile 或 CI `RUSTFLAGS` 翻成 abort 而静默让 `catch_unwind` 失效。
- 桥 handle 状态机：`AtomicBool` 毒化闩 + `Mutex` 中毒检测；毒化后所有调用
  `Err("sqlite bridge handle is poisoned ...")`，要求重建 handle 或进程重启。

## 4. 双 dlopen 防范（TS 侧接线规则，后续级别执行）

同一进程若把**同一 addon 文件加载两次**（不同解析路径 / 复制到两个目录 /
`process.dlopen` 两次），会得到两份 Rust 静态状态与两份 bundled SQLite —— 等价于
DESIGN T1 的双引擎危害，即使源码只编了一份。

接线方（后续级别）必须保证：

1. 桥（`sqlite_bridge_*`）与 writer/history（`writer_*` / `history_*`）从**同一**
   `.node` 路径解析，且只 `require`/`dlopen` 一次（模块缓存单例）。
2. 加载后校验 `abi_major === 1`，并对桥契约面检查 `engine.sql.v1`；缺失/失配 →
   fail-closed（回 TS 模式），不 best-effort 混用。
3. 不把 addon 复制到多个目录后再分别加载；打包/安装路径唯一。
4. 若未来出现第二份 addon 加载，`engine.sql.v1` 只能证明“本 addon 单引擎”，
   不能证明进程内只有一份 —— 进程级唯一性由 loader 单例 + 路径一致性保证。

## 5. 变更纪律

- 本文件与 `sqlite_bridge.rs` 的 capability 表、`lib.rs` 的 `contract_info()` 是同一
  wire 契约面；任何字段/能力/顺序变更先改契约再改代码。
- 新增能力 additive；改名/删除/改语义 = 新 face 版本。
- 桥与 writer 的 SQL 语义（值映射、prepare cache、事务嵌套）细节见
  `sqlite_bridge.rs` 模块头注释；本文件只固定**跨面**不变量。