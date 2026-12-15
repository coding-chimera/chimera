# Chimera 数据库多库分离、工具输出脱库与分级裁剪计划

- **制定日期**：2026-12-14
- **状态**：实施中（Phase 1 启动）
- **关联文档**：
  - [memory-optimization-plan.md](./memory-optimization-plan.md)（百级 Agent 内存优化）
  - [RUST_FULL_MIGRATION_PLAN.md](./RUST_FULL_MIGRATION_PLAN.md)（全量 Rust 化与 W0–W6 权威边界）
  - [table-authority-matrix.md](../../packages/chimera/specs/rust-host/authority/table-authority-matrix.md)（表级权威矩阵）
  - [ack-rollback-retention.md](../../packages/chimera/specs/rust-host/authority/ack-rollback-retention.md)（ACK / 回退 / 保留契约）

---

## 1. 现状诊断与对照（vs. Codex & Claude Code）

### 1.1 实测体积与热点归因
- **全局主库 `chimera.db`**：曾膨胀至 **3.66 GB**，其中 `part` 表占 **2.51 GB**（大工具输出 + 内联附件 + 双份 diff），`message` 表占 **0.83 GB**；37 张 Drizzle 业务表全部挤在同一个 WAL 文件内。
- **项目图库 `.chimera/codegraph.db`**：单库膨胀至 **7.3 GB**：
  - 核心 AST 图谱仅占极小比例：`files` 3,743 行、`nodes` 175,525 行、活跃 `edges` 426,708 行（但 `edges.id` 使用 `AUTOINCREMENT` 导致 `sqlite_sequence` 累计滚动超 1.09 亿次）；
  - 同库寄生的 `chimera_*` 表撑爆体积：`chimera_semantic_object` 864,348 行、`chimera_oracle_result` 82,175 行（内含 50 KB 级 shell 全文）、`chimera_change_fact` 47,175 行、`chimera_audit_run` 12,265 行；
  - 瞬态表只 `UPDATE status` 不 `DELETE`：`chimera_process_registry` 54,241 行与 `chimera_edit_intent_claim` 5,416 行均为 0 活跃的僵尸终态行。
- **运行期写锁热点**：工具 `running` 期间每次 `ctx.metadata(...)` 都会触发 `session.getPart` + `session.updatePart`（重写整行 JSON）；`spool.rs` 对小输出也会先 `open(O_CREAT)` 再 `unlink`。

### 1.2 与 Codex / Claude Code 的关键架构差异

| 维度 | Codex (`codex-rs/state` + `thread-store`) | Claude Code (`tool-results/`) | Chimera 目标设计 |
|---|---|---|---|
| **分库拓扑** | 按热度/寿命拆为 6 库（`state_5`, `thread_history_1`, `logs_2`, `memories_1`, `goals_1`, `queue_1`） | 会话 JSONL + 独立临时目录 | **全局 4 库 + 项目 2 库**（统一带代次后缀），核心与派生/流水隔离 |
| **大工具输出** | 原文落 JSONL，SQLite 仅作可重建投影 | 超长输出落 `<session>/tool-results/`，历史留 `<persisted-output>` | **`DB_INLINE_MAX_BYTES = 2048`**：>2 KB 输出与 >4 KB 媒体落磁盘临时文件，SQLite 只存 ≤1 KB 骨架 |
| **运行期更新** | 元数据写去抖，日志独立库异步写 | 进程输出直接流式落磁盘 | **`LiveToolParts` 内存态**：`running -> running` 进度更新 **0 次 SQLite 读写**，仅走内存 + `Bus`/SSE |
| **裁剪与回收** | 曾因每次日志写后即删引发 WAL 写放大 | 会话结束/OS 清理临时目录 | **低频水位分批裁剪** + `PRAGMA auto_vacuum = INCREMENTAL` + **Copy-Live & Atomic Swap** 迁移存量巨库 |

---

## 2. 目标拓扑（4 + 2 多库规划 + 临时文件层）

### 2.1 全局目录 `<XDG_DATA_HOME>/chimera/`
1. **`chimera.db`（核心权威库，对标 `state_5.sqlite`）**
   - 保留低频不可丢元数据：`project`、`workspace`、`account`、`account_state`、`permission`、`session`、`session_share`、`goal`、`work_brief`、`todo`。
2. **`memories_1.db`（异步记忆管线库，对标 `memories_1.sqlite`）**
   - 承载 `memory_note`、`memory_stage1_output`、`memory_job`、`memory_session_state`，未开启记忆功能时零打开。
   - **前置解耦**：剥离前需将 `src/memory/store.ts` 中 `Stage1CandidateQuery` 对 `SessionTable` 的跨表 SQL `JOIN` 拆为两段查询或内存过滤。
3. **`host_runtime_1.db`（控制面事件与短租约库，对标 `queue_1.sqlite` + `logs_2.sqlite`）**
   - 承载 `host_state`、`host_worker`、`session_turn_checkpoint`、`pending_request`、`request_idempotency`、`host_event`、`background_job`、`session_turn_lease`（需与 `specs/rust-host/h2-data-plane.md` 同步对齐单引擎与跨库补偿语义）。
4. **`session_history_1.db`（Phase 4 会话消息投影库，对标 `thread_history_1.sqlite`）**
   - 承载已完成瘦身的 `message`、`part`、`tool_reveal`、`session_context_epoch`、`session_part_reconcile`、`storage_maintenance`，随 Rust Host W1/W3 换权落地。

**停写/退役冗余**：
- `model_telemetry_*`（5 张表）：默认切换为**有界进程内存环**（`CHIMERA_MODEL_TELEMETRY_DB=1` 仅保留显式兼容开关），保留 Drizzle 声明不破坏既有迁移账本；
- `control_account`、`event` / `event_sequence`：保持只读兼容/实验冻结，不承载生产流量。

### 2.2 项目目录 `<project>/.chimera/`（7.3 GB 单体一分为二）
1. **`codegraph_14.db`（纯派生 AST 图谱库，目标 ~100 MB）**
   - 仅含 `schema_versions`、`nodes`、`nodes_fts`、`edges`、`files`、`file_semantics`、`unresolved_refs`、`name_segment_vocab`、`synthesis_inputs`、`project_metadata`。
   - 去掉 `edges` / `unresolved_refs` 的 `AUTOINCREMENT`，消除 `sqlite_sequence` 亿级写入开销。
2. **`audit_1.db`（项目审计、Oracle 与 Obligation 库，目标 ≤ 80 MB）**
   - 承载 `chimera_audit_obligation`、`chimera_change_event/file/fact`、`chimera_commit_change_summary`、`chimera_audit_run`、`chimera_oracle_result`、`chimera_predesign_run`、`chimera_semantic_snapshot*`（及过渡期 `chimera_process_registry` / `chimera_edit_intent_*`，Phase 4 收归宿主机内存态）。
   - 开启 `PRAGMA auto_vacuum = INCREMENTAL`；**严格守住只读边界**（`status`/`query`/只读探针绝不初始化或静默迁移数据）。

### 2.3 本地临时文件层（`tool-results/`）
- **路径解析**：
  - 优先 `CHIMERA_TOOL_SPOOL_DIR`；
  - macOS 及非 `tmpfs` 的 Linux：`$TMPDIR/chimera-<uid>/tool-results/<session_id>/`；
  - Linux `tmpfs`（`statfs.type === 0x01021994`）自动回落磁盘缓存 **`$XDG_CACHE_HOME/chimera/tool-results/<session_id>/`**，防止大输出占用物理内存 RSS。
- **文件布局**：`<session_id>/<part_id>.out` 与 `<part_id>.att-<idx>.dat`，按会话一级目录 `rm -rf` 实现 O(1) 清理。

---

## 3. 工具输出脱库与运行期零写库

1. **双阈值解耦**：
   - `DB_INLINE_MAX_BYTES = 2048`（2 KB）：超过即写磁盘临时文件，SQLite `part.data` 只存 `<persisted-output path="..." bytes="..." lines="...">...</persisted-output>`（预览 ≤ 1 KB），彻底消灭 B-Tree overflow 页链；
   - `ATTACHMENT_INLINE_MAX_BYTES = 4096`（4 KB）：大 `data:` 媒体附件脱库为 `chimera-spool://attachment/<part_id>/<idx>`；
   - `LLM_CONTEXT_MAX` 保持各自工具/上下文预算：当轮内存中直接给 LLM 传完整输出（≤25–50 KB），读路径通过 `MessageV2.hydratePart` 无缝水合；文件过期被删后优雅降级为库内 `<persisted-output>` 微预览。
2. **原生 `OutputSpool` 惰性建文件**：`chimera-session-data/src/spool.rs` 先内存缓冲，仅当实际超出 `max_bytes` / `max_lines` 时才创建目录与磁盘文件，消除小输出「先建再 `unlink`」系统调用。
3. **`LiveToolParts` 运行期零写库**：`SessionProcessor.updateToolCall` 在 `running -> running` 进度更新时只写内存 `LiveToolParts` 并推 `Bus`，彻底免除工具执行期反复 `getPart` + `updatePart` 抢占 WAL 写锁。
4. **消除重复落库与即时清理**：
   - `shell` 完成态入库剔除冗余 `metadata.output`（水合时按需重建），`Chimera.recordToolOracle` 仅留尾部 1 KB 预览 + `outputBytes`；
   - `SessionCompaction.prune` 打标时立即物理重写 `CLEARED_TOOL_OUTPUT`、删除 `attachments` 并 `unlinkPart` 临时文件。

---

## 4. 四级生命周期裁剪矩阵（Retention & GC）

| 级别 | 作用对象 | 保留窗口 | 触发与执行机制 | 保护红线 |
|---|---|---|---|---|
| **L0 瞬态协调** | `process_registry`、`edit_intent_claim/waiter`、`session_turn_lease`、`request_idempotency` | 终态行 **1 小时**；幂等键 **24 小时** | 5 分钟 `sweepExpiredStoreRows` 后追加物理 `DELETE ... LIMIT 1000` | 活跃 `running`/`active`/`waiting`/`woken` 行禁删 |
| **L1 环形事件流** | `host_event`、`background_job` | `host_event`: **30d ∪ 50 万行 ∪ 128 MiB**；`background_job`: 500 行/实例 | 低频水位按连续主键前缀 `DELETE WHERE seq < ?`，推进 `retention_floor_seq` | 未 ACK / 未过 checkpoint 行禁裁；旧游标返 `stream_reset` |
| **L2 会话与临时文件** | `tool-results/<session_id>/`、`session`/`message`/`part`、`session_diff/` | 临时目录 **7 天**（`Session.remove` 立即删）；子会话 **7 天** / 根会话 **30 天** | Compaction 即时清 `part` + `unlink`；每小时扫一级临时目录 `mtime`；低优分批清理过期会话 | 保护非 idle 会话、运行中 job 及全部 `parent_id` 祖先链 |
| **L3 审计与图证据** | `audit_1.db` 内 `chimera_*` 表 | 快照折叠 **7 天**；`oracle_result`/`audit_run`/`predesign_run`/孤儿事件 **30 天** | SQL 时间索引分页 `LIMIT 500` 删除（废除全表读进 JS 内存）+ `PRAGMA incremental_vacuum(200)`；`audit_run` 截断裸 `git_diff` | **`chimera_audit_obligation` 未解决项及其关联证据永久豁免** |

**存量巨库热切换（Copy-Live & Atomic Swap）**：
- 首次写 `audit_1.db` 时若存在包含 `chimera_*` 表的旧 `codegraph.db`，在临时文件 `audit_1.db.tmp` 初始化 `auto_vacuum = INCREMENTAL` 并拷贝全部 `obligation`、30 天有效审计证据与活跃锁/进程，校验后原子 `rename` 启用；随后在显式 `compactCommittedChangeEvidence({ dryRun: false })` 中摘除 `codegraph.db` 内的遗留 `chimera_*` 表并按需 `VACUUM`。

---

## 5. 分阶段实施路线

- **Phase 1（立项止血：工具输出脱库 + 运行期零写库 + 遥测转内存）**
  - 落地 `spool.rs` 惰性建文件、`src/util/tool-spool.ts`、`src/session/live-tool-parts.ts`、`SessionCompaction.prune` 即时物理清理、`shell` oracle 预览封顶、`ModelTelemetry` 默认内存环。
- **Phase 2（拆解 7.3 GB 项目库 + L0/L3 SQL 分页裁剪）**
  - 拆分 `.chimera/audit_1.db` 与 `codegraph_14.db`，`edges`/`unresolved_refs` 去 `AUTOINCREMENT`，落地 L0 物理 `DELETE`、L3 分页裁剪、`audit_run` diff 截断及 Copy-Live 迁移。
- **Phase 3（全局旁路库剥离：`memories_1.db` + `host_runtime_1.db` + L1/L2 自动巡检）**
  - 解耦 `MemoryStore` 与 `SessionTable` SQL join 后独立 `memories_1.db`；独立 `host_runtime_1.db` 并接入 `host_event` 三水位裁剪与 `VACUUM INTO` 维护命令。
- **Phase 4（随 Rust Host W1/W3 收口）**
  - 将已瘦身的 `message`/`part` 切入 `session_history_1.db`，将瞬态进程与编辑锁全面收归 `chimera-host` 内存态。
