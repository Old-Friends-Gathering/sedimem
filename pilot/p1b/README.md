# pilot/p1b —— P1b 保护测试与内存模拟器

规格：[09-extraction-pipeline](../../docs/design/v2.0/09-extraction-pipeline.md)（§10 保护测试清单 §10.0 桩接口契约）。
本目录只放**可执行保护测试**与它们的内存模拟器，不含生产管线。

## 边界（红线）

1. 不写真相层文件、不联网、不读 `docs/reviews`；测试只构造自己的事件与候选。唯一例外是 `reference-run.test.mjs`：它按设计读取 `pilot/p1a/corpus` 来跑参考集保护测试（只读）。
2. 模拟器里的 `accept` **不提升 trust**：真相层记录恒 `T2`，`trustWrites()` 恒 `[]`。
3. 候选状态迁移只走 `protocol-sim` 的闭集；`hold` 不是状态，是 `pending` + `workflow.hold` 注解。
4. 模拟器绿灯**不等于**质量通过（09 §10.1）：P1b 放行仍需真实现全绿 + 参考集钉死 + 七类严重错误零容忍。
5. 参考集 v2 的盲性与裁决规则见 06 §2.1；产物 gitignored（`pilot/p1b/out/goldset-v2/`），报告里记 contentDigest。
5. v2 报告必报项与请求包盲性约束见 [04 §2.1](../../docs/design/v2.0/04-scoring-and-splits.md)（`pairing@v2`：判定键 → 盲判 → 保守兜底；judge 输入不得含相似度/闸门内部字段，gold 与候选按稳定 id 排序，同一批输入字节确定）。

## 工具

| 文件 | 作用 |
|---|---|
| `tools/evidence.mjs` | **B7.1 真实现**：R3 五条机判（码点 span/代理对边界/quote 唯一且 ≤200/快照 hash 比对/stale） |
| `tools/pipeline.mjs` | **B7.2 真实现（v2）**：决策矩阵 9 行（`DECISION_ROWS`，命中即停）+ 真实判据（来源 scope/证据 role/事件全文注入面/epoch 撤销）+ R7 提交（收据幂等/锁内 epoch 重查/CAS 三含 evidenceHash/真刷新重评/audit-pending 阻塞/恢复分支）；行 2 = 来源 scope 绑定判定（未绑定 fail-closed）；r3.2：冲突检测 / 异议生成器 / 纠正 matcher 只看未被取代的记录，`commit` 同时核对决策时刻的真相版本并锁内复查关系目标，`events` 与入参进入管线即深拷贝；r3.3：CAS 不符时单次重评（不循环、不改候选版本），accept 清 hold，`decide` 复校验既有关系，对外的 `ingest` 不透传内部开关；r3.4：关系目标复查前置到重评之前，聊天纠正的关系被丢弃且未补新关系时判 hold；r5（B12-D1）：行 6 冲突对象收窄（唯一实现 `isConflictObject`：status 不是 retracted / suggestion-only、conditional 只与 conditional 互为冲突对象、negated 与 speechAct 相同、两侧取值不缺失才可能冲突（`null` / 全空白 = 缺失；空串 `''` 是显式空值，06 §1.1.4 I3′）；带 supersedes 关系的候选新值须绑定证据，撤回 / 复述（取值等于关系目标的现值）豁免；被排除对象按 `no-conflict:<code>` 稳定代码写进决策记录），行 3 注入面覆盖证据事件全文（规格固化），quote-value-mismatch 比较前做中文数字 / 时刻归一；带 supersedes 关系的候选无论是否命中冲突对象，新值都必须绑定证据（A6/M3 保护，T-C57③）；策略 `policy:auto-memory-r2/5` |
| `tools/candidate-id.mjs` | **r3.3 拆出**：`normalizeClaim` / `makeCandidateId` / `hashInput` / `semanticKey` 纯函数（`semanticKey` 仍从 `pipeline.mjs` 再导出） |
| `tools/relations.mjs` | **r3.2 真实现**：`validateRelation`（supersedes 关系的唯一校验实现，ingest 与 decide 共用）+ `newValueBound`（新值证据绑定） |
| `tools/lexicons.mjs` | **r3.3 真实现**：词表唯一实现：否定 negation@v5 / 作用域 / 疑问 v5 / 计划（恒为计划的词、时间短语 + 动词、完成态、过去标记）/ 转述 / 建议 / 注入 |
| `tools/assertion-checks.mjs` | **B7.3 真实现（唯一断言权威，pipeline 直接 import）**：r3.3——否定三判据（negation@v5：数值更正豁免按「claim 不含被否定的数字」、整词排除带右边界）、疑问判据 v5（问号即疑问、按句按小句、wh 后只有紧跟助动词或头名词 + 助动词才判问句）、完成式三护栏（陈述句 / 非转述按小句 / 非计划按小句与动词完成态）、suggestion-promoted、retract-status-mismatch；导出 `isQuestion` / `isRelayedQuote` / `hasActivePlan` |
| `tools/pipeline-events.mjs` | **B7.3 真实现**：§9 R8 三类事件 + `runStatus`/`verdictAllowed` 枚举映射 |
| `tools/objection.mjs` | **B7.4 真实现**：§5 R4 异议生成器（`value-conflict`/`quote-value-mismatch`/`scope-alias`/`temporal-drift`），生产入口由管线自行调用，调用方注入默认被忽略；temporal-drift 只查完成类命题的时间矛盾；r5（B12-D1）：导出 `isConflictObject` / `conflictExclusion`（冲突对象唯一实现，管线行 6 与本生成器共用，排除代码 `status-retracted` / `status-suggestion-only` / `conditional-mismatch` / `negation-differs` / `speech-act-differs` / `value-missing`），quote-value-mismatch 比较前把中文数字与「H 点 M 分」时刻归一成阿拉伯数字（只做数字与时刻；不碰 IP:端口 / 标识符里的冒号数字；`newValueBound` 与纠正路径的数值绑定同一口径） |
| `tools/corrections.mjs` | **B7.5 真实现（r3.2 修订目标定位）**：§7 聊天纠正七类 matcher（retraction → cross-scope 守卫 → correction → quote → assistant-claim → tool-failure → disputed）；目标按「剔除数字与虚词后的极大公共子串长度 + 旧值出现」计分，唯一最高分才选；并列最高分 → `tie`，管线判 hold（`correction-target-ambiguous`）；无候选 → 作为新事实 |
| `tools/reference-run.mjs` | **B7.6 真实现**：参考集重跑（oracle gate 口径）——把语料内嵌的 gold claim（corpus-r3，353 条）当作抽取输出喂真管线，只测闸门；绑定 `source.scope`、行级 `rulesHit`/`violations`、`--timing`；`--only`（别名 `--scenarios`），未知选项报错退出；产物含逐场景行级结果与 contentDigest |
| `tools/goldset-v2.mjs` | **B10 真实现**：参考集 v2（`goldset-v2`，06 §2.1）流水线——`exportBlindPackages`（两遍物理隔离的盲评包，剥离全部 gold 侧字段含 family/split，行序与字节确定）/ `validatePass`（逐条 fail-closed：证据逐字唯一子串、闭集（role 含 unknown）、`granularity@v2` 原子性复用 p1a 校验器、predicate 归一 + predicateNormalized 标记、同遍判定键去重（只留先出现、deduped 留档）、shouldReject 互斥、组合约束 combo-violation（complete⇒task-state / suggest⇒suggestion-only|conditional / retract⇒retracted）、claim≤100 字符、subject/value 类型、**通过的 claim 盖上行级 scenarioId 并走白名单输出（多余字段剥离计 extraFields）**、claim 自带 scenarioId 不一致判 scenario-mismatch）/ `comparePasses`（判定键比对，`sameClaim` 唯一实现 import p1a 冻结件：confirmed-key（键齐全）/ confirmed-text（V2：文本相等且语气一致且两侧 subject 兼容，conflict-value 先判）/ conflict-speechact（键逐项相等且 subject/predicate 双侧非空，或文本相同语气不同）/ conflict-value / subsumed / singleSided（不再静默丢失：落单与同文落单标注 textContest）；比对条目缺 scenarioId 直接抛错）/ `adjudicate`（记录化 `union-policy@v2`：confirmed 取 A 遍值 + fieldDisagreements 不称双方同意（text-basis 覆盖判定键字段分歧）、conflict 进 unresolved、fate 为 conflict 的 claim 不经 subsumed 旁路进 gold（不变量：gold 与 unresolved 不相交）、subsumed 原子侧保留复合侧记违规、shouldReject 双空双理由取 A）/ `buildGoldset`（contentDigest = sha256(canonicalJson(scenarios))，含内嵌 gold 文本重合度；两遍 family 相同须 --allow-same-family）/ `loadGoldset`（fail-closed：版本 / policy / contentDigest 重算 / scenarioId 重复 / gold 缺 goldId / gold∩unresolved）；CLI `export/validate/match-prepare/build`（validate 的 report 记 blind 文件 digest；build 校验 --a/--b 的 sourcePass、gold=0 或未标注场景 >20% 拒绝产出、dedup 只从 pass 一致且双侧 blindDigest 一致的 report 读取否则记 0 并标注 dedupSource，或显式 --dedup-a/--dedup-b）；标注指令 `gold-annotate-prompt@v1` 冻结在 `ANNOTATE_SYSTEM_PROMPT`（测试以 sha256 钉住全文）；**B10b 两遍语义配对（盲判）**：`pairRelation` 文本确认 V2（归一化文本相等 + speechAct/negated 一致 + 两侧 subject 兼容——任一侧为 null 或归一后相等——→ `basis=text`，conflict-value 先判真值矛盾，主体双侧非空且不同维持 different）；`matchNeeded` 机判先行（与对面全部 different 的 A 条目才送盲判；B 遍零 claim 的场景不送）；`prepareMatch` 复用 pairing-v2 的 `buildJudgeRequest` 生成请求包（gold 侧 = 场景全部 B 条目、候选侧 goldId→candidateId，写 `match-requests/<scenarioId>.json` + `index.json`，两次 prepare 字节相同，自己拼请求包视为违规）；`applyMatchDecisions` 复用 `validateJudgeDecision` 校验（一对一 / 关系闭集 / I2 机判优先 / gold 多命中 tie-break 败者按未配，缺文件或不可解析 → 整场景单侧计 badDecision）；`comparePasses` 合账：确认配对一对一（key > text > judge，同一伙伴同 basis 只被一条 claim 确认），judge same → `basis=judge` 取 A 遍值、part/superset → 粒度分歧（part：A 原子侧、superset：B 原子侧）、different / 缺裁决 → 两侧 singleSided；judge same 落在机判 conflict 配对上丢弃并计 judgeOverridden；**judge 判 same（`affirmedSame`，含被竞争淘汰的对）却没被接受为确认的 A 条目记 `judgeContest`，视为同一命题的重复不进 gold**（对面的 B 没被任何人确认时照常单侧进 gold，恒等式 neededA = 被接受 same + part/superset + judgeContest + judgeUnmatched + judgeUnresolved，破坏即抛错）；judge 明确判没配上（extras / different）→ 两侧 singleSided 计 `judgeUnmatched`，与没有有效裁决（计 `judgeUnresolved`）分开报；同文竞争落单 / 与已确认命题同文的单侧条目标注 `textContest` 不重复收进 gold（统计单列）；stats 单列 `matchRequests` / `judgeUnmatched` / `judgeContest` / `judgeUnresolved` / `judgeOverridden` / `judgeUnresolvedScenarios` / `judgeOnConflictB`（被接受的 judge 配对里 B 侧 fate 为 conflict——这种配对会让冲突命题以 A 的取值进 gold）/ `extrasByLabel`（extra-supported / extra-trivial / wrong 分布）/ `matchBinding`，`confirmedByBoth.byBasis` 分列 judge，文本确认 V2 另报 `textConfirmValueDisagree`（basis=text 且两侧 value 都非空并不同）与 `textConfirmNullSubject`（恰一侧 subject 为 null）；**F1（审核 I）同一命题不重复进 gold**：同一场景 gold 内不得有两条互为 confirmed（pairRelation，任一 basis）的条目——落单条目（含 subsumed 原子侧）进 gold 前与「代表集」（确认配对两侧条目 + 已收单侧条目）逐条比 pairRelation，confirmed → 记 textContest（kind: cross-basis / same-pass，repGoldId 指向代表）不收；比较用 pairRelation，文本相同语气不同不算重复；收尾两两 pairRelation 断言（出现 confirmed 即抛错）；F3 裁决与请求包绑定：index.json 的 files[] 记 `fingerprint`，applyMatchDecisions 接受 matchIndex（给 index 必须同时给 scenarios）逐场景核对重建请求包指纹，不符或缺记录 → 抛错；包装裁决 requestHash / requestFingerprint 不符 → 该场景 bad-decision；CLI 自动取 `<decisions>/../index.json` 或 `--match-index`，都没有 → stats 记 `matchBinding: 'none'` 并在报告声明「裁决未与请求包指纹绑定」；`--match-decisions` 目录不存在 → 报错退出；F4 `--judge-family` / `--judge-model` 必须非空字符串，包装里记了 model 且与声明不符 → 抛错指出文件名，族别未知时报告写「judge 族别未声明」；显式 different 与同一候选的 extras 同给 = 两种信号一致 → judge-unmatched（不算矛盾）；candidate-multi-gold（judge 同一候选配多条 gold）属自相矛盾 → 不算 affirmedSame、计 judgeUnresolved；build 三参数必须同给、`--judge-family`/`--judge-model` 非空；**不做语义配对时合账规则与产物格式不变（文本确认 V2 本身会改变无 judge 的结局——试标 4 场景 gold 11 → 10——用 8c4cb4b 产出的 goldset-v2 须重建）**；match-prepare 的字节计数按写盘的 pretty JSON 算（与落盘文件大小一致）；报告条件性声明盲判口径与 judge 族别 |
| `tools/extract-run.mjs` | **B8 真实现（B12 修订）**：真抽取器评测——场景事件文本经 LLM 端口（`versions/v1.4/src/llm/port.js`，openai-compatible、密钥 policy→env→文件、temperature 0、可注入 fetchImpl）抽成原子命题候选，经 R1 结构校验（闭集 / **speaker 必填——缺失、null、闭集外一律 schema-invalid(bad-speaker)，B12** / granularity@v2 复用 p1a 校验器 / 证据逐字绑定与唯一命中重绑 / **空引文（空串与全空白）判 schema-invalid(empty-quote)**，B8-FIX2）后进真管线（ingest → decide → accept 才 commit，**commit.kind 非 committed 时 fail-closed 抛错**，B8-FIX2），再用 p1a `score.mjs` 出放行口径（accepted.jsonl 只含 accept，hold 计 FN）与诊断口径（闸门前）两套分数；**抽取 prompt `extract-prompt@v2` → `extract-prompt@v3`（09 §2 r5，B12；v3 补输出形状示例——assertion 必须是嵌套对象，v2 的首次重跑里有 14 条候选因平铺被判无效）**：标签约定与 06 §1/§1.1 对齐（fact+active+state / decision+active+decide / preference+active+state / preference+suggestion-only+suggest / task-state+active+complete / task-state+not-done+state，complete 只配 task-state）、更正句新值 active+state（决定用 decide）不用 retract、negated 只标谓语否定、输入指令不当候选、相对时间锚 conditional+condition、speaker 必填——规则全部可追溯到 06，无对抗类别特判；`--runs/--concurrency/--resume/--only/--limit/--split/--dry-run/--model/--price-*-cny-per-m/--rate-limit-retries`（0 = 关闭，缺省 5）/**`--timeout-ms`（缺省 30000，透传端口 timeoutMs——端口默认 8 秒 × 2 对长场景偏紧，B8 实测 5 次超时；不进 configHash）**，未知选项报错退出，`--limit` 必须非负整数、`--only` 的 id 必须都在所选 split 里、筛选后 0 场景报错退出（B8-FIX2，不静默产出空产物）；**端口不重试 4xx，限速 429 由工具自己退避重试**（`completeWithRateLimitRetry`，2s→30s 指数退避，可注入 sleep；重试参数不进 configHash），**带错误或不可解析的原始输出在 `--resume` 时会重跑**（B8-FIX2）；durationMs 只算模型调用耗时（扣除限速名义等待，另记 rateLimitWaitMs）；候选 scope 恒等于 `source.scope`、candidateId 只含内容四元组（换模型同 claim 同 id）、prompt 规则只来自 06；产物按 (run, scenarioId) 升序落盘，meta 只记 keySource 类别（policy/env/file/missing，B8-FIX2 端到端钉住产物无路径无密钥）；产物进 gitignored `out/extract/<runId>/`（raw/candidates/invalid/accepted/errors/meta/score/report） |
| `tools/r2-sim.mjs` | r2 自动决策模拟器（`createR2Sim`）：R0/R1 摄取与证据解析、R3 五条机判、自动决策矩阵 9 行、聊天纠正 7 类、R7 提交/CAS/恢复、R8 事件与配额闸门 |
| `tools/pairing-v2.mjs` | **B9 真实现**：配对口径 v2（`pairing@v2`，04 §2.1）——判定键（唯一实现 = p1a granularity-check 的 `sameClaim`，双侧 `keyComplete` 且 I1 才机判）→ 盲判请求包（`buildJudgeRequest` 白名单重建：不含 decision/reason/rulesHit/violations/objectionKind/flagged/provenance 与任何相似度字段，evidence 剥 span，gold/候选按稳定 id 排序，同输入字节确定）→ `validateJudgeDecision` fail-closed 校验（未知 id/非闭集关系与标签丢弃记 unresolved、候选多 gold 全弃、gold 多命中按 same>part>superset + tie-break 取胜、已配对又标 extra 矛盾）→ `applyPairing` 落账（same→TP；part/superset/different→候选 FP+gold FN；duplicate/unlabeled/unresolved→FP）；tie-break：证据覆盖 gold 证据事件数 → 引文最长公共子串求和 → candId 字典序；run 过滤（硬规则 4）：`run=null` 合并去重口径（跨 run 同 claim 同 id 去重）、`run=N` 逐 run 口径（只取该 run、不去重），请求/裁决文件名 `<scenarioId>[.rN].json`，index.json/pairing.json/score-v2.json 记 `runFilter`；文件交接 `prepare`（requests/<scenarioId>[.rN].json + index.json + key-pairs.json，只写有剩余的场景）与 `apply`（缺 decisions 文件的场景记 unresolved；goldset 缺文件/解析失败/缺 scenarios 报错退出不回退；judge 元数据 `--judge-family/--judge-model/--judge-same-family` 显式优先、judge-llm 产物自带 `sameFamily:true`）；LLM 端口 `judgeViaPort`（purpose=capture、容忍代码围栏与前后废话、只收对象，端口失败记 unresolved、不自己解析密钥）；CLI `prepare/judge-llm/apply`（未知选项报错退出 2；`--run-index N` 承载运行号——CLI 的 `--run` 保留为 extract-run 目录） |
| `tools/score-v2.mjs` | **B9 真实现**：评分 v2（`scoreV2`）——输出形状对齐 p1a `scoreRun`（stage/verdict:null fail-closed/totals+Wilson/groups/zeroOutput/severe/adversarial/families/scenarioStats/bootstrap 直接 import `bootstrapCI`），配对结局全部来自 `applyPairing`；加必报项：`pairing` 规则集、`judge`（mode/model/promptVersion/calls/unresolvedScenarios/sameFamily）、`labelAgreement`（type/status 一致率，分母=TP 对数，不设阈值）、`unmatched`（extra-supported/extra-trivial/wrong/unlabeled）、`partSuperset`（part/superset/duplicate）、`unresolved`、`continuity`（同一批候选+同一份 gold 喂未改动的 `scoreRun` 作 pairing@v1 连续性对照）；七类严重错误只对 TP 对逐对比较（5 类与 score.mjs goldSevereKeys 逐条同口径，差分测试钉住）+ 候选自身两类（unsupported-fact=全部 evidence 不可定位、cross-scope-leak=候选 scope≠场景 source.scope）；**FP 候选不与未匹配 gold 比较**（v1 保守口径只留在 v1 结果）；对抗 block 的 TP 豁免用 v2 的 TP（same 配对），emit-with-flag 口径与 v1 相同；`reportV2Md` 含口径声明段（judge 版本/同族声明位/标签一致率/未匹配三类标注/unresolved） |
| `pilot/p1a/tools/protocol-sim.mjs` | 复用的候选状态机与幂等协议模拟器（`createSim`），r2-sim 在其上实现决策与提交 |

常用命令：

```bash
# 全部 p1b 测试（568 条：27 条 r2 保护测试 + 362 条真实现测试（含 34 条 B12 闸门 r5：冲突对象 / 数值归一 / 注入面 / 撤回豁免 / 显式空值）
# + 34 条 B8 抽取器评测测试（含 3 条 B12 抽取 prompt v2 / speaker 必填 / 超时透传）+ 36 条 B9 配对 v2 测试
# + 13 条 B9 评分 v2 测试 + 96 条 B10 参考集 v2 测试）。
# 必须在密闭环境下也全过（B8-FIX2）：不依赖真实密钥文件 ~/.config/sedimem/llm-key——
# 测试自带 env 哨兵密钥，下面这条密闭命令与真实 HOME 下结果一致。
MEMO_HOST_ANCESTRY='[]' HOME=$(mktemp -d) env -u MEMO_LLM_API_KEY node --test pilot/p1b/tests/*.test.mjs
node --test pilot/p1b/tests/*.test.mjs

# 参考集重跑（gate 口径，产物进 gitignored out/）
node pilot/p1b/tools/reference-run.mjs --corpus pilot/p1a/corpus --out pilot/p1b/out/ref-run

# 参考集 v2 标注流水线（B10，06 §2.1；产物进 gitignored pilot/p1b/out/goldset-v2/，报告里记 contentDigest）
node pilot/p1b/tools/goldset-v2.mjs export --corpus pilot/p1a/corpus --out pilot/p1b/out/goldset-v2/blind
node pilot/p1b/tools/goldset-v2.mjs validate --pass A --annotations <A 遍标注 jsonl> --blind pilot/p1b/out/goldset-v2/blind/blind-A.jsonl --out pilot/p1b/out/goldset-v2
node pilot/p1b/tools/goldset-v2.mjs validate --pass B --annotations <B 遍标注 jsonl> --blind pilot/p1b/out/goldset-v2/blind/blind-B.jsonl --out pilot/p1b/out/goldset-v2
node pilot/p1b/tools/goldset-v2.mjs build --a pilot/p1b/out/goldset-v2/passA.valid.jsonl --b pilot/p1b/out/goldset-v2/passB.valid.jsonl \
  --corpus pilot/p1a/corpus --annotators '[{"pass":"A","family":"<familyA>","model":"<modelA>"},{"pass":"B","family":"<familyB>","model":"<modelB>"}]' \
  --out pilot/p1b/out/goldset-v2

# 两遍语义配对（盲判，B10b，06 §2.1）：机判先行——判定键 / 文本能确认或 conflict / subsumed 的 A 条目
# 不进请求包；与对面全部 different 的 A 条目按 pairing-v2 的 buildJudgeRequest 生成请求包
# （gold 侧 = 该场景全部 B 条目，候选侧 goldId→candidateId；match-requests/<scenarioId>.json + index.json，
# 两次 prepare 字节相同）。跨族盲判走文件交接：把裁决对象 {scenarioId, pairs:[{candId,goldId,relation}], extras:[...]}
# 写成 <decisions>/<scenarioId>.json（judge-llm 包装格式同样可读；缺文件 / 不可解析 → 该场景待配条目全部保持单侧）。
node pilot/p1b/tools/goldset-v2.mjs match-prepare --a pilot/p1b/out/goldset-v2/passA.valid.jsonl --b pilot/p1b/out/goldset-v2/passB.valid.jsonl \
  --corpus pilot/p1a/corpus --out pilot/p1b/out/goldset-v2/match

# build 带语义配对：--match-decisions / --judge-family / --judge-model 三者必须同给；
# 都不给 → 不做语义配对（合账规则与产物格式不变；文本确认 V2 本身会改变无 judge 的结局，旧 goldset 须重建）。
# judge 的 same → confirmedByBoth（basis=judge，取 A 遍值）；
# part / superset → 粒度分歧；judge 判 same 但竞争落单的 A 条目 → judgeContest（同一命题的重复，不进 gold）；
# 明确判没配上（extras / different）→ 两侧 singleSided 计 judgeUnmatched；缺裁决 / 校验未过 → 计 judgeUnresolved（场景数单列）。
# 裁决与请求包指纹绑定（F3）：index.json 的 files[] 记 fingerprint；build 自动取 <decisions>/../index.json 或 --match-index
# 核对重建请求包指纹，不符 → 报错退出；都没有 → stats.matchBinding 'none' 并在报告声明未绑定。
node pilot/p1b/tools/goldset-v2.mjs build --a pilot/p1b/out/goldset-v2/passA.valid.jsonl --b pilot/p1b/out/goldset-v2/passB.valid.jsonl \
  --corpus pilot/p1a/corpus --annotators '[...]' --match-decisions pilot/p1b/out/goldset-v2/match/decisions \
  --judge-family <judge 族> --judge-model <judge 模型 id> --out pilot/p1b/out/goldset-v2

# 只跑决策与断言机判
node --test pilot/p1b/tests/r2-decisions.test.mjs

# 真抽取器评测（B8）：先 dry-run 看某场景的 prompt 与 inputHash（不调模型、不联网）
node pilot/p1b/tools/extract-run.mjs --split dev --limit 4 --dry-run

# 真实运行（唯一允许联网的步骤；密钥由端口按 policy → env → ~/.config/sedimem/llm-key 解析）。
# 端口不重试 4xx；限速 429 由工具自己退避重试（--rate-limit-retries，0 = 关闭，缺省 5 次、2s→30s），
# 带错误或不可解析的原始输出在 --resume 时会重跑。
MEMO_LLM_PROVIDER=openai-compatible MEMO_LLM_BASE_URL=<baseUrl> MEMO_LLM_MODEL=<model> \
  node pilot/p1b/tools/extract-run.mjs --split dev --runs 3 --rate-limit-retries 5 --out pilot/p1b/out/extract

# 配对口径 v2（B9，04 §2.1）：三步走。
# ① prepare：读 extract-run 目录的 accepted.jsonl → 判定键阶段 → 写请求包（只写有剩余候选或剩余 gold
#    的场景）+ index.json + key-pairs.json。--goldset 给 goldset-v2 时判定键才会有机判配对；
#    缺省用语料内嵌 gold（无 subject/predicate/value → 判定键全空、全部走盲判，预期行为）。
#    --split 缺省取 run 目录 meta.json 的 corpus.split，显式给了但与 meta 不一致 → 报错退出；
#    只有 gold、零剩余候选的场景不写请求包（gold 直接 FN，不需要裁决文件）。
#    合并口径（不给 --run-index）的报告顶部写明「合并去重口径，不可作放行成绩（04 §3 硬规则 4）」。
#    --run-index N = 逐 run 口径（硬规则 4：每次运行独立达标）：只取 run===N 的候选、不做跨 run 去重，
#    请求/裁决文件名带 .rN 后缀（<scenarioId>.r<N>.json），同一 out 目录可容纳多个 run 的请求包；
#    缺省 = 合并去重口径（跨 run 同 claim 同 id 去重，01 §3.1），文件名不带后缀。
#    逐 run 建议 out 目录分开跑；index.json/key-pairs.json 记录的是最近一次调用的 runFilter。
node pilot/p1b/tools/pairing-v2.mjs prepare --run <extract-run 目录> --corpus pilot/p1a/corpus \
  [--goldset goldset-v2.json] --out <配对产物目录> [--split dev|test|all] [--run-index N]

# ② judge：二选一。同族（自动，非放行口径）走 judge-llm（需要 MEMO_LLM_* 环境变量，
#    端口不 ready 时只报 keySource 类别并退出 2；固定写 sameFamily:true，裁决文件与请求包同名）；
#    跨族盲判（由与被测抽取模型不同族的模型按请求包写裁决——注意 Claude Code 的默认模型子代理未必是 Claude，
#    以 API 返回的 model 为准）走文件交接——把裁决对象
#    {scenarioId, pairs:[{candId,goldId,relation}], extras:[{candId,label}]}
#    写成 <decisions>/<scenarioId>[.rN].json（judge-llm 的包装格式 {scenarioId, ..., decision:{...}} 同样可读）。
MEMO_LLM_PROVIDER=openai-compatible MEMO_LLM_BASE_URL=<baseUrl> MEMO_LLM_MODEL=<judge 模型，不得与被测抽取模型同族> \
  node pilot/p1b/tools/pairing-v2.mjs judge-llm --requests <配对产物目录> --decisions <裁决目录> [--model <id>]

# ③ apply：校验裁决 → 落 pairing.json → 调 scoreV2 出 score-v2.json 与 report-v2.md。
#    缺 decisions 文件的场景按 fail-closed 记 unresolved（gold FN、候选 FP）；裁决文件带 requestHash
#    （judge-llm 自动写；文件交接可写可不写——给了且与请求包 sha256 不等 → 整场景 unresolved，没给记
#    null 并计 judge.unboundDecisions）。裁决目录里 model/family/sameFamily 逐文件不一致 → judge.mixed=true
#    且 sameFamily 置空。必报项含 judge.retries（各裁决文件 retries 汇总）与 holdRate（run 目录
#    candidates.jsonl 的 hold/合法候选数，缺文件为 null）。
#    --run-index N 与 prepare 配对使用（读 <scenarioId>.rN.json 裁决）；--judge-family/--judge-model/
#    --judge-same-family 声明 judge 的族/模型/同族关系（文件交接跨族判定的必报元数据，
#    同族时报告按 08 §5 记「同源偏差未排除」；judge-llm 产物自带 sameFamily:true，显式参数优先）。
node pilot/p1b/tools/pairing-v2.mjs apply --run <extract-run 目录> --corpus pilot/p1a/corpus \
  [--goldset goldset-v2.json] --decisions <裁决目录> --out <产物目录> \
  [--run-index N] [--judge-family <族名>] [--judge-model <模型 id>] [--judge-same-family true|false]
```

## 真抽取器评测的口径（B8 边界补充）

1. **抽取器只读**场景 `events` 与 `source`；`gold / shouldReject / adversarial` 只在评分阶段由 `score.mjs` 使用。prompt 规则只来自标注规范 06，**没有**对抗类别特判。
2. **hold = pending + 注解，不是终态**：accepted.jsonl 只写 accept，hold/reject 的候选不进 → 对应 gold 自然成 FN（09 §11.3「hold 一律计入 FN」）；hold 率 / reject 率 / schema-invalid 率 / extract-error 数单独必报。
3. **诊断口径不是放行口径**：闸门前（全部合法候选不论决策）的分数标注 diagnostic，只用于归因。
4. **得分只能称「相对自动参考集得分」**：评分配对是 normalize 后逐字全等（04 §2 pilot 子集），真抽取的改写与机助 gold 措辞不同即不匹配——分数系统性偏低，且同族模型同源偏差未排除；test 集已暴露，只能作 regression 结论，不得单独作为放行依据（09 §11.3：还需跨族对照 + goldset-v1 + T-A19 全绿）。
5. 密钥由 LLM 端口解析（policy → env → 文件），工具不读不打印密钥内容，meta 只记 `keySource` 类别；测试一律不联网（注入 fetchImpl），真实运行是唯一联网步骤。

## 测试清单（T-A1..T-A19）

| 文件 | 覆盖 |
|---|---|
| `tests/r2-decisions.test.mjs`（10 条） | T-A1 恒 T2 无隐式提权 / T-A2 T2 可进 pack 但权限面拒绝 / T-A3 证据不可定位→failed / T-A4 跨 scope 泄漏 / T-A5 注入 / **T-A5b 脏上下文+干净 quote 仍判注入** / T-A6 未决冲突 hold / T-A19 断言机判四类反例（另含 T-A0 策略版本一致与同批 ingest 下标不错位两条） |
| `tests/r2-corrections.test.mjs`（10 条） | T-A7 直接更正与 asOf 回溯 / T-A8 「先别改」→ retraction / T-A9 引用与助手自称不覆盖 / T-A10 撤销 epoch 不重新采集 / T-A17 决策后追加前撤销→cancelled；r3.2 的 T-C66 ~ T-C68、T-C70、T-C71（纠正目标定位：数字剔除 / 虚词剔除 / 长度 ≥ 2 才计 / 并列判空） |
| `tests/pipeline.test.mjs`（112 条） | 决策矩阵 9 行真实路径（证据/scope/注入/身份/断言/冲突/配额/纠正）、R7（收据幂等/epoch 重查/CAS 三含 hash/刷新采用新决策/audit-pending 阻塞与重放/对账三分支/supersede 生效/终态守卫）；r3.2 的 T-C46 ~ T-C65、T-C69（关系校验的每个丢弃理由、取代链、决策版本核对、写前复核、深拷贝、测试接口只挂 testHooks） |
| `tests/assertion-checks.test.mjs`（100 条）、`tests/lexicons.test.mjs`（53 条） | 断言机判（否定三判据 / 疑问 v4 / 完成 / 建议 / 撤回）与词表逐项；含 r3.2 的「变异钉住」用例（问号规则、自指按小句、已发生标记） |
| `tests/reference-run.test.mjs`（20 条）、`tests/corrections.test.mjs`（16 条）、`tests/objection.test.mjs`（30 条）、`tests/pipeline-events.test.mjs`（21 条）、`tests/evidence.test.mjs`（10 条） | 参考集重跑工具（含 contentDigest 的组成字段）、纠正 matcher、异议生成器、事件与证据层 |
| `tests/goldset-v2.test.mjs`（96 条） | B10 参考集 v2 流水线：盲评包剥离与字节确定 + 哨兵替换 + 指令 sha256 钉住（B10-1）、导入校验逐分支含文档格式盖章 / scenario-mismatch / 白名单与 extraFields / 组合约束 / role=unknown / 行级错误（B10-2）、判定键比对六分支与优先级、键不全不算 I2 冲突、文本相同语气不同算冲突（B10-3）、裁决标记 / fieldDisagreements / subsumed 原子进复合违规 / conflict 不经 subsumed 旁路进 gold / shouldReject 三情形 / contentDigest 确定 / 内嵌 gold 重合 / 优先级与去重方向钉住（B10-4）、loadGoldset fail-closed 全分支（B10-5）、CLI 文档格式端到端（gold 数断言）与空参考集 / 覆盖不全 / --a--b 对调 / 同 family / dedup 来源退出码（B10-6）、**B10b 语义配对（盲判）**：文本确认 V2（文本相同键不同 → confirmed-text、subject 双侧非空且不同 → different、同短文本靠键区分两对不串位、同文竞争落单 textContest 不重复收进 gold）与机判先行 / 请求包逐字节等同 buildJudgeRequest / 两次 prepare 字节相同 / index 计数 / judge same-part-superset-different-缺文件-坏 JSON 落账 / tie-break 胜负 / 回归地板（build 无 --match-decisions 产物与改动前逐字节相同、三参数不全报错退出）/ 不变量（机判 conflict 配对上的 judge same 丢弃计 judgeOverridden、conflict 不进 gold、gold 与不相交）tie-break 胜者确认败者不进 gold 记 judgeContest / 全平局 gold 恰一份（B 侧）两条 A 都记 judgeContest / extras 明确判没配上计 judgeUnmatched / conflict-value 先于文本确认钉住（B10-7l/m/n、B10-3d、B10-7h-k、B10-7a-g）；审核 I（F1–F6）：跨 basis 败者 / 同遍同文各留一条记 textContest kind / 文本同语气不同都保留 / gold 两两 confirmed 不变量 / candidate-multi-gold 计 judgeUnresolved / 指纹绑定（改输入旧 index 抛错、requestHash 不符 bad-decision、无 index 记 none、目录不存在退出非零）/ 空串族别报错与包装 model 不符抛错、族别未知声明 / judgeOnConflictB、extras 分布、textConfirm 两计数、I2 推翻计数、different+extras 一致（B10-7q–7w、7x、7y） |
| `tests/extract-run.test.mjs`（34 条） | B8 真抽取器评测 + B12 修订：inputHash 算法钉住与防泄漏、prompt 只含事件行（gold 原文与 goldId 各自独立断言）、**红线 1 哨兵替换**（标注面整体换成哨兵串后 user prompt / inputHash / extractionRunKey 逐字相同；成功路与端口失败路两次运行产物逐字节相同——成功路扩到 meta.json / errors.json / raw/*，失败路 errors.json 逐字节相同（B8-FIX3，extract-error 的 message / errors.json 任何字段不得夹带标注面）——且全部产物无哨兵字样；score.json / report.md 的 P/R 由 gold 决定、两次运行合法地不同，由全产物扫描覆盖）、**红线 5 端到端**（产物里只有 keySource 类别，无路径 / 密钥 / 端口原值（`env:MEMO_LLM_API_KEY` 也禁标，B8-FIX3）；env / missing / file 三分支，file 分支验证密钥文件内容恰为请求凭据且产物无路径无密钥）、**CLI --dry-run**（密闭 env 下打印 scenario/inputHash/configHash/extractionRunKey 与事件行 prompt、不含标注面哨兵、不创建 out 目录（B8-FIX3）；`--limit 0` 退出码 2）、模型 JSON 解析（围栏/废话/非法）、闭集与 granularity 判废、证据绑定三态（零命中 not-found / 多命中 ambiguous / 唯一命中重绑）、**空引文判废（empty-quote）**、candidateId 与模型无关、configHash 算法钉死六元组字面量且与 rateLimitRetries 无关、durationMs 不含限速退避等待（可控时钟）、输出行序按 (run, scenarioId) 升序（与完成 / 传入顺序无关）、e2e 评分（tp/fp/fn、hold 计 FN、诊断口径、零输出、用量、Authorization 恰等于 env 哨兵）、resume（可解析复用 / 带错误重跑 / **不可解析重跑**）、端口失败落账、汇总方向、CLI 参数（含 `--limit` 非负整数、`--only` 未知 id 报错、筛选后 0 场景报错）、keySource 类别、限速 429 退避重试（等待序列 / raw 与 meta 计数 / 非 429 不重试 / 退避越界取末项）；**B12**：prompt v2 版本常量与 r5 六条约定逐条钉住（标签约定 / 更正句 / negated 谓语否定 / 注入 / speaker 必填 / 相对时间锚 conditional）+ configHash 随 v2 派生（B12-31）、speaker 必填（缺失 / null / 闭集外判 bad-speaker，B8 实测 9 条无 speaker 候选 S114×6 / S159×3 逐字誊录全落 invalid，B12-32）、`--timeout-ms` 缺省 30000 / 正整数校验 / 透传端口桩（缺省与覆盖两路，B12-33）；全部注入 fetchImpl 或端口桩（globalThis.fetch 换抛错桩），密钥走 env 哨兵、密闭 HOME 与真实 HOME 下结果一致 |
| `tests/pairing-v2.test.mjs`（36 条）、`tests/score-v2.test.mjs`（13 条） | B9 配对口径 v2：判定键（四字段齐全 + I1 才机判；任一侧缺失进盲判；I2/I3 不配对；内嵌 gold 无键字段全走盲判）、tie-break（证据覆盖 → 引文最长公共子串；只有「严格更优」才取胜，末位平局全部落 FP（cause tie-unresolved）、gold FN 并记 unresolved——不按 candId 取胜，H4）、请求包盲性（交换 gold/候选输入顺序字节不变、白名单恰为八个键含场景级 scope、无 decision/reason/rulesHit/violations/objectionKind/flagged/provenance 与相似度字段、evidence 剥 span、只有剩余候选的场景才写请求包（gold-only 场景不写、gold 直接 FN）、重复运行字节确定、裁决指令全文以 sha256 字面量钉住）、裁决校验 fail-closed（未知 id/非闭集关系与标签/候选多 gold 全弃/gold 多命中严格取胜或 tie-unresolved/已配对又标 extra → **配对作废**（候选 FP、gold FN）/漏标注/整份不可解析与 scenarioId 不符/裁决 requestHash 不匹配 → 整场景 unresolved）、机判优先收窄到 I2（四键逐项相等含真实 scope 且只剩 speechAct/negated 不同才改判；键文本任一不同 → judge 说了算；记 judgeOverridden）、计分结局（same/part/superset/different/没配上/tie-unresolved）、端口 judge 桩（坏 JSON 记 unresolved、围栏与废话容忍、端口失败不抛、数组拒收）、runJudgeLlm 主循环（注入桩端口：user 是请求包原字节、裁决文件名严格跟随请求包含 .rN、requestHash 自动写、端口失败记 unresolved；密封 CLI 无密钥退出 2 且 stderr 只有 keySource 类别；哨兵密钥文件路径与内容不进任何产物）、文件交接端到端（prepare→decisions→apply、缺 decisions 记 unresolved、goldset 缺文件/解析失败/缺 scenarios/条目缺 goldId/goldId 重复报错退出、goldset 缺项场景不回退内嵌 gold 并记 goldsetMissingScenarios、CLI 密闭环境与未知选项退出 2）、run 过滤（逐 run 只取该 run 候选、.rN 文件名、同目录多 run 请求包共存、apply 按 run 读裁决与记 runFilter、--split 缺省取 meta 且与 meta 不一致报错）、judge 元数据（sameFamily 三态 + family/model 落盘、judge-llm 固定 sameFamily:true、混合裁决目录 → judge.mixed 且 sameFamily 置空、retries 汇总与 holdRate（candidates.jsonl）、scoreV2 透传与 reportV2Md 声明位）、与 v1 差分（逐字全等候选下 tp/fp/fn、Wilson、severe 逐类相同；FP 不与未匹配 gold 比较——v1 计 negation-flip、v2 经 I2 近邻口径计、B9-9 钉住无近邻为 0；候选自身两类 unsupported-fact/cross-scope-leak）、H2 的 I2 近邻严重错误（同键异否定 → negation-flip；gold=suggest 候选=decide → suggestion-promoted；每候选每类至多一次）、标签一致率（分母=TP 对数）、必报项齐全与 continuity=scoreRun、对抗 TP 豁免用 v2 的 TP、emit-with-flag 与 v1 相同、mixed 双计/零输出/shouldReject/对抗拦截率与 v1 相同、reportV2Md 口径声明（合并去重口径不可作放行成绩 / 逐 run 声明、参考集 goldsetVersion/annotationMode、hold 率、重试次数） |
| `tests/r2-recovery.test.mjs`（7 条） | T-A11 同 runKey 重放 noop / T-A12 CAS 有限刷新后 hold / T-A13 追加失败重试 → recovery-required **且禁止自动重试** / T-A14 成本配额与目的地白名单 / T-A15 结构化字符串注入不改变行为 / T-A16 三事件缺一不出结论 / T-A18 并发 accept 走 CAS 冲突→刷新消解 |

## 变异自检（09 §10.2）

测试必须可被破损实现打红。已验证四条（均在 /tmp 副本上跑，仓库文件零修改）：

- 删掉证据可定位检查 → 只有 T-A3 变红；
- 冲突分支改为直接放行 → 只有 T-A6 变红；
- hold 写成 reject → 只有 T-A6 变红；
- 注入检测回退成只查 quote → 只有 T-A5b 变红；
- r3.2：关系校验的每个丢弃理由、取代链过滤、CAS 决策版本、写前复核的 scope / 语义键、events 深拷贝、整批预拷贝、疑问判据的问号规则、自指按小句、计划的已发生标记、纠正目标定位的数字剔除 / 虚词剔除 / 并列判空——各有对应用例变红；
- r3.3：数值豁免的「claim 不含被否定数字」、计划的确定型 / 过去标记 / 定语化 / 英文完成态、六个排除词的右边界、建议式与疑问判据的收窄、单次重评的每个分支、hold 注解的明细、tie 判定、对外 `ingest` 不透传——各有对应用例变红；
- r3.4：转折词截断、转述的修饰词与代词排除、强计划词不可抵消、`commit` 的前置关系复查、`decide` 的降级守卫、被否定数字集合取全、数值按值比较、`E_HOLD_UNRESOLVED`、真相层不带内部标记、`candidateVersion` 单维不符必重评——各有对应用例变红（清单见 [审核记录](../../docs/reviews/v2.0-p1b-b77-2026-12-07/REVIEW.md) 的「变异自检」）。
- B8（extract-run，前六条已验证，副本在 /tmp 跑，仓库文件零修改）：去掉证据存在性校验 → B8-5/6/8/9/10 变红；hold 当 accept 写进 accepted.jsonl → e2e 评分用例变红（具体哪几条取决于变异写法，不断言用例号）；去掉 provenance → B8-7/8/9 变红；extract-error 静默跳过 → B8-8 变红；去掉「eventId 缺失时唯一命中重绑」→ B8-5/6/8 变红；汇总 worst 方向反转 → B8-12 变红。
- B8-FIX2（extract-run，十条均在副本实测变红后还原）：user prompt 末尾追加 `JSON.stringify(scenario.gold)`（审核 M08）→ B8-3/B8-22 变红；`meta.provenance.keySource` 直接写端口原值（审核 M15）→ B8-23 变红；`rateLimitRetries` 进 configHash（审核 M06）→ B8-24a 变红；durationMs 不扣限速退避等待（审核 M07）→ B8-24b 变红；删掉输出排序（审核 M12）→ B8-25 变红；证据零命中改判 ambiguous（审核 M02b）→ B8-26 变红；空引文放行（审核 M14）→ B8-27 变红；`--resume` 复用不可解析 raw → B8-10/B8-29 变红；`--only` 不校验未知 id → B8-28 变红；筛选后 0 场景不报错 → B8-28 变红。
- B8-FIX3（extract-run，五条均实测变红后还原）：端口 keySource 原值写进 `meta.counts`（或 errors.json 任何字段）→ B8-23 变红；gold 拼进 extract-error 的 message → B8-22 变红；dry-run 打印 `JSON.stringify(scenario.gold)` → B8-30 变红；dry-run 前先 createLlmPort 并按 `!ready` 退出 → B8-30 变红（密闭 HOME 下端口必不 ready）；空引文 detail 改回 `'empty quote'` → B8-27 变红。
- B12（extract-run，六条均在 /tmp 副本实测变红后还原）：speaker 必填回退成 null 容忍 → B12-32 红；promptVersion 不进 configHash → B8-24a/B12-31 红；超时不透传端口 → B12-33 红；v2 prompt 的标签约定行删掉 → B12-31 红；prompt 版本常量留 v1 → B12-31 红；超时缺省改回 8000 → B12-33 红。
- B9-FIX（独立审核 H 的 15 条，均在 /tmp 副本树实测变红后还原，仓库文件零修改）：机判优先写宽（任何键齐全且 different 都改判）→ B9-17 红；请求包去掉 scope → B9-3b/B9-17 红；去掉 I2 近邻严重错误计数 → B9-18 红；裁决指令改动一字 → B9-3b（sha256 钉）红；末位平局仍按 candId 取胜 → B9-2c 红；配对又标注不作废 → B9-4d 红；retries/holdRate 不落盘 → B9-19 红；runJudgeLlm 重排 user 字节 / 裁决文件名不跟随请求包 → B9-3b/B9-6a/B9-20 红；requestHash 不核对 → B9-21 红；goldset 缺项回退内嵌 → B9-22 红；gold-only 场景也写请求包 → B9-23 红；--split 不与 meta 比对 → B9-23 红；合并口径报告无声明 → B9-16/B9-23 红。
- B9（pairing-v2/score-v2，首轮十四条，FIX 轮后十一条仍实测变红、三条原机制被重设计由 B9-FIX 的变异覆盖）：`keyComplete` 恒 true → B9-1b/B9-1d 红；请求包候选按 claim 长度（相似度代理）排序 → B9-3b 红；请求包带上 `decision` 字段 → B9-3b 红；校验放过未知 id → B9-4a 红；候选多 gold 不记 unresolved（只取第一条）→ B9-4b 红；`tieBreakScore` 恒零（不看证据）→ B9-2a/B9-2b/B9-2c 红；part 计 TP → B9-5 红；continuity 恒零 → B9-11 红；FP 触碰对抗 target 被豁免（`badTouch=false`）→ B9-12 红；keyStage 平局候选不占用（仍进盲判）→ B9-2c 红；去掉 run 过滤（恒合并口径）→ B9-15 红。（首轮的「FP 对照未匹配 gold 计严重错误」「gold 多命中 tie-break」「judge 元数据不落盘」三条机制已由 FIX 轮的 H2/H4/H6 重设计并各有新变异钉住。）
- B10b（goldset-v2 语义配对，二十四条均在 /tmp 副本树实测变红后还原，仓库文件零修改）：已确认的 A 条目也送 judge（matchNeeded 去掉过滤）→ B10-7a 红；prepareMatch 自己拼请求包（多带 hint 字段）→ B10-7b 红；judge same 不记 basis=judge → B10-7c 红；part / superset 原子侧方向反 → B10-7c 红；缺裁决当 confirmed（badDecision 分支伪造 same 配对）→ B10-7c 红；tie-break 败者也进 confirmed（duplicates 并进 pairs）→ B10-7d 红；build 默认行为变了（matchJudge 恒存在）→ B10-7e 红；去掉机判 conflict 配对上 judge same 的丢弃 → B10-7f 红；judgeContest 条目又加进 gold（去掉裁决层排除）→ B10-7l/B10-7m 红；affirmedSame 改从 validated.pairs 取（漏掉被竞争淘汰的对）→ B10-7d/B10-7l/B10-7m 红；judge-unmatched 混进 unresolved（去掉 judge-unmatched 分支）→ B10-7n 红；去掉分桶恒等式断言 → B10-7o 红；同族两遍时报告仍写「两个不同模型族」→ B10-7p 红；审核 I 轮：去掉裁决层代表集检查 → B10-3k/B10-7k/B10-7q/B10-7r 红；代表集只看确认对 A 侧条目（漏口 a 复现）→ B10-7q 红；candidate-multi-gold 回到 affirmedSame → B10-7u 红；去掉 index 指纹核对 → B10-7v 红；包装 requestHash 不符不再 bad-decision → B10-7v 红；漏答 no-verdict 记成 judge-unmatched → B10-7y 红；不再解包 {decision:…} → B10-7v/B10-7w/B10-7y 红；paired-and-labeled 的 same 仍进 affirmedSame → B10-7u/B10-7y 红；空串 family / model 校验去掉 → B10-7e 红；包装 model 不符不再抛错 → B10-7w 红；去掉合账的同侧互斥 → B10-7z 红。

改动模拟器后请重跑这四条，确认对应测试仍然失败，再还原。

## 已知的声明式占位与已知局限

B7 v2 已关闭两项（身份不明改用**证据 role** 判定；`redactionOk` 开关移出管线，脱敏/成本闸门归 `pilot/p1a/tools/contract-guards.mjs` 的 `checkCostGate`）。最后一项声明式占位——`decide(id, { objection: … })` 由调用方声明异议能否被正文消解——已在 **B7.4 落地 R4 异议生成器**（`tools/objection.mjs`）后关闭；管线侧仍保证：行 8 在行 1–7 之后、命中即真重入重评、且 generate 出 `relations.supersedes` 落到真相层。

已知局限（r3.4 口径，如实声明；r3.3 起不再为长尾变体加词面规则）：

1. 同义改写的否定会被判疑似丢否定（09 §5）。
2. 语料 gold 无 speaker / predicate / value，speaker 机判、value-conflict、quote-value-mismatch 未被参考集重跑覆盖。
3. gold 的 `negated` 标志内部不一致（06 §1）。
4. 模拟器与真管线在注入以外的词表上仍是两套（注入、建议、否定、完成已共享；撤回、转述在模拟器里未同步），`correct()` 在模拟器里不经矩阵。
5. 真管线不核对「`speechAct=retract` 而引文无撤回式」（参考集的证据约定是指向原陈述）；r3.2 起按状态核对（`status` 必须是 `retracted`）。
6. 问法 / 计划 / 转述 / 建议式都是词面闭集（终审后的完整清单见基线报告 §5 第 10 条，含 `maybe` 收窄的代价、wh 问句的范围、英文纠正目标会选错）：间接问句、不带问号也不带语气词的问法（「你觉得迁移完成了」）、不带问号的主语疑问、`maybe + 动词`、`let's / one option is / 要不就这样吧` 等建议式仍可能放行；裸「确认 / 核实 + 名词」按请求处理（会误拒「确认邮件已发」）；带「计划」的已完成陈述（「计划上线三个功能，现在都已经上线了」）会被拒（09 §5）。
7. 关系与冲突检测依赖 `subject` / `predicate`：语料 gold 的断言没有这两个字段，抽取器给的 `relations` 一律不建立；聊天纠正的目标定位是启发式，目标并列时判 hold，新值非数字的更正不产生纠正候选。

另：`policy.quotaExceeded` 是策略配置项（配额由 policy 决定，不是候选自身的属性），不属于声明式占位，但 P1b 放行前必须由 adr-102 成本闸门真实驱动。

对应审核编号见 [B6 审核报告](../../docs/reviews/v2.0-p1b-tests-2026-11-18/REVIEW.md)（R4/R6/R7/R8 属真实现阶段关闭项）。
