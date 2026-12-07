# CONTRACT-reader.md — 通用会话 reader + 媒体省略 + napi 对象返回

Status: **IMPLEMENTED（2026-12-01，native json 全局默认开）**. reader page/parts/partsTail
+ 媒体省略 + format:json raw-passthrough 已落地验证（cargo 46+9 绿、reader-parity 24 绿含
object+json 臂、consumer 158 绿、typecheck exit0）。部署裁定见 §6 决策 9（用户豁免 §6.4
大页性能门，接受结构性 FFI 天花板）。契约字段/语义变更属 wire-layout 变更（见 §2.6）。

关联文档：
- `RUST_FULL_MIGRATION_PLAN.md` §6（波次）、§16（准入政策，2026-11-30 修订）。
- `crates/chimera-schedule-core/CONTRACT.md`（12 条 ABI 规则、canon 归一化、负例模式、硬门 env）。
- 现有 native reader：`chimera-session-data/src/history.rs`、`src/lib.rs`。
- TS 参考臂：`packages/chimera/src/session/message-v2.ts`、`data-plane.ts`、`history-view.ts`。

## 0. 范围与非目标

**范围内**
1. 把 native reader 从「仅 compaction/history view」扩展到通用数据面：
   `page` / `parts` / `partsTail`，以及由它们组合出的 `stream` / `recent` / `tail` 读取路径。
2. 媒体省略开关：native 投影阶段把 `data:` 媒体 URL 替换为占位符 + 引用索引，
   按需取回原始 blob，避免 base64 跨 FFI / 进入 JS 堆。
3. napi 直返 JS 对象（`WithParts` 形态），省掉 `serde_json::to_string` → JS `JSON.parse` 往返。
4. DB-backed dual-arm oracle（TS reader vs Rust reader，同库副本、逐 message/part 字节对账）
   + transcript golden + 负例 + 硬门。

**范围外（用户已拍板，不可扩张）**
- 不下沉 `toModelMessages` / `convertToModelMessages`；crate 保持零 AI SDK 依赖。
- 不新增 Rust 流式迭代器跨 FFI（stream 由 TS 循环 native page 实现）。
- 不改变存储 schema、writer、history_hash 算法。
- 不把 `ensureStoredSummariesTrimmed` / `SessionPartReconcile.ensureOrphansReconciled`
  下沉到 Rust（它们是 TS 侧有状态修复，必须留在 TS 包装层）。

## 1. 现状证据（file:line）

Rust 侧：
- `history.rs:157-178` `history_hash()`：对 canonical data hash 排序后做 SHA-256；与投影无关。
- `history.rs:179-192` `view()`；`:194-223` `compaction_view()`；序列化出口在 `:189`/`:216`。
- `history.rs:273-287` `project_sparse`：按 `(time_created,id)` 升序，50 条一页，倒序读页再前插。
- `history.rs:310-397` `read_sparse_page`：`message` / `part` 两条 `IN (...)` 查询；
  part 按 `(message_id, id)` 排序后按 part id 升序输出。
- `history.rs:398-441` `rebuild`：从 SQLite 读全量索引到 `HistoryReplica`（DB 模式下不缓存 data）。
- `history.rs:444-464` `canonical_data` / `row_object`：`row_object` 覆盖 `id`/`sessionID`/`messageID`。
- `history.rs:466-482` `prune_compacted_part`：`type=="tool"` 且 `state.time.compacted` 非 null 时
  置 `state.output = CLEARED_TOOL_OUTPUT` 并删除 `state.attachments`。
- `history.rs:667-698` `canonical_json`：递归 key 排序、保留数组顺序。
- `lib.rs:179-196` `contract_info()`：`abiMajor=1`，capabilities 含
  `reader.history.v1`、`reader.compaction-view.v1`。
- `lib.rs:20-143` history handle 注册表与导出。

TS 侧：
- `data-plane.ts:177-192` `load()`：按 `CHIMERA_SESSION_DATA_PLANE=0` 关闭、`abiMajor!==1` 跳过。
- `data-plane.ts:206-216` `getHistoryDriver()`；`:308-342` `historyHandle()` 重建/LRU；
  `:438-453` `readNativeHistory()`（当前死代码）；`:455-475` `readNativeCompaction()`。
- `history-view.ts:24` 现有 reader kill switch：`CHIMERA_SESSION_DATA_READER=0`；
  `:39-47` 对 `view.json` 做 `JSON.parse` + 形状校验。
- `message-v2.ts:1159-1196` `page()`：`limit+1`、`more`、cursor、空页 NotFound 探测、`items.reverse()`。
- `message-v2.ts:753` `HYDRATE_BATCH=20`；`:763-782` `hydrate()` 分批 part 查询。
- `message-v2.ts:1198-1210` `stream()`：page 50，页内倒序 yield。
- `message-v2.ts:1224-1261` `prunedPartRows()`：SQL 层 prune（仅 compaction 读链使用）。
- `message-v2.ts:1274-1319` `streamCompactionPruned()`：20 条一批、prune、页内正序 yield。
- `message-v2.ts:1327-1329` `recent()`；`:1348-1363` `tail()`（page 50 + stop 谓词）；
  `:1365-1378` `parts()`；`:1388-1409` `partsTail()`；`:1411-1426` `get()`；`:1432-1438` `hasMessages()`。
- `message-v2.ts:1611-1623` `scanCompactedEffect` / `filterCompactedEffect`。
- `session.ts:1623-1628` `Session.messages()` 走 page/stream。
- `httpapi/handlers/session.ts:193-212` HTTP page 路由与 cursor/Link 头。

oracle 先例：
- `crates/chimera-schedule-core/fixtures/gen.ts`（canon/负例/中性 test-* 语料）。
- `crates/chimera-schedule-core/tests/parity.rs`（Rust 臂 + 负例 + out/ 产物）。
- `packages/chimera/test/agent/schedule-rust-parity.test.ts:94-107`（TS 双臂对账 + 硬门）。
- `packages/chimera/test/session/data-plane.test.ts:156-460`（native 逐字节/逐结构先例）。

## 2. Reader CONTRACT

### 2.1 Capability 与 ABI

新增 per-face capability，独立编号（规则 1）：

| capability | 语义 |
|---|---|
| `reader.page.v1` | 分页读取 `WithParts[]`（page/stream/recent/tail 的基础） |
| `reader.parts.v1` | 单 message 的 parts 与 partsTail |
| `reader.media.v1` | 媒体省略占位符 + 按需 blob 取回 |

- 现有 `reader.history.v1` / `reader.compaction-view.v1` 不变，不重编号。
- `abiMajor` 仍为 1；新增 capability 是 additive，不 bump minor 以外的 ABI。
- 三个新 face 共用 `HistoryReplica` handle 生命周期（`history_new` / `history_rebuild` /
  `history_drop` / `history_hash` 不变）。
- **fail-closed**：TS loader 在首次使用前检查 `capabilities` 是否含目标 face；
  缺失或 `abiMajor !== 1` → 不调用该 face，回落 TS 参考臂。不做 best-effort。
- 规则 2/3：新增可选字段/新 capability 是 additive；重命名、删字段、改类型、
  改数组顺序语义 = 新 face 版本（`reader.page.v2`），旧布局 fail-closed。

### 2.2 napi 导出签名

```rust
#[napi(object)]
pub struct ReaderCursor {
  pub id: String,
  pub time: i64,
}

#[napi(object)]
pub struct ReaderPageOptions {
  pub limit: u32,
  pub before: Option<ReaderCursor>,
  /// 与 compaction view 的 prune 语义一致；page 默认 false。
  pub prune_compacted: bool,
  /// "full" | "omit"；None 等价 "full"。
  pub media: Option<String>,
  /// 仅第一页/首次探测为 true：空结果时区分「空会话」与「会话不存在」。
  pub probe_session: bool,
  /// part 查询的 message-id 分批大小；None 默认 20（对齐 HYDRATE_BATCH）。
  pub hydrate_batch: Option<u32>,
}

#[napi(object)]
pub struct ReaderItem {
  pub info: serde_json::Value,
  pub parts: Vec<serde_json::Value>,
}

#[napi(object)]
pub struct MediaOmission {
  pub part_id: String,
  /// None = FilePart 自身的 url；Some(i) = ToolStateCompleted.attachments[i]。
  pub attachment_index: Option<u32>,
  pub mime: String,
  pub bytes: u32,
  pub filename: Option<String>,
}

#[napi(object)]
pub struct ReaderPage {
  pub items: Vec<ReaderItem>,
  pub more: bool,
  /// 仅当 more 时存在；TS 侧负责 base64url 编码，native 不接触 cursor 字符串。
  pub next: Option<ReaderCursor>,
  /// 仅当 probe_session && items 为空时给出 Some(bool)。
  pub session_exists: Option<bool>,
  pub media: Vec<MediaOmission>,
}

#[napi(object)]
pub struct ReaderParts {
  pub parts: Vec<serde_json::Value>,
  pub media: Vec<MediaOmission>,
}

#[napi(object)]
pub struct MediaBlob {
  pub url: String,
  pub mime: String,
  pub bytes: u32,
}

#[napi]
pub fn reader_page(id: u32, options: ReaderPageOptions) -> Result<ReaderPage>;

#[napi]
pub fn reader_parts(id: u32, message_id: String, media: Option<String>) -> Result<ReaderParts>;

#[napi]
pub fn reader_parts_tail(
  id: u32,
  message_id: String,
  limit: u32,
  media: Option<String>,
) -> Result<ReaderParts>;

#[napi]
pub fn reader_media_blob(
  id: u32,
  part_id: String,
  attachment_index: Option<u32>,
) -> Result<MediaBlob>;
```

实现要点：
- **同步导出**（父会话 2026-12-01 裁定，见 §6.8）：`#[napi] pub fn`（非 async），直接锁内读取 `Arc<Mutex<HistoryReplica>>` + rusqlite 同步 DB I/O + napi 对象构造。理由：TS 消费方 page/stream/parts 全同步（bun:sqlite 本就同步阻塞事件循环），async 导出会迫使 ~8 个非 owned 调用方 + W3 生成器异步化（违背 (a) 保守边界）。同步 native 与现有同步架构一致，仍省 JSON.parse + 媒体省略 + Rust 对象构造。
  **panic 边界（2026-12-07 修正）**：napi 边界**不**自动保证同步导出不 panic 跨 FFI。同步导出必须显式标注 `#[napi(catch_unwind)]`（本 crate 已为所有同步导出补齐）才会把 panic 转成 JS 异常；未标注时 panic 会穿过 `extern "C"` 边界，按 Rust FFI unwinding 规则直接 abort 进程。async 导出由 napi 的 tokio runtime 在 poll 外包 catch_unwind 保护，无需该属性。
- `reader_page` 内部复用 `row_object` / `prune_compacted_part`，不新写投影逻辑。
- `reader_media_blob` 不缓存：按 `part_id` 回读 `part` 行、解析 JSON、按
  `attachment_index` 取原始 `url`；找不到返回结构化错误。

### 2.3 napi 对象返回形态（裁定）

**裁定：直接返回对象，不先发 JSON face；保留 Rust 内部 JSON 序列化仅用于测试对账。**

形态：
- `ReaderItem.info: serde_json::Value`、`parts: Vec<serde_json::Value>`。
- 依赖 napi 的 `serde-json` feature（`napi = { features = ["napi8","async","serde-json"] }`），
  使 `serde_json::Value` 实现 `ToNapiValue`，由 napi 直接构造 JS 对象/数组。
- 收益：省掉 `serde_json::to_string`（大字符串分配）+ JS `JSON.parse`（再分配一次对象图）。
  对象构造仍是 O(n)，但少一次全量字符串与解析。
- 代价/风险：
  - napi 对象构造与 `JSON.parse` 谁更快必须实测（见 §5 性能门）；大 payload 可能被
    napi 的逐值 `Env::to_js_value` 拖慢。
  - `serde_json` 默认 `Map` 按 key 排序（现有 native view 已如此）；TS 参考臂保留 DB
    JSON 的插入顺序。canon 对账按 key 排序，因此**key 顺序不是契约**；数组顺序是契约。
  - `undefined` 不可表达（DB JSON 也不可），无差异。
- **不分两套 wire**：不新增「JSON 字符串 face」。回滚靠 TS 参考臂 + kill switch，
  而不是第二条 native wire。若性能门显示对象返回慢于 `JSON.parse`，再加
  `format: "json"` 可选字段（additive，规则 2），不 bump face 版本；该字段默认 `"object"`。

### 2.4 媒体省略契约

开关：`media: "full" | "omit"`，默认 `"full"`（不改变现有行为）。仅作用于**投影**，
不改 DB、不改 `history_hash`。

省略目标（仅 `data:` URL）：
1. `FilePart.url`（`type=="file"`）。
2. `ToolPart.state.status=="completed"` 的 `state.attachments[i].url`。
3. 非 `data:` URL（http/file 等）不省略；`ToolPart.state.output` 是文本，不按媒体处理
   （compacted 输出由 `prune_compacted` 处理）。

占位符与引用：
- `url` 替换为稳定伪 URL：
  - FilePart 自身：`chimera-media://omitted/<partID>/self`
  - tool attachment i：`chimera-media://omitted/<partID>/<i>`
- 同一次调用返回 sidecar `media: MediaOmission[]`：
  `{ part_id, attachment_index?, mime, bytes, filename? }`，`bytes` 为原始 data URL 的 UTF-8 字节数。
- 占位符仍是字符串，`FilePart` / `ToolStateCompleted` 的 schema 保持合法；渲染路径若拿到
  `chimera-media://` 必须调用 `reader_media_blob` 或显示占位，**不得**直接当图片 URL 使用。
- 默认 `full` 保证现有 HTTP/WebUI 渲染路径不受影响；`omit` 只用于明确不需要媒体的
  上下文/列表路径（消费方负责声明）。

按需取 blob：
- `reader_media_blob(handle, partID, attachmentIndex?) -> { url, mime, bytes }`
  返回原始完整 data URL；不缓存、不写 DB；part 已删除 → 结构化错误。
- 后续可加有界 LRU，但不属于本契约。

### 2.5 page / stream / parts 语义对齐

| 维度 | TS 参考臂 | native face 对齐方式 |
|---|---|---|
| message 查询 | `session_id=? ORDER BY time_created DESC, id DESC LIMIT limit+1` | 同 SQL；`HistoryReplica.messages` 的 `(time_created,id)` BTreeMap 升序等价 |
| `more` | `rows.length > limit` | 同 |
| 切片 | `rows.slice(0, limit)` | 同 |
| 返回顺序 | `items.reverse()` → 升序 `(time_created,id)` | native 直接返回升序；TS 不再 reverse |
| `next`/cursor | 仅 `more && tail`；`cursor.encode({id,time:time_created})` | native 返回 `next={id,time}`；TS 负责 base64url 编解码 |
| part 查询 | `message_id IN (batch) ORDER BY message_id,id`，batch=20 | 同；`hydrate_batch` 默认 20 |
| part 顺序 | 每 message 内 part id 升序（SQLite BINARY = UTF-8 字节序） | Rust `str` Ord 同为字节序；不得按 `time_updated` 排 |
| prune | 仅 compaction 读链；SQL `json_set/json_remove` | `prune_compacted=true` 时用 `prune_compacted_part`，语义逐字段对齐 |
| 空页 | 查 `session` 表；不存在抛 `NotFoundError` | `probe_session=true` 时返回 `session_exists`；TS 映射 NotFound |
| stream | page 50，页内倒序 yield | TS 循环 native page 50，页内倒序 yield |
| compaction stream | page 50 内部 20 条一批、prune、页内正序 yield、可提前 break | TS 循环 native page **limit=20**、`prune_compacted=true`、页内正序 yield；`scanCompacted` 仍在 TS |
| recent | `page(limit).items` | 同（native page） |
| tail | page 50 + stop 谓词 | TS 循环 native page 50，stop 仍在 TS |
| parts | `message_id=? ORDER BY id` | `reader_parts` 同 |
| partsTail | `ORDER BY id DESC LIMIT n` 再 reverse | `reader_parts_tail` 同 |
| get | message + parts | 不在本契约；TS 组合 `reader_page`? 见 §6 待拍板 |
| hasMessages | `LIMIT 1` 探测 | 不在本契约（可选后续 face） |

关键早停语义：
- **HYDRATE_BATCH**：native page 内按 `hydrate_batch`（默认 20）分批查 part，峰值行集有界；
  返回的 page 仍持有全部 item。正常 `page()` 本来就会物化整页，因此不损失语义。
- **compaction 早停**：`streamCompactionPruned` 用 20 条 page，consumer 在边界 break 时
  后续 page 与后续 batch 都不会读取，保持现有「20 条一批」早停粒度。
- **NotFound 探测**：只有第一页/首次迭代 `probe_session=true`；后续空页直接结束，不再探测。
- **cursor**：TS 在调用 native 前解码 `before`（失败 → `BadRequest`）；native 只接收结构化
  `{id,time}`。这避免 Rust 复刻 base64url/JSON 细节，也保证 HTTP 错误语义不变。

### 2.6 kill switch / fail-closed / 一致性

- **kill switch**：沿用 `CHIMERA_SESSION_DATA_READER=0` 作为 reader 总开关（history /
  compaction-view / page / parts / media 全部回退 TS）。理由：现有开关已是 reader 语义，
  新 face 属于同一 reader 面；per-face flag 会增加组合爆炸且无独立回退价值。
  `CHIMERA_SESSION_DATA_PLANE=0` 仍是最上层总关闭。**仅紧急回退，默认开**（§16）。
- **fail-closed**：capability 缺失 / ABI major 失配 / native 调用抛错 / 返回形状非法
  （`items` 非数组、`info`/`parts` 形状不符）→ 丢弃 handle（`invalidateNativeHistory`）
  并对该次调用回落 TS 参考臂；绝不把非法结果交给消费者。
- **与 history_hash 一致**：page/parts 不计算也不返回 `history_hash`（避免每次读 O(n)）。
  一致性依赖：
  1. writer 路径 `recordNativeMessage/Part` 已维护 replica 并用 `checkHistory` 做 hash 围栏；
  2. 读取前 TS 包装层运行 `ensureOrphansReconciledResult`，若发生修复则先
     `invalidateNativeHistory`，native 重建后读新 DB；
  3. compaction view 继续使用 `expectedHistoryHash`。
  风险：绕过 writer/reconcile 的带外 DB 写入可能让 replica 短暂陈旧；见 §6。
- **与 compaction prune 一致**：复用同一 `prune_compacted_part`；`CLEARED_TOOL_OUTPUT`
  字符串、`attachments` 删除、`state.time.compacted` 判空规则完全一致。
- **history_hash 不受媒体省略影响**：hash 基于 canonical 存储 data，投影替换不参与 hash。

### 2.7 format:json raw-passthrough 出口（2026-12-01 父会话裁定，实施 §6.4 兜底）

**背景**：W1e 实测对象返回只在小页胜（small 0.55×），中大页输在结构性成本——
`parse_row_json` 把整页 JSON（含 2MB tool output / 1MB base64）serde 解析成 `Value`
（大字符串分配+拷贝），napi 再 `Value::String`→JS 字符串二次拷贝（UTF-8→UTF-16）。
Rust `read_page` 计算已快于 TS e2e（120条 168µs vs 187µs），瓶颈纯在 serde 大字符串解析
+ napi 逐值桥接。V8 `JSON.parse` 比 serde 快，TS 臂只一次转换。

**裁定**：加 additive `reader_page_json` 出口（§6.4 预留的 `format:"json"` realized 为
独立导出函数，additive 规则 2，不 bump face major）。**raw-passthrough 投影**：Rust 读
原始行字节（mmap 零拷贝），投影时**不 serde 解析内层大字符串**，直接在原始 JSON 对象串上
splice 插入 `id`/`sessionID`/`messageID` 键，组装 `{info,parts}` 信封与页数组，返回**一个
JSON 字符串**让 V8 一次 `JSON.parse`。省掉 serde 大字符串解析 + napi 逐值桥接。

**parity 由构造保证**：raw-passthrough 保留 DB JSON 内层字节**逐字不变**，TS 消费方
`JSON.parse` 该串 == TS 参考臂 `JSON.parse` 同一份 DB JSON（同字节同解析器）；splice 只
加 id/sessionID/messageID 键（与 TS 臂相同）；canon 排序吸收 key 顺序差异。oracle 必须
新增 format:json 臂逐 case 验证 canon(JSON.parse(rust_json)) == canon(TS WithParts)。

签名（additive）：
```rust
#[napi(object)]
pub struct ReaderPageJson {
  /// 投影后的 WithParts[] 页数组 JSON 字符串；TS 侧 JSON.parse 一次。
  pub json: String,
  pub more: bool,
  pub next: Option<ReaderCursor>,
  pub session_exists: Option<bool>,
  pub media: Vec<MediaOmission>,
}

#[napi]
pub fn reader_page_json(id: u32, options: ReaderPageOptions) -> Result<ReaderPageJson>;
```
- 新 capability `reader.page-json.v1`（additive，abiMajor 仍 1）；loader fail-closed 检查。
- `ReaderPageOptions` 复用（limit/before/prune_compacted/media/probe_session/hydrate_batch）。

**投影路径分流**（保正确 + 优化常见路径）：
- `media==full && !prune_compacted` → **raw-passthrough**：`load_page_rows_raw` 读原始
  `data` 字符串（`row.get::<String>` 或 borrowed slice，**不 parse_row_json**），
  `project_raw_object(data, ids)` splice 键，`raw_page_json` 组装信封。media sidecar 空。
  这是性能门全部 e2e 场景（2mb-tool / media-512k-full / small / 120条）的路径。
- `media==omit || prune_compacted` → **serde 回落**：复用现有 `read_page`（Value 投影 +
  omit_media/prune_compacted_part），再 `serde_json::to_string(items)` 成 json 串返回。
  正确性逐字段对齐现有 object face；本波不做 raw 媒体替换（Stage B 后续）。

**project_raw_object splice 规则**（必须单元测试覆盖）：
- data 必须 trim_start 后以 `{` 开头，否则结构化错误（对齐 row_value）。
- 键前缀 `{"id":"<esc>","sessionID":"<esc>","messageID":"<esc>",`（键值用
  `serde_json::to_string` 转义）；rest = 原串首个 `{` 之后的全部字节。
- **空对象** `{}`：rest trim_start 后以 `}` 开头 → 去掉键前缀末尾逗号，避免 trailing comma。
- 非空对象：键前缀（带尾逗号）+ rest 直接拼接（rest 自带原有键与闭合 `}`）。
- 内层字节逐字保留（不解析、不重序列化、不归一化数字/unicode）——这是 parity 的根基。

**raw_page_json 信封**：`[{"info":<info_raw>,"parts":[<part_raw>,...]},...]`，
item 顺序 = read_page 升序 `(time_created,id)`；part 顺序 = part id 升序（同 object face）。

**TS 接线**：`data-plane.ts` 加 `readNativePageJson`（capability 检查 + kill switch +
fail-closed 回落）；`message-v2.ts` page() 优先 `readNativePageJson` → `JSON.parse(json)`
得 items，cursor/more/reconcile 包装不变。object face `readNativePage` 保留（parts/partsTail
仍用 object；format:json 本波只接 page）。

**性能门**：bench 加 format:json 臂（native e2e 经 reader_page_json + JSON.parse），
实测 2MB/512KB/120条/small vs TS e2e。目标：raw-passthrough 把大页拉回 ≤1.05× 或胜出；
若仍超差，记录诚实天花板（V8 parse + napi 单串传输成本不可避）。

**Stage B（后续，不在本波）**：raw 媒体省略——在原始串上扫描 `"url":"data:..."` 边界
替换占位符 + 计 sidecar bytes，连 base64 都不解析/不传 FFI，使 media-omit 大页真正快。

## 3. DB oracle 方案

### 3.1 双臂隔离构造

- 单一权威种子：`cases/<id>.json` 描述 `session` / `message` / `part` 行与查询参数。
- **TS 臂**：在独立临时实例中按种子建 DB（`ts.db`），调用 live `MessageV2.page/parts/...`。
  TS 臂可能触发 reconcile 写入，因此必须是独立 DB 副本。
- **Rust 臂**：`tests/reader_parity.rs` 用 rusqlite 按同一 `cases/<id>.json` 新建临时 DB
  （`rust.db`），`HistoryReplica::rebuild` 后调用新 face。
- 两臂不共享可变文件；「同库副本」指同一行集/同一 schema 的两个物理副本。
- schema 只需 `session` / `message` / `part` 的最小列集（与 `session.sql.ts:80-126` 一致：
  `id, session_id, message_id, time_created, time_updated, data`；无 COLLATE）。

### 3.2 对账方式

- **canon 归一化**（复用 schedule 语义，规则 10）：
  - 对象 key 递归排序；数组顺序**保留**（part/message 顺序就是契约）；
  - JS 数字归一化（整数值 double 不带 `.0`、`-0`→`0`、最短 round-trip）；
  - Rust 侧用 `chimera_schedule_core::json::canon_string`（dev-dependency path）。
- **逐 message/part 字节对账**：canon(TS `WithParts[]`) == canon(Rust `WithParts[]`)，逐 case。
  另对每个 item 单独对账，失败报告首个差异位置（仿 `parity.rs` `diff_report`）。
- **transcript golden**：整会话 `WithParts[]`（经 `stream` 全量）作为 `golden` 字段，
  Rust 臂与 TS 臂都必须等于 golden；这是最强的端到端顺序/边界断言。
- 已知允许差异：对象 key 顺序（native 排序 vs TS 插入序），canon 吸收；**不得**因此排序数组。

### 3.3 fixture 生成

推荐形式（偏离 schedule 的 `bun gen.ts`，理由：DB-backed 需要 `Database`/`Instance` 上下文）：
- `packages/chimera/test/session/reader-fixtures.ts`：纯数据 case 定义（可被生成器与 parity 测试导入）。
- `packages/chimera/test/session/reader-fixtures.gen.test.ts`：`SESSION_DATA_READER_GEN=1` 时运行，
  在标准 test preload + `provideTmpdirInstance` 下建 DB、调用 live TS reader、写
  `chimera-session-data/fixtures/reader/cases/<id>.json`（含 `golden`）。
- 若坚持脚本形式，可用同一 case 模块 + 动态 `OPENCODE_DB`；但必须复用真实 `MessageV2`
  与 reconcile，不得在生成器里复刻投影逻辑。

语料（中性 `ses_test_*` / `msg_*` / `prt_*` / provider `test-*`，无内网标识/凭据/本机路径）：
- 分页边界：120 message 会话上 limit=1/2/19/20/21/50/51；`more`/`next` 精确断言。
- 排序 tie：相同 `time_created` 不同 id；id 升序即 `(time,id)` 顺序。
- Unicode：中文/emoji 的 text 与 part id（验证字节序与 canon）。
- 大 tool 输出：64KB 确定性文本进入 golden；另设 2MB 仅性能 fixture（不写 golden，只记长度/hash）。
- base64 图片：小尺寸确定性 `data:image/png;base64,...`，覆盖 `full` 与 `omit`。
- compaction：local / remote / `tail_start_id` / aborted summary（对齐 data-plane.test 先例）。
- compacted tool part：`state.output` 被替换、`attachments` 被删。
- 空会话（session 存在、0 message）、不存在会话（NotFound）。
- 页内 message 无 part；`partsTail` limit 大于实际 part 数；part 顺序与 id 字典序。
- 分页跨页：第一页 `more=true`，第二页 cursor 精确衔接。

### 3.4 负例（必须响亮失败）

- 篡改任一 part 的 `text`/`state.output` → diff。
- 同一 message 内交换两个 part → diff（数组顺序契约）。
- 页内交换两个 message → diff。
- 数值 1-ulp 变化（如 `cost: 0.1` → `0.10000000000000002`）→ diff。
- `time_created` 改 1 → `more`/`next`/顺序 diff。
- 删除一个 `MediaOmission` sidecar 条目 / 改占位符 slot → diff。
- canon 自检向量：固定 JSON 的 TS canon 与 Rust canon 必须逐字节相同。

### 3.5 硬门与命令

- TS 双臂对账硬门：`SESSION_DATA_READER_RUST_EXPECT=1`（缺失 Rust `out/` 时 fail，不 skip）。
- Rust 臂始终在 cargo test 中运行；`out/` 为生成产物，gitignore。
- 命令（包目录 / 单 job 纪律）：
  - `cd packages/chimera && SESSION_DATA_READER_GEN=1 bun test --timeout 30000 test/session/reader-fixtures.gen.test.ts`
  - `cd chimera-session-data && CARGO_BUILD_JOBS=1 RAYON_NUM_THREADS=1 env -u CARGO_TARGET_DIR cargo test --jobs 1 --locked -- --test-threads=1`
  - `cd packages/chimera && SESSION_DATA_READER_RUST_EXPECT=1 bun test --timeout 30000 test/session/reader-parity.test.ts`
  - `cd packages/chimera && bun typecheck`
  - napi smoke：`bun chimera-session-data/tests/reader-napi-smoke.ts`（加载 staged `.node`）。

## 4. 实施分区（disjoint files + 波次）

> 原则：同一文件只属于一个 builder；跨波共享面用「契约冻结 + 生成产物」解耦。
> 本设计文档已冻结 §2/§3 的签名与 case JSON 形状，W1/W3 可并行启动。

### W0 — 设计（本任务，已完成）
- 产出：`chimera-session-data/CONTRACT-reader.md`。
- DoD：契约、oracle、分区、准入、风险齐全；无代码改动。

### W1 — Rust reader 核心
**Owned files**
- `chimera-session-data/src/history.rs`（新增 `ReaderPageOptions`/`ReaderPage`/`ReaderItem`/
  `ReaderCursor`/`MediaOmission`/`MediaBlob`、`read_page`/`read_parts`/`read_parts_tail`/
  `read_media_blob`、媒体省略 helper）
- `chimera-session-data/src/lib.rs`（4 个 napi 导出 + 3 个 capability）
- `chimera-session-data/Cargo.toml`（napi `serde-json` feature；dev-dep `chimera-schedule-core`）
- `chimera-session-data/Cargo.lock`（由 cargo 生成）
- `chimera-session-data/tests/reader_parity.rs`（Rust 双臂/负例，读 `fixtures/reader/cases`）

**Scope**
- 只读投影；复用 `row_object`、`prune_compacted_part`、`HistoryReplica` 索引。
- 不触碰 `writer.rs` / `spool.rs` / TS。
- `spawn_blocking` + 锁内读取；错误结构化。

**DoD**
- `cargo test --jobs 1 --locked -- --test-threads=1` 全绿（含 reader parity + 负例）。
- `contract_info()` 报告三个新 capability，`abiMajor=1`。
- 无 panic 跨 FFI；非法 `media` 值/未知 handle/缺失 part 返回结构化错误。
- 媒体省略/`full` 两模式与 `prune_compacted` 组合的单元测试覆盖。

### W2 — TS loader + 接线
**Owned files**
- `packages/chimera/src/session/data-plane.ts`（`ReaderDriver`、`getReaderDriver`、
  `readNativePage`/`readNativeParts`/`readNativePartsTail`/`readNativeMediaBlob`、
  capability 检查、kill switch、失败回落）
- `packages/chimera/src/session/message-v2.ts`（page/stream/recent/tail/parts/partsTail 的
  native 优先 + TS 回落；cursor 编解码留在 TS；reconcile 前置；compaction stream 用 20 条 page）

**Scope**
- 不新增 TS facade 文件，避免多一层；接口就近放在 `data-plane.ts`。
- native 缺失/失败时行为与当前完全一致（TS 参考臂）。
- `get()` / `hasMessages()` 暂不接 native（见 §6）。

**DoD**
- `bun typecheck` 通过。
- `bun test --timeout 30000 test/session/data-plane.test.ts test/session/history-view.test.ts`
  及 page/stream 相关测试全绿；无 native 环境下全绿。
- `CHIMERA_SESSION_DATA_READER=0` 时全部走 TS（有测试）。
- native 返回非法形状时回落且不抛给调用方。
- `stream` / `tail` / `recent` 顺序与早停语义不变（对照现有测试）。

### W3 — DB oracle harness + 测试
**Owned files**
- `packages/chimera/test/session/reader-fixtures.ts`（case 纯数据定义）
- `packages/chimera/test/session/reader-fixtures.gen.test.ts`（`SESSION_DATA_READER_GEN=1` 生成器）
- `packages/chimera/test/session/reader-parity.test.ts`（TS 双臂 + 硬门 + 负例）
- `chimera-session-data/tests/reader-napi-smoke.ts`（staged `.node` 冒烟）
- 生成产物：`chimera-session-data/fixtures/reader/cases/*.json`、`.../out/*.json`（out gitignore）

**Scope**
- 生成器只调用 live TS reader，不复刻投影逻辑。
- 不修改 W1/W2 owned files；case JSON 形状以 §3.3 为准。

**DoD**
- 生成器可重复产出相同 case/golden（确定性；时间/随机源固定）。
- Rust 臂 + TS 双臂 + 负例全绿；硬门缺失 out 时 fail 而非 skip。
- 大 payload/媒体/compaction/分页边界/空会话/NotFound 全覆盖。
- napi smoke：对象返回与 golden canon 字节相等，capabilities 形状正确。

### W4 — 打包与发布面验证
**Owned files**
- 无源码改动预期；仅验证 `packages/chimera/script/build-session-data.sh`、
  `packages/chimera/script/build.ts:171-186` 的打包路径。

**DoD**
- 单 job 构建并 stage `.node`（EDR 纪律）。
- `CHIMERA_BUILD_SKIP_SMOKE=1 OPENCODE_CHANNEL=latest bun run build --single --skip-install`
  成功；产物含 addon。
- `npm install -g --ignore-scripts <tarball>` + `command -v chimera` + `chimera --version` 冒烟。
- 不执行新二进制；cargo 单 job。

### 依赖/排序
- W1 → W2（W2 需要 W1 的 `.node` 做真实验证；接口签名已冻结，可先写代码）。
- W3 的 case 生成可与 W1 并行；W3 的 parity 测试依赖 W1 + W2。
- W4 依赖 W1（与 W2/W3 无文件冲突，可在 W1 后跑）。
- 共享文件：`history.rs`/`lib.rs`（仅 W1）、`data-plane.ts`/`message-v2.ts`（仅 W2）、
  `Cargo.lock`（仅 W1）。**无跨波同文件编辑。**

## 5. 准入 checklist（§16）

纯函数/只读数据面迁移默认开的前提是「形式化/逐字节 parity + 单元测试全绿」。
逐项勾选后才允许默认开：

- [ ] 三个新 capability 已广告；loader 检查 major/capability，失配 fail-closed 回 TS。
- [ ] 所有 case 的 page/parts/partsTail/stream/recent/tail/media 双臂 canon 字节相等。
- [ ] transcript golden 全量相等（顺序、边界、compaction 重排）。
- [ ] 负例（篡改/换序/1-ulp/时间/媒体索引）全部响亮失败。
- [ ] `cargo test`（单 job）+ `bun test` + `bun typecheck` 全绿。
- [ ] TS 参考臂保留在树内；`CHIMERA_SESSION_DATA_READER=0` 有测试证明回退。
- [ ] 性能门：对象返回 vs `JSON.parse` vs 纯 TS，在大 payload fixture 上实测并记录；
      无 CPU 回归，媒体省略场景 FFI 字节数显著下降。若对象返回劣于 `JSON.parse`，
      先加 `format:"json"` additive 选项再默认开。
- [ ] crate 无 AI SDK 依赖；无新二进制执行；无 `toModelMessages` 下沉。
- [ ] fixture 中性 `test-*`，无内网标识/凭据/本机路径。
- [ ] DB oracle 双臂物理隔离；TS 臂写入不污染 Rust 臂。
- [ ] EDR：cargo 单 job；build `CHIMERA_BUILD_SKIP_SMOKE=1 --skip-install`；npm `--ignore-scripts`。

## 6. 风险与待父会话拍板项

**风险**
1. **part 顺序语义**：TS 按 part id（SQLite BINARY）升序；Rust `str` Ord 为 UTF-8 字节序，
   理论上一致，但必须用 Unicode/tie 语料证明；任何按 `time_updated` 排序都会破坏契约。
2. **more/cursor 早停**：cursor 编解码留在 TS 可避免 base64 差异；compaction stream 用
   20 条 page 恢复 batch 级早停，但比现有「页内 20 批」多一次 SQL 准备开销，需性能确认。
3. **NotFound 语义**：仅首包探测；若把 `probe_session` 误用于后续页，会引入额外查询或
   错误 NotFound。测试必须覆盖「空会话」与「不存在会话」。
4. **媒体省略与渲染**：`omit` 产生的 `chimera-media://` 不能直接给 `<img>`；默认 `full`
   降低风险，但任何新消费者必须显式选择模式并处理占位符。
5. **napi 对象 vs JSON 收益**：未实测；对象构造可能在大 payload 上被逐值转换拖慢。
   性能门是默认开的必要条件。
6. **replica 陈旧**：page 不做 hash 围栏；带外 DB 写入可能短暂读到旧索引。缓解是
   reconcile 前置 + writer 同步；若实测有窗口，再加缓存 hash 或 expectedHash 参数。
7. **key 顺序**：native 对象 key 排序与 TS 插入序不同；canon 吸收，但若有消费者依赖
   `Object.keys` 顺序需单独评估（现有 compaction view 已存在同差异）。
8. **大 payload golden**：2MB fixture 会污染 golden/仓库体积；只进性能 fixture，不进 golden。

**父会话已拍板（2026-12-01，冻结）**
1. HTTP page 路由**不暴露** `media=omit` 查询参数；默认 `full` 保护渲染。`omit` 仅供明确不需要媒体的内部上下文/列表路径显式选用（消费方负责处理 `chimera-media://` 占位符）。
2. `get()` / `hasMessages()` **本波不纳入** native face，保持范围最小（page/parts/partsTail + 组合 stream/recent/tail）；留 TS，后续可选 face。
3. kill switch **单一** `CHIMERA_SESSION_DATA_READER=0`（含新 page/parts/media）；`CHIMERA_SESSION_DATA_PLANE=0` 仍最上层总关闭。不新增 per-face flag。
4. 性能门：对象返回须**不劣于** `JSON.parse` 基线（目标更快），CPU 回归容差 **≤5%**，媒体省略场景 FFI 字节数须显著下降；在 2MB 性能 fixture 实测记录。超容差 → 加 additive `format:"json"`（默认 `object`），对象 face 暂不默认开直到达标。性能门是默认开必要条件。
5. page **本波不加** `history_hash` 围栏（依赖 handle 生命周期 + reconcile 前置 + writer 同步，与现有 reader 一致）；带外写入短暂陈旧窗口为已知风险，实测有窗口再加缓存 hash/expectedHash。
6. 媒体省略**仅 `data:` URL**（内联 base64）；http/file URL 已是引用，不省略。
7. 大 tool 输出：**64KB 确定性文本进 golden parity**；**2MB 仅性能 fixture**（不写 golden，只记长度/hash）。
8. **napi 导出同步化（2026-12-01 父会话裁定，修正 §2.2）**：reader_page/parts/parts_tail/media_blob 改为同步 `#[napi] pub fn`（非 async/spawn_blocking）。理由：TS 消费方 page/stream/recent/tail/parts/partsTail 全同步，被 ~8 个非 owned 调用方（session.ts/HTTP/plan.ts/share-next.ts/prompt.ts/revert.ts/processor.ts）+ W3 生成器同步消费；async 化波及面大违背 (a) 保守边界。bun:sqlite 本就同步阻塞，同步 native 与现有架构一致，保留省 JSON.parse+媒体省略+Rust 对象构造收益。face 未发布，直接改签名不升版本。性能门仍按 §6.4 实测。
9. **部署裁定（2026-12-01 用户拍板，豁免 §6.4）：native json 全局默认开**。W1f raw-passthrough
   + W1g 单缓冲修复后实测（4 轮 clean median，200×5）：json 2MB 0.449ms ≤ object 0.487ms
   （单缓冲消除 4× 组装拷贝），但 native 大页仍输 TS——2MB json/ts **1.18×**、512KB 媒体
   json/ts **1.33×**（object/ts 1.22×）。**结构性 FFI 天花板**：DB→Rust 拷贝 + napi Rust→JS
   传输成本 > mmap 读优势（TS bun:sqlite 直给 JS 串免 FFI 往返）；512KB json 多付 V8 parse
   0.097ms。继续压大页无收益（物理边界非实现）。**native 真实赢**：small json/ts **0.31×**
   （3× 快）、120 多节点 json/ts **0.80×**（1.25× 快）；媒体省略 **−99.9% FFI 字节**（内存赢）。
   用户接受大页 1.18-1.33× 回退（豁免 §6.4 ≤5% 门），赌典型会话净正（多小快读 outweigh
   偶发大慢读）。json-first 经 nativePageResult 接 page/stream/recent/tail；parts/partsTail
   + compaction prune 留 object face；kill switch `CHIMERA_SESSION_DATA_READER=0` 紧急回退 TS。
   Stage B raw 媒体省略（媒体重大页真实赢）+ Tier2 TS（会话循环每步赢）留后续。

## 7. 硬规（实施时必须遵守）

- **EDR**：禁新二进制执行；Rust 执行走 cargo target 通道；cargo 单 job
  （`CARGO_BUILD_JOBS=1 --jobs 1 RAYON_NUM_THREADS=1 env -u CARGO_TARGET_DIR --locked`）；
  build 一律 `CHIMERA_BUILD_SKIP_SMOKE=1` + `--skip-install`；`npm i -g --ignore-scripts`。
- **内容纪律**：fixture 中性 `test-*` provider id；无内网标识/凭据/本机路径。
- **测试**：从包目录 `bun test --timeout 30000`；`bun typecheck`；不在仓库根跑测试。
- **不改无关在途文件**；开工前确认 `chimera-session-data` 工作树干净。
- **wire 变更**：任何字段/顺序/类型变更先改本契约并升 face 版本，不得静默重解释。
- **mutation gate**：写文件若被拦，先 `chimera_predesign` 声明目标文件再 replay。