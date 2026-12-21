# v1.5 相对 v1.4 的增量变更（DELTA）

> 继承自 `versions/v1.4`（冻结于 `1.4.7`）。本版围绕 issue #316 解决日常跨 CLI 使用中的四类结构性断口：

1. **统一任务元数据与生命周期（`src/session/task-meta.js`）**：收敛 `sessions/<id>.json` 与 `sessions/<id>/meta.json` 双源分裂。
2. **跨会话无缝接力**：新增 MCP 工具 `memory_session_list`；主库 `brief` 渲染活跃任务库；`memory_session_brief` 融合最新 8 段 `checkpoint`、active `decision`/`gotcha` 与 `segments`；`memory_session_close` 透传 `params._meta`。
3. **自动接轨与捕获节奏（`src/session/continuity.js`）**：`memory_session_start` 后挂车即刻绑定捕获；主库调用在唯一 open 任务下自动挂载；watcher 按任务 `repo` 跨四宿主发现新活跃会话；`agyContentBytes` 仅统计正文步（`step_type IN (14, 15)`）。
4. **LLM 段→记忆信任安全物化与晋升闭环**：非隔离 `mode==='llm'` 段抽出的 `decisions`/`gotchas` 经注入回调幂等物化到 `session:<id>`（强制 `trust:'T2'`）；关库晋升保留原 `trust`/`taint` 且无 checkpoint 时回落账本 `nextSteps`。
