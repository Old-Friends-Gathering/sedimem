# v0.6 · 版本说明（DELTA）

本版把三条用户抱怨落地：**记忆点更明确**（写侧粒度契约）、**开发临时记忆库**（session scope）、**切页不丢分库**（UI 分库粘性）。施工图 `docs/plans/v0.6-memory-quality-and-session.md`；契约裁决 71–76 见 `docs/02` §3.17。

## 本版做了什么

1. **写侧粒度契约（方向 A）**：`policy.write` 段（`textHardMaxChars=4000` 硬报错 /
   `valueRecommendChars=300` 软警告 + `splitSuggestion` / `titleRequiredKinds` /
   `titleEnforce` 默认 false）。超硬上限从「静默截断」改为 `E_INVALID_RECORD` 报错；
   brief 渲染结构化记录优先 `title`，长文记录只出一行。
2. **会话临时记忆库（方向 B）**：`session:<id>` scope + `memo session
   start|checkpoint|status|close|sweep` 五命令 + MCP `memory_session_*` 五工具；
   8 段 checkpoint 模板冻结；`--from-summary` 直接吃 DSH `compaction/summary` 事件；
   close 只晋升 `decision`/`gotcha` 回主库（带 `from-session:<id>` 标签），
   `nextSteps` 写成 handoff state，交接文档落 `<memoHome>/handoffs/<id>.md`，重复 close 幂等。
3. **UI 分库粘性（方向 C）**：`ui/scope.js` 的 `resolveScope()`（hash > localStorage >
   服务端默认 > 首个可用，四级回落）与 `hrefFor()` 统一出口；选中分库持久化在
   `localStorage['sedimem.scope']`，切 tab / 搜索 / 图谱跳转不再丢库。
4. **数学三条（零新依赖）**：nightly 的 `calibrateDecay()`（生存分析估 halfLife，只报告不改
   policy）、checkpoint 提示的滞回双阈值（enter 0.8 / exit 0.6）、brief/checkpoint 字符数进 metrics。
5. **门禁与评测**：Q11「写侧粒度与会话库契约」；eval 增 I37–I40（共 40 个注入用例）；
   Q2 总量上限 12000 → 13000（session 模块）；447 tests / 11 门禁 / 安全 9/9 全绿。

## 刻意不做

1. **不自动触发**：不自动建库、不自动压缩、不自动 close——会话库的价值是「我知道自己在做什么」，
   自动化的边界只到「提示」（`session.hintTokens` 默认 30000，只提示不动作）。
2. **不接 LLM / embedding**：裁决仍走确定性规则；语义道维持 v0.4 起的可选关闭状态，
   成本调研已备（`docs/research/llm-cost-optimal-2026.md`），留 v0.7 按需开启。
3. **不做跨机同步**：`session:<id>` 库只在本地 `MEMO_HOME`；跨设备一致性是新需求，先提 issue。
4. **不做自动总结**：checkpoint 由 agent 或人填，`parseDshSummary` 只抽草稿、缺字段留空、不编造。

## 与最初认知的差异

1. **读侧早就够了，短板在写侧**：调研（`memory-brevity-2026.md`）发现三级披露 / 分层注入这些
   读侧机制已对齐竞品，真正缺的是「一条记录 = 一个可判断的事实」的写侧纪律——所以本版重心从
   「怎么读得更好」转到「怎么写得粒度对」。
2. **临时库必须禁 fact**：最初设计 session 库只是「另一个可写的库」；实际不定禁令的话，agent 会把
   长期事实写进临时库，close 时全部 tombstone——临时库会变成第二个（更差的）主库。
   `E_SCRATCH_KIND_FORBIDDEN` 是本版最重要的一个错误码。
3. **分库是全局状态，不是页面参数**：切页丢库的根因不是「忘了带 `?scope=`」，而是把分库当成
   URL 参数——正确模型是全局状态 + URL 只做显式覆盖，所以解法是 `resolveScope` 四级回落 +
   localStorage 粘性，而不是在每处跳转补参数。

## v0.6.1 – v0.7 入口

- `titleEnforce` 观察期数据：`E_TITLE_MISSING` 警告的实际发生率（nightly metrics）决定何时默认开启；
- CLAUDE.md / AGENTS.md 导入器（迁移成本是采纳门槛里最便宜能拆的一堵墙）；
- 会话库的 UI 投影：观察台按 `session:` 前缀分组展示 + handoff 文档入口；
- 语义道回填进 nightly、注入可解释性（注入了哪些记录写进 events）——见 `docs/plans/v0.7-ui-and-ecosystem.md`。

## v1.4.4 附记（多 CLI 兼容，2026-12）

v0.6 之后的补记（本文主体仍是 v0.6 版本说明，随版本目录快照保留）。实测口径：**四家均已本机实测**
（Antigravity 的范围是 agy 1.5.25 的 macOS print 模式）。

1. **会话捕获四个来源**：`captureTask` / `memo session capture` 支持 `dsh | codex | claude | agy`。
   Claude Code 适配器读 `~/.claude/projects` 的 JSONL 转录并过滤宿主注入的伪用户行；
   Antigravity（agy / Gemini）适配器读 `~/.gemini/antigravity-cli/conversations` 的 SQLite 会话库，
   自实现最小 protobuf 解码（零依赖，按 agy 1.5.23 逆向）。**Antigravity 已在 agy 1.5.25（macOS，
   print 模式）端到端实测**：注册连通、挂车捕获、收官捕获走通；agy 不传任何 agy 自己的宿主环境变量，会话 id 随每次
   `tools/call` 的 `_meta` 下发（B14 起挂车捕获读它，等同 env 会话 id）；格式变化会显式报错
   （`E_AGY_FORMAT_UNSUPPORTED`）而不是静默；交互式长会话未测（详见仓库 docs/06 §24.2）。宿主注册表 `src/session/harnesses.js`
   收拢 kind / 会话 env / 转录根目录 / 进程可执行名，新接宿主只加一项。宿主判定（B7 引入，B10 / B12
   两轮修订）：由 `hostAncestry()` 沿父进程链找到的**最近的非包装祖先**决定——shell 一律是包装跳过
   （命令串里的宿主名不算），env 只用来给该宿主补会话 id，或祖先链完全没有宿主信息时单独采信；
   第一个非包装祖先是未知启动器（MCP 代理 / 聚合器）而链上更远处有宿主、或祖先链无宿主信息而 env
   多宿主命中时，判 `ambiguous-harness` fail-closed 不登记不捕获（经代理启动可用 `memo session bind`
   显式绑定）；cwd 兜底限时 90 秒且**管全部没有会话 id 的路径**（挂车 / 周期扫描 / 收官捕获，另加
   1 小时未来上界），已知宿主只查自己的转录（`harnessKind`），猜出的 id 不登记；失效旧段在下次捕获时
   打墓碑，打墓碑失败随返回值 `staleTombstoneErrors` 带出（B10/B12，账本对转录改写的防御 B9 见
   SEGMENT-SPEC §2）。
2. **接入模板与自检**：`configs/clients.json` 是「谁能接、怎么接、实测到什么程度」的机读事实源
   （`verified` 只标本机实测过；`verifiedLevel` 核实等级闭集：registered / manual / help-only / docs）；
   Gemini CLI / Qwen Code / OpenCode / Cursor 四个客户端共 3 个 snippet 文件（gemini-settings /
   opencode / cursor-mcp `*.snippet.json`），全部占位路径；`configs/verify-mcp-clients.sh`
   做协议自检 + 逐客户端体检（信息性；`--strict` 时有「已安装但未确认配置」的客户端非零退出）。
   注册统一经仓库根入口脚本 `/bin/sh <repo>/scripts/sedimem-run.sh mcp`（跟随 versions/CURRENT）。
3. **刻意不做**：未实测的客户端不假装支持会话捕获（`capture:false`，只有四家 true，与
   `SOURCE_KINDS` 一致）；不复制转录进 `~/.memo`（段只存路径与锚点）；不做常驻 hook
   （MCP 挂车 + 60s watcher 已覆盖两个时机）。

## v1.4.5 附记（缺陷修正，2026-12）

两处**既有**缺陷（均非 v1.4.4 引入；#291 审核 B 发现，issue #292）：

1. `/api/graph` 的 `service.get` 缺 `await`——`fullById` 存的全是 Promise，disputed-with 边从未出现；
   predicates 恒走回退分支（另一处 `fullById.get(n.id)` 因节点 id 带 `AGG:` 前缀本来就取不到，
   supersedes 边一直来自事件流——既有问题，没动）。改为逐条 await + 单条 try/catch（单条读失败等同
   「取不到」，不拖垮整个图谱请求）。disputed-with 边只在「subject 传字面 `'text'` + 真实 predicate」
   形态下可达（写入口径能进冲突裁决、图谱聚合口径各自成点），其余数据形态不可达。
2. MCP server 退出时 `closeAllServices()` 对缓存里的 Promise 调 `close()` 必抛 `TypeError` 且被
   `drainAndExit` 吞掉——索引 flush 与 `flushHits` 落盘从不执行。缓存改为存 Promise（并发首调仍只建
   一个 service），close 逐个等解析再关、单个失败不拖累其它，建失败摘掉坏缓存（下次调用重试）。
   补上后暴露退出编排的双重进入（SIGTERM / SIGINT 时 `rl.close()` 同步触发 `'close'`，两路各进一次
   收尾，后者立刻 `process.exit(0)` 截断前者的 flush）→ `drainAndExit` 改成单飞。

## v1.4.7 附记（agy 捕获缺陷修正，2026-12）

issue #313，三处缺陷都在补注册 agy 的 memo MCP、补录 agy 会话时实测暴露：

1. `planSegments` 按「seq 不连续即断」切 run——agy 的 seq 是步骤主键 + 1、天然有洞，几乎每轮对话单独成段。
   改为只有夹着 covered 区间才断开；seq 连续的三家行为不变。
2. `maybeAutoCapture` 建 LLM 端口没套 `MEMO_LLM_*` 覆盖——仓库 policy 的 provider 是 none，自动捕获恒回落
   规则模式。覆盖函数挪到 `src/llm/port.js` 导出（`withLlmEnvOverrides`），service 与自动捕获共用。
3. agy 状态枚举按 1.6.0 二进制核实：CLEARED=5（清空上下文后的旧步，正文完整）照常读；合法范围 0–12
   （INTERRUPTED=12 此前会让整份会话抛格式错误）。

## v1.4.6 附记（缺陷修正 + 去重，2026-12）

两处**既有**行为缺陷（v1.4.5 合并后的独立审核指出、当时刻意没动，issue #295）+ 三条日历依赖用例
（v1.4.4 / v1.4.5 带入）+ 一轮小去重：

1. SIGHUP 不走收尾——信号收尾只挂了 `SIGINT` / `SIGTERM`，关终端杀进程时「退出前落盘」不生效。
   `SIGHUP` 挂同一个 `shutdown`；真实进程用例矩阵加入 SIGHUP 一路（修复前红：被信号杀死而非正常退出）。
2. `/api/graph` 的 supersedes 边「记录自身字段」来源恒取不到——用聚合节点 id（`AGG:*`）查以记录 id
   为键的 `fullById` 恒 miss，边只来自事件流一路。改为遍历 `picked` 取 `full.supersedes`、newId 传
   记录 id；与事件流一路共用同一个 `seen` 去重。用例：事件流不可读时恰一条（修复前 0 条）；可读时
   两路去重仍恰一条。
3. 日历依赖用例修正三条——写死日期的夹具走真实时钟，窗口一过用例自行变红（main 的 CI 跟着红）：
   `session-agy-capture` 的 `resolveSessionSource` 用例（两天窗口，2026-12-09 起）补注入 `now`；
   `session-claude-capture` 的 `findLatestClaudeTranscript` 用例（同日起）把夹具改为相对真实时刻（末尾的
   `readClaudeSession` 不接受 `now`）；`graph-nodes` 的「单条 get 抛错」用例（90 天窗口，2027-03-08 起）把
   `createdAt` 改为相对真实时刻。另把时钟整体平移到 +2 天 / +35 天 / +400 天 / 2030 年对全部 169 个测试
   文件复扫并逐条核对：三条之外没有别的日历依赖用例。
4. embedder 的 CodeQL 告警 #109 / #128（不改代码）——该数据流自 #242 起已由
   `.github/codeql/codeql-config.yml` 的 `query-filters` 对这个文件定向排除，行内注释从来不是生效
   机制；两条告警是排除前产生、之后不再被重新分析的旧告警，带理由 dismiss（won't fix）。

去重（Q2 上限 22000 零余量，先净减 17 行再放修正，最终 21990/22000）：两份任务存在判定收敛为
`session/ledger.js` 的 `taskExists`；两份宿主转录探测收敛为 `probeHostStat`；四处 `core/scope.js`
动态 import 改静态。行为快照与基线逐叶相同（除版本号与日历日期噪声）。已知未做（保持既有行为）：
`withLock` 15 秒超时 < 陈旧线 30 秒、`dropService` 孤儿 service、退出不等在途 watcher / 派生 tick、
`write-gate` 与 `conflict.js` 的 `isUnstructured` 对缺 subject / predicate 的行判定不同（程序自产
记录等价，手写行不等价）。
