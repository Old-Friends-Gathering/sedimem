# CHANGELOG · v1.5

## 1.5.0

> 会话连续性与自动捕获闭环重构（关闭 issue #316）。继承 v1.4.7，聚焦四根支柱并完成 6 轮独立只读对抗审核闭环。

- **支柱 1 · 统一任务元数据与生命周期（`src/session/task-meta.js`）**
  - 收敛 `sessions/<id>.json`（登记表）与 `sessions/<id>/meta.json`（账本元数据）双源分裂，`startSession` / `renameSession` / `bindSession` / `rememberSession` / `closeSessionWithPromotion` 统一读写同步，纯 MCP 建库不再缺少账本元数据。
  - 引入 `closing` 关闭期状态保护：`writeCheckpoint`、`removeSession`、`archiveTask` 均在锁内复核状态与代际（`startedAt`），防止关闭中并发删/归档或写入脏记录。
  - `titleHistory` 记录改名生效时间，`briefJson(asOf)` 按历史回放并在旧任务缺少历史依据时 fail-closed 返回 `null`。
- **支柱 2 · 跨会话无缝接力与信任边界**
  - 新增 MCP 工具 `memory_session_list`（总工具面 18，`--surface core --session-tools` 为 11）。
  - 主库 `renderBrief` 在存在活跃任务库时渲染 `## 活跃任务库`（`src/render/task-line.js`），无活跃任务时输出逐字节不变。
  - `memory_session_brief` 融合最新 8 段 `checkpoint`、有效 `decision`/`gotcha` 与账本 `segments`。
  - `writeCheckpoint` 默认 `trust:'T2'`，`buildInjection` 与 DSH 插件 `pre-step` 仅直接注入 `T0`/`T1`，`T2`/`T3` 默认扣留并在 `allowUntrusted` 下以确定性 nonce 围栏隔离；同步 `plugin/dsh-sedimem` 全部内嵌源码与 `scripts/sync-plugin.sh`。
  - `memory_session_close` 透传 `params._meta`，不再丢失 agy 等宿主的精确会话 ID。
- **支柱 3 · 自动接轨、物理文件排他与高质量捕获节奏（`src/session/continuity.js`）**
  - `memory_session_start` 后即刻绑定捕获；主库调用仅在同项目唯一 open 任务且精确会话 ID 无冲突时自动挂载；watcher 按任务 `repo` 跨四宿主（DSH / Codex / Claude / agy）发现新活跃会话。
  - 锁内排他校验结合 `hostSessionIds`、`hostSessionFiles`（`normPath` → `dev:ino`，含 CLI `memo session bind` 解析持久化）、`autocapture.json`、`segments.jsonl` 及四宿主近邻/跨目录探测，防大小写别名、符号链接、硬链接及删原名后跨任务抢占。
  - `agyContentBytes` 仅统计正文步（`WHERE step_type IN (14, 15)`），消除大体积工具输出步造成的 1–2 轮微段泛滥，旧基线自动迁移至 `metricVersion: 2`。
  - `withCaptureTimeout` 隔离外部转录耗时，并把 `AbortSignal` 真实透传到 HTTP `fetch`。
- **支柱 4 · LLM 捕获段→任务记忆信任安全物化与收官闭环（`src/session/materialize.js` / `src/session/segment-view.js`）**
  - 非隔离且通过 `usableSegment(seg, policy)` 现场可疑复检的 `mode==='llm'` 段，其 `decisions`/`gotchas` 经注入回调 `writeSessionRecord` 幂等物化到 `session:<id>`（强制 `trust:'T2'`、`source.agent='capture'`），保持 `src/session/**` 对 `src/api/service.js` 零依赖。
  - `write-path.js` 对带 `from-segment:` 的捕获写入采用保留正负号与运算符的严格文本比较，防止异值改写错误合并来源标签。
  - Claude 改写识别出 `staleIds` 后即刻经 `onStaleIds` 同步上报并在 LLM 抽取前落墓碑；即使墓碑写入 `EIO` 或 LLM 超时，收官补写、交接与晋升（含 `closingExcludedSegmentIds` 重试）全链路排除失效段；无手工 checkpoint 时收官交接回落账本 `nextSteps` 并保持原 `trust`/`taint` 不升权。
