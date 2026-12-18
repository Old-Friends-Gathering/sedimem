# CHANGELOG · v1.4

## 1.4.7

> agy 会话捕获的三处缺陷（关闭 issue #313）。2026-12-14 维护者发现 agy 会话没进记忆，补注册 agy 的 memo MCP
> 并补录时实测暴露；每处先写「修复前必红」的用例，再改代码。

- **修 ①：agy 会话被切成碎段**（`src/session/capture.js` 的 `planSegments`）。相邻 turn 的 seq 只要不是 +1
  就断成新 run；agy 的 seq = `steps.idx + 1`，正文步之间夹着工具步（132），序号天然有洞——实测一个 173 轮的
  会话被切成 130 段、一个任务库攒到 558 段。原意是「区间不跨 covered」，判据写成了「不跨任何洞」。修正：
  只有两条相邻 turn 之间夹着 covered 区间时才断开。DSH / Codex / Claude 的 seq 连续，行为不变。用例两条
  （`session-capture.test.js`），含 covered 在前 / 在后 / 夹中间三种位置的变异自检。
- **修 ②：自动捕获恒回落规则模式**（`src/session/auto-capture.js`）。`maybeAutoCapture` 直接用仓库 policy
  建 LLM 端口，没套 `MEMO_LLM_*` 环境变量覆盖；policy 的 `llm.provider` 自 2026-12-07 改回 `none` 后，watcher
  与挂车捕获写出的段全是 `mode=rules`、`fallbackReason=未提供 llmPort`（`policy.session.ledger.llmMode=llm`
  形同虚设）。修正：覆盖函数 `withLlmEnvOverrides` 从 `api/service.js` 私有挪到 `src/llm/port.js` 导出，
  service 与自动捕获共用；`maybeAutoCapture` 新增可注入的 `env`（缺省 `process.env`）。用例：未注入端口时
  按环境变量建出就绪端口并透传；没有环境变量时照旧不透传（`auto-capture.test.js`）。手动
  `memo session capture --llm` 一直走 service 的端口，不受影响。
- **修 ③：agy 状态枚举按 1.5.23 样本猜错**（`src/session/transcript-agy.js`）。按 agy 1.6.0 二进制里的枚举
  描述符核实：DONE=3、CLEARED=5、CANCELED=6、ERROR=7、GENERATING=8、QUEUED=11、INTERRUPTED=12。上下文被清空后
  旧步整批改成 CLEARED——正文完整，读取器却当「未完成」跳过（实测一个会话 2649 步历史读不出）；
  INTERRUPTED=12 落在旧的「0–11」之外，遇到就整份抛 `E_AGY_FORMAT_UNSUPPORTED`。修正：DONE 与 CLEARED 都按
  已写完读，合法范围改为 0–12。旧用例 B10·m5b 把 5 当「生成中」，改用 8 / 11；新增用例一条。

## 1.4.6

> 两处既有行为缺陷修正 + 三条日历依赖用例修正 + 一轮小去重（关闭 issue #295）。行为缺陷是 v1.4.5 合并后的
> 独立审核指出、当时刻意没动的既有问题，维护者裁决一起修：每处先写「修复前必红」的用例，再改代码。
> 独立审核 E（v1.4.6 分支）指出 v1.4.4 带进来的日历依赖用例（当时 main 的 CI 已红），一并修并举一反三复扫。

- **修 ①：SIGHUP 不走收尾**（`src/mcp/server.js`）。信号收尾只挂在 `SIGINT` / `SIGTERM` 上，
  关终端（SIGHUP）杀进程时 `drainAndExit` 不执行——v1.4.5 修好的「退出前落盘」（索引 flush +
  `flushHits`）在这条退出路径上不生效。修正：`SIGHUP` 挂同一个 `shutdown`（单飞逻辑保证与
  `rl.close()` 触发的 `'close'` 两路只收一次尾）。用例：`mcp-exit-flush.test.js` 的真实进程
  三路矩阵加入 SIGHUP（Windows 上 kill 不经信号处理器，照旧只有 EOF 一路可测）；修复前该条红
  （`{"code":null,"signal":"SIGHUP"}`）。
- **修 ②：`/api/graph` 的 supersedes「记录自身字段」来源恒取不到**（`src/web/api/read.js`）。
  来源 a）那路用聚合节点 id（`AGG:*`）去查以记录 id 为键的 `fullById`，恒 miss——supersedes 边
  一直只来自来源 b）审计事件流；`service.events()` 读失败被吞掉时这条边整条消失（人工 supersede
  是字段与 `op=supersede` 事件都写；write-gate 的 slot 取代只写事件）。修正：遍历 `picked`
  （进采样集的记录）取 `full.supersedes`，newId 传记录 id；`addSupersedes` 内部的 nodeId 映射、
  idSet 限定与 `seen` 去重（与来源 b 共用同一个 seen）不变，同一条边仍只出一次。用例两条
  （`graph-nodes.test.js`）：事件流不可读时恰一条边（修复前红，0 条）；事件流可读时两路来源
  去重后仍恰一条。
- **用例修正：日历依赖三条**（写死日期的夹具 + 走真实时钟 = 用例随日历自己变红，main 的 CI 跟着红）。
  ① `session-agy-capture.test.js` 的 `resolveSessionSource` 四级优先级用例（v1.4.4 #291 引入）：
  夹具 `last_modified_time` 写死 `2026-12-07T12:00:00.000Z`，却没传 `now`——两天回看窗口一过
  （2026-12-09T12:00Z 起）该会话落在窗外。修正：显式注入与夹具同一时刻的 `now`。
  ② `session-claude-capture.test.js` 的 `findLatestClaudeTranscript` 用例（同上引入）：夹具 mtime 相对
  写死的同一时刻，末尾的 `readClaudeSession({ projectsRoot, cwd })` 不接受 `now` → 2026-12-09T11:01Z 起
  抛 `E_TRANSCRIPT_UNAVAILABLE`。修正：夹具改为相对真实时刻。
  ③ `graph-nodes.test.js` 的「单条 get 抛错不拖垮请求」用例（v1.4.5 #293 引入）：夹具 `createdAt` 写死
  `2026-12-08`，`apiGraph` 的 90 天窗口按真实时钟截 → 2027-03-08 起两条记录都不成点。修正：`createdAt`
  相对真实时刻。
  另把时钟整体平移到 +2 天 / +35 天 / +400 天 / 2030 年，对 `tests/unit` 与 `tests/injection` 全部
  169 个测试文件逐个复扫并逐条核对被标记的用例：其余都是同一类误报（夹具文件的 mtime 由真实时钟写、
  `now` 被拨快，文件相对假时钟「太旧」；或子进程没带假时钟），真实运行里不会触发——即三条之外没有
  别的日历依赖用例。
- **CodeQL 告警 #109 / #128 清理（不改代码）**：issue #295 原判断「`src/index/embedder.js` 的行内
  抑制注释未被识别」不成立。该数据流自 #242 起由 `.github/codeql/codeql-config.yml` 的
  `query-filters` 对这个文件（含插件副本）定向排除，行内注释从来不是生效机制；两条告警是排除
  生效前（2026-11-17 / 11-18）产生、之后不再被重新分析所以不会自动关闭的旧告警。处理：带理由
  dismiss（won't fix，与 v1.3 P0a 的裁决一致），main 上 open 告警归零。
- **去重腾余量**：Q2 上限 22000、v1.4.5 后零余量，先净减 17 行再放修正（21983 → 修正后 21990，
  最终 21990/22000）。三处：`mcp/session-tools.js` 与 `web/api/task-ledger.js` 的两份「任务存在
  判定」收敛为 `session/ledger.js` 的 `taskExists`（两处调用方都已先过 id 形状校验，`taskDir` 的
  requireTaskId 不改变可达行为）；`session/auto-capture.js` 的 `probeCodexTranscript` /
  `probeClaudeTranscript` 两份同构探测收敛为 `probeHostStat(file, idFromPath, kind)`（导出名不变）；
  `mcp/session-tools.js` 四处 `await import('../core/scope.js')` 改静态 import（纯叶子模块，无环）。
  原计划把 `hygiene/write-gate.js` 的本地 `isUnstructured` 一并收敛到 `conflict.js` 的同名导出，
  审核指出对真相层里缺 subject / predicate 的行（手写 / 外部工具写入）可达、写入结果会从
  `created` 变成 `noop_same_value(near_duplicate)`——不是「行为不变」，撤回，维持 v1.4.4 时的裁决。
  行为快照（42 CLI + 17 MCP 工具 + 17 Web 端点 + 任务库流程 + 磁盘布局）与基线逐叶相同。
- **已知未做**（都不是这次引入，保持既有行为，如实记录）：`withLock` 超时 15 秒 < 陈旧线 30 秒
  （持有者崩溃后 15 秒内的写入会 `E_LOCK_TIMEOUT`）；`dropService` 产生的孤儿 service 不会被
  close；退出不等在途 watcher / 派生 tick；`hygiene/write-gate.js` 的 `isUnstructured` 对缺
  subject / predicate 的记录按 `''` 判、`hygiene/conflict.js` 的同名导出按 `'text'` 判——程序自产
  记录两者等价，手写 / 外部工具写入的行不等价，留待单独裁决。

## 1.4.5

> 两处既有缺陷修正 + main 全量 CodeQL 分析新告警的清理。两处缺陷都是**早就存在**的（不是 v1.4.4
> 引入——`/api/graph` 的缺 `await` 自只读观察台的首个版本起就在（2026-11-02），MCP server 的缓存缺陷
> 自最初的 v0.1.1 起就在；`git log -S` 可查），v1.4.4 合并后的独立审核（#291 审核 B）发现，维护者裁决
> 都修，关闭 issue #292。

- **修 ①：`/api/graph` 的 disputed-with 边从未出现**（`src/web/api/read.js`）。`apiGraph` 里
  `service.get(r.id)` 是 async 却没 `await`，存进 `fullById` 的全是 Promise（恒真值），后面的
  `full?.predicate ?? r.predicate` 恒走回退分支；第 4 类「disputed-with」边依赖
  `full.status === 'disputed'`（Promise 上恒 undefined）——从未出现。（另一处消费点 `fullById.get(n.id)`
  因节点 id 带 `AGG:` 前缀本来就取不到，supersedes 边一直来自事件流那一路——既有问题，本次没动。）修正：逐条 `await`（get 是内存读）+
  单条 `try/catch`，单条读失败（库已关等）等同「取不到」走回退分支，不拖垮整个图谱请求。
  数据形态排查结论（如实记录）：这条边只在「subject 传字面 `'text'` + 真实 predicate」的形态下可达——
  写入口径里它不是 unstructured（`isUnstructured` 要求 subject 与 predicate 归一化后都是 `'text'`），
  同 slot 异值会进冲突裁决；而图谱聚合口径（裁决 60）里 `subject === 'text'` 视为非结构化、各自成点，
  两条同 slot 记录落在不同节点。纯自由文本（text/text）走 2c 永不 disputed；同真实 subject 的记录
  聚成同一个 AGG 点、边被 `a === b` 跳掉——其余数据形态下不可达。
- **修 ②：MCP server 退出时 `closeAllServices()` 必抛，flush 从不执行**（`src/mcp/session-tools.js`）。
  `getService` 把 `createMemoryService` 返回的 Promise 没 await 就放进缓存，`closeAllServices()` 对
  Promise 调 `s.close()` → `TypeError`，被 `server.js` 收尾（`drainAndExit` 的 `finally process.exit(0)`）
  吞掉——server 进程退出时 `service.close()`（索引 flush + `flushHits` 落盘）一次都没执行。修正三点：
  缓存首次调用就写入 Promise（并发首次调用仍只建一个 service，调用方照旧 `await`）；`closeAllServices`
  逐个等缓存项解析成 service 再 `close()`，单个失败不拖累其它；建服务失败（import/构造抛错）从缓存摘掉
  失败的 Promise 再抛——失败后下一次 `getService` 会重试（此前同 scope 永远复抛）。
  补上之后暴露出退出编排的第二层问题（独立审核实测 SIGTERM / SIGINT 100% 丢 hits）：信号一路的
  `rl.close()` 会同步触发 readline 的 `'close'` 回调，两路退出各进一次收尾，后进来的看到已被清空的缓存
  立刻 `process.exit(0)`，把前一次还在写的 flush 截断（stdin EOF 一路不受影响）→ `drainAndExit`
  改成单飞，两路只走同一次收尾。新增 3 条真实进程用例钉住 EOF / SIGTERM / SIGINT 三路退出前的落盘。
  顺带两处收尾（复核建议）：`service.close()` 改成先落 hits、再等向量链（配置了 http embedder 时链上每条记录
  一次 HTTP，可能很慢或挂起；客户端等不及杀进程时至少 hits 不丢）；`closeAllServices` 里单个 close 失败
  打一行 stderr（此前静默，锁超时或写盘失败时 hits 丢而无人知）。**已知未做**（都不是这次引入）：
  退出时数据锁被别的进程占着最多等 15 秒（`withLock` 超时）后放弃落盘；SIGHUP 未接收尾；退出不等
  在途的 watcher / 派生 tick。
- **CodeQL 清理**（v1.4.4 合并后 main 的全量分析新报）：删未用 import/变量（`session-agy-capture.test.js`
  的 `unlinkSync`、`session-harnesses.test.js` 的 `exeOf`、`session-capture.test.js` 的 `seqd2`、
  `mcp-session-brief.test.js` 的 `auto` 与 `utimesSync`、`ledger.test.js` 的 `segId`、`src/mcp/server.js`
  删掉重构遗留的空 import `PROMOTE_KINDS` 并同步 arch 建图自检的样例边）；`session-agy-capture.test.js`
  的 0 字节 WAL 子场景挪到主库副本上探测（消除同一路径先 `existsSync` 断言后 `writeFileSync` 的
  file-system-race 形态，断言口径不变）。`session-harnesses.test.js` 的 `spawn(spawnCmd, …, { env })`
  （js/shell-command-injection-from-environment）是「真实进程链」用例、必须经 PATH 找 `sh`/`node`，
  测试专用，建议按 used in tests 驳回。

## 1.4.4

> 前提：本版本的文档以 LLM 默认值修复（PR #287，已合并 main）为前提——仓库默认 `provider=none`、
> `egress=local-only`，不设 `MEMO_LLM_*` 时默认不出站。

- **多 CLI 会话捕获（四个来源）**：`captureTask` 与 `memo session capture` 在 DSH / Codex 之外新增
  Claude Code（`--claude <file>`，读 `~/.claude/projects` 的 JSONL 转录，过滤宿主注入的伪用户行）与
  Antigravity CLI（`--agy <file>`，读 `~/.gemini/antigravity-cli/conversations` 的 SQLite+protobuf 会话库，
  按 agy 1.5.23 逆向）；段 `source.kind` 扩为 `dsh | codex | claude | agy`，宿主注册表
  `src/session/harnesses.js` 收拢 kind / 会话 env / 转录根目录，UI 段行为 codex / claude / agy 来源
  显示来源徽标（dsh 段不显示）。
  实测口径如实标注：**四家均已本机实测**。Antigravity 的实测范围是 agy 1.5.25（macOS，print 模式）：
  真实注册并连通，挂车捕获与收官捕获端到端走通；格式最初逆向自单机 agy 1.5.23，格式变化显式报错
  （`E_AGY_FORMAT_UNSUPPORTED`）而不是静默；交互式长会话未测（范围见 docs/06 §24.2）。
- **Antigravity 端到端修订（B14，agy 1.5.25 实测后）**：实测发现 agy 不给 MCP server 传任何 agy 自己的
  宿主环境变量，会话 id 只随每次 `tools/call` 的 `_meta` 下发——挂车捕获新增读 `params._meta`
  （`sessionIdFromCallMeta`，按注册表 `callMetaKeys` 取值，等同 env 会话 id；与祖先链 / env 认出的
  宿主不是同一家时不采信）。同轮修掉两处 cwd 兜底缺陷：工作区 URI 与 cwd 是同一目录的符号链接两种
  形态（macOS `/tmp` ↔ `/private/tmp`）时永远匹配不上，改为两边各取 realpath 再比；会话库是 WAL 模式，
  宿主运行期间新步只进 `-wal`，探测的 mtime 取主库与非空 WAL 的较大者、增长量按内容字节数计（读不出
  时按 0 计；此前进行中的会话会被判成陈旧）。
- **Q2 去重重构（行为与性能不变）**：`src` 总量从 23030 行降到 21987 行（上限 22000 未动）。两轮、六个提交：
  各文件的本地错误工厂统一为 `core/errors.js`；同步锁、逐行解析、策略加载、JSON 截取、CLI 的 service 开关与
  参数解析、Web 错误响应、按宿主分发的探测 / 查找、CLI 与 MCP 两份关库流程等重复实现各自收敛为一处；
  删除零引用的死代码。验收：行为快照与重构前逐字节相同、全量测试不变、性能在基线 ±15% 内、三道门全过。
  重构中顺带修正的一处错误路径（独立审核发现，如实声明）：`memo session sweep` / `memory_session_sweep`
  在没有登记文件、回落读记忆流时，遇到合法 JSON 的 `null` 行按函数文档「坏行跳过」，此前会抛
  `TypeError` 让整次扫描失败。
- **来源解析与 cwd 兜底（B7 引入；宿主判定规则后被 B12 重写，现行规则见下「宿主判定改由最近的
  非包装祖先进程决定」条）**：`detectHarnessEnv` 在多个宿主同时命中时沿进程祖先链消歧——消不了就
  返回 `ambiguous-harness`：不登记、不捕获（fail-closed），
  嵌套宿主不会把外层会话的转录灌进内层账本；无会话 id 时的 cwd 兜底只做「一次性、最近」，候选转录的 mtime
  必须落在新策略键 `session.ledger.autoCapture.cwdFallbackMaxAgeMs`（默认 90000，即 90 秒）与
  `now + 1 小时`（防时钟回拨）之间，且**管全部没有会话 id 的路径**（挂车 / 周期扫描 / 收官捕获一视同仁；
  按 id 定位的路径不受限），猜出来的会话 id 不写进 `hostSessionIds`（watcher 不按它续捕）；已知宿主只查
  自己的转录，无宿主标记的进程按 Codex → Claude → agy → DSH cwd slug 顺序解析；CLI 手工 `capture`
  直接走 `captureTask`，不经过 `maybeAutoCapture`，不受该时限约束。
- **Claude Code 读取器对齐宿主（B8）**：配置根目录 = `CLAUDE_CONFIG_DIR`（空串视为未设置）`?? ~/.claude`
  再 NFC 规范化；给了会话 id 却找不到转录抛 `E_TRANSCRIPT_UNAVAILABLE`，不再退「同 cwd 最新」；
  cwd slug 超 200 字符（宿主目录名带哈希后缀）时扫描各项目目录、按转录**头部第一条带 `cwd` 的记录**
  匹配（B10 已改实现：首行常是宿主的 summary 标题行、没有 `cwd`，只读首行会永远匹配不上）；user 行按宿主
  自身判据过滤宿主注入（小写标签开头 / `[Request interrupted…]` / `isCompactSummary`；已知局限：
  用户自己写出成对 `<system-reminder>` 同样被处理）；`readClaudeSession` 返回 `generation`。
- **账本对转录改写的防御 + expand 按来源还原（B9）**：Claude 段锚新增可选 `generation` / `fromUuid` /
  `toUuid`；转录被宿主 compact / rewind 改写后旧段判失效——不计覆盖区间、不拦重叠，新内容从 turn 1
  重新计数（账本可能出现内容重复的段，失效旧段保留为历史）；expand 对失效旧段抛新错误码
  `E_TRANSCRIPT_REWRITTEN`，并按段的 `source.kind` 选读取器还原（未知来源报 `E_TRANSCRIPT_UNAVAILABLE`）。
  agy 读取器同步修正：工作区 URI 按 `%23` 补编比对、turn 序号 = 步骤主键 + 1（可能有洞）、只认
  用户/模型正文步（其余计入 `skippedSteps`）、状态非完成与系统来源步跳过。
- **适配器第二轮修订（B10，独立审核 R2-B1）**：
  - **宿主判定与收官捕获**：env 二义时沿进程祖先链消歧（`hostAncestry()` / `harnessMatchesProcess`，
    B10 当时只认可执行名与裸宿主名；该口径后被 B12 重写为「最近的非包装祖先」，见下）；`memory_session_close` 的收官
    捕获改用同一套宿主判定（不再只认 `DSH_SESSION_ID`），歧义时不捕获（`ran:false, reason:
    'ambiguous-harness'`）；env 值为空白串或 `0 / false / no / off` 视为未设置。
  - **cwd 兜底时限扩到全部无会话 id 的路径**（挂车 / 周期扫描 / 收官捕获一视同仁，收官不再豁免）并加
    `now + 1 小时` 未来上界（时钟回拨 / 异常文件不算新鲜）；按 id 定位的路径不受限。
  - **失效旧段打墓碑**：Claude 转录被宿主改写后，失效旧段在下次捕获时打 `segment-tombstone`
    （reason `transcript-rewritten`），简报 / 段列表 / index 不再把被撤回的内容当现行事实，原行保留为
    历史；失败记进返回值 `staleTombstoneErrors` 不抛出。
  - **expand 的 DSH 段**按「产生 turn 的记录序」取号（修掉 v1.2 起与捕获不一致的事件 seq 口径——
    `turn/start` 等非消息事件占号会让同一段展开出错的几行）。
  - **Claude 读取器**：删完成对 `<system-reminder>` 后对剩余文本再判一次宿主注入；长 slug 兜底取转录
    **头部第一条带 `cwd` 的记录**（首行常是 summary 行）；`generation` 改取首条 user/assistant 记录的
    uuid（宿主在文件头前插非消息记录不再触发全量重捕）。
  - **Antigravity 读取器**：`status` 列为 NULL 时回退读载荷（此前 `Number(null)===0` 静默按未完成跳过）；
    状态 / 来源枚举取值越界抛 `E_AGY_FORMAT_UNSUPPORTED`；取值都在枚举内但全部步非完成时返回 0 段不抛、
    `captureTask` 带 `sourceStats` 来源统计。
  - 测试补齐审核指出的 5 处空落地，B10 共新增 25 条用例。
- **宿主判定改由最近的非包装祖先进程决定（B12，终审 R3-B1 修订）**：真实的 DSH 宿主不把 `DSH_*`
  传给 MCP server、Codex 没有任何 env 标记，「外层 Claude 的 Bash 里起内层 DSH / Codex」时内层
  server 的 env 只有外层泄漏的标记——旧规则按 env 单命中直接判给外层。现在宿主由 `hostAncestry()`
  沿父进程链找到的**最近的非包装祖先**决定：shell（`sh / bash / zsh / dash / env / exec / command /
  sudo / nohup / open`）一律视为包装进程跳过，即使命令串里出现宿主名（删掉「前 6 个 token 裸宿主名」
  规则）；第一个非包装祖先是已注册宿主（可执行名 `dsh / claude / codex / agy / antigravity` 或 DSH
  桌面版 App 路径）即为当前宿主，新导出 `classifyAncestorLine`。**env 只在两种情况下被采信**：给祖先链
  认出的宿主补会话 id；或祖先链完全没有宿主信息时单独采信（多宿主命中判 `ambiguous-harness`）。
  第一个非包装祖先是未知启动器（MCP 代理 / 聚合器）而链上更远处有宿主时同样判 `ambiguous-harness`
  （fail-closed，不登记不捕获；可用 `memo session bind` 显式绑定）。测试与排障可设
  `MEMO_HOST_ANCESTRY`（JSON 数组）覆盖祖先链，与宿主会话 env 同一信任级别。**cwd 兜底按宿主限定**：
  周期扫描与收官捕获无会话 id 时只在已判出宿主的转录里找（`maybeAutoCapture` 新入参 `harnessKind`，
  三处共用 `scanHostCwdTranscript`）；**墓碑失败带出**：失效段打墓碑失败不再静默，随 `captureTask` /
  `maybeAutoCapture` 成功返回值 `staleTombstoneErrors` 带出，watcher 打含段 id 与错误码的日志。
- **任意 stdio MCP 客户端接入模板**：新增 `configs/clients.json`（机读事实源：配置文件 / 验证命令 /
  核实等级，`verified` 只标本机实测、`verifiedLevel` ∈ registered/manual/help-only/docs 如实标注）与
  Gemini CLI / Qwen Code / OpenCode / Cursor 四个客户端共 3 个 snippet 文件
  （`gemini-settings / opencode / cursor-mcp *.snippet.json`，全部占位路径）；
  `configs/agy-mcp.sh` 一键注册 Antigravity。**未实测**的客户端配方按公开文档整理，只承诺「能配」，
  不承诺会话捕获（`capture:false`）。
- **一键自检**：新增 `configs/verify-mcp-clients.sh`——协议自检（initialize + tools/list 断言
  `memory_write` / `memory_search` / `memory_brief` / `memory_session_checkpoint`）+ 逐客户端体检
  （安装/配置状态与核实等级）。`--strict` 语义：有「已安装但未确认配置」的客户端就非零退出（未配置 /
  列表命令出错 / 无 listCommand 三种形态）。脚本加固：临时 MEMO_HOME 创建失败硬失败（绝不回落真实
  `~/.memo`）、`clients.json` 解析失败或为空打 FAIL 退出 1、未知参数退出 2、「已配置」按独立名字
  `memo` 匹配（`memories`、`/srv/memoized/` 不算）、dsh（桌面 App，不在 PATH）走 `detect` 目录/App
  探测 + `configGlobs`/`configNeedle` 文件判定。原 `verify-three-clients.sh`（官方三步验证）保留，
  同样补临时 MEMO_HOME 硬失败。
- **脚本第二轮加固（B11，独立审核 R2-B2）**：`verify-mcp-clients.sh` 未知参数退出 2（拼错的门禁
  等于没跑）；注册脚本 `claude-mcp.sh` / `agy-mcp.sh` 的 `--remove` 不依赖 node 与入口脚本（拆掉也
  能删注册项）；DSH 配置判定口径收紧——`configGlobs` 里 needle 作「独立名字」出现在非注释行才算
  已配置（`memories` / `memo-mcp` / 注释行里的 memo 不算）；stderr 临时文件创建失败硬失败（绝不
  丢 stderr 还照样 PASS）。
- **注册命令跟随 CURRENT**：`configs/claude-mcp.sh`（修复指向不存在目录的 RUNNER 路径、注册时传
  `--env MEMO_NODE`、`--remove` 提示改「已移除；可用 claude mcp list 确认」）与 `configs/agy-mcp.sh`
  （由 `node <server>` 改经入口脚本并传 `MEMO_NODE`）都改经仓库根 `scripts/sedimem-run.sh mcp` 注册，
  不再写死版本目录（写死路径的注册在发新版后仍跑冻结代码，实测教训）；`codex-config.toml` /
  `dsh-cordis.patch.yml` / 3 个 snippet 文件的注册写法同步（占位版本目录改 `vX.Y`）；README / 项目站示例
  同步，并说明 LLM 默认 `provider=none`（默认不出站），要开 LLM 在注册时追加 `MEMO_LLM_*` 环境变量，
  不改仓库 `policy.json`。注册脚本与自检脚本带桩实跑（隔离 HOME/TMPDIR/PATH，不碰真实客户端配置，
  `tests/unit/verify-mcp-clients.test.js`）。

## 未发布

- 安全默认值修复：`config/policy.json` 的 `llm.provider` 恢复为 `none`、`llm.egress` 恢复为 `local-only`，与 README 及 docs/02 裁决 87 的承诺一致。PR #239 曾把这两项默认值改成 `openai-compatible` / `allowed`，而文档未同步：设了 `MEMO_LLM_API_KEY` 或存在 `~/.config/sedimem/llm-key` 的机器会默认把记忆文本（含账本捕获内容）发往外部端点。
- 要在某台机器上开启 LLM，用环境变量 `MEMO_LLM_PROVIDER` / `MEMO_LLM_BASE_URL` / `MEMO_LLM_MODEL`（service 构造时覆盖 policy，见 `src/api/service.js`），不再依赖仓库默认值。
- I42 用例补契约断言：仓库默认值必须是 `none` / `local-only`。

## 1.4.3

- 跨 harness：`captureTask` 支持 `sourceKind="codex"`，从 `~/.codex/sessions/**/rollout-*.jsonl` 捕获。
- `memo session capture --codex <file>` / `--codex --session-id <id>` 手工导入 Codex 会话。
- 自动捕获按 id 解析 DSH→Codex，再按 cwd 找最近活跃 Codex 会话；工具调用时自动登记 `hostSessionIds`。
- 段 `source.kind="codex"`，UI 显示 `codex` 来源。

## 1.4.2

- 任务库多会话关联：`meta.hostSessionIds` 记录全部开发会话，`hostSessionId` 保留最近主会话。
- agent 在任务库调用 `memory_session_*` 时自动登记当前会话，不再需要手工 `memo session bind`。
- 自动捕获 watcher 按全部已关联会话逐个捕获，`autocapture.json` 按会话隔离状态。
- `listOpenTaskIds` 同时扫描登记文件与 `sessions/<taskId>/meta.json`。

## [1.4.1] — 2026-11-18

### Added
- **任务账本删除段**：向 `segments.jsonl` 追加 `segment-tombstone`，不物理改写历史；Web UI/API 可删单段，删除后从读视图消失，捕获时可重新生成。
- **自动捕获周期扫描**：MCP server 启动 60s watcher，扫描所有 open 任务库，按任务 meta 的 `hostSessionId` 精确定位转录；增长达 `captureTokens`（30k）即捕获，不依赖 agent 调用 memory 工具。多端由 `$MEMO_HOME/autocapture-watch.pid` 单例去重。

### Fixed
- `decideAutoCapture` 不再用 `interval-elapsed` 在任意增长时兜底捕获；只有达 30k 阈值才落段，避免大量小段。
- 新增 `memo session auto-capture on|off|status`：`$MEMO_HOME/autocapture.off` 哨兵可暂停全部自动捕获（不浪费 token）。

## [1.4.0] — 2026-11-17

### Added
- **英文视觉资产**：`tools/diagrams/i18n.mjs` + `--lang en` 生成 `hero-en.png` 与 `diagrams/*-en.png`；英文 README/项目站改用英文图，中文侧保持中文图；生成器带 `assertNoCjk`，漏译直接失败。
- **UI 英文界面（P0b 第一片）**：`ui/i18n.js` 支持 `?lang=en` / localStorage，运行时翻译导航、标题、按钮、统计卡、任务库与图谱工具栏；只翻译界面文案，不碰用户记录。
- 两版 README 顶部加项目站链接（中文 / English）。
- `tests/unit/ui-i18n.test.js`（4 例）：语言解析、固定文案/标题模式、用户数据不翻译、英文文档不得引用中文专属截图。

### Changed
- v1.4 从 v1.3.1 快照；`versions/CURRENT` 指向 v1.4；`engines.node` 仍 `>=22.15`。
- 文档契约版本 1.3 → 1.4；tests 761 → 831；README/项目站时间线补 v1.4.0。

## [1.3.1] — 2026-11-16

### Fixed
- **任务库术语与入口**：MCP INSTRUCTIONS 明确「任务库 = 临时记忆库 = `session:<id>`」，与记忆分库（`repo:` / `dir:`）、任务看板（`task_board_*`）区分；`memory_session_start` 描述改为「创建任务库」，并写明参数名是 `title`（不是 id/name/sessionId）；返回文案改为「任务库已创建」。
- `memory_write` 支持 `scope:"session:<id>"` 一次性写入任务库，且不改变当前分库；任务库不存在时抛 `E_SESSION_NOT_FOUND` 并提示先 `memory_session_start`。
- `memory_scope` 描述与错误文案补 `session:<id>`；`use` 到不存在/已关闭的任务库现在 fail-loud（不再隐式造库）；MCP 参数校验错误现在列出可用参数。
- `memory_session_checkpoint/status/close/sweep` 描述统一称「任务库（临时记忆库）」；close 后若当前 scope 停在该任务库，自动恢复到 start 时的主库，长驻连接可以继续建下一个任务库。
- `docs/02` MCP 契约补 17 个工具清单与 `memory_write.scope` 的 pattern/错误码；`docs/06` 增术语表与五步默认流程。

### Added
- `tests/unit/mcp-task-library.test.js`（7 例）+ `tests/unit/cli-scope.test.js`（1 例）：任务库术语在 INSTRUCTIONS/描述中；一次性 scope 写入且不切库；缺失任务库 fail-loud；参数错误提示可用参数；close 恢复主库后可继续建库。

### Changed
- tests 753 → 761；README 与项目站同步（时间线补 1.2.1/1.2.2/1.3.0/1.3.1）。

## [1.3.0] — 2026-11-15

### Added
- **P0a 地基**：新建 `versions/v1.3/` 自包含快照，v1.2 冻结；`versions/CURRENT` 指向 v1.3。
- CI 用 `versions/CURRENT` 解析工作目录；覆盖率和 Windows 冒烟都改为跟随 CURRENT，不再写死 v0.1 / v0.3。
- `engines.node` 抬到 `>=22.15`（DSH transcript 的 zstd 解压需要）。

### Changed
- README（中英）与项目站同步 v1.3.0：14 个模块、753 tests、覆盖率 85/70/90、claude-mem 支持 6+ harness。
- 文档契约版本 1.2 → 1.3；`docs/07` 测试数 747 → 753。

## [1.2.2] — 2026-11-15

### Added
- **Q16 发版面覆盖门禁**：README（中英）必须列全当前版本 CLI 的全部子命令；项目站（中英）各覆盖 ≥10 个命令且含本版代表命令。功能上线忘了写文档会直接红，不再靠自觉。
- README 中英各加「CLI 速查（全部子命令）」折叠表；README / 项目站中英补「任务账本（v1.2）」章节（含真机截图与边界说明）。
- `docs/05-process.md` §8「每次开发都必须同步 README 与项目站」+ PR 模板勾选框。

### Fixed
- 项目站「任务账本」章节用整页截图（1440×1213）导致版面过高、首屏只见空框 → 改用 1440×820 的宽幅裁切 `docs/shots/ui-ledger-wide.png`。

### Changed
- 质量门禁 14 项 → **15 项**（新增 Q16）；`docs/07` 基线同步。

## [1.2.1] — 2026-11-15

### Fixed
- 任务页「生成简报」正文在浅色主题下不可读（vendor 对 `pre` 的着色把正文染成近白）→ 显式 `color:var(--sd-text)`。
- 简报默认预算 2200 → **4000** 字（`policy.session.ledger.briefMaxChars`），避免稍长任务就截断。
- `decisions` 把描述/假设当结论 → 判据收紧（句首下结论，或 cue 在前 12 字 + 整句 ≤80 + 无假设/反问语气）。
- `coveredSeqs` 以 `segments.jsonl` 为唯一真相：段文件被删而 `index.json` 残留时不再静默跳过重新捕获。

### Changed
- `capture` 默认走 `llm`（`policy.session.ledger.llmMode`），失败自动回落规则；新增 `--rules` 强制规则模式。

## [1.2.0] — 2026-11-15

### Added — 任务账本（task context ledger）
- `session capture`：把 DSH/Codex 会话转录折叠成**段（segment）**，落到 `$MEMO_HOME/sessions/<taskId>/segments.jsonl`；规则抽取零 token，`--llm` 走 LlmPort（失败自动回落规则，不阻塞）。
- `session segments|brief|expand|archive`：段列表 / 生成简报（pack schema 子集）/ 按 anchor 还原原文 / 整任务归档到 `archive/`。
- 段永进**不进** `items/*.jsonl` 真相层：不占 record 配额、不过四道门、不进 facts、不进主库检索。
- 只读 API：`GET /api/task-context`、`/api/task-segments`、`/api/task-brief`；写端点 `POST /api/tasks/capture`、`/api/tasks/archive`（只读 403）。
- MCP：`memory_session_brief`、`memory_session_segments`（`--session-tools` 工具组）。
- UI：任务页新增账本区（摘要徽标 / 段时间线可展开 / 简报面板 / 捕获与归档按钮），新建 `ui/ledger-view.js`。
- 评测：新增 I53 账本闭环、I54 区间幂等、I55 简报确定性、I56 脱敏与隔离。

### Fixed
- `session/transcript.js` 三个致命 bug：会话目录 slug 少两侧 `--`、多帧 zstd 只解首帧、v4 事件 schema 不识别（三处叠加导致 `capture` 恒返回空段）。
- 规则抽取把运行时快照/时间采样/ACP 元数据当内容：加噪声过滤 + 句子级白名单；摘要改为三段式一行（诉求/规模/结论），结论类字段只从 assistant 发言里抽。
- `llm/port.js` 的 purpose 白名单缺 `capture`；`capture` 输出预算过小导致 JSON 被截断 → 提到 4000 tokens 并收紧 prompt。

## [1.1.0] — 2026-11-14

### Added

- **任务库管理**：`memo session list|rename|remove` 与 `GET /api/tasks` / `POST /api/tasks/rename|remove`；
  观测台任务页按**任务标题**命名与浏览，可重命名、删除整个任务库（移入 `trash/` 并写审计事件）、删单条记录（墓碑）。
- `/api/scopes` 每条返回 `title`（任务库用 meta 标题，其余分库仍为 scope 名）。

### Changed

- **记忆中心全站 UI 重做**：新设计系统（令牌 / 布局壳 / 组件层），九页统一 `.page-head` + 卡片信息层级；
  今日页 KPI 卡片、卫生页簇卡片与体检摘要、搜索页结果条目、任务/交接双栏（左列表右详情）、设置页 KV 网格。
- **任务库不再混进分库下拉**：任务库是「一个任务的临时记忆」，与长期记忆分库分开（契约裁决 113）。

### Fixed

- CSS 变量缺失时整条 `border`/`background` 失效（`--sd-*` 未注入时页面无卡片），改为 `:root` 兜底 + `applyHostVars()` 显式调用。
- 任务详情里「正文与标题相同」时重复渲染一遍（session 的 state 记录）。

## [1.0.5] — 2026-11-14

### Fixed

- **任务页/交接页没有样式**：`session-view.js` 与 `handoff-view.js` 用了 `.session-*` / `.handoff-*` 一套类名，
  但 `ui/style.css` 里从来没有这些规则 → 列表被拉成一整行、两栏降级成上下堆叠。
  现在补上两栏栅格（左列表 300px + 右详情）、列表项 hover/选中态、`kind` 分组标题、checkpoint 代码块。
- **同一页面被渲染两遍**：初次渲染与 `hashchange` 可能同时调用 `loadLazyView`，两次 mount 各自
  `replaceChildren()` 后分别 append，内容就叠了两份。改为按页面名串行（最后一次生效）。
- **checkpoint 显示不出八段**：`/api/records` 的投影不带 `checkpoint` 字段（真相层只存 `value` 字符串），
  页面只渲染出一行 `checkpoint @ 时间`。现在从 `value` 解析 JSON 还原（并排除 session meta 这种"也是 JSON 但不是 checkpoint"的记录）。
- **浅色主题下 checkpoint 文字几乎不可见**：`pre` 继承到样式库的浅色 token，显式改成 `var(--sd-text)`。

### Added

- `tests/unit/session-view.test.js` 增 3 例（从 value 还原 / meta 不当 checkpoint / 非法 JSON 退回 text）。
  测试数 653 → **656**。

## [1.0.4] — 2026-11-14

### Fixed

- **任务库在观测台里看不见（真 bug）**：`SCOPE_PATTERN` 只认 `repo|dir|user|global`，漏了 `session`。
  后果有两层：`listScopes()` 用这个 pattern 过滤磁盘文件，于是 `items/session:*.jsonl` 全被丢掉（任务页永远显示
  「当前没有任务库」）；即使绕过列表，`GET /api/records?scope=session:<id>` 也会被判 `E_INVALID_ARG`（400）。
  现在 pattern 增加 `session` 前缀，同时保留「小写字母数字开头、只允许 `. _ -`」的限制，
  `session:../etc/passwd` 之类仍然被拒。
- 观测台 400 文案补充形态说明：`repo:name / dir:name / session:id`。

### Added

- `tests/injection/i51-session-scope-browsing.test.js`：钉住「任务库可被 `/api/scopes` 列出、`?scope=` 能读到记录」，
  并钉住放开前缀后仍拒绝路径穿越。测试数 651 → **653**。

## [1.0.3] — 2026-11-14

### Fixed（跨库写入 + CI 门禁被吞，都是真实操作撞出来的）
- **改名遗留行导致 forget/supersede 静默失效**：`strata → sedimem` 迁移后，部分行的 `scope` 字段仍是 `repo:strata`，而文件已在 `repo:sedimem`。`forget` / `supersede` 用 `withPatch(旧记录, ...)` 生成快照时会**沿用旧 scope** → 快照被写进旧分库文件，当前分库读不到，表现为「删除了但看起来没生效」且不报错。现在：`commit()` 增加 `E_SCOPE_MISMATCH` 硬门（禁止跨库写入），`forgetRecord` / `supersedeRecord` 把快照 scope 归一到当前分库（自愈遗留行）。新增 `tests/unit/legacy-scope.test.js`（I1/I2/I3）守住三条不变式。
- **CI 的安全门禁失败被 `tee` 吞掉**：`node tools/security-check.mjs --json | tee report.json` 的退出码是 `tee` 的，S7 报错也不会让 job 红（实测：hero.png 超 1MB，本地红、CI 绿）。改为 `set -o pipefail`。
- **`docs/shots/hero.png` 1.01 MB 超限**：重采样到 2400×630（737 KB），继续遵守「单文件 ≤1MB」而不放宽规则。

### Changed
- `docs/02` 增裁决 111（scope 归属：快照必须写在当前分库，跨库写入 fail-loud）。
- 测试数 648 → **651**（`docs/07`、README 基线同步）。

## [1.0.2] — 2026-11-14

### Fixed（三处真实故障，都是实测撞出来的）
- **LLM 输出恒为空**：GLM-4.5+ 默认开启「思考」，`max_tokens` 全被 `reasoning_content` 吃掉，`content` 返回空串 → `derive` 全部 `unparseable-output`。请求体现在显式带 `thinking:{type:'disabled'}`，`policy.llm.thinking='auto'` 可恢复。派生超时 8s → 20s、重试 1 → 2、`derive.maxOutputTokens` 300 → 400。
- **`memo derive --rebuild` 什么都没重建**：旧实现把「已有 derived」当入参，等于压缩一遍旧结果。现在先对全部 active 记录入队、再循环 drain 到队列空，返回 `{active,enqueued,ok,failed,skipped,rounds}`。
- **会话 / 交接 / 设置三页永远显示「未加载」**：懒加载器按固定 `mount` 猜导出名，而三页导出的是 `mountXxxView`、设置页参数名是 `api`。改为显式映射表，并拆到 `ui/lazy.js`（app.js 614 → 592 行，守住 Q9 单文件 600 行）。

### Changed（文档按「图为主」重做）
- `README.md` 182 行、13 张图；`docs/index.html` 251 行、9 张图：每节 = 标题 + 一张图 + ≤2 句图注。
- 新增 `tools/diagrams/render.mjs`：HTML+CSS 排版 → 无头 Chrome 截图，产出 6 张示意图（arch / write / llm / session / read / gates），配色与产品 UI 同源。
- 新增 `tools/diagrams/master.mjs`：整系统架构图（客户端 → 接口层 → MemoryService → 12 模块 → 数据层，含 ①②③ 主链路）与首屏 banner。
- **中英双语**：`README.md`（中文，默认）+ `README.en.md`（英文，标注「中文版为准」）；项目站 `docs/index.html` + `docs/en/index.html`，带 hreflang 与语言切换。结构按 7 个优秀仓库实测规范重排（首屏 8 件事、30 行内出现可执行命令、对比表回答「为什么不用现成的」、<details> 折叠深内容）。
- 英文页暂复用中文标注示意图，已在页面明示并开 issue #174 跟踪英文版示意图。

### Added
- `tests/unit/llm-thinking-and-rebuild.test.js`（3 例）。
- `docs/shots/diagrams/*.png`、`docs/shots/ui-{today,graph,hygiene,session}.png`。

## [1.0.1] — 2026-11-14

补齐 v1.0 延后的两个批次，并把 LLM 变成「可配置但默认关闭」：

- **W2 去重（P1）**：新增 `core/text.js`（normalizeText / tokenize / charBigrams / containment /
  signatureSimilarity）与 `core/time.js`（parseAsOf / parseComparable / isExpired / nowIso）；
  `hygiene/conflict`、`hygiene/suspicious`、`api/search-path`、`views/conflicts`、`capture/extract`
  改为 re-export，删掉三族重复实现。单测 +23。
- **W4 会话库 LLM**：`session/transcript.js`（DSH `session.v4.jsonl.zstd` 与 Codex rollout 读取、
  toTurns、compactTranscript）+ `session/checkpoint-llm.js`（LLM 抽 8 段，失败回落确定性规则）；
  `memo session checkpoint --auto [--llm] [--transcript]`；I45 用例 5 条。
- **LLM 可配置**：端口层按 `policy.apiKey → MEMO_LLM_API_KEY → apiKeyFile` 三路取 key；
  `MEMO_LLM_*` 可整体覆盖 policy（MCP 子进程同样生效）；新增 `memo llm status|test`。
  **仓库里不放任何密钥**，默认 `provider: none` 时全链路行为与 1.0.0 一致。
- **记忆中心配色对齐宿主**：`ui/palette.js` 增加 HOST_LIGHT / HOST_DARK（取自 DSH 客户端品牌色
  `#4d6bfe` 与背景 `#fff`/`#151517`）与 `applyHostVars()`；`style.css` 全量改吃 `--sd-*`；
  新增侧边栏 + 顶栏骨架；`?theme=light|dark` 便于截图回归。
- **图谱可用性**：缩放 / 适应视图 / 重新布局、kind 图例筛选、节点搜索、点击聚焦邻居（其余淡化）、
  悬停高亮、拖拽固定、键盘 `+ - 0 f r Esc`、标签避让与状态持久化；删除自研 3D 布局
  `ui/layout.js`（241 行），常量并入 `ui/graph-ui.js`。
- **门禁**：Q2 源码总量 15000 → 16000、Q9 UI 总量 3500 → 3700（均附理由；单文件硬线不变）。

验证：645 tests、eval I1–I50 全 PASS、quality 14/14、security 9/9、docs-drift 0。

## [1.0.0] — 2026-11-14

- **W6 UI 骨架**：vendor Tabler 1.7.5（CSS）/uPlot 1.6.31/force-graph 1.52.0 到 `ui/vendor/`（VENDOR.md + LICENSE + sha256，Q13 门禁）；
  趋势图改 uPlot（保留 SVG 回退），图谱改 2D force-graph（保留工具栏/边开关/详情/采样提示，标签按 12/scale 绘制）；
  Q9 排除 `vendor/`；`docs/08` §15 记录技术栈变更与取舍。
- **W5 拆大文件**：`mcp/server.js` 890→197、`cli/memo.js` 808→185、`web/handlers.js` 717→59；
  实现搬进 `src/mcp/{tools,session-tools}.js`、`src/cli/commands/{shared,memory,hygiene,ops}.js`、
  `src/web/api/{shared,read,search,hygiene,today}.js`；导出名/签名/错误码/退出码零变化（裁决 48 延续）。
- **LLM 总结层（W3，裁决 83–88）**：新增 `src/llm/{port,budget,cache,derive,derived-store,outbox,lock}.js`；
  派生 title/summary/tags 落 `$MEMO_HOME/derived/`，真相层字节不变（I41）；写入只入队不调 LLM（裁决 84）；
  跨进程日预算 `$MEMO_HOME/llm/budget.json`；`memo derive --drain/--rebuild`；nightly 兜底排空 ≤200；
  新门禁 Q15（llm 不得 import storage、不得写真相层）；新 eval I41–I46。

大版本：彻底重构 + 文档先行 + LLM 接管总结 + 记忆中心重做。

### Added
- **W0 文档治理**：`docs/11-doc-governance.md`（三分类 + 头部元信息 + 发版四件套 + R1–R6）、`tools/docs-drift-check.mjs`（零依赖，递归扫 docs/）、`tools/docs-drift-allowlist.json`；Q14 接入 quality 门禁（12 项）
- **W0 文档纠偏**：docs/01 补 views/capture/session 与读路径 basis/degraded；docs/03 端口表标「已落地」；docs/06/07/08 版本与数字对齐实测；docs/09、docs/10 归档进 docs/02 附录 A/B 后删除；14 处代码注释改指新附录
- **W1 依赖解耦**：`src/core/errors.js`（错误工厂单点）、`src/core/scope-state.js`（由 mcp 下沉，`src/mcp/scope-state.js` 保留薄 re-export）、`src/session/cli-support.js`；消除 5 个 import 环 + 2 条反向依赖
- **W1 架构断言**：`tests/support/arch-graph.js`（解析器）+ `tests/unit/arch-boundaries.test.js`（5 条边界）+ `tests/unit/arch-parser.test.js`（6 类绕过用例：三种引入形式 / 注释假边 / 字符串误伤 / 绝对路径 / self-reference / 间接反向依赖）
- `startSession()` 增加 `serviceFactory` 依赖注入；测试侧 `tests/support/session-factory.js`
- （进行中）`src/llm/*` LlmPort、派生 sidecar、derive outbox、`memo session` LLM checkpoint、九页 UI

### Changed
- 版本目录：`versions/v1.1`（`v0.6` 冻结在 0.6.2）
- 拆 5 个循环依赖 + 2 条反向依赖；错误工厂下沉 `src/core/errors.js`；`scope-state` 下沉 `src/core/`

### Known limits
- 本版本仍在开发中，发布前不应使用

## [0.6.2] — 2026-11-13

### Fixed

- **CLI `--scope` 静默失效（严重）**：0.6.0/0.6.1 的所有命令都走 `loadService()`，而它只按
  cwd / `MEMO_SCOPE` 解析分库、从不读 `--scope`。后果：`memo write --scope session:<id>`
  实际写进主库 —— 会话库写入错位、`session` 禁 `fact` 的门禁被绕过、`session close`
  报告「晋升 0 条 / tombstone 0 条」（数据留在了主库）。
  修法：`main()` 把解析后的选项挂到模块级 `CURRENT_OPTS`，`loadService(serviceOpts())`
  统一透传字符串型 `--scope`，与 `MEMO_SCOPE` 同优先级。
- 回归用例：`tests/unit/cli-scope.test.js`（真 spawn：写进 session 库 / 文件层面核对 /
  fact 被拒 / close 后主库能搜到）。

## [0.6.1] — 2026-11-13

### Fixed

- **`long-form` 标签误标**：0.6.0 的写路径只要出现任意 warning 就打 `long-form`，导致「10 字、只是
  缺 title」的普通事实也被挂上长文标签（污染 brief 降级与统计）。改为只有 `E_RECORD_LONG`
  才打，`write` 与 `supersede` 两条路径同时修正。
- 回归用例：`tests/unit/longform-tag.test.js`（短文本缺 title 不打 / 超长打 / supersede 同规则）。

## [0.6.0] — 2026-11-13

三条用户抱怨的落地：**记忆点更明确**、**开发临时记忆库**、**切页不丢分库**。

### Added

- **写侧粒度契约**（方向 A）
  - `policy.write` 段：`textHardMaxChars=4000` / `valueRecommendChars=300` /
    `titleRequiredKinds` / `titleEnforce=false` / `longFormTag=long-form`。
  - `createRecord` 超硬上限**报错**（`E_INVALID_RECORD`，附 `truncateTo` 建议），不再静默截断——
    以前 4000 字以上的输入会被悄悄切掉并打 `truncated` 标签，调用方以为写全了。
  - `recordWarnings(record, policy)`：`E_RECORD_LONG` 带 `splitSuggestion`（≤3 段、可直接重放成多条）、
    `E_TITLE_MISSING`（默认只警告；`write.titleEnforce=true` 时硬拒）。
  - `service.write()` 返回值新增 `warnings: []`（向后兼容），出现 `E_RECORD_LONG` 时打 `long-form` 标签。
  - brief 渲染：结构化记录行首优先 `title`，无 title 用 `subject · predicate`，不再糊整段正文。
- **会话临时记忆库**（方向 B）
  - `session:<id>` scope：`memo session start|checkpoint|status|close|sweep`，
    MCP 侧对应 `memory_session_start|checkpoint|status|close|sweep` 五个工具。
  - 8 段 checkpoint（intent/concepts/files/errorsAndFixes/pendingJobs/currentState/nextSteps/criticalContext），
    `--from-summary` 可直接吃 DSH `compaction/summary` 事件。
  - `close`：只把 `decision`/`gotcha` 晋升回主库（`meta.parentScope`，带 `from-session:<id>` 标签），
    其余 tombstone，交接文档写 `<memoHome>/handoffs/<id>.md`，重复 close 幂等。
  - session 库**禁止写 `fact`**（`E_SCRATCH_KIND_FORBIDDEN`）。
- **UI 分库粘性**（方向 C）
  - `ui/scope.js`：`resolveScope()` 四级回落（hash > localStorage > 服务端默认 > 首个可用）、
    `hrefFor()` 统一生成带 `?scope=` 的内部链接。
  - 切 tab / 搜索 / 图谱跳转都不再丢分库；选中的分库持久化在 `localStorage['sedimem.scope']`。
- **评测**：I37 粒度契约、I38 会话生命周期、I39 会话隔离、I40 分库粘性（共 40 个注入用例）。
- **门禁**：Q11「写侧粒度与会话库契约」（policy.write 可配置 / 无静默截断 / session 禁 fact / I37–I39 在册）。

### Changed

- `versions/v0.6` 新建，`versions/v0.5` 冻结在 0.5.0（含 `FROZEN.md`）。
- `ci.yml` 的 eval job 名 `eval (I1–I36)` → `eval (I1–I40)`（分支保护 required checks 已同步）。
- Q2 源码总量上限 12000 → 13000（新增 `src/session/*` 约 450 行、`cli/session` 130 行；
  单文件 900 行硬线不动）。
- 文档：`docs/02` §3.17 新增裁决 71–76 与第十五轮导出登记；`docs/06` 增 §17 会话库用法；
  `docs/07` 门禁表加 Q11；README 与项目站同步 v0.6.0。

### Known limits

- `titleEnforce` 默认 false（避免破坏现有三端写入），要硬约束需显式开启。
- 会话库的 checkpoint 由 agent 或人写，**不做自动总结**（用户明确要求手动触发）。
- 语义检索仍需自备 embedding 端点（v0.4 起可选、默认关闭）。


## [0.5.0] — 2026-11-13

新增**合并后**的发布面校验：GitHub Pages 上的项目站是否真的更新到当前版本。

Q10（v0.4.4）只能看仓库；Pages 是合并后异步构建的，构建失败 / 落后 / 源被改，仓库全绿而线上撒谎。

### Added

- `tools/pages-verify.mjs`（零依赖）：
  - `currentVersion({ root })` 从 `versions/CURRENT` 读版本；
  - `verifyOnce({ url, version, assets, fetchImpl, checkAssets })` 抓线上首页断言含 `v<version>`，
    再抽查 `assets/{today,graph,hygiene}.png` 是否 200；失败 reason 四类
    `version-mismatch | asset-missing | http-error | fetch-failed`；
  - `verifyWithRetry({ attempts = 20, intervalMs = 15000 })`——Pages 构建要几分钟，默认等约 5 分钟；
  - CLI `--url/--expect/--attempts/--interval-ms/--no-assets/--json`，退出码 `0` 一致 / `1` 不一致 / `2` 用法错误。
- `.github/workflows/pages-verify.yml`：`push: main` + 每日 03:17 UTC + 手动触发；
  失败时开 issue（同标题已 open 则只评论，不刷屏），并让 job 红。
- `versions/v0.5/tests/unit/pages-verify.test.js` 8 例（四条失败原因、`0.50.0` 不误判、
  重试在第 3 次成功、重试耗尽后末次不再 sleep）。

### Changed

- 版本目录按规则新建 `versions/v0.5`；`versions/v0.4` 冻结在 0.4.4（含 `FROZEN.md`）。
- 文档：`docs/07` 增「发布面监控」小节（Q10 = 合并前，pages-verify = 合并后）；
  `docs/05` §6.2 合并后校验；README 门禁表与版本表、项目站时间线同步到 v0.5.0。

### Known limits

- 只验「首页版本号 + 三张截图 200」，不做视觉回归（截图 diff 成本高且 UI 仍在动）。
- Pages 构建失败无法通过 API 触发重试，只能报告。
- 刻意**不进分支保护**：PR 阶段 Pages 未构建，卡 PR 只会逼人 `--admin`。

## [0.4.4] — 2026-11-10

新增门禁 **Q10 发布面同步**：发版忘了同步 README / 项目站 / CI 检查名，现在会直接红。

### Added

- `tools/quality-check.mjs` Q10，三条机械断言：
  1. `README.md` 版本表必须出现当前版本号 `vX.Y.Z`；
  2. `docs/index.html`（GitHub Pages 项目站）必须出现当前 `X.Y.Z`；
  3. `.github/workflows/ci.yml` 的 `eval (I1–IN)` 中 N 必须等于 `eval/run.js` 的用例数
     （改名忘了同步分支保护 required checks 会让 PR 永远等一个不存在的检查）。
- 起因：v0.4 上线后 README 与项目站仍停在 v0.3 的数字与能力，没人拦。

### Docs

- `docs/07` 质量门禁表补 Q10 与失败含义；`docs/05` 发布清单补「三处必须同步」。
- README 版本表补 0.4.4；项目站时间线补 0.4.4。

## [0.4.3] — 2026-11-10

修「DSH 记忆中心面板全黑」。插件侧两处加固：

### Fixed

- **`inject` 回到数组形式**（`['webServer']`）。v0.4 改成 cordis 的对象式
  `{ required: [...], optional: [...] }` 后，部分宿主版本不识别该写法 → 插件停在 pending →
  `/api/dsh-sedimem/*` 路由根本没注册 → 面板 iframe 拿不到文档，只能显示黑底 +「观察台状态未知」。
  `systemPrompt` 本来就是**运行时探测**的可选接缝（`lib/pre-step.js` 里三段防御式注册），不需要写进 inject。
- **可选能力不再能拖垮面板**：每步注入的注册从 apply 中段挪到**路由注册之后**，并整体 try/catch；
  以前它一旦抛错，`ctx.effect` 里的路由注册就永远不会执行 —— 一个默认关闭的功能能把整个面板拖黑。
- 回归测试锁定 `inject` 形状（对象式写法再次出现会红）。

### Tests

- 插件 17 tests 全绿；主仓 391 tests 不变。

## [0.4.2] — 2026-11-10

浅色外观下的图谱可读性修复（用户反馈：light 状态下节点与连线太浅、几乎看不出）。

### Fixed

- **图谱浅色对比度**：新增 `ui/palette.js` 的纯函数 `contrastColor()` / `fogAlphaFloor()` / `nodeStroke()`：
  浅色下把节点色定向压暗（与黑混合 26%）、连线压暗 58%，深度雾化下限从 0.35/0.12 抬到 0.55/0.46，
  节点加 1.25px 近白描边把点从背景里「抠」出来；标签色同步加深（`#475569` → `#334155`）。
  深色底行为不变（`contrastColor` 在深色直接原样返回）。
- **浅色下细线消失**：连线在浅色底统一加粗 0.45px（深色不加）。
- **图片外框**：`ui/graph-style.js` 抽出色板/连线/半径的纯函数（`edgeStrokeColor`/`edgeAlpha`/`nodeAlpha`/
  `nodeFillColor`/`nodeRadius`），`ui/graph.js` 只做绘制与交互（Q9 单文件 ≤600 行硬线）。

### Changed

- **安全门禁允许清单化**：新增 `tools/security-allowlist.json`（每条豁免必须写 `reason`，否则不生效），
  用于登记「测试夹具里刻意构造的假凭据 / 内网地址」与「审核留证里的本机路径」。
  S8（git 历史面）改为按登记值过滤：新出现的凭据仍然失败。
  同时把审核报告与探针里的真实用户名替换成占位符。

### Tests

- 391 tests（+7 浅色配色单测）、eval I1–I36 全 PASS、质量 9/9、安全 9/9、覆盖率门禁通过。

## [0.4.1] — 2026-11-10

补丁版：修掉一个会让成功命令看起来「失败」的入口 bug，并把 CodeQL 告警清零。

### Fixed

- **CLI 退出码崩溃**：`memo capture ...`、`memo conflicts` 等分支会把结构化 payload 当作 `main()` 返回值，
  而入口直接 `process.exitCode = await main()` —— Node 对非数字赋值抛
  `ERR_INVALID_ARG_TYPE: The "code" argument must be of type number`，于是命令**已经成功**却打印
  `memo 失败 [...]` 并以 1 退出。现在只接受整数退出码，其余保持 0（`src/cli/memo.js`），
  并新增回归测试 `tests/unit/cli-exit-code.test.js`（真 spawn CLI）。
- **CodeQL 新告警**：`inject.js` 的 brief 读取改成「open 句柄 → stat → read」（消除 stat/read 竞态）、
  `vector-index.js` 的 rewrite 改为「独占临时文件（wx + 0600 + fsync）→ rename」、
  `embedder.js` 端点 URL 显式校验只允许 http(s) 且有 host。

### Changed

- CodeQL 扫描范围收敛：审核留证脚本 `versions/*/reviews/probes/**` 与插件生成物
  `plugin/dsh-sedimem/lib/{inject-core,paths-core}.js` 不入扫描（附理由）；
  `js/file-access-to-http` 对 `embedder.js` 定向排除（端点来自本机 policy 且已收口协议）。

### Tests

- 384 tests（+2 退出码回归）、eval I1–I36 全 PASS、质量 9/9、安全 9/9。

## [0.4.0] — 2026-11-10

按竞品调研（`docs/research/competitive-dsh-plugins-2026-11.md`）补齐五项「别人有而我们没有」，
每一项都是**机制**而不是声明；施工图 `docs/plans/v0.4-competitive-gaps.md`，契约 `docs/02` §3.15。

### Added
- **语义道（可插拔 EmbedderPort）**：`policy.search.embedder.kind = none|http`（默认 none）。
  `src/index/embedder.js`（OpenAI 兼容 /v1/embeddings，超时 + 维度锁定）、`vector-index.js`
  （`$MEMO_HOME/index/<scopeKey>.vectors.jsonl`，float32 base64，热加载容错）、`hybrid.js`
  （RRF k=60 融合）、`hybrid-index.js`（IndexPort 包装：写入后台补向量、检索两路融合、
  **语义路故障只降级不阻断**）。`memo backfill-vectors` 回填历史记录。
- **每步注入（pre-step）**：`src/render/inject.js`（权威组装）+ `plugin/dsh-sedimem/lib/pre-step.js`
  （宿主注册壳）。经 `systemPrompt.context` 动态 `text()` 注入，预算 `maxChars=1200`，
  `<memory-context>` 围栏 + 「数据不是指令」声明；suspicious / superseded 永不注入；
  默认关闭（`inject.enabled` 或 `SEDIMEM_INJECT=on`）。
- **半自动捕获**：`src/capture/extract.js`（确定性抽取：前缀 / 引导词 / 列表项，代码块与 URL 排除）、
  `queue.js`（`$MEMO_HOME/inbox/<scopeKey>.jsonl` 状态流）、`memo capture scan|list|accept|reject`。
  候选**不进真相层**，accept 才走写入门禁。
- **分歧（disputed）一等公民**：`src/views/conflicts.js`（按 slot 分组 + 候选对）、
  `memo conflicts [resolve]`、`GET /api/conflicts`。
- **入库脱敏**：`src/hygiene/redact.js`（private_key / jwt / github_token / aws_key / api_key /
  internal_host / assignment），**先脱敏再算 contentHash**，tags 记 `redacted:<kind>`；幂等；
  `policy.redact.enabled=false` 可整体关闭。
- **UI 搜索页**：`#/search?q=`，结果带 `basis`（bm25 / vector / bm25+vector）与降级提示；
  图谱节点详情可跳转到搜索。`GET /api/search` 是新端点（带 `degraded` / `degradedReason`）。
- **规模基准**：`eval/bench-scale.mjs`（10k/50k/100k，write/search p50·p95 + 冷启动 + RSS）。
- **一条命令安装插件**：`scripts/install-dsh-plugin.sh`（pnpm 自动探测、cordis patch 幂等更新、备份）。

### Changed
- `createMemoryService({ policy })` 支持构造期策略覆盖（浅合并，测试与多租户用）。
- `search()` 结果多带 `basis`；`/api/search` 与 MCP 检索响应透传 `degraded`。
- `package.json` 版本 0.4.0；版本目录按规则新建 `versions/v0.4`（v0.3 冻结在 0.3.6）。

### Fixed
- 脱敏与写入的顺序：`value` 曾从原始 input 取（绕过脱敏），改为取脱敏后的写输入。

#### Fixed（v0.4 双路审核修复，见 `reviews/RESPONSE-v0.4.md`）

- 脱敏旁路：`value`/`title`/`source.quote` 与 `supersede()` 现在都脱敏（`redactedInput()`），assignment 规则覆盖 `"password":"x"`、`DB_PASSWORD=`、嵌套 JSON。
- 注入越权：围栏标记转义、按 id 折叠只注当前版本、`suspicious` 永不注入、预算不足不输出。
- 分歧超组：自由文本不再构成 slot 分歧，`resolveConflicts` 明确拒绝。
- 捕获队列并发：同步互斥锁 + 原子 rename，两进程 200 条不丢；坏行只跳过不阻断。
- 向量模型隔离：换模型后旧向量被跳过并清理；hybrid `add` 兼容单参调用（在线写入立即产向量）。
- 裁决不能复活墓碑：`curateApply` 拒绝 `tombstoned`（含 MCP 路径）。
- `/api/conflicts` 载荷上限：`limit`（默认 50/上限 200）+ 单 slot 候选对 200，带 `truncated` 标记。

## Known limits
- 语义道默认关闭，且**没有内置本地模型**（要自己给一个 OpenAI 兼容 embedding 端点）；
  未配置时所有检索 `degraded=true / semantic-disabled`，UI 如实提示。
- 每步注入只服 DSH 宿主（`systemPrompt.context`）；Codex / Claude 需靠 AGENTS.md / CLAUDE.md 指引。
- 捕获是启发式（引导词/前缀/列表），不判断语义重要性；候选仍需人/Agent accept。

## [0.3.6] – 2026-11-10

### Added
- 观察台 UI **跟随系统外观**：`prefers-color-scheme` 双主题（浅色为默认，深色自动切换）；画布配色经 `ui/palette.js` 每帧取自媒体查询，系统切换无需刷新。
- 插件 `screenshots.json` + 3 张截图（市场详情页展示）。

### Fixed
- 徽章/详情面板/错误条底色此前硬编码深色 → 全部改 `color-mix` 主题变量；SVG 图表轴/网格改 CSS 变量。

## [0.3.5] – 2026-11-10

### Added
- **DSH 插件 `plugin/dsh-sedimem`**（独立包 v0.1.0）：侧边栏「记忆中心」+ 中列 iframe 整页嵌入观察台。宿主侧优先复用已常驻观察台（`observerUrl`，必须回环），不可达才 spawn 内嵌副本兜底；`api/dsh-sedimem/ui` 前缀反向代理（同源）+ `/api/dsh-sedimem/health`；栅栏与 skill-explorer 同款（回环 socket/Host、无转发头、非跨站）。MCP `memory_*` 链路与三端配置不动。5 条宿主测试（外部纯代理 / 内嵌兜底 / 双栅栏拒绝 / 内嵌副本哈希防漂移）。

### Fixed
- 观察台 UI 的 API 基址从根绝对 `/api` 改为文档相对 `api`（`ui/app.js`、`ui/graph.js`）：根路径部署行为不变（实测 200），子路径代理（DSH iframe、反代）不再 404。服务端补 `…/ui` → `…/ui/` 301，防相对路径解析到父路径。


## [0.3.4] — 2026-11-10

### Changed
- **项目更名：strata → sedimem**（`sediment + memory`）。GitHub 上名字含 `strata` 的仓库有 7432 个（其中 `Niko1221/Strata` ⭐42537、`mjackson/strata` ⭐364 同名），npm 的 `strata` 也已被占用；`sedimem` 在 GitHub 同名仓库数为 0、npm 未占用。
- 仓库、本地目录、Pages 地址（`old-friends-gathering.github.io/sedimem/`）、三端客户端配置、launchd 标签、现有记忆分库（`repo:strata` → `repo:sedimem`）同步迁移。
- 技术标识按既有兼容策略保持不变：CLI `memo`、`MEMO_HOME`/`MEMO_*`、MCP 工具 `memory_*`、`serverName: memo`。
- 顺带修掉各版本 `package.json` 的 `repository.directory`（v0.2/v0.3 一直被历史拷贝写成 `versions/v0.1`）。

## [0.3.2] — 2026-11-09

### Fixed
- **图谱密集时标签不可读**：83 个节点的知识库 fitView 后 scale≈0.3，标签有 `scale>=0.45` 硬门槛 → 一个都不画；半径线性缩到 ~1px。改为半径 `scale**0.6` 且 ≥2.2px、标签屏幕空间绘制 + 重叠跳过（按 count/hits 优先，宽 ≤132px）、`n>40` 时斥力按 `sqrt(n/40)` 放大。同一视口：0 个标签 → ~35 个可读且无叠字。
- **今日页把「改标题」画成英文 op**：`retitle`/`retitle_apply` 未在 `OP_LABEL` 里，且 label 拼了正文。改为「改标题/回填标题」徽标，label 只给标题本身。

### Changed
- 已有记忆批量回填标题（本机 5 个分库 145 条）：标题由 Agent 读正文后写，规则只做形状校验与幂等落盘（`memo retitle --from-file`）。

## [0.3.1]

### Added

- **记录新增 `title` 字段**（裁决 59）：1–40 字符、单行，写入方给的「人能读懂的一句话」。
  `memo write --title`、MCP `memory_write.title`、`normalizeTitle()` 归一化（折单行 → 截 39+`…`）。
  没有标题就不落这个键——空串与缺失必须能区分。
- **`memo retitle` 回填**（issue #61）：按 subject 人性化生成标题（`_`/`-`→空格、剥离尾部日期 slug），
  以追加补丁行方式写回真相层（不原地改），`--dry-run` 只报告。已有库据此一次性补齐标题。

### Changed

- **label 规则 v2**（裁决 59）：`title` → 结构化退回 `subject`（下划线折空格）→ 非结构化退回正文首句
  （去「我刚刚/你看/就是」口语前缀）。`predicate` 不再进 label；label 上限 24 字符。
- **brief 行首改用 title**：更短更好扫，正文靠 `memory_search` 下钻；无 title 的旧记录行为不变。
- **图谱按 subject 聚合**（裁决 60）：同主题多条记录合并成一个点，显示 `×N`，详情面板列 `predicates`。
  `Σcount === sampled.records` 是不变式；`same-entity` 边随之消失，其它三类边做 recordId→nodeId 映射并丢弃自环。

### Fixed

- 图谱 51% 节点重名（实测 118 条库里 60 个节点同名，最狠 `×7`）：根因是 `subject/predicate` 拼串被截到 16 字符，
  且记录里根本没有「标题」这个概念。

## [Unreleased]

### Fixed

- **Windows：真相层被写成 NTFS 备用数据流**（裁决 58）。`items/<scope>.jsonl` 的 scope 恒含 `:`，
  Windows 把 `:` 当数据流分隔符，`items/repo:sedimem.jsonl` 实际是文件 `repo` 的一个数据流：
  `readdir` 看不见它（分库列表 0 条、Web 下拉缺项）、`rewriteScope` 的 `copyFile` 直接 `EINVAL`
  （`compact` 崩溃）、备份与压缩不保留数据流（真相层静默丢失）。
  新增 `config/paths.js` 的 `itemsFileName` / `briefFileName` / `scopeFromItemsFileName`：Windows 上把
  scope 的 `:` 换成 `+`（`repo+sedimem.jsonl`），POSIX 保持 `<scope>.jsonl` 字节不变。
  `JsonlStore`、`web/scopes.js`、`cli/nightly.js` 与测试一律改为引用这一处。
- 测试里 15 处硬编码的 `items/${scope}.jsonl` 改为 `itemsFileName(scope)`（POSIX 上路径等价）。

### Docs

- `docs/06` 增补 Windows 落位：计划任务 + VBS 隐藏启动，以及两个实测坑——action 直接写 `node.exe`
  会弹控制台窗口、`StopOnIdleEnd` 默认为 `true` 会在空闲时把服务停掉（退出码 0，伪装成"自己挂了"）。

## [0.3.0]

### 目录调整（按版本规则纠正）

`0.3` 属于 `X.Y`（minor）变更，**必须新建目录**：本版起代码在 `versions/v0.3/`，`versions/v0.2/` 冻结在 `0.2.1`。
规则原文：**`X.Y` 换目录，`X.Y.Z` 补丁同目录递增**（`0.3.0 → 0.3.1` 都在 `versions/v0.3/`）。
`versions/CURRENT` 已指 `v0.3`；三端客户端配置（DSH / Codex / Claude）与 launchd 入口（`scripts/sedimem-run.sh` 读 CURRENT）自动跟随。
 - 2026-11-07（分层视图：L2 场景块 / 注入分级 / L3 画像）

> 依据 `docs/research/layered-memory-2026.md` 与 `docs/plans/v0.3-layered-views.md`：
> **结构层用确定性算法、LLM 只写可重算的表述层；注入分级 + 每层硬配额；L3 固定预算 + 强制溯源。**

### Added

- **L2 场景块**（#50）：`src/views/l2.js` 把记录按 slot 分组、对无结构记录做相似度聚类，
  产出 `$MEMO_HOME/views/<scopeKey>/L2.jsonl`。`blockId = sha256(key)[0:12]`，`builtAt` 取记录最晚
  `createdAt`（不用时钟），因此**同一真相层两次构建字节相同**，删目录后 `memo view rebuild` 可逐字节复原（I21）。
- **注入分级**（#51）：`memo brief --tier0` 输出「一条一行」的目录（≤`brief.tier0Chars`=800 字符），
  每行带**完整 ULID** 供 `memory_get` 反查（证据链）；完整 brief 支持按 `brief.quota`（L2/L3 份额）分层，
  受 `brief.totalChars`=8000 总上限约束，超限按「散条 → L3 → L2」顺序砍。视图缺失时自动降级为扁平渲染。
- **L3 画像**（#52）：`src/views/l3.js` 的 `planL3/validateL3Draft/buildL3Record/traceL3`；
  `memo view l3 plan|apply --file`。强制 `sourceRefs`（空即拒）、`text ≤2000`、`confidence ∈ (0,1]`；
  预算 `policy.l3 = {maxCallsPerRun:20, batchSize:10, ttlMs:30d}`；TTL 用 `expiredAt` 表达（保 active 不变式）。
- **溯源字段 `sourceRefs`**：`core/record.js` 新增可选字段 + 强校验（非空 ULID 数组、无重复、不得自引）；
  `memo view trace <id>` 同时给出「属哪个 L2 块」与「L3 出处里的失效/缺失」。

### Changed

- `renderBrief` 支持 `blocks` 分层渲染，**旧单对象签名与输出保持字节一致**（视图是加速层不是依赖）。
- Q2 源码总量上限 8000 → **9000**（新增 4 个模块共 854 行；单文件 900 行硬线不动）。
- 版本 0.2.1 → **0.3.0**（`versions/CURRENT` 仍指 `v0.2`：小版本同目录递增，大版本才换目录）。

### Tests

- 258 tests / 258 pass；eval **I1–I23 全 PASS**（新增 I21 视图重建、I22 配额、I23 L3 预算）。

## [0.2.1] - 2026-11-06（拆分 / 数据化 / 裁决器 / 压实 / 检索指标）

### Added

- **`JudgePort` + `memo curate auto`**（#34）：`src/hygiene/judge.js` 的 `createJudge({policy})` 注入点，内置
  `ruleJudge`（确定性、无 LLM）；`service.curateAuto({limit,dryRun})` 一条命令跑完 scan→判→apply，
  幂等、可 `--dry-run`。规则：strong 且同 slot 比 hits，其余一律 keep_both（宁漏不误杀）。
- **`memo compact`**（#35）：唯一会物理删除的入口。只删「墓碑 + `purge` 标签 + 超过 grace」三重条件的记录；
  `JsonlStore.rewriteScope()` 走「备份 → tmp → fsync → rename」原子替换，`events.jsonl` 永不删。
- **检索健康指标**（#36）：`search` 事件（`hits/topScore/staleHits/qHash`，**不存 query 原文**）；
  nightly metrics 新增 `searchCount/noHitRate/staleHitRate/avgTopScore`，**无数据写 `null`**；
  卫生页趋势图加「检索空结果率」「检索命中过期率」两条线（null 点跳过，不画成 0）。

### Changed

- **`src/api/service.js` 898 → 130 行**（#32）：拆出 `lifecycle/write-path/search-path/maintenance` 四个承接模块，
  `MemoryService` 公开方法集合、签名、返回形状、错误码零变化（prototype 34 项对象 diff 为空）。
- **`kind` 成为数据**（#33）：唯一真相是 `config/policy.json` 的 `kinds` 段（`halfLifeMs/weight/color` 三合一）；
  `record.js` 不再硬编码清单，UI 配色改从 `/api/summary` 取。新增 kind = 只改 policy。
- `memo forget --purge` 现在给墓碑打 `tags:['purge']`（否则 compact 永远删不掉它）。

### Tests

- 187 → **208 tests**；新增注入用例 **I18**（curateAuto 收敛+幂等）、**I19**（compact 真删 + events 仍在）、
  **I20**（指标口径与 null≠0）；eval 扩到 I1–I20，全 PASS。
- 修掉 `--dry-run` 失效的真 bug：CLI 的 `parseArgs` 存的是 `dry-run`（连字符），旧代码读 `opts.dryRun` 永远 undefined。

### 双审核后的加固（2026-11-06）

架构 + 对抗两路审核（glm-5.3）各报严重项，逐条修掉并补了守它们的测试：

| 问题 | 处置 |
|---|---|
| 注入的 `judge` 被静默忽略（读 `svc._judge`，实际只设了 `svc.judge`） | 统一读 `svc.judge`，并补「注入即生效」单测 |
| kind 只做了清单数据化，权重/半衰期仍读旧段（两份真相） | `search-path` 走 `kindMeta`、`quota` 与 `decay` 从 `policy.kinds` 派生 |
| `--json` 两个新子命令都不出 JSON（键名 `asJson` vs `json`） | 统一键名；顺带让 compact 的 grace 缺省走 policy |
| scope 直接拼文件名，`MEMO_SCOPE=../x` 能把库写出 items/ | `isSafeScopeName()`：禁分隔符/NUL/前导点，但保留空格与大小写 |
| 备份「先删旧再写新」的空窗 | 改成先写新备份、rename 成功后再删旧 |
| `supersede` 能复活墓碑，打断 purge 语义 | 墓碑一律拒绝取代 |
| `validateKinds` 放过 `"1.3"` 字符串 | 改 `Number.isFinite` |

### 契约

`docs/02` 新增 §3.13 裁决 48–52（拆分不改语义 / kind 是数据 / 默认裁决器必须确定性 / 只有 compact 能物理删 /
指标 null≠0）。

## [0.2.0] - 2026-11-03（大版本归位：目录 versions/v0.1 → versions/v0.3）

### Changed

- **版本目录按大版本切换**：v0.2 线独占 `versions/v0.3/`，v0.1 线冻结在 `versions/v0.1/`（0.1.2 快照，见其 `FROZEN.md`）。
  约定：**大版本换目录，小版本在同一目录内递增**。
- `versions/CURRENT` 指明当前开发/门禁/评测的版本（`v0.2`），工具与 CI 都读它，不再硬编码目录名。

### Note

本次之前打在 0.1.3–0.1.6 的四个增量，实质都是 **v0.2 线的工作**（现实上按小版本发在了 v0.1 目录里）：

| 原版本 | 内容 | 归位后 |
|---|---|---|
| 0.1.3 | 只读 Web 观察台（今日/图谱/卫生）+ I13–I15 | v0.2.0 |
| 0.1.4 | SQLite FTS5 索引后端 + curate 裁决任务包 + I16–I17 | v0.2.0 |
| 0.1.5 | 观察台多分库浏览（`/api/scopes` + `?scope=`） | v0.2.0 |
| 0.1.6 | 图谱页跟随分库切换 + 测试时区助手修复 | v0.2.0 |

下面三段保留原文（历史可查），此后 v0.2 线的小版本从这里继续递增。


## [0.1.6] - 2026-11-03（图谱跟随分库）· 归入 v0.2.0

### Fixed

- `ui/graph.js` 自己发 `/api/graph` 请求时**没带 scope** → 顶栏切了分库，图谱还是启动分库的图。
  现在 `initGraph({..., scope})` 把 scope 拼进查询串。
- `ui/app.js` 的 `currentRoute()` 用 `hash.replace(/^#\/?/, '')` 解析，`#/graph?scope=repo:x`
  被解析成 `graph?scope=repo:x` → 不匹配 ROUTES → **回落成 today 页**。改为只取 path 部分。
- `loadGraph()` 里 `if (graphApi) return`：同一路由下换分库直接复用旧实例。现在记住 `graphScope`，
  scope 变了就 destroy → 重新 init。
- 测试时区助手自己的 bug：`todayInTz()` 用「减偏移」，只在 UTC 16:00–24:00（CST 00:00–08:00）暴露
  → 上午跑 CI 就会红。改成「加偏移」，并在注释里写清为什么。

### Tests

- `tests/unit/web-scopes.test.js` 增 1 项：`/api/graph?scope=` 只回该分库节点、两库节点集不混。

## [0.1.5] - 2026-11-02（观察台多分库浏览）· 归入 v0.2.0

### Added

- `src/web/scopes.js`（`listScopes`）：从 `$MEMO_HOME/items/*.jsonl` 发现分库，返回
  `{scope, records, bytes, mtime, current}`；名字必须过 `SCOPE_PATTERN`，否则当成非分库文件忽略。
- `GET /api/scopes`：分库列表（按 mtime 降序；启动分库无文件也列出）。
- 所有 `/api/*` 支持 `?scope=<scope>` 覆盖启动分库：服务端按 scope 懒建 `MemoryService` 并缓存，
  `close()` 统一关闭。**scope 直接进文件路径，因此必须过 `SCOPE_PATTERN`；非法值返回 400 `E_INVALID_ARG` 且不触盘。**
- UI 顶栏分库徽章 → `<select>`（带记录数），切换写进 URL `#/today?scope=repo:x`，三页跟随。

### Why

用户开了 Codex 会话干活，观察台看不到任何记录——查下来 `~/.memo/items/` 只有一个分库
`repo:sedimem`，说明 Codex 一条都没写；而观察台本来就只服务启动时那一个分库，
即使别的项目写了另一分库也看不见。两个问题都修：观察台能切分库（本版），
写入规则从「用户说记住才写」改成「有实质产出写 1–3 条」（`~/.codex/AGENTS.md`，本机配置非仓库内容）。

### Tests

- `tests/unit/web-scopes.test.js` 3 项：分库列表/条数/current 标记、空库仍列出、`?scope=` 覆盖 +
  五类非法 scope（含 `../etc/passwd`）一律 400。

## [0.1.4] - 2026-11-02（SQLite FTS5 索引 + curate 裁决任务包）

### Added

- **SQLite FTS5 索引后端（IndexPort 第二实现，契约 `docs/09-sqlite-index.md`）**：
  - `src/index/sqlite-index.js`（262 行）：`SqliteIndex` 与 `buildMatchExpr`。与 `InvertedIndex`
    同一套接口语义（score>0 才返回、降序、同分按 id 升序、filter 打分后过滤、`limit` undefined 不截断、
    `add` 无 id 抛 `E_INVALID_RECORD`）。写入侧与查询侧共用 `core/hash.js` 的 `tokenize()`，避免
    unicode61 对中文切词不同导致的语义漂移；BM25 负分转正（`score = -rank`）。
  - `limit` **缺省默认 10**，与 `InvertedIndex` 一致（双审核 S1 修正：两个后端默认值相反会让
    「端口可替换」在边界上失效）；要全量请显式传 `limit: index.size`。
  - 单查询最多取 `MAX_QUERY_TOKENS = 256` 个 token（审核实测 50k 词项的 OR 表达式 848ms）。
  - 绕过 `build()` 直接 `search()` 抛 `E_INDEX_STALE` 而不是静默返回空（审核 S2 修正）。
  - `src/index/create-index.js`（69 行）：`createIndex({policy, memoHome, scope, clock})` 构造点收敛，
    `service.js` 只改了 import（`src/api/service.js:10`）+ 一行调用（`src/api/service.js:53`）——
    **IndexPort 可插拔性实测成立**（docs/03 §5 补扩展点验证结论）。
  - `config/policy.json` 新增 `index.backend`：`memory`（默认，行为与 0.1.3 完全一致）| `sqlite`。
  - 落盘 `$MEMO_HOME/index/<scopeKey>.sqlite`（WAL 模式，`scopeKey` 复用 `scopeKeyOf()` 裁决 39）；
    external content FTS5 + 三个触发器同步；索引是派生层，删掉后 `memo reindex` 或下次启动重建。
  - **fail-loud 不静默降级**：`node:sqlite` 缺失或 FTS5 被裁掉 → 启动即抛 `E_INDEX_UNAVAILABLE`
    （附修法提示）；首次成功创建打一句实验特性 warning（`MEMO_QUIET=1` 静默）。
  - 损坏自愈：打开时跑 FTS5 `integrity-check`（**不能**用 `count(docs_fts)` 比对——external-content
    表的 count 读的就是 docs 表，恒相等，是假检查），失败或 `SQLITE_CORRUPT` → 删库重建空索引 +
    `IndexRebuilt` warning（不碰真相层）。
  - 测试：`tests/unit/sqlite-index.test.js` 7 项（build/add 幂等、中英文命中、注入字符
    `"` `*` `OR` `(` `-` 不抛错、filter/limit 语义、`buildMatchExpr` 纯函数、删库重建）；
    注入用例 `tests/injection/i16-index-parity.test.js`（两后端检索一致 + 删库重建 + sqlite 落盘）。
- **curate 裁决任务包（契约 `docs/10-curate-auto.md`）**：
  - `src/cli/curate.js`（342 行）：`curatePrompt` / `curateStatus` / `curateApplyFile` /
    `validateDecisions` / `pairKeyOf` / `pairsFromScan` / `readBatchPkg`。
  - CLI 新增三条子命令：`memo curate prompt [--limit N] [--json]`、`memo curate status`、
    `memo curate apply --file <任务包.json>`（旧 `curate apply <batchId> --decisions` 与
    `curate export` 保持不变）。
  - 任务包落 `$MEMO_HOME/curate/<batchId>.md`（人读裁决表 + 全文对照）+ 同名 `.json`（机读，
    Agent 只回填 `decisions[]`，避免从 Markdown 反解析）。`pairs` 直接取 `service.dedupeScan()`
    返回（不二次计算相似度）；`strength` 只映射默认建议（strong→merge、weak→keep_both），不是判决。
  - 校验 V1–V5 全过才落盘（未知批次 / 非法 decision / ids 与任务包不符 / 重复 pair →
    `E_INVALID_ARG`，一条都不应用）；V6 并发被删 → 该条 `skipped` 不整体失败。
  - **幂等**：事件流 `curate_apply` 按裁决键（排序 ids，裁决 36 语义）聚合，已裁决 pair 重复
    apply 计 `skipped`、不重复写事件；`status` 同样用事件流判定进度，不靠额外状态文件。
  - **无候选时正常退出**：`curate prompt` 打印「当前没有待裁决的近重复候选」，不写文件。
  - **prompt 会收敛**：已裁决过的 pair 不再进新批次（对抗审核 S1：不过滤会让批次文件无界增长、
    「没有候选」分支不可达）；`batchId` 随机后缀 2→4 字节（1/65536 撞名会静默覆盖旧批次）；
    任务包里的 `nearDupThreshold` 取自 `policy.json` 而不是硬编码 0.85。
  - 测试：`tests/unit/curate-prompt.test.js` 7 项（空库、字段齐全、四类校验拒绝且库未变、
    重复 apply 幂等、status 三态）；注入用例 `tests/injection/i17-curate-loop.test.js`
    （prompt → 填 decisions → apply → 收敛 + 幂等重放 + 再扫描无簇）。
- 测试总量 **179 项**：单元 147 → 161（新增 14：sqlite-index 7 + curate-prompt 7），
  注入新增 I16/I17 两个；**I16 当前失败**（`service 检索应命中连接池两条` 断言，见
  `tests/injection/i16-index-parity.test.js:75`），待索引侧修复，其余 177 项全绿。

### Changed

- `src/api/service.js` 索引构造改为 `createIndex({...})` 单点注入（import + 一行调用，不改任何检索语义）。

#### Fixed（v0.4 双路审核修复，见 `reviews/RESPONSE-v0.4.md`）

- 脱敏旁路：`value`/`title`/`source.quote` 与 `supersede()` 现在都脱敏（`redactedInput()`），assignment 规则覆盖 `"password":"x"`、`DB_PASSWORD=`、嵌套 JSON。
- 注入越权：围栏标记转义、按 id 折叠只注当前版本、`suspicious` 永不注入、预算不足不输出。
- 分歧超组：自由文本不再构成 slot 分歧，`resolveConflicts` 明确拒绝。
- 捕获队列并发：同步互斥锁 + 原子 rename，两进程 200 条不丢；坏行只跳过不阻断。
- 向量模型隔离：换模型后旧向量被跳过并清理；hybrid `add` 兼容单参调用（在线写入立即产向量）。
- 裁决不能复活墓碑：`curateApply` 拒绝 `tombstoned`（含 MCP 路径）。
- `/api/conflicts` 载荷上限：`limit`（默认 50/上限 200）+ 单 slot 候选对 200，带 `truncated` 标记。

## Known limits

- 后端切换走 `config/policy.json`（未提供 `MEMO_INDEX` 环境变量覆盖）。
- 同一 scope 的 sqlite 索引仍要求单写者（与真相层锁一致），不做多进程并发写索引。
- Q5 契约覆盖待补：本版新增导出（curate.js 7 个、create-index.js、sqlite-index.js 等）尚未登记进
  `docs/02` §3.x，由文档契约侧统一补齐。
- Q7 待发布时同步：`package.json` 仍是 0.1.3，需 bump 到 0.1.4 与本段一致。

## [0.1.3] - 2026-11-02（只读 Web UI「记忆观察台」）

### Added

- **CLI 子命令 `memo serve [--port N] [--no-ui]`**：只读 Web 服务，只绑 `127.0.0.1`（默认 7788），
  无鉴权（用户决策 D1，因此不提供任何写端点）；SIGINT/SIGTERM 优雅关闭，端口占用明确报错不静默换端口。
- **两个只读查询 API（`MemoryService`）**：`events({since,until,ops,limit})` 与
  `exportRecords({since,until,status,kind,limit})`；`[since,until)` 半开区间，`truncated`/`limited`
  显式提示禁止静默截断，suspicious 默认遮蔽 `[suspicious withheld]`（裁决 30）。
- **7 个只读 HTTP 端点**：`/api/summary` `/api/brief` `/api/today` `/api/records` `/api/graph`
  `/api/hygiene` `/api/timeline`（`tzOffset` 由调用方给，服务端不猜时区，裁决 32）；
  非法参数 400，错误统一 `{ok:false,code,message}`。
- **三页静态 UI（`ui/`，零构建零依赖零外链）**：今日变化 / 记忆图谱（力导向，可拖可缩放，
  边开关存 localStorage）/ 卫生洞察（待裁决候选 + 清理史 + 30 天百分比趋势）。
- **metrics 序列暴露 `activeRatio = active/maxActive`**，UI 趋势三条线统一百分比坐标（裁决 38）。
- 文档：`docs/02` §3.10（裁决 35–38 + web 层导出清单）、`docs/06` §7（Web UI 怎么看）、
  `docs/08` §12（实现说明与偏差）、计划执行结果。
- 测试：新增 30 个（`events-query` / `nightly-metrics` / `web-server` / `web-handlers` / `graph-layout` 单测
  + 注入 `i13-static-security` / `i14-cross-section` / `i15-live-refresh`），共 **147 tests 全绿**；7 端点形状
  与 tzOffset 边界断言在 `web-server.test.js`。
- **双审核整改（arch 5 严重 + adversarial 4 严重，均无阻断）**：
  - 常驻进程截面撕裂 → `MemoryService.refreshView()`（水位置刷新 + 在途去重），`/api/*` 每请求前刷新；
    新增 **I15** 跨进程用例（真实 CLI 子进程写入 → 下一次请求可见，label 不退化）。
  - suspicious 遮蔽只罩 text/value → `subject`/`predicate`/`source.quote` 一并遮蔽，实现下沉 `src/api/mask.js`（裁决 42）。
  - `disputed-with` 边恒悬空 → 图谱节点准入加 `disputed`（裁决 40）。
  - `memo serve` 关闭吞 `flushHits` 错误 → stderr + exit 1（裁决 21）。
  - metrics 命名四处重复 → `src/config/paths.js`（`scopeKeyOf`/`metricsFileName`/`legacyMetricsFileName`，裁决 39）。
  - 回环绑定与超时 → 运行时回环断言 + `headersTimeout/requestTimeout/keepAliveTimeout` + `closeIdleConnections()`（裁决 41）。
  - 导出顺序不稳定使 `q` 过滤失真 → `exportRecords` 截断前按 `createdAt`+`id` 排序（裁决 44）。
  - Q9 声明的阈值此前没实现 → 零构建 + 单文件 ≤600 行 + 总量 ≤2500 行落地；`ui/graph.js` 拆为
    `ui/layout.js`（纯布局）+ `ui/graph.js`（渲染交互）；`// q9-allow` 必须带理由（裁决 43）。
  - `read-only.js`/`paths.js`/`mask.js` 导出与私有耦合登记进 `docs/02 §3.11`，Q5 覆盖率 95.2%。

### Changed

- **metrics 快照按 scope 分文件**：写 `metrics/<date>.<scopeKey>.json`，读路径先新名后旧名
  （裁决 31）——修复多分库同日互相覆盖的静默数据丢失。
- **图谱 same-entity 边由「同 subject 全连」改为按 `createdAt` 升序的相邻时间链**（裁决 35：
  17 节点全连 136 条重叠边不可读，链式 O(n) 表达实体时间序列）。
- **事件流统计按裁决键聚合**：一次 `curate_apply` 的 loser+winner 两条事件在 today/timeline/hygiene
  三处计为一次动作（裁决 36）。
- **label 一律服务端生成**（裁决 33/37）：图谱节点 `subject/predicate`，时间线/清理史
  `subject/predicate：值前 40 字`；UI 不拼接语义。

### Fixed

- 并发漏读（`_reload` 水位序）已在 **[0.1.2]** 修复，本版不重复；此处仅引用——Web 层只读路径因此可信。

#### Fixed（v0.4 双路审核修复，见 `reviews/RESPONSE-v0.4.md`）

- 脱敏旁路：`value`/`title`/`source.quote` 与 `supersede()` 现在都脱敏（`redactedInput()`），assignment 规则覆盖 `"password":"x"`、`DB_PASSWORD=`、嵌套 JSON。
- 注入越权：围栏标记转义、按 id 折叠只注当前版本、`suspicious` 永不注入、预算不足不输出。
- 分歧超组：自由文本不再构成 slot 分歧，`resolveConflicts` 明确拒绝。
- 捕获队列并发：同步互斥锁 + 原子 rename，两进程 200 条不丢；坏行只跳过不阻断。
- 向量模型隔离：换模型后旧向量被跳过并清理；hybrid `add` 兼容单参调用（在线写入立即产向量）。
- 裁决不能复活墓碑：`curateApply` 拒绝 `tombstoned`（含 MCP 路径）。
- `/api/conflicts` 载荷上限：`limit`（默认 50/上限 200）+ 单 slot 候选对 200，带 `truncated` 标记。

## Known limits

- **不做导出**（PDF/分享链接）、**不做写操作**（页面无任何写按钮，写入入口仍只有 CLI 与 MCP）、
  **不做远程访问**（仅 `127.0.0.1`，无鉴权故不监听局域网）。
- 图谱节点采样上限默认 300（`limit` 1–1000），大库看到的是采样图（页眉显示 `shown/total`）。
- `quality-check` Q2 待达标（`src/api/service.js` 949 行 > 900 上限）、Q7 待发布时 bump `package.json`
  版本号；覆盖率门禁未达阈值（lines 80.20% < 85、functions 89.93% < 90、branches ✓），见计划「执行结果」遗留清单。

## [0.1.2] - 2026-11-02（质量/安全门禁 + 开源品牌）

### Fixed
- **并发漏读（I8 偶发红的根因）**：`src/api/service.js` 的 `_reload()` 先 `loadScope()` 全量读、后取 `fileSize()`，
  若他进程在这两步之间追加一行，该行"读时没看到 + 水位已越过"→ 永久漏读 → 同一事实被判两次 created。
  改为**先取 `sizeBefore` 再读**，`_readOffset = sizeBefore`；`_refreshIncremental()` 对重复消费的快照做去重
  （`validTo/status/contentHash/hits` 全等则跳过），避免版本链与索引被污染。新增 `tests/unit/reload-race.test.js`（2 用例）。
  修后 117 tests 连跑 3 次全绿，I8 带覆盖率连跑 10 次全 PASS。

### Added
- **四道门禁**（本地与 CI 同源、零依赖）：`tools/quality-check.mjs`（8 项：零依赖/源码规模/测试清单/评测对齐/
  契约覆盖/文档链接/版本自包含/编码卫生）、`tools/security-check.mjs`（8 项：个人路径/凭据/内部域名与内网 IP/
  配置可移植/.gitignore/许可证/大文件/历史面）、`tools/coverage-gate.mjs`（lines ≥85 / branches ≥70 / functions ≥90）。
- **四个 GitHub workflow**：`ci.yml`（Node 22/24 双跑 + I1–I12 评测 + 覆盖率）、`quality.yml`、`security.yml`
  （secrets + CodeQL `security-and-quality`）、`issue-link.yml`（**MR 必须关联 open issue**，仅 `no-issue` 标签可豁免且需写理由）。
- `.github/` 模板与治理：issue 模板（feature 强制可机械检验的验收标准/契约影响/安全影响）、PR 模板、
  `CODEOWNERS`、`dependabot.yml`；`CONTRIBUTING.md`、`SECURITY.md`、`docs/07-quality-and-security.md`
  （指标定义、阈值理由、谁能改阈值、当前基线）、`docs/05-process.md` §6 issue→MR 强制流程与 §7 角色→门禁映射。
- `docs/02-data-model-and-contract.md` **§3.8 内部模块导出清单**（15 个内部导出登记，Q5 契约覆盖从 62% 提到 100%）。

### Changed
- 目录 `memory-system/` → **`sedimem/`**（产品名 sedimem；技术标识保持 `memo`/`MEMO_*`/`memory_*`/`serverName: memo`，
  v0.2 再做带兼容期的重命名）。仓库 https://github.com/Old-Friends-Gathering/sedimem 。
- `package.json`：name → `@old-friends-gathering/sedimem`，version → 0.1.2，`test` 脚本改 glob 形状
  （`node --test tests/` 在 Node 24 会 MODULE_NOT_FOUND），补 `license`/`repository`/`homepage`/`bugs`。
- `README.md` 重写为品牌页（为什么叫 sedimem、地层表、门禁表、迭代纪律）。

## [0.1.1] - 2026-11-02（三端接入后补强：中文去重）

### Added
- `signatureSimilarity(a,b)` / `charBigrams(s)`：汉字二元组 Dice（裁决 26）。**不含汉字的文本返回 0**，
  英文改写继续走 containment；用于召回「内容词全换」的中文改写（containment = 0 的场景）。
- `dedupeScan` 双路候选：`containment ≥ 0.45` 或 `dice ≥ 0.15`（`policy.dedupe.scanDiceThreshold`，可设 1 关闭）。
- 每个候选簇新增 `pairs: [{aId,bId,containment,dice,score,basis,strength}]`（裁决 27）+ `metrics:{maxContainment,maxDice}`。
  `strength='weak'` 表示仅同主题词重合，**默认动作建议 `keep_both`**（并查集是传递闭包，光看 items 会误判）。
- `memory_curate` 的 `decisions[]` 支持 `ids:[aId,bId]` 形状（`memory_dedupe_scan` 的产物没有 batchId，
  之前只能走 `curate export` 批次，闭环缺一环）。
- 评测：I12（中文改写 4 条同义 → 双路召回 → Agent 裁决 → 非破坏收敛 → 再扫清零）+ 3 个单测。

### Added（运行期分库，裁决 28）
- `memory_scope` 工具（第 10 个 MCP 工具）：`get` 看当前分库与来源，`use({path|scope})` 运行期切换。
  修的是实测事故：DSH 的 MCP server 是常驻进程、cwd 固定 `~/.dsh/profiles/desktop`，
  导致 DSH 写入落在 `dir:desktop`、Claude/Codex 在项目里读 `dir:<项目>` —— 三端共享分库被进程生命周期破坏。
- `src/mcp/scope-state.js`：`SCOPE_PATTERN` / `readScopeOverride` / `writeScopeOverride` /
  `initScopeState`（`MEMO_SCOPE` > `$MEMO_HOME/.scope.json` > cwd）/ `resolveUseTarget`（纯函数，可单测）。
- server 内 `Map<scope, MemoryService>` 懒建缓存 + 服务门面代理：切换 scope 后所有工具立即跟随，无需重启。
- 覆盖文件**按客户端隔离**：`.scope.<clientKey>.json`（clientKey 来自 `initialize` 的 `clientInfo.name`），
  scope 状态改为连接级初始化；否则 DSH 的切换会污染 Claude/Codex 在别的项目的分库。
- `memo scope [--json]`（CLI）：打印本目录 scope + `memoHome` + 各客户端覆盖文件（排障第一条命令）。
- 16 个单测（`tests/unit/mcp-scope.test.js`）+ 真实库演示：两条同义记录由 Agent 判 `merge` → `active 3→2`、真相层全留。

### Changed
- `dedupeScan` 返回增加 `diceThreshold`；`mcp.memory_dedupe_scan` schema 增加 `diceThreshold`，文本输出带 `basis`/`metrics`。
- MCP server instructions 补一句：`strength=weak` 时默认 `keep_both`。

### Rejected（有实测数据，故不做）
- **全字符二元组 Dice**：无关英文对误聚 13.68%（@0.15），`th/he/ing` 碎片到处都有 → 只保留 CJK-only。
- **IDF 加权 Dice**：真中文改写 0.19–0.26 vs 同域无关事实 0.22–0.29，区间重叠，无可分阈值。
- **把 Dice 阈值降到 0.10 追求召回**：无关中文对误聚升到 2.31%，且仍抓不到内容词全换的极端改写（0.063）。


## [0.1.0] - 2026-11-02（通过验收）

### Added（首版实现）
- 真相层 `items/<scope>.jsonl`（append-only，last-write-wins fold；`loadScopeIncremental` 增量读）
- 派生层 `InvertedIndex`（BM25，纯 JS，可替换为 sqlite/hybrid；`size` 入契约）
- 写入门控：contentHash 判等 / 同 slot 同值 / 近重复（containment ≥0.85）/ 同 slot 异值 supersede / disputed
- bi-temporal 字段与 tombstone 删除；`asOf` 查询（Date.parse 归一 UTC ms）
- `MemoryService` 唯一 API；CLI（write/search/get/stats/brief/doctor/supersede/forget/curate/dedupe/migrate/nightly）
- MCP stdio server（9 工具：write/search/get/brief/supersede/forget/curate/stats/dedupe_scan）
- `renderBrief` 确定性渲染（≤80 行，suspicious 行占位）
- `curate export/apply` 裁决批次协议（支持 `decisions:[{ids,decision,note}]`，非破坏）
- `dedupeScan`：只读候选簇发现（阈值 0.45，倒排桶取候选，5000 条 45ms）
- `config/policy.js`：策略唯一加载点（`policy.json` 深合并 + deepFreeze）
- 投毒检测：NFKC/零宽/CJK 空格/异体字归一化 + base64/拆字/拼音启发式 + 读路径默认遮蔽
- 评测：`tests/unit` + `tests/injection` I1–I11 + `eval/run.js`（指标快照与门禁）

### Fixed（第二轮审核后）
- **阻断**：常驻服务陈旧快照致写入判定跨进程失效 → 判定与追加在同一 scope 锁内
- **阻断**：默认 slot `text/text` 导致第 2 条起全 disputed → unstructured 近重复语义
- **阻断**：10 进程并发同文本 → 7 条 active → 现 `active=1`
- 换措辞重复变 disputed 垃圾 → 在线不误杀 + Agent 裁决闭环（`dedupeScan` + `curateApply`）
- 投毒 10 变体只拦 4 个、原文进 brief → 10/10 拦截、brief 0 泄露
- `asOf` 按字典序比较 → 时间戳比较，非法抛 `E_INVALID_ARG`
- `doctor` 遇坏 JSONL 裸崩 → 结构化 `corrupt_jsonl`（file/line）exit 1
- MCP 静默默认 agent / 丢 `source` 对象 / 响应乱序 / 校验空转 → 全部修复（`-32002`、`E_SOURCE_CONFLICT`、串行化、严格 schema 校验）
- `nightly` 写死 `QUOTA_MAX_ACTIVE` 并重复实现淘汰 → 统一走 `enforceQuota()`（墓碑带 `quota` tag）
- `close()` 吞 `flushHits` 错误 → 错误传播 + `doctor` 报 `hits_unflushed`
- `source.agent` 从枚举放宽为自由标签（保留名黑名单），新客户端可直接接入

#### Fixed（v0.4 双路审核修复，见 `reviews/RESPONSE-v0.4.md`）

- 脱敏旁路：`value`/`title`/`source.quote` 与 `supersede()` 现在都脱敏（`redactedInput()`），assignment 规则覆盖 `"password":"x"`、`DB_PASSWORD=`、嵌套 JSON。
- 注入越权：围栏标记转义、按 id 折叠只注当前版本、`suspicious` 永不注入、预算不足不输出。
- 分歧超组：自由文本不再构成 slot 分歧，`resolveConflicts` 明确拒绝。
- 捕获队列并发：同步互斥锁 + 原子 rename，两进程 200 条不丢；坏行只跳过不阻断。
- 向量模型隔离：换模型后旧向量被跳过并清理；hybrid `add` 兼容单参调用（在线写入立即产向量）。
- 裁决不能复活墓碑：`curateApply` 拒绝 `tombstoned`（含 MCP 路径）。
- `/api/conflicts` 载荷上限：`limit`（默认 50/上限 200）+ 单 slot 候选对 200，带 `truncated` 标记。

## Known limits（明确延期到 v0.2，见 reviews/RESPONSE.md §五）
- 无向量检索、无跨机同步、无自动摘要
- 语义去重依赖「Agent 当裁判」，尚无 `JudgePort` 注入点（无法夜间无人 LLM 裁决）
- `kind`/`status` 仍非数据化注册表
- 资源类 OS 错误未归一为 `E_MEMO_HOME_UNWRITABLE`
- JSONL 无 compact / 墓碑无物理清理
