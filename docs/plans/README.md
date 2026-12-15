# Chimera 工程计划索引 (`docs/plans/`)

本目录统一收口 Chimera 的活跃与搁置工程计划；审计与基准报告归档于 [`docs/reports/`](../reports/)，具体子系统设计规格仍在 [`packages/chimera/specs/`](../../packages/chimera/specs/)。

## 活跃与搁置计划

| 文档 | 状态 | 最后更新 | 范围与说明 |
| --- | --- | --- | --- |
| [database-separation-and-pruning-plan.md](./database-separation-and-pruning-plan.md) | 实施中（Phase 1–2） | 2026-12-14 | 数据库多库分离（4+2 拓扑）、工具输出脱库（`ToolSpool` + `LiveToolParts`）与 L0–L3 分级裁剪计划 |
| [memory-optimization-plan.md](./memory-optimization-plan.md) | 待评审 / 待开工 | 2026-12-10 | 面向数百 Agent 并行架构的分阶段内存优化计划（Phase 0 止血堵漏 → Phase 1 连接池化与等待态脱脂 → Phase 2 基线与多 Worktree 轻量化） |
| [ptc-bench-plan.md](./ptc-bench-plan.md) | 待评审 / PTC 未实现 | 2026-12-15 | PTC（Programmatic Tool Calling）bench 执行计划：24 任务矩阵、direct vs nonexclusive-ptc 对照、fixture/grader/runner 扩展与分阶段交付（可直接交接 Gemini） |
| [RUST_FULL_MIGRATION_PLAN.md](./RUST_FULL_MIGRATION_PLAN.md) | 部分推进 / 待裁定 | 2026-11-30 | 全量 Rust 化主线规划（含 Rust 调度内核、`chimera-session-data`、`chimera-transport`、oracle 门禁等） |
| [GPUI_DESKTOP_PLAN.md](./GPUI_DESKTOP_PLAN.md) | 技术选型已定，实施暂缓 | 2026-10-29 | 原生桌面端（GPUI）调研与接入方案 |
| [WEBUI_FOCUS_REDESIGN_PLAN.md](./WEBUI_FOCUS_REDESIGN_PLAN.md) | 设计定稿，等待开工 | 2026-10-14 | WebUI 聚焦化与服务端状态同步详细设计 |

## 关联审计报告

- [2026-12-10 内存占用深度审计报告](../reports/memory-audit-2026-12-10.md)：覆盖启动基线、双 MemoMap、`chimera-session-data` / SQLite、Session 活跃堆、多代理编排、CodeGraph 与 SSE 的实测及定量归因。

---

## 已归档 / 已完成历史文档清单

以下历史计划与一次性分诊文档已于 2026-12-10 从工作树清理（已全部落地或被新计划取代）。历史全文保留在 Git 记录中，可通过 `git show <commit>:<path>` 随时查阅：

| 原路径 | 最后提交 | 日期 | 处置说明 |
| --- | --- | --- | --- |
| `BROWSER_AUTOMATION_PLAN.md` | `f904e77904` | 2026-10-30 | 9/9 阶段已完成并验收 |
| `BROWSER_TOOLING_PLAN.md` | `597b8ceebd` | 2026-10-21 | 进程注册 / headed / 截图可见性已落地 |
| `CHIMERA_REFACTOR_PLAN.md` | `05d15683b6` | 2026-10-14 | 分层门禁已落地；其余线分别并入专项计划 |
| `OPEN_SOURCE_PLAN.md` | `c277ef309f` | 2026-07-04 | 开源准备与三包许可证边界已落地 |
| `PROMPT_OPTIMIZATION_PLAN.md` | `5b60d5bf89` | 2026-09-09 | 系统提示词优化已实施 |
| `RUST_MIGRATION_PLAN.md` | `3273850b17` | 2026-10-20 | 早期调研，已被 `RUST_FULL_MIGRATION_PLAN.md` 取代 |
| `ULTRACODE_PLAN.md` | `2e28461608` | 2026-10-26 | `orchestrate` Phase 0–4 全部落地 |
| `UPSTREAM_FEATURE_TRIAGE.md` | `59fb6f6f61` | 2026-10-14 | 历史 F 线特性分诊台账 |
| `UPSTREAM_GRAPH_TRIAGE.md` | `4d21195c8f` | 2026-09-17 | G1 图同步批次已完成 |
| `UPSTREAM_KERNEL_V2_INVENTORY.md` | `34fe2ddadc` | 2026-09-17 | 一次性 K-v2 前置三方差异盘点 |
| `UPSTREAM_KERNEL_V2_P0_FINDINGS.md` | `1562cba3a8` | 2026-09-17 | 一次性 K-v2 P0 核查结论 |
| `UPSTREAM_RUST_KERNEL_PLAN.md` | `73bf9bc6f3` | 2026-09-18 | `codegraph-kernel` 采纳收口，原生提取已默认启用 |
| `UPSTREAM_V2_MIGRATION_PLAN.md` | `bc6620bb87` | 2026-10-23 | L0–L3 底座迁移已完成 |
| `WEBUI_CHIMERA_ADAPTATION_PLAN.md` | `48da2f8e33` | 2026-06-29 | 旧版 WebUI 适配完成，已由独立 `chimera-webui` 取代 |
| `WEBUI_PERFORMANCE_PLAN.md` | `89d3aecb45` | 2026-09-17 | W1–W5 与六组件性能修复已落地；旧预算已淘汰 |
| `packages/chimera/BUN_SHELL_MIGRATION_PLAN.md` | `e2a5e76c5d` | 2026-06-11 | `Bun.$` 调用已完成迁移清理 |
