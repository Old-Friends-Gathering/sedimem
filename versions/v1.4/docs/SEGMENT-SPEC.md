# 任务账本 · 段契约（v1.2 实施口径）

> 实现必须服从本文件；与 `docs/plans/v1.2-task-context-ledger.md` v2 冲突时以本文件为准（本文件是编码口径）。

## 1. 磁盘布局

```
$MEMO_HOME/sessions/<taskId>/segments.jsonl   # 只追加，一行一段
$MEMO_HOME/sessions/<taskId>/index.json       # 派生，可重建，含 {version,builtAt,segments:[...],coveredSeqs:[[from,to],...]}
$MEMO_HOME/sessions/<taskId>/meta.json        # 已有（session start 写入）
```

- 目录同名约定：`taskId` 形如 `20261114-2221-6a5b`；scope 为 `session:<taskId>`。
- 写入必须持 `<memoHome>/.lock`（复用 `src/storage/lock.js` 的 `withLock`）。

## 2. 段记录（一行）

```json
{
  "id": "seg_01J...",            // ULID，稳定
  "taskId": "20261114-2221-6a5b",
  "fromSeq": 120,                 // 闭区间下界
  "toSeq": 260,                   // 开区间上界（不含）
  "createdAt": "2026-11-15T01:20:00.000Z",
  "source": {"kind":"dsh","path":"/…/session.v4.jsonl.zstd","sessionId":"…","frames":17173},
  "anchor": {"path":"…/session.v4.jsonl.zstd","fromSeq":120,"toSeq":260,           // 必填，用于 expand
             "generation":"…","fromUuid":"…","toUuid":"…"},                        // 可选（v1.4.4 B9，仅 Claude 段）
  "summary": "≤400 字：这一段在做什么、结论是什么",
  "facts": ["…"],                 // ≤12 条，每条 ≤200 字
  "decisions": ["…"],             // ≤8 条
  "gotchas": ["…"],               // ≤8 条
  "pendingJobs": ["…"],           // ≤8 条
  "files": ["src/x.js"],          // ≤20 条，仓库相对路径
  "nextSteps": ["…"],             // ≤5 条，动词开头
  "tokens": {"input": 12000, "output": 400},   // 估算，可为 null
  "trust": "T1",                  // 默认 T1；来自不可信源为 T2
  "taint": [],                    // 如 ["untrusted-source"]
  "quarantined": false,           // true 时 brief 不采用
  "mode": "rules"                 // "rules" | "llm"
}
```

**不变式**：`fromSeq < toSeq`；段区间两两不相交（B9 起：`appendSegment` 接受可选 `staleSegmentIds`，id 在其中的**已失效**段跳过重叠守卫）；`anchor` 必填且指向真实文件；`summary` 非空（规则模式也要有兜底摘要）；`quarantined:true` 的段 `briefJson` 必须排除。

**anchor 的可选字段与失效规则（v1.4.4 B9，仅 Claude 段）**：Claude Code 的宿主会压缩（compact）或按 uuid
删消息（rewind）改写转录，按序号记的覆盖区间会错位——新发言拿到已被旧段覆盖的序号而被静默跳过。因此
Claude 来源的段锚多记三个可选字段：

- `generation`：转录代际 = 首条 `type` 为 user / assistant 且带 uuid 的记录的 uuid（B10 取法；没有则
  退回「首条带 uuid 的记录」，整份无 uuid 时取首行 sha256）——宿主日后在文件头前插入非消息记录
  （如 summary 标题行）不应让整份账本被判改写而全量重捕；
- `fromUuid` / `toUuid`：该段首、末 turn 的 uuid。

判定规则（`ledger.js` 的 `anchorStillValid`，唯一实现）：锚不带 `generation`（DSH / Codex / agy 段、历史段）
恒为有效；带 `generation` 则与当前转录的 generation 必须相等，且 `fromSeq` 与 `toSeq-1` 处 turn 的 uuid
（若锚记录了对应字段）必须相等（越界即无效）。失效旧段：不计入覆盖区间（`coveredSeqs`）、不拦重叠
（`captureTask` 经 `staleSegmentIds` 放行），新内容从 turn 1 重新计数——**账本里可能出现内容重复的段**，
失效的旧段保留为历史；对失效旧段 `expand` 报 `E_TRANSCRIPT_REWRITTEN`（§7）。

**失效段的墓碑（v1.4.4 B10）**：转录被宿主改写后，`captureTask`（Claude 分支）在全部新段追加成功之后
对每个失效段调 `deleteSegment`（reason `transcript-rewritten`）：`segments.jsonl` 只追加一行
`segment-tombstone`，原行字节级保留为历史；`readSegments` 过滤带墓碑的段，brief / 段列表 / `index.json`
自动不再把它们当现行事实。打墓碑前（改写后、下次捕获前）按 id 直接展开失效段报 `E_TRANSCRIPT_REWRITTEN`；
打墓碑后该 id 从读视图消失，再按 id 展开得到 `E_NOT_FOUND`。墓碑失败后的状态：新段已写入、
旧段仍可见（与新段并列），下次捕获（含零新段）会重试打墓碑；失败清单（段 id 与错误码）随
`captureTask` / `maybeAutoCapture` 的成功返回值（`staleTombstoneErrors`）带出，周期扫描会对
每次失败打一条含段 id 与错误码的日志。已知局限：`anchorStillValid` 只核对段首、
段末 turn 的 uuid——**中间**被改写而首、末 turn 的 uuid 都不变时判有效（漏检，如实声明）。

**`source.kind` 枚举（v1.4.4）**：`dsh | codex | claude | agy`。`kind` 决定 `source` 的附加字段：
`dsh` 带 `frames`（zstd 帧数）；`codex` / `claude` 带 `events`（原始记录数）；`agy` 带 `events` +
`skippedSteps`（未识别为 turn 的 step 按类型计数）+ `badPayloads`（载荷解不开被跳过的步数——单步只计数
不抛错）+ `incompleteSteps`（状态非完成被跳过）+ `unknownTypes`（非 14/15 的 step_type 去重升序）。
对应读取器（`src/session/`）：`readDshTranscript`（`~/.dsh/sessions`）、
`readCodexSession`（`~/.codex/sessions` 的 rollout）、`readClaudeSession`（`~/.claude/projects` 的 JSONL 转录）、
`readAgyConversation`（`~/.gemini/antigravity-cli/conversations` 的 SQLite 会话库，steps.step_payload 为 protobuf）。
`captureTask` 经 `sourceKind` 参数分派；CLI 用法：`memo session capture --scope session:<id>
[--session-id <id>] [--codex <file>] [--claude <file>] [--agy <file>] [--llm|--rules] [--dry-run]`。
四种来源的转录都**只读**——段只存路径与锚点，不复制正文。

## 3. 函数签名（`src/session/ledger.js`）

```js
export function segmentsFile(memoHome, taskId): string
export function readSegments({memoHome, taskId}): {segments, badLines}
export function appendSegment({memoHome, taskId, segment, staleSegmentIds?}): {segment, index}
//   锁内；区间重叠抛 E_ALREADY_CAPTURED；staleSegmentIds（B9 可选）：id 在其中的「已失效」段
//   （anchorStillValid 判假）跳过重叠守卫——转录被改写后新内容从 turn 1 重新计数，必须放行
export function rebuildIndex({memoHome, taskId}): index                         // 从 segments.jsonl 重建，逐字节确定
export function readIndex({memoHome, taskId}): index | null
export function coveredSeqs({memoHome, taskId, anchorPath?, anchorGeneration?, anchorTurns?}): Array<[number, number]>
//   B9 可选参数：传 anchorPath 只合并锚在该转录上的段（段序号每条转录独立）；再传 anchorGeneration /
//   anchorTurns 任一 → 只纳入 anchorStillValid 为真的段（失效旧段不再吞新内容的序号）。未传 → 行为不变
//   （index 快照仅在未带 anchorPath 时可用）。
export function anchorStillValid(anchor, {generation?, turns?}): boolean        // B9；唯一实现，语义见 §2
export function staleSegmentIds({memoHome, taskId, anchorPath, anchorGeneration?, anchorTurns?}): string[]
//   B9：锚在该 path 上、已失效的段 id 列表；captureTask（Claude 分支）用它打墓碑（§2）
export function archiveTask({memoHome, taskId}): {movedTo}                       // 移到 archive/<taskId>-<ts>/
```

## 4. capture（`src/session/capture.js`）

```js
export function planSegments({turns, covered, maxTurnsPerSegment=120}): Array<{fromSeq,toSeq,turns}>
export function extractSegment({turns, fromSeq, toSeq, mode='rules', llmPort, policy}): segment  // 不含 id/taskId
export function captureTask({memoHome, taskId, cwd, mode='rules', llmPort, dryRun=false}): {created, skipped, segments, staleTombstoneErrors, sourceStats?}
// staleTombstoneErrors（v1.4.4 B10）：失效段打墓碑失败清单（Claude 分支）；sourceStats：agy 在 created:0 时带回的来源统计
```

- 规则抽取零 token：`files` 从文本里 `src/…`/`tests/…`/`docs/…` 路径匹配；`decisions` 抓「决定/改为/采用/不再」；`gotchas` 抓「坑/注意/踩了/原来/必须」；`pendingJobs` 抓「TODO/待/还没」；`nextSteps` 抓「下一步/接着/然后」。
- **summary 统一为「三段式一行」**：`诉求：<首条用户 turn 的一行话，≤120 字>；<N 轮对话 · M 次提问>；结论：<最后一条 assistant turn 的一行话，≤140 字>`，总长 ≤400 字、**不允许换行**。先做噪声过滤（运行时快照/时间采样/ACP 元数据/纯代码块 turn 不参与），再抽。
- **结论类字段只从 assistant 的发言里抽**：用户消息里的「决定」多是转述需求，进 `decisions` 只会污染。抽句时丢弃：长度 <12 或 >120、含 markdown 残留（`**`/`|`/`](`）、命令行开头（git/npm/memo/…）、目录树（`├└│`）、标题行（`#{1,6} `/`【`）、代码行。
- `mode:'llm'` 才调 `llmPort`（purpose `'capture'`），失败**回落到 rules**，且段上 `mode` 记 `rules` + `fallbackReason`。
- 写段前对 summary/facts/decisions/gotchas/pendingJobs 逐条过 `redactText` 与 `detectSuspicious`；命中可疑 → `quarantined:true` + `taint:['suspicious']`。

## 5. brief（`src/session/ledger-brief.js`）

```js
export function briefJson({memoHome, taskId, asOf, maxChars=4000, clock}): {
  task: {id, title, state},
  summary: string,
  decisions: [{text, segmentId, fromSeq}],
  gotchas: [...],
  references: [{file, segmentId}],
  nextSteps: [...],
  excluded: [{kind, reason, count}],
  budget: {maxChars, usedChars, truncated: boolean},
  segments: {total, used, quarantined},
  generatedAt: ISO
}
```
- **纯函数 + clock 注入**：同一 `asOf`/同一段集合 → 逐字节相同（排序键：`fromSeq` 升序，同序按 `segment.id`）。
- `asOf` 过滤：只取 `createdAt <= asOf` 的段。
- 不读 `items/*.jsonl`，不写任何文件。

## 6. expand（`src/session/expand.js`）

```js
export function expandSegment({memoHome, taskId, segmentId, toFile, sessionsRoot}): {text, chars, file?}
```
- 只允许本地 CLI 调用；MCP 不暴露。
- B9 起按段的 `source.kind` 选择读取器还原：dsh（或历史段缺 kind）走 zstd/JSONL 原路径；
  codex / claude / agy 各用自己的会话读取器；未知来源报 `E_TRANSCRIPT_UNAVAILABLE`。
- 序号一律经 `capture.js` 的 `turnsWithSeq`（唯一口径）。dsh 路径的序号按「产生 turn 的记录序」
  从 1 起（B10：与捕获同口径，`turn/start` 等非消息事件不占号，不再挂记录自带的 `rec.seq`）；
  agy 用 `seq = idx + 1`（可能有洞），claude / codex 用下标 + 1。按 `anchor.fromSeq/toSeq` 从转录里
  取 turn，拼成 `[seq] role: text` 行文本。
- Claude 段（锚带 generation/fromUuid/toUuid）还原前先 `anchorStillValid` 判定；转录被宿主 compact /
  rewind 改写后锚失效 → 抛 `E_TRANSCRIPT_REWRITTEN`，绝不静默返回错位内容。
- 影响面（B10 序号口径，如实声明）：展开文本行首的 `[N]` 是**捕获序号**（与 planSegments / coveredSeqs
  同一口径），不是转录记录自带的事件 seq——本分支之前生成的 DSH 段**无需迁移**（锚只存 fromSeq/toSeq，
  展开时按当前口径重取）；main 上展开曾按事件 seq 取号，`turn/start` 这类非消息事件占号，同一段会
  展开出错位的两三行。

## 7. 错误码

`E_TRANSCRIPT_UNAVAILABLE`（转录缺失/无 zstd/按 source.kind 找不到读取器）、`E_TRANSCRIPT_REWRITTEN`
（v1.4.4 B9：Claude 段锚失效——转录已被宿主压缩或改写，无法按原区间还原）、`E_SEGMENT_OVERLAP`
（区间相交，捕获用 `E_ALREADY_CAPTURED`）、`E_NOT_FOUND`（任务/段不存在）、`E_INVALID_ARG`、
`E_LEDGER_CORRUPT`（segments.jsonl 坏行）、`E_AGY_FORMAT_UNSUPPORTED`（v1.4.4：agy 会话库格式与已知布局
不符——缺 steps 表/step_payload 列、查询失败、v1.4.4 B10 起枚举取值越界
（status 列或载荷 f4 不在 0–11、来源 f5.f3 不在 0–5）、有步但一条正文都没解出（没有任何一步被识别，
或 DONE 的已知正文步零正文——正文迁到别的字段号的典型漂移），fail-loud 不静默。
两档区分（B10 如实口径）：**单条载荷解不开**只计 `badPayloads` 跳过该步、不抛错——只有「整份格式漂移」
（枚举越界、全步未识别、已知正文步零正文）才抛；取值都在枚举内但全部正文步非 DONE 时不抛，返回 0 条
turn（可能真在生成中），`captureTask` 在 `created: 0` 时经 `sourceStats` 带回
`incompleteSteps / systemSteps / unknownTypes / badPayloads`）。
