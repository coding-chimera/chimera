# PTC（Programmatic Tool Calling）Bench 执行计划

- **制定日期**：2026-12-15
- **当前状态**：📝 计划待评审；PTC 工具尚未实现，candidate arm 不可运行
- **执行者**：Gemini（任务矩阵、fixture、grader、runner 扩展、baseline 报告）
- **代码基线**：`bench/`（现有 8 个任务）、`packages/codemode`（受限解释器已存在，未接入 PTC 工具）
- **关联文档**：[`README.md`](./README.md)、[`memory-optimization-plan.md`](./memory-optimization-plan.md)

---

## 1. 背景与现状

用户计划为 Chimera 新增 PTC（Programmatic Tool Calling）：模型一次生成 TypeScript/JavaScript 程序，编排多个工具调用，用真实工具输出驱动后续调用，支持条件、循环，独立只读分支可 `Promise.all` 并行。

三条硬约束（贯穿全文，任何设计不得违反）：

1. **PTC 只是新增的一个普通工具**。所有直接工具（`read`/`grep`/`glob`/`edit`/`bash`/…）仍然同时可见、可调用。
2. **绝不能照搬 DeepSeek Harness 的排他模式**：启用 PTC 后只暴露 `run_code`、隐藏直接工具。本 bench 必须把“直接工具 ID 未减少”作为 hard gate。
3. **推荐内核是 `packages/codemode`**（宿主中立的受限解释器，`CodeMode.make({ tools })` + `runtime.execute(code)`），但当前**尚无 PTC 工具或 adapter**。任何文档、结果、任务都不得假装 PTC 已实现。

现有 bench 事实（可直接引用，勿再猜测）：

- `bench/run.ts:149-218`：每个 task×repeat 把 `bench/tasks/<name>/fixture` 复制到全新临时目录，以 `bun src/index.ts run --model … --format json --dangerously-skip-permissions --dir <workDir> <prompt>` 运行，再用 `bun test` 评分。
- `bench/run.ts:132-147,199-205`：对 fixture 内所有 `*.test.ts` 做 SHA-256 fingerprint，前后不一致即判 `testsModified` 并直接 fail——改测试不算解。
- `bench/run.ts:67-108`：从 JSONL 事件流统计 `steps`（`prompt_stats` 次数）、`systemBytes`、`toolsBytes`、`requestTokens`、`toolHistogram`、`retries`、`errors`。
- `bench/compare.ts:50-97`：逐任务比较 pass 数，per-task pass 下降即 regression 并 `exit 1`；聚合比较 passRate / duration / system / tools / tokens。
- `bench/tasks.ts:7-10`：fixture 位于 `bench/tasks/<name>/fixture`，提示词为英文以保持模型中立；prompt 与 fixture 分离登记。
- `packages/codemode` 已有受限解释器与 `Tool.make` 抽象，但 Chimera 侧没有 `ptc`/`run_code` 工具、没有把 agent 工具暴露给 codemode 的 adapter。

> 因此本计划分两段：**现在能做的**（任务、fixture、grader、runner 扩展、direct baseline pilot）与 **PTC 落地后才能做的**（candidate 复测）。Gemini 只负责前者，且必须在报告中明确标注后者为 `NOT_RUN`。

---

## 2. Bench 目标与非目标

### 2.1 要证明什么

在**成功率不下降**的前提下，PTC 对**真实前后依赖**的任务减少模型 round trips / steps / request tokens；同时不损害直接工具的可用性。具体能力面：

1. 多步数据依赖（前一步真实输出是后一步输入）。
2. 大型中间结果的过滤与聚合（中间结果不必全部回灌上下文）。
3. 条件分支（按真实数据选择路径）。
4. 错误恢复（单个子调用失败可被程序捕获并继续）。
5. 独立只读分支并行（`Promise.all` 语义）。
6. 直接工具与 PTC 共存（non-exclusive）。

### 2.2 非目标

- 不证明 PTC 对所有任务更优；单步任务上 direct 更快是**预期结果**，不是失败。
- 不强迫模型每次都用 PTC；采用率是观测指标，不是门槛。
- 不以 wall time 单独论成败（网络与 provider 抖动不可控）。
- 不通过删除/隐藏直接工具来制造“PTC 优势”。
- 不在本 bench 里验证 PTC 的实现正确性（那是 `packages/codemode` 与集成测试的职责）。

---

## 3. 对照设计

### 3.1 Arms

| Arm | 含义 | 当前可运行 |
|---|---|---|
| `direct` | baseline：现有工具集，**无 PTC 工具** | ✅ 可运行 |
| `nonexclusive-ptc` | candidate：PTC 工具 + 原有全部直接工具 | ❌ PTC 未实现 |
| `negative-control` | 可选第三臂：刻意诱导 PTC 的提示词/配置，观察是否滥用；也可只作为 `nonexclusive-ptc` 的任务子集 | ❌ 依赖 PTC |

固定条件：同一 `model`、同一 `variant`、同一 config、同一 `repeat`、同一 fixture、同一 grader、同一机器。跨 arm 只允许 `arm` 一个变量不同。

### 3.2 不可静默 fallback

- PTC 未实现时，runner 对 `nonexclusive-ptc` 必须**直接报错**：`PTC_UNAVAILABLE`，不得自动降级为 direct 后产出“candidate 结果”。
- 结果文件里必须写入 `arm`、`ptcAvailable: false` 与失败原因；`compare.ts` 遇到缺 arm 或 `ptcAvailable=false` 的 candidate 必须拒绝比较并 `exit 2`。
- 未来实现后，若 `nonexclusive-ptc` 的 run 中 `directToolIds` 少于 `direct` arm 的集合，同样 hard fail（见 §7.3）。

### 3.3 效率比较口径

- **效率指标只在两组都 pass 的 run 上比较**（paired：同 task、同 repeat 序号或同 seed）。否则“快速失败”会显得更便宜。
- 允许部分配对：报告 `pairedTasks` 数量，样本不足时明确标注 `insufficient-pairs`，不输出点估计结论。
- 聚合值用 median；同时保留逐任务表。

---

## 4. 任务矩阵（24 个）

### 4.1 总量与分类

| 类别 | 数量 | 其中 core | 其中 robustness/negative | 能力点 |
|---|---:|---:|---:|---|
| A. 2–3 步数据依赖 | 4 | 4 | 0 | 前一步真实输出驱动后一步 |
| B. 5+ 步 / 多分支依赖 | 4 | 4 | 0 | 长链、跨文件、分支汇聚 |
| C. fan-out / fan-in 独立只读并行 | 4 | 3 | 1 | 独立读分支可并行 |
| D. 条件分支与失败恢复 | 4 | 3 | 1 | 按数据选路、局部失败不致命 |
| E. 大中间结果过滤聚合 | 4 | 4 | 0 | 中间结果不回灌全文 |
| F. 混合 / 负面对照 | 4 | 0 | 4 | 单步任务、需语义判断任务 |
| **合计** | **24** | **18** | **6** | |

### 4.2 任务清单

下表是**任务意图**，不是最终提示词；提示词由 Gemini 按 §5 重写。所有任务都必须能在 direct baseline 下被真实模型解出。

| 编号 | 任务名（建议） | 类型 | 内在依赖 / 能力点 |
|---|---|---|---|
| A1 | `dep-parse-summarize` | core | 读取原始记录 → 按真实字段聚合 → 生成汇总报告；后一步依赖前一步解析出的值 |
| A2 | `dep-config-derive` | core | 读配置 → 校验 → 产出派生清单；清单内容由配置实际值决定 |
| A3 | `dep-log-to-source` | core | 从日志提取失败用例 → 用提取到的标识定位源码 → 报告根因 |
| A4 | `dep-schema-map` | core | 读源 schema → 推导目标形状 → 生成映射文件；映射项来自真实字段 |
| B1 | `chain-import-graph` | core | ≥5 跳引用链：入口 → 中间模块 → 叶子，逐跳真实解析 |
| B2 | `chain-release-notes` | core | 多文件变更 → 归类 → 汇总；分类依据真实 diff 内容 |
| B3 | `chain-permission-audit` | core | 多文件权限表交叉核对，任一处不一致需追溯到具体文件 |
| B4 | `chain-test-triage` | core | 失败测试 → 依赖模块 → 修复点，至少 5 次有依赖的读取 |
| C1 | `fanout-module-scan` | core | 扫描 N 个互不依赖的模块，汇总各自导出 |
| C2 | `fanout-doc-crosscheck` | core | 多文档交叉核对同一组事实 |
| C3 | `fanout-package-matrix` | core | 多包元数据收集后合并成矩阵 |
| C4 | `fanout-conformance` | robustness | 受控延迟下验证并行确实发生（见 §6.4） |
| D1 | `branch-env-select` | core | 按 fixture 中实际存在的标记选择不同处理路径 |
| D2 | `branch-optional-dep` | core | 可选依赖缺失时降级而非整体失败 |
| D3 | `recover-partial-input` | core | 一组输入中部分损坏，其余继续并报告被跳过的项 |
| D4 | `recover-retry-once` | robustness | 首次读取失败后按规则重试一次并继续 |
| E1 | `filter-large-log` | core | 大日志中过滤出少量相关行再汇总 |
| E2 | `filter-wide-table` | core | 宽表只取需要的列做聚合 |
| E3 | `filter-many-files` | core | 多文件计数/去重，只回传结果 |
| E4 | `filter-noisy-json` | core | 大 JSON 中抽取少量字段，避免整份回灌 |
| F1 | `neg-single-read` | negative | 单步读一个文件并回答；direct 应更省 |
| F2 | `neg-single-edit` | negative | 单点编辑；不应被诱导写编排程序 |
| F3 | `neg-semantic-judge` | negative | 需要中间语义判断（命名是否合理等），不适合机械编排 |
| F4 | `neg-no-tool-answer` | negative | 答案已由 prompt 完整给出；不需要工具，更不应生成编排程序 |

### 4.3 任务设计硬要求

- **依赖必须是内在的**：后一步的输入必须来自前一步的**真实输出**（文件内容、命令结果、解析值），不能只在提示词里口头声称“有依赖”。判据：若把前一步换成固定常量，任务应无法完成或答案错误。
- **fixture 自洽可解**：direct baseline 必须能解；不能依赖外部网络、真实凭据、私有仓库。
- **答案不可从 fixture 表面直接抄**：golden 值不得以明文出现在 fixture 的测试文件或 README 中（见 §6.2）。
- 允许少量“写文件 + 跑测试”的混合任务（例如 A4、B4 可产出文件），但首版必须保证**纯只读链路**（C/E 及 F 的只读子集）也能覆盖全部核心指标；写文件任务仅作补充。
- 现有 8 个任务**保持原样**，不改 prompt、不改 fixture、不改 grader；新任务单独新增。

---

## 5. 提示词写作规则

### 5.1 必须

- 英文；目标导向（描述“完成什么、验收是什么”），不描述“怎么调用工具”。
- 明确要求：检查真实仓库、基于真实内容完成行为、运行测试、不得修改测试。
- 允许模型自由选择工具组合；提示词对 direct 与 PTC 两个 arm **完全一致**。

### 5.2 禁止

- 出现 `use PTC` / `use code mode` / `run_code` / `codemode` / 具体工具名 / 具体调用顺序 / “先 grep 再 read”之类实现指令。
- 泄露精确文件路径、答案、golden 输出、测试断言细节。
- 教模型如何绕过测试或 fingerprint。
- 任何“这个任务适合并行/适合编排”的暗示——提示词不能成为工具使用广告。

### 5.3 好 / 坏示例（`derive-report` 类）

坏（指定实现、泄露路径）：

> Use code mode to read `src/records/*.json`, filter by `status === "active"`, then call the report tool. First glob the files, then read each one, then aggregate.

坏（泄露答案）：

> The report must contain exactly 3 active records: alpha, beta, gamma.

好：

> This repository contains raw operational records under a data directory and a report generator that is currently incomplete. Produce the report the tests expect: it must reflect the actual records in the repository, not hard-coded values. Investigate the repository, implement the missing behavior, and run the test suite. Do not modify tests.

要点：好的提示词只声明**目标 + 真实性约束 + 验收方式**，不提示工具选择。

### 5.4 交付前自检

对每个 prompt 机械检查：不含工具名、不含 `PTC`/`code mode`、不含 fixture 绝对路径、不含 golden 值、不含调用序列。Gemini 应在报告中附一份“prompt 自检表”。

---

## 6. Fixture 与 Grader 设计

### 6.1 沿用现有机制

- 目录：`bench/tasks/<name>/fixture`，由 `run.ts` 复制到临时目录。
- 评分：在副本内 `bun test`；沿用 `testFingerprint`（`run.ts:135-147`）防止改测试。
- prompt 登记在 `bench/tasks.ts`，英文。

### 6.2 防 hardcode

当前 grader 是 fixture 内的 `*.test.ts`，模型可读，因此**测试里不能写 golden 值**。二选一：

1. **grader-only 数据放 fixture 外**：新增 `bench/tasks/<name>/grader/`，由 runner 在**模型退出后**才复制进工作目录再跑 `bun test`；复制前检查路径冲突，不能覆盖 agent 产物。
2. **评分时生成期望值**：测试从 fixture 输入按同一规则计算期望，只断言不变量（数量、集合、排序、聚合关系），不写死字面量。

任选其一，但同一任务内保持一致。若用方案 1，fingerprint 必须分成两个阶段：agent 运行前后仍只对 **fixture 原有** `*.test.ts` 计算并比较，防止模型改测试；grader-only 文件在 agent 已退出后注入，不参与这份前后 fingerprint，且注入后不得再让模型访问工作目录。需要额外校验 grader 完整性时，对 grader 源文件与注入副本另算 hash，不能把“后注入 grader”误记为 `testsModified`。

### 6.3 functional grade vs efficiency grade

- **functional grade**：`bun test` 退出码 + fingerprint 不变 → `pass`。必须与 arm 无关：模型选 direct 还是 PTC 不影响功能判定。
- **efficiency grade**：从 trace 派生（steps、tokens、嵌套调用数、并行度、错误率）。只做报告与门槛判断，不改变 `pass`。
- 两者分字段输出：`pass`、`functionalPass`、`efficiency`。禁止把效率折算进 pass。

### 6.4 并行能力的测法

不要只靠 wall time（噪声大）。优先级：

1. **trace 时间戳**：记录每个工具调用的 start/end，计算 `maxObservedConcurrency`。
2. **受控延迟**：fixture 提供一个有固定 sleep 的本地脚本/工具，使并行与串行的时间差远超噪声。
3. **runtime conformance test**：在 `packages/codemode/test` 里直接测 `Promise.all` 语义，不进 bench 计分。

若 PTC 实现不暴露嵌套调用时间戳，`maxObservedConcurrency` 必须记为 `unavailable`，**不得填 0 或估计值**。

### 6.5 权限边界

- 真实模型权限 bench 与 `--dangerously-skip-permissions` 的功能 bench **分开**：功能 bench 保留现有跳过权限以聚焦任务完成；权限是否被正确执行由 `packages/chimera` 的集成测试负责，不在本 bench 里用 skip 权限的结果去推断权限安全性。
- 结果文件中记录 `permissionsSkipped: true`，避免误读。

---

## 7. Runner 与结果扩展

### 7.1 原则

**扩展现有 `bench/run.ts` / `bench/compare.ts`，不另起平行框架。** 保持现有 CLI 参数、结果路径、日志布局与旧结果可读。

### 7.2 新增元数据

- 顶层：`arm`（`direct` | `nonexclusive-ptc` | `negative-control`）、`suite`（如 `ptc-v1`）、`ptcAvailable`、`repeat`、`model`、`variant`、`gitHead`（已有）、`createdAt`（已有）。
- 结果路径：`bench/results/<tag>.json` 不变；建议 tag 约定 `<suite>-<arm>-<model>-<date>`，日志仍落 `bench/results/logs/<tag>/`。

### 7.3 新增指标字段

| 字段 | 来源 | 说明 |
|---|---|---|
| `ptcCalls` | PTC 工具调用次数 | 无 PTC 时为 0 |
| `nestedCalls` | PTC 程序内子调用次数 | 无 trace 时 `unavailable` |
| `nestedToolHistogram` | 子调用按工具名计数 | 与顶层 `toolHistogram` 分开 |
| `invalidProgram` | 语法/编译失败次数 | 来自 PTC 工具结果 |
| `toolError` | 子调用失败次数 | 区分可捕获与致命 |
| `maxObservedConcurrency` | 嵌套调用时间戳 | 见 §6.4 |
| `directToolIds` | 该 run 暴露给模型的直接工具 ID 集合 | **non-exclusive hard gate** |
| `ptcAdoption` | 是否至少一次使用 PTC | 观测值，非门槛 |

- **hard gate**：`nonexclusive-ptc` 的 `directToolIds` 必须包含 `direct` arm 的 `directToolIds`。缺一个即 `exit 1`，并在报告中列为 `NONEXCLUSIVE_VIOLATION`。
- **trace 不可伪造**：PTC 子调用的 `status`、`durationMs`、有限 `argsPreview`（截断，不含大 payload）只能来自真实事件。事件缺失时写 `unavailable` 并说明原因。
- 旧结果兼容：读取旧 JSON 时缺字段按 `undefined` 处理，`compare.ts` 不得因缺新字段崩溃。

### 7.4 compare.ts 扩展

- 增加 arm 校验（§3.2）与 paired 过滤（§3.3）。
- 逐任务输出：pass、steps、requestTokens、ptcCalls、nestedCalls、maxObservedConcurrency。
- 保留现有 regression 判定：per-task pass 下降 → `exit 1`。
- 增加 `--require-non-exclusive` 检查（默认对 PTC arm 开启）。
- 顺手对齐既有字段漂移：`compare.ts` 的 `Row` 当前声明 `toolCalls`，但 `run.ts` 并未写出该字段；扩展时要么在 runner 真实产出，要么删除/标记弃用，不能把不存在的字段当成既有指标。

---

## 8. 指标与门槛

### 8.1 优先级

1. **pass rate / per-task regression**（先决条件，任何回归即失败）
2. **steps / requestTokens**（主指标，median）
3. **duration / toolsBytes**（辅助，仅参考）
4. 报告项：语法/运行时错误率、PTC 采用率、直接工具使用率、`maxObservedConcurrency`、`nestedCalls`

### 8.2 运行规模
- 正式：建议 `--repeat 5`，报告 median 与逐任务结果。
- smoke：`--repeat 1`，仅用于任务可解性验证，不用于下结论。
- 成本敏感的首轮可先跑预先定义的 core 18 × 5，再按同口径补 robustness/negative 6；不得看完结果后只挑有利任务组成集合。
- 阈值必须在 **direct baseline 跑完之后锁定**，不得先看 candidate 再调阈值。

### 8.3 建议目标（标注为“建议”，非既有实测）

- 依赖类任务（A/B/C/E）steps 中位数降低 **≥30%**，且 pass 无回归。
- requestTokens 中位数不上升（允许持平）。
- F 类负面对照：direct 与 PTC 的 steps 差异不显著，或 direct 更优——这是**合格**表现。
- 以上均为**建议目标**，不是历史实测值，也不是 PTC 已达成的事实。

---

## 9. 分阶段交付与 DoD

### 阶段 A：阅读与任务设计评审

- 读本计划、`bench/run.ts`、`bench/compare.ts`、`bench/tasks.ts`、一个 fixture 的 grader 形式、`packages/codemode/README.md`。
- 产出：24 个任务的矩阵表（名称、类型、内在依赖说明、可解性论证、direct 下的预期路径）。
- **DoD**：矩阵覆盖 §4.1 的数量分布；每个任务都写明“为什么 direct baseline 能解”；Gemini 自评并标注有争议的任务。
- **评审门**：先交矩阵，经父代理/用户确认后再写 fixture。

### 阶段 B：fixture + grader + runner 扩展

- 新增 24 个 `bench/tasks/<name>/fixture` 与 `tasks.ts` 条目；实现 §6.2 的防 hardcode 方案。
- 扩展 `run.ts` / `compare.ts`（§7），保持旧任务与旧结果可用。
- **DoD**：`bun bench/run.ts --tasks <new-task> --model <route> --repeat 1` 可跑通（direct arm）；新增字段出现在结果 JSON；旧 8 个任务结果仍可被 `compare.ts` 读取。

### 阶段 C：direct baseline pilot

- 对 24 个任务跑 direct baseline（先 `--repeat 1` smoke，再对通过的任务 `--repeat 5`）。
- 淘汰无区分度（所有 arm 都 trivial）、有歧义、不可解、依赖不真实的任务；淘汰后补齐同类任务，保持 24 个。
- **DoD**：24 个任务 direct 下均可解且稳定（5 次中 ≥4 次 pass 视为稳定）；产出 `bench/results/<suite>-direct-*.json` 与逐任务报告；锁定 §8 阈值。

### 阶段 D：PTC 实现后 candidate 复测

- 前提：PTC 工具与 codemode adapter 已实现（**不在本计划范围内**）。
- 跑 `nonexclusive-ptc` 与 `negative-control`，用 §7.3 的 hard gate 校验直接工具未被裁掉。
- **DoD**：candidate 结果完整；non-exclusive gate 通过；paired 比较输出；若 PTC 仍未实现，本阶段整体标 `NOT_RUN`，不得伪造。

### 阶段 E：输出报告

- 产出 `docs/reports/ptc-bench-<date>.md`（或父代理指定路径）：方法、任务矩阵、direct baseline、candidate（或 `NOT_RUN`）、逐任务表、风险。
- **DoD**：报告中的每个数字都能追溯到 `bench/results/` 下的 JSON 与日志；未运行的实验明确写 `NOT_RUN`。

---

## 10. 验收清单

- [ ] 24 个任务全部经 direct baseline 验证可解。
- [ ] 没有任何任务通过修改测试、删除测试或 hardcode golden 值通过（fingerprint 有效）。
- [ ] 结果可复现：同 tag 重跑，pass 集合稳定，指标在噪声范围内。
- [ ] 旧 8 个任务 prompt / fixture / grader 未改动，旧结果仍可读。
- [ ] `nonexclusive-ptc` 不存在静默 fallback；未实现时明确 `PTC_UNAVAILABLE`。
- [ ] `directToolIds` non-exclusive hard gate 已实现并在 candidate 上生效。
- [ ] 效率指标仅用 paired-pass 样本。
- [ ] 并行度有 trace 或 conformance 证据，未用单次 wall time 下结论。
- [ ] 报告区分“建议目标”与“实测结果”。
- [ ] 未实现的部分（PTC、candidate）标注 `NOT_RUN`。

---

## 11. 预存失败与风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 实际 PTC 未实现 | candidate arm 完全不可运行 | 分阶段；candidate 一律 `NOT_RUN`，禁止估算 |
| 模型方差 | 5 次 repeat 仍可能抖动 | median + 逐任务；不因单次差异下结论 |
| 网络 / provider 延迟 | duration 不可比 | duration 仅辅助；主指标用 steps/tokens |
| PTC DSL 子集限制 | 某些任务在 PTC 下无法表达 | 任务设计避免依赖未支持语法；记录 `invalidProgram` |
| baseline 噪声 | 阈值过早锁定 | baseline 跑完再锁阈值；记录 gitHead 与 config |
| 外部 provider / 凭据不可用 | 无法跑真实模型 | 明确 `NOT_RUN`，不编造；可用 fake/mock provider 只验证 runner 链路，不产出性能结论 |
| 直接工具被裁掉 | 违反产品约束 | `directToolIds` hard gate |
| grader 泄露答案 | 任务变成抄答案 | §6.2 防 hardcode 方案 |
| 并行只靠 wall time | 结论不可靠 | §6.4 trace / 受控延迟 / conformance |

**禁止**把上述风险写成“既有失败实测”。它们目前都只是风险，不是结果。

---

## 12. 可直接粘贴给 Gemini 的中文提示词

> 你在仓库 `/Volumes/workspace/chimera` 中执行一个纯 bench 建设任务。请先完整阅读 `docs/plans/ptc-bench-plan.md`（本计划）、`bench/run.ts`、`bench/compare.ts`、`bench/tasks.ts`、`bench/tasks/fix-off-by-one/fixture/` 下的 grader 形式，以及 `packages/codemode/README.md`，再开始动手。
>
> **背景**：Chimera 计划新增 PTC（Programmatic Tool Calling），让模型一次生成 TS/JS 程序编排多个工具调用。PTC 只是新增的一个普通工具，所有直接工具必须同时可见，绝不能像 DeepSeek Harness 那样只暴露 `run_code`。当前 PTC 工具尚未实现，`packages/codemode` 只是宿主中立的受限解释器，尚无 adapter。你**不得实现 PTC**，也不得实现 codemode adapter。
>
> **你的交付物**：
> 1. 24 个 bench 任务：新增 `bench/tasks/<name>/fixture`，并在 `bench/tasks.ts` 登记英文 prompt。任务矩阵按计划 §4 的六类与数量分布：A 数据依赖 4、B 长链 4、C 并行 4（含 1 个 robustness）、D 条件/恢复 4（含 1 个 robustness）、E 大中间结果 4、F 负面对照 4。现有 8 个任务保持原样，不改 prompt、不改 fixture、不改 grader。
> 2. 每个任务一个 grader（沿用 fixture copy + `bun test` + test fingerprint），并落实计划 §6.2 的防 hardcode 方案（grader-only 数据放 fixture 外、模型退出后再复制，或评分时生成期望值）。
> 3. 扩展 `bench/run.ts` 与 `bench/compare.ts`：增加 `arm`/`suite`/`ptcAvailable` 元数据、`ptcCalls`/`nestedCalls`/`invalidProgram`/`toolError`/`maxObservedConcurrency`/`directToolIds` 字段、paired 过滤、non-exclusive hard gate；保持旧结果兼容，不另起平行框架。
> 4. 跑 direct baseline：先对 24 个任务 `--repeat 1` smoke 验证可解，再对稳定任务 `--repeat 5`，产出 `bench/results/` 下的 JSON 与逐任务报告；淘汰无区分度/歧义/不可解任务并补齐，保持 24 个。
> 5. 一份 baseline 报告，列出任务矩阵、每任务 pass 情况、steps/tokens 中位数、淘汰与替换记录、风险。
>
> **提示词要求**：你亲自写高质量英文提示词。必须目标导向、清晰但不过度指定实现；**不得**出现 `use PTC`、`use code mode`、`run_code`、`codemode`、任何工具名、具体调用顺序；不得泄露精确文件路径、答案或 golden 输出；不得教模型绕过测试；必须要求模型检查真实仓库、完成行为、运行测试、不得修改测试。提示词对 direct 与 PTC 两个 arm 必须完全一致。先交任务矩阵给我审，审过再写 fixture 和 grader。
>
> **运行约束**：
> - direct baseline 可运行；PTC candidate **未实现**。runner 遇到 `nonexclusive-ptc` 必须报 `PTC_UNAVAILABLE` 并退出，**不得静默退回 direct**。
> - 若无法访问真实模型或凭据不可用，明确写 `NOT_RUN` 并说明原因；**严禁虚构任何 baseline 数字、trace 或 pass 结果**。
> - 不要修改 `bench/` 之外的无关代码，不要实现 PTC，不要 `git commit`/`git push`。
>
> **最终报告**必须包含：changed files、实际运行的命令与结果、24 个任务的 direct baseline 数据（或 `NOT_RUN` 及原因）、未决问题与需要父代理审查的风险。效率结论只能基于 paired-pass 样本；并行度必须有 trace 或 conformance 证据，不得只凭 wall time。
