# 计划文档（plans）

> 这里放**实施计划**：把一个已在 `docs/` 冻结的设计拆成可执行任务（谁改哪些文件、什么顺序、怎么验收、怎么回滚）。
> 设计规格不放这里 —— 规格在 `docs/` 根下，计划只是它的施工图。

| 计划 | 对应需求 | 状态 | 覆盖版本 |
|---|---|---|---|
| [`v1.5.0-session-continuity.md`](v1.5.0-session-continuity.md) | issue [#316](https://github.com/Old-Friends-Gathering/sedimem/issues/316)：会话连续性与自动捕获闭环重构（统一任务元数据与关闭期保护 / 跨会话接力与 `memory_session_list` / 四宿主自动发现与物理文件排他 / `agy` 正文步计量 / LLM 段 T2 安全物化与收官闭环） | 验收就绪（待 PR 合并） | v1.5.0 |
| [`v1.4.7-agy-capture-fixes.md`](v1.4.7-agy-capture-fixes.md) | issue [#313](https://github.com/Old-Friends-Gathering/sedimem/issues/313)：agy 会话序号有洞被切成碎段 + 自动捕获未套 `MEMO_LLM_*` 覆盖恒回落规则模式 + agy 状态枚举按 1.6.0 核实（CLEARED 照常读、INTERRUPTED 不越界） | 已合并（PR #314） | v1.4.7 |
| [`v1.4.6-exit-graph-hygiene.md`](v1.4.6-exit-graph-hygiene.md) | issue [#295](https://github.com/Old-Friends-Gathering/sedimem/issues/295)：MCP server SIGHUP 不走收尾 + `/api/graph` 的 supersedes「记录自身字段」来源恒取不到 + 三条日历依赖用例修正 + CodeQL 旧告警 dismiss + 净减 17 行去重腾 Q2 余量 | 已合并（PR #297） | v1.4.6 |
| [`v1.4.5-close-flush-graph-await.md`](v1.4.5-close-flush-graph-await.md) | issue [#292](https://github.com/Old-Friends-Gathering/sedimem/issues/292)：`/api/graph` 补 `service.get` 的 await（disputed-with 边）+ MCP server 退出 flush 缓存缺陷 + CodeQL 告警清理 | 已合并（PR #293） | v1.4.5 |
| [`v1.4.4-cli-compat.md`](v1.4.4-cli-compat.md) | 多 CLI 兼容：Claude Code 会话捕获 + Antigravity 会话捕获（agy 1.5.25 实测）+ 宿主注册表 + 任意 stdio MCP 客户端接入模板与自检 | 已合并（PR #291） | v1.4.4 |
| [`v1.4.3-codex-capture.md`](v1.4.3-codex-capture.md) | Codex 会话捕获（手工 + 自动） | ✅ 已发布 | v1.4.3 |
| [`v1.4.2-multi-session.md`](v1.4.2-multi-session.md) | 任务库多会话关联：自动登记全部开发会话 | 已完成（PR #261） | v1.4.2 |
| [`v1.4.1-auto-capture-watch.md`](v1.4.1-auto-capture-watch.md) | issue #223 后续：周期扫描触发自动捕获 | ✅ 已发布（2026-11-18） | v1.4.1 |
| [`v1.4-p0b.md`](v1.4-p0b.md) | m02899：P0b 安全与信任最小集 + 英文视觉资产 / README 站点链接 | 已完成（PR #215） | v1.4.0 |
| [`v1.3-p0a.md`](v1.3-p0a.md) | P0a 地基：CI/文档/版本真值化（v1.3） | 已完成（PR #208） | v1.3.0 |
| [`v1.3.1-task-library-naming.md`](v1.3.1-task-library-naming.md) | [#210](https://github.com/Old-Friends-Gathering/sedimem/issues/210)：任务库术语与 MCP 入口修复（session-99680927 复盘） | 已完成（PR [#211](https://github.com/Old-Friends-Gathering/sedimem/pull/211) 已合并） | v1.3.1 |
| [`future-architecture.md`](future-architecture.md) | 2026-11-18 用户：AI-Native 求职作品，重点规划上下文抽取准确性；开源复核后更新路线 | 单 agent 对抗检查修订完成（[报告](../reviews/future-architecture-2026-11-18/REVIEW.md)）；P1a工具/规格已交付；r2取消人工前置、自动记忆/聊天纠正与收益展示待开发 | v1.4.2运行；v2.0工具轨 |
| [`v2.0-p1.md`](v2.0-p1.md) | issue [#218](https://github.com/Old-Friends-Gathering/sedimem/issues/218)：P1a v2.0 第一波（标注规范/冻结测试集/基线/证据 schema 规格/九项冻结），规格包见 [`design/v2.0/`](../design/v2.0/README.md) | 执行中：B7 真管线（[报告](../reviews/v2.0-p1b-b7-2026-11-19/REVIEW.md)）；B0 计划+三审（PR #219，[报告](../reviews/v2.0-p1a-2026-11-18/REVIEW.md)）；规格包三审（PR #220，[报告](../reviews/v2.0-design-spec-2026-11-18/REVIEW.md)）；B1 语料+工具（PR #221）；B2 基线+评分+复核（PR #222，[报告](../reviews/v2.0-p1a-b2-2026-11-18/REVIEW.md)）；B3 exit 语料 218 场景（PR #240，[R2 报告](../reviews/v2.0-p1a-b3-2026-11-18/REVIEW.md)）；B4 九项冻结+含盲评工作流+exit 基线（[基线报告](../reviews/v2.0-p1a-exit-2026-11-18/BASELINE.md)，[R2 报告](../reviews/v2.0-p1a-exit-2026-11-18/REVIEW.md)）；B5 出口核验机算（PR #256）+ 两遍盲评降级标注 goldset-v1（PR #258，[标注记录](../reviews/v2.0-p1a-exit-2026-11-18/ANNOTATION.md)）；[收益展示规格07](../design/v2.0/07-benefits-observability.md)为后续P1b/P1c增补；[自动记忆策略08](../design/v2.0/08-auto-memory-and-correction.md)替代人工前置；P1b 规格[09](../design/v2.0/09-extraction-pipeline.md) 已合并（PR #270，R1 双审核 23 条全修订）；B7.7 闸门口径 r3 版本化修订（[基线报告](../reviews/v2.0-p1b-b77-2026-12-07/BASELINE.md)）；B6 保护测试落地（PR #272 + 硬化 PR #274，20 条 T-A1..T-A19 + T-A5b，[B6 审核报告](../reviews/v2.0-p1b-tests-2026-11-18/REVIEW.md)）；B8 真抽取器评测已出数（dev × 3，[评测报告](../reviews/v2.0-p1b-b8-extraction-2026-12-09/EXTRACTION.md)）：逐字配对口径下 P 3.3% / R 5.8%、放行阈值不可测；对一次同配置校准运行的模型裁决（单遍、带词面提示；裁决者 glm-5.4 与抽取器同族，原误写「跨族」，2026-12-11 更正）错误率 2.2% / gold 语义覆盖 89.9%（type 也须一致的 63.8%）；P1b 不放行；维护者已裁决配对口径 v2 与参考集 v2 一起做（B9–B12，issue #300–#303，[计划 §10-v](v2.0-p1.md)）：B9 已合并（PR #304），B10 已出参考集（PR #305 / #306，[标注报告](../reviews/v2.0-p1b-b10-goldset-v2-2026-12-11/ANNOTATION.md)：gold 684 条，全 GLM、同源偏差未排除，数字不单独作放行依据），B11 前半已出 v2 口径成绩（[评测报告](../reviews/v2.0-p1b-b11-eval-v2-2026-12-11/EVALUATION.md)：dev × 3 的 P 69.7% / R 62.5%，门槛 0.98 / 0.90，P1b 不放行），B12 已合并（PR #310 / #311：闸门 r5、抽取 prompt v3），B11 后半已出（[评测报告](../reviews/v2.0-p1b-b11-eval-v3-2026-12-11/EVALUATION.md)：修订后 dev × 3 的 P 72.3% / R 63.2%，hold 率降到 2% 以下，严重错误未改善，P1b 不放行）；评测口径 v2 这条线（B9–B12）至此完成 | v2.0（规划中，未切 CURRENT） |
| [`future-architecture-final-state.html`](future-architecture-final-state.html) | 终态架构可视化（分层总览 / 候选生命周期 / 收益展示三项交付），已同步P1a进度与标注限制 | 可视化随计划更新 | 推演至 P2/P3/P5 终态 |
| [`v0.2-web-ui-plan.md`](v0.2-web-ui-plan.md) | issue [#10](https://github.com/Old-Friends-Gathering/sedimem/issues/10) 只读 Web UI（设计见 [`08-web-ui.md`](../08-web-ui.md)） | 待执行 | v0.1.3 + v0.2.0 |

## 约定

1. **一份计划对应一个 issue**：计划顶部写关联 issue 链接，PR 用 `Refs #N`。
2. **计划不改设计**：发现设计有洞 → 回到 `docs/` 改规格并提 issue，不在计划里私自扩大范围。
3. **写盘范围写进计划**：并行执行时按文件划分，冲突在计划阶段解决，不在实施阶段抢文件。
4. **计划完成后不删**：补一节「执行结果」（实际耗时、偏离项、遗留项），作为下一次排期的依据。
