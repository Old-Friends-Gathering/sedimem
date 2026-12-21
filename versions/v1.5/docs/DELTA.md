# v1.5 相对 v1.4 的增量变更（DELTA）

> 继承自 `versions/v1.4`（冻结于 `1.4.7`，基线 `e95bfba`）。本版围绕 issue #316 解决日常跨 CLI 使用中的四类结构性断口，源码总量 `21,995 / 22,000` 行（未放宽上限），全量测试 `1,201` 条（`1,200 pass / 1 skip`），插件测试 `19/19`，eval `56/56`。

1. **统一任务元数据与关闭期保护（`src/session/task-meta.js`）**：收敛 `sessions/<id>.json` 与 `sessions/<id>/meta.json` 双源分裂；锁内保护 `closing` 状态拒绝并发 `writeCheckpoint` / `removeSession` / `archiveTask`；新增 `titleHistory` 支撑 `asOf` 历史回放。
2. **跨会话无缝接力与信任边界**：新增 MCP 工具 `memory_session_list`（总工具面 17 → 18）；主库 `brief` 在有活跃任务时渲染 `## 活跃任务库`（`src/render/task-line.js`）；`memory_session_brief` 融合最新 8 段 `checkpoint`、有效 `decision`/`gotcha` 与安全段；`checkpoint` 默认 `trust:'T2'` 并同步更新 `plugin/dsh-sedimem` 内嵌源码；`memory_session_close` 透传 `params._meta`。
3. **自动接轨、物理文件排他与捕获节奏（`src/session/continuity.js`）**：`memory_session_start` 后即刻绑定捕获；无歧义单活任务自动挂载与 watcher 跨四宿主发现；规范路径 + `dev:ino` 物理身份防大小写/软硬链/删原名跨任务抢占（含 CLI `memo session bind`）；`agyContentBytes` 仅统计正文步（`step_type IN (14, 15)`）并自动迁移旧基线；HTTP `fetch` 真实透传超时 `AbortSignal`。
4. **LLM 段→记忆信任安全物化与收官闭环（`src/session/materialize.js` / `src/session/segment-view.js`）**：非隔离且通过可疑复检的 `mode==='llm'` 段经注入回调幂等物化到 `session:<id>`（强制 `trust:'T2'`）；`write-path.js` 严格比较含正负号/运算符的捕获文本；外部捕获超时后本地安全段独立补写；Claude 失效段通过 `onStaleIds` 提前上报与落墓碑并在关闭期全链路排除；无 checkpoint 时收官交接回落账本 `nextSteps` 且不升权。
