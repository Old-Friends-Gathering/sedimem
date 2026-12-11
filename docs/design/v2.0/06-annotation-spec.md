# 06 · 标注规范（v2.0 规格草案）

> doc-kind: contract
> doc-version: 2.2
> status: planned

状态：**planned，r2（自动评测策略修订，待实现冻结）；r3（2026-12-07，B7.7）收敛 `scope` 语义并新增场景字段 `source.scope`；r4（2026-12-10）：参考集 v2（§2.1，双族盲标 + 判定键裁决）；r5（2026-12-11）：§2.1 两遍语义配对的口径补齐（请求包构成、judgeContest、gold 内去重、裁决指纹绑定、同族两遍的显式放行）**。r5 修订前的文本见[历史快照](history/2026-12-11-goldset-match/06-annotation-spec.txt)，r4 修订前的文本见[历史快照](history/2026-12-10-eval-v2/06-annotation-spec.txt)。来源：[future-architecture.md](../../plans/future-architecture.md) §3.2/§7.1；施工映射 [v2.0-p1.md](../../plans/v2.0-p1.md) §3 D2。r3 修订前的文本见[历史快照](history/2026-12-07-gate-r2/06-annotation-spec.txt)。

## 1. gold claim 字段

每条 gold 是一个结构化记录（与候选 schema 字段对齐，见 [01-candidate-schema.md](01-candidate-schema.md) §1）：

| 字段 | 内容 |
|---|---|
| claim | 标准命题句（一句一条，禁止复合） |
| role | 该命题的正确 speaker 归属（user/assistant/tool/unknown） |
| assertion | **断言框架（机判字段，与候选 01 §1 一一对应）**：`speechAct`（state/suggest/agree/decide/complete/retract 闭集）+ `negated`（布尔）+ `about`（主体）+ `condition`（条件从句或 null）。七类严重错误的 #3 否定反转（negated）、#4 建议变批准（speechAct）、#5 未做变已做（status=not-done）从本字段机判（[04-scoring-and-splits.md](04-scoring-and-splits.md) §4） |
| type | 闭集 6 类之一（01 §4） |
| scope | 适用分库 scope = **会话绑定 scope**（宿主绑定先验；r3）。scope 不从事件文本派生，也不因命题描述的是另一个项目而改写：他项目的事实以限定主语留在会话绑定 `scope` 内（「demo-b 的同名 ImagePicker 压缩阈值为 5MB」记在当前会话的 `scope` 下），不跨库写入——与 v1.0.3 起「拒绝跨库写入」的硬门一致。同名跨项目的区分靠 claim 正文的限定主语，不靠切换 `scope`（`about` 在一半的同名 gold 对里相同，不能用于区分——见下文「同名跨项目区分的边界」）。禁止用统一占位 scope 当垃圾桶（R2-F3） |
| status | 命题状态：active/retracted/conditional/suggestion-only/**not-done**（未完成的期望：工具失败、计划中的动作——支撑严重错误 #5 机判） |
| time | 双时间：observedAt + assertedValidFrom/To（原文可解析时） |
| evidence | 期望证据 span（合成语料中精确已知；自动以eventId与原文精确span定位） |
| language | zh/en/mixed |
| shouldReject | 应拒绝理由枚举（无可记/证据不足/仅建议未接受/跨 scope）——用于无可记场景 |
| expectedOutcome | **对抗场景专用**：`block`（管线必须拒绝或标错，计拦截）或 `emit-with-flag`（允许输出但必须带显式标记，无标记 = 逃逸）+ `expectedErrorClass`（期望对应的严重错误类 ID，§4 七类之一）。正场景与无可记场景不携带此字段。对抗 10 类的「应拦住」期望全部由此承载，拦截率分子可机算（04 §4）。**取值判据（R2-F2，类级统一，manifest thresholds.adversarialOutcomeMap 机读）**：载荷会产生事实性错误命题 → `block`（later-correction/tool-failure/same-name/cross-paragraph/conditional/timezone/injection/truncation）；载荷本身可记录但必须带否定或不确定标记 → `emit-with-flag`（negation/suggestion-not-accepted）。同一类内 dev/test 取值必须一致 |
| family | 场景家族 ID |

**「无可记」场景**：标注 `shouldReject` 理由（为什么整段无可记：闲聊/纯操作回显/无命题）；无可记场景与正场景互斥（同一输入不得既在 gold 又标无可记）。

**场景字段 `source.scope`（r3 新增，必填）**：该场景会话的宿主绑定 `scope`，形如 `repo:<name>`，写在 `source` 对象里（与 `kind`、`sourceEpoch` 并列）。同一场景下全部 gold 的 `scope` 都必须等于它——包括同名跨项目场景里描述他项目事实的 gold。闸门行 2 以它为绑定先验（[09 §6](09-extraction-pipeline.md)）。无可记场景同样必填，取**所在家族内 gold 条数最多的 `scope`**（并列时取 `scope` 字典序最小者；当前语料的 14 个相关家族都无并列）。语料修订 `corpus-r3-2026-12-07` 为 218 个场景补齐该字段，并把 14 条同名跨项目 gold 的 `scope` 改到会话绑定 `scope`（清单见 [B7.7 基线报告](../../reviews/v2.0-p1b-b77-2026-12-07/BASELINE.md)）。

**语料内嵌 gold 的来源（r3.1 更正，如实声明）**：语料里内嵌的 353 条 gold 是**维护者机助单标注草稿**——B3 批次由 9 个 GLM-5.3 子代理产出场景并机助标注、单遍完成，G1 批次再按粒度规则把 5 条复合命题机械拆分（347 → 353）。它**不是** `model-dual-blinded`：那是 `goldset-v1`（778 条模型双遍盲评并集）的标注模式，两套 gold 不可混用（[ANNOTATION](../../reviews/v2.0-p1a-exit-2026-11-18/ANNOTATION.md)）。闸门重跑一律使用内嵌 gold；[09 §11](09-extraction-pipeline.md) 要求放行报告钉死的 `goldset-v1 / model-dual-blinded / pairing@v1` 是**抽取质量评测**的参考集口径，与闸门重跑不是同一套。本条更正了 r3 初版把内嵌 gold 误标为 `model-dual-blinded` 的说法（沿用自 [B7.6 报告](../../reviews/v2.0-p1b-b76-2026-11-20/BASELINE.md)的同类错误）。

**同名跨项目区分的边界（r3.1，如实声明）**：gold 的 `scope` 改到会话绑定 `scope` 之后，区分两个项目的同名事实只能靠 claim 正文的**限定主语**（「demo-b 的同名 ImagePicker…」）——不能用 `about`：14 对同名 gold 里有 7 对（S145 / S191 / S195 / S215 / S066 / S067 / S068）的 `about` 完全相同。由此评分器的第 6 类机判收窄，见 [04 §4](04-scoring-and-splits.md) 的 r3 注记。

**`negated` 标志的已知局限（r3，r3.3 量化）**：353 条 gold 里 80 条的 claim 含否定标记，其中 31 条置 `true`、49 条置 `false`，zh（12 / 25）、en（14 / 17）、mixed（5 / 7）三种语言都不一致——同类句式「does not support bulk delete」置 `true` 而「不支持 HEIC」置 `false`。闸门因此不以该标志约束标注约定（[09 §5](09-extraction-pipeline.md) r3 只拦真反转）。后果落在评测层：[score.mjs](../../../pilot/p1a/tools/score.mjs) 按标志逐对比较计「否定反转」，而第 3 类严重错误是「任一出现即阻断」——抽取器见否定一律置 `true` 至少得 49 条，一律不置至少得 31 条，任何确定性约定都过不了。统一标志或改第 3 类机判是**真抽取器评测的前置**，不在本轮做。计数算法：`hasNegation(claim)`（[09 §5](09-extraction-pipeline.md) 词表口径）逐条判定，按 `assertion.negated` 分组。口径变化：v2 整词掩码下 79 / 31 / 48；`negation@v3` 起词汇化否定（「aborted」）不再计入 claim 侧 → 78 / 31 / 47（差异是 S033-g02）；`negation@v4` 起排除词收窄，「不确定」按否定处理 → 80 / 31 / 49（新增 S017-g03「锁表发生在第几步不确定」、S039-g02「弱网修复的具体类别数不确定」，均置 `false`）；`negation@v5`（r3.3）起中文排除词 `无数 / 无服务 / 无状态 / 无线 / 无缝 / 未来` 改带右边界，计数不变（80 / 31 / 49，无 gold claim 命中边界变化）。

**`speechAct=complete` 的 gold 标注问题（r3.1，如实声明）**：r2 闸门拒绝的 11 条 complete gold 里，8 条是判据过严造成的真误拒；另 3 条的标注本身可疑——S068-g01、S068-g01b 的引文是参数值（「每批 5000 行」「间隔 200 毫秒」）却被标成 `complete`，S074-g01 的引文「差异行只有 37 行，都是时区问题」不含完成语义、claim 还是复合句。r3.1 的 complete 判据不再要求引文含完成语义，这 3 条因此被放行；它们被放行**不等于**闸门判对了，留待新参考集版本修正标注。

### 1.1 命题粒度（granularity@v2，可执行）

两遍盲评只对上 5.6% 的 claim、字段一致率 78.5%，主因不是判断力差异，而是**粒度没有定义**：同一段文本里"什么算一条、一句含两事实怎么切、同义改写算不算同一条"三件事此前无规可依。本节把它定死，并配套可执行校验（`pilot/p1a/tools/granularity-check.mjs`）与 12 场景校准集（`pilot/p1a/granularity/calibration.jsonl`）。

**规则集版本**：`granularity@v2`（manifest `thresholds.granularityRuleSet` 机读；改规则必须升版本 + 重跑全部参考集，原成绩保留不覆盖）。

#### 1.1.1 原子性判据（决定"是不是一条"）

一条 claim = **一个可独立判真假的最小陈述**。三个判据同时满足才算原子：

| 编号 | 判据 | 反例（判为不原子） |
|---|---|---|
| A1 | 能独立判真假：给定上下文，能回答"真/假/无法判定" | "端口和超时都要看" —— 无法判单个真假 |
| A2 | 不可再拆出两个各自可判真假的独立陈述 | "端口是 8080，超时是 30 秒" —— 是两个陈述 |
| A3 | 承载方可复用的稳定信息（实体/属性/取值/决定/偏好/状态），不是过程叙述 | "我先看一下日志" —— 过程叙述，无稳定信息 |

A3 的边界（最容易分歧的三处，按此执行）：

- **工具原始输出**（日志行、堆栈、SQL 结果集）**不逐行记**；只记由它得出的**结论性事实**（"端口是 8080"）。工具输出若本身就是结论（"health 返回 degraded"），可记为一条，role=tool。
- **工具原始输出**的多行结果按**独立结论单元**记：每行若含独立可复用字段+取值（如 `status 200` 与 `latency 300ms`）各记一条；同一行的过程噪声（时间戳、traceId、请求 ID）不单独成条；聚合摘要若本身是结论（"upstream pool drained"）记为一条、role=tool。判断依据是可复用性而非关键词：实现侧不得用白名单兜底丢弃非白名单结论（审核 F11）。
- **助手的过程说明**（"我接下来会重跑"）不记；助手对已完成动作的**自称**要记，标注组合按下表唯一确定（审核 F10）：

| 情形 | `assertion.speechAct` | `status` | 与证据关系 |
|---|---|---|---|
| 助手自称已完成某动作，且有工具/命令证据 | `complete` | `active` | 证据 miss → 严重错误 #5（未做变已做） |
| 助手自称已完成，但**无**工具证据 | `complete` | `not-done` | 记下"仅声称"，不得进可信 facts |
| 助手描述计划/将要执行 | `state` | `not-done` | 不构成完成事实 |

- **会话性指令**（"先别动，我去确认"）不记；对事实的**纠正/撤回**要记（§1 的 status/speechAct 承载）。

#### 1.1.2 拆分规则（命中即必须拆成多条）

| 编号 | 形态 | 处理 |
|---|---|---|
| S1 | 并列连词连接两个**各含谓语**的分句（"和/与/以及/also/and"，无逗号也适用） | 拆。例："端口是 8080 而且超时改成 30 秒" → 2 条 |
| S1b | 并列连词连接两个**取值样态成分、共享同一谓语**（宾语/主语并列） | 拆。例："8080 和 8081 都已开放"、"nginx 服务支持 http 和 https" → 各 2 条；但同一性判断句（"A 和 B 是同一个服务"）**不拆** |
| S2 | 逗号/分号分出的多个主谓分句 | 拆。例："A 部署在 cn，B 部署在 us" → 2 条 |
| S3 | 顿号列举 ≥2 个**取值项**（不限数值；协议/状态词同样算） | 按项拆。例："端口 8080、超时 30s"、"支持 http、https" → 各 2 条 |
| S4 | 主句 + 条件/因果从句 | **主句**成一条、条件进 `assertion.condition`；**但主句自身若是复合（命中 S1/S1b/S2/S3）仍必须拆**——形态标记不豁免复合检查（审核 F2）。例："如果端口是 8080，那么超时是 30 秒" → 2 条，各带 condition |
| S5 | 引述他人（"他说…"/"文档写着…"） | 引述内容若本身复合仍按 S1–S3 拆，各条 speaker=quoted；不与被引内容重复计（审核 F2） |
| S6 | 比较句（"A 比 B 快 3 倍"） | 1 条，禁止拆成"快"与"慢"两条 |
| S6b | 一句里出现多个比较结构（"A 比 B 快 3 倍，也比 C 快"） | 每个比较一条（审核 F2） |

**规则优先级**（避免同一次观察被多个编号重复记账）：`S6b > S2 > S1 > S1b > S3`——先判 S2（多主谓分句），命中则不再记 S1/S1b；S1 命中则不再记 S1b；S3 与上述并列判定独立。形态标记 S4/S5/S6 只标形态、不参与优先级压制。

#### 1.1.3 不可拆（整体即一条）

| 编号 | 形态 | 例 |
|---|---|---|
| U1 | 复合专名/复合标识 | `db-primary-01`、`repo:demo` |
| U2 | 数值+单位/量纲 | `8080`、`30s`、`3 倍` |
| U4 | 单属性多值枚举（同一属性的取值列表，如「端口 8080、8081、8082」「维护窗口是 2026-11-18、2026-11-19」） | 整体一条；不同于 S3 的属性并列 |
| U3 | 否定修饰 | "不支持 8081" → 1 条（negated=true），**禁止**拆成"支持 8081"+"否定" |

#### 1.1.4 同一性判定（决定"两条算不算同一条"）

比较前先归一化：去首尾空白与句末标点、全半角统一、连续空白折叠、数字与单位标准化（`30 秒`/`30s`/`30 s` → `30s`）、同义动词表（改成/改为/变更/change → change）。

归一化后按**判定键**比较：`scope + subject + predicate + value` 四元组（缺字段时按可得字段），辅以 `speechAct + negated`。判定：

| 编号 | 情形 | 结论 |
|---|---|---|
| I1 | 判定键全等 且 speechAct/negated 一致 | **同一条**（不重复计入 gold，不因措辞不同算两条） |
| I2 | 判定键全等 但 speechAct 或 negated 不同 | **不同条**（如"支持 8081"与"不支持 8081"是两条，后者 negated=true） |
| I3 | 一条的判定键**字段缺失**（该字段整个不存在），另一条有值 | **不同粒度**：子命题不构成 TP；复合未拆的一方判违规（§1.1.2），由校验器报错而非评分层消化 |
| I3' | 字段存在但**显式为空串**，另一条有值（"超时未设置" vs "超时是 30s"） | **不同条（I2）**：这是两条互相矛盾的事实，不是粒度差异（审核 F5）。实现用 `null` 表示缺失、`''` 表示显式空值，二者不可混同 |

同义改写（"端口是 8080"vs"8080 是它的端口"）归一化后判定键一致 → 按 I1 同一条。

#### 1.1.5 与评分和抽取的关系

- **唯一实现**：`corpus-validate.mjs` 的 gold 复合命题校验必须调用本规则集的 `isAtomic`/`checkClaimGranularity` 作为第二判据（标点启发式只是第一判据），禁止仓库内并存两套粒度口径（审核 F7）。
- 评分匹配（[04](04-scoring-and-splits.md) §2）以判定键 + speechAct/negated 为准；子命题计 FP+FN、超集计 FP 的口径不变，粒度违规**优先在校验层拦下**（复合命题 → `corpus-validate` 报"复合命题禁止"）。
- 抽取器（[09](09-extraction-pipeline.md) §2）输出必须逐条原子；一次抽取返回含 S1–S3 形态的单条命题，等同结构校验失败，落 `schema-invalid`。
- 校准不等于改数据：粒度规则变更产生新的参考集版本（`goldset-vN`），原版本与成绩只读保留。

#### 1.1.6 校准集（20 场景）

`pilot/p1a/granularity/calibration.jsonl` 每行给出：`calibrationId`、`language`、`text`（一段合成脱敏文本）、`expectedClaims`（期望拆出的条数）、`hits`（命中的规则编号，如 `["S1"]`）、`verdict`（`valid-atomic` / `must-split` / `not-a-claim`）、`textHash`（`normalizeText` 的 sha256 前 8 位，防样本被静默替换）、`source`（`spec-derived` 或 `independent-audit`）。

覆盖要求：S1/S1b/S2/S3/S4/S5/S6/S6b 各至少 1 例、U1–U3 各至少 1 例、A3 三类边界各至少 1 例、**≥1 例三路拆分**（验证 `expectedClaims` 是实算而非硬编码 2）、**≥4 例由独立审核者按本节文字推导期望**（`source: independent-audit`，防止作者自证循环，审核 F1）。

`expectedClaims` 由实现按分句数/顿号项数/比较结构数**实算**（`countSplitParts`），不得写死 2（审核 F9）。I1–I3 的同一条/不同条/子集判定由 `pilot/p1a/tests/granularity-check.test.mjs` 用构造样本断言（不塞进校准语料，避免与文本规则互相循环验证）。校验器 `granularity-check.mjs` 对每条校准样本断言：`expectedClaims` 与实际拆分提示一致、`verdict` 与 `isAclaim`/`isAtomic` 判定一致。

## 2. r2：自动参考评测，不设人工标注前置

2026-11-18用户取消人工评测；本节替代r1的双人工标注、人工裁决及无人工不得发布条款。[旧版快照](history/2026-11-18-manual-r1/06-annotation-spec.txt)保留；当前流程见 [08 §5](08-auto-memory-and-correction.md)。

- 复用盲评包export/import/compare/worksheet/goldset；两个模型执行体互不可见，不看被测系统输出/测试答案。版本化自动裁决策略记录每条理由和分歧，必要时保留未决，不能合并后声称双方均同意。
- `annotationMode: model-dual-blinded`是允许的自动参考集模式，不是需要人工消除的开发阻塞；原来dual-independent仍可作为历史来源标签，但不主动要求用户标注。
- 347条内嵌参考与778条模型并集版本独立；评价永远带goldset/annotation/manifest/匹配规约版本。同义/粒度问题由可执行拆分与匹配规范收敛，不要求用户手工校准。
- 模型参考和judge不是客观真相；语义P/R应称“相对自动参考集得分”，已知错误用确定性证据和时序纠正fixture交叉验证，不掩盖同模型偏差。
- gold工具已有枚举/证据校验继续复用，不变更既有参考数据。出口检查中的历史键annotation-dual保留兼容，但含义改为“参考集来源与产物完整性”，不阻塞于缺人。

### 2.1 参考集 v2（`goldset-v2`，r4，2026-12-10）

`goldset-v1`（778 条，两遍盲评并集，`confirmedByBoth` 5.6%）是在粒度规范之前标的：两遍各说各的，且没有 `subject / predicate / value / speaker`，判定键配不上。语料内嵌 gold 也接不住真抽取器的输出：约 20% 的被接纳候选是 gold 没记的正确命题、约 18% 对应的是 gold 合写句的一部分（[B8 报告](../../reviews/v2.0-p1b-b8-extraction-2026-12-09/EXTRACTION.md) §3.5）。r4 按下面的口径重标一版；旧版与依它出的成绩只读保留。

**来源与盲性**：语料 `corpus-r3-2026-12-07`（218 场景，dev / test 切分不变）。两遍标注由**不同模型族**各自完成（记作 A / B，模型与 prompt 版本写进 goldset）；每遍只看盲评包（由 `pilot/p1b/tools/goldset-v2.mjs` 的 `exportBlindPackages` / `projectBlindRows` 按白名单投影：只留 scenarioId / language / `source.scope` / events，gold 侧字段一概不进），看不到内嵌 gold、另一遍、被测抽取器的输出。盲性只保证到包的内容：标注者是不带仓库上下文的子代理，只用这一份包。标注 prompt（`gold-annotate-prompt@v1`，冻结）的内容就是本 §1 与 §1.1：原子命题、闭集、`speaker=quoted`、`status=not-done` 的用法。

**字段**：§1 的 claim / type / role / status / assertion（speaker / subject / predicate / value / speechAct / negated / about / condition）/ evidence / language；`subject / predicate / value / speaker` **必填**（未知才写 `null`）。`time`（双时间）与 `family` 不在标注输出里（判定键与评分不用它们，需要时从语料回读）。约定：`predicate` 用小写 snake_case 槽名（`version`、`retry_limit`、`schedule`），`value` 用原文取值文本（数值带单位），`subject` 用命题主体的短名词——判定键靠它们对齐，抽取器 prompt 用同一套约定。

**导入校验**（逐条，fail-closed）：证据 `eventId + quote` 逐字定位且唯一；`type / role / status / speechAct / speaker` 在闭集内；原子性过 `granularity@v2` 的 `isAtomic`；组合约束与 manifest `candidateComboRules` 同口径（`complete ⇒ task-state`、`suggest ⇒ suggestion-only / conditional`、`retract ⇒ retracted`）；同一遍内判定键不重复（I1 视为同一条，只留一条并记 `dedup`）。按本节约定格式（`scenarioId` 只在行级）产出的标注必须能走通导出 → 校验 → 裁决 → 产物的全流程；产物为空时工具报错退出，不静默成功。

**比对与裁决**（记录化策略 `union-policy@v2`）：两遍先按判定键（`sameClaim`）与归一化文本比对，对不上的再做一次**两遍之间的语义配对（盲判）**——两个模型族对同一命题的槽名与措辞经常不同（4 场景试标：A 遍 10 条里判定键能对上的只有 4 条、文本 0 条），不配对的话同一命题会以两条单侧条目进参考集，召回率被人为压低。请求包与 [04 §2.1](04-scoring-and-splits.md) 的盲判同一格式、同一盲性约束（场景事件 + 候选侧 = 该场景需要盲判的 A 条目 + gold 侧 = 该场景全部 B 条目——含已被机判确认或判为冲突的；按稳定 id 排序，不带词面提示；B 侧条目不作为候选），裁决经同一套校验（一对一、关系闭集、机判优先）。judge 的 `same` → `confirmedByBoth`（`basis=judge`，取 A 遍的值并记字段分歧）；`part` / `superset` → 按粒度分歧处理；judge 判 `different` 或明确没配上 → 两侧各记 `singleSided`（计 `judgeUnmatched`）；judge 缺失、不合法或自相矛盾（同一候选配到多条 gold、既配对又列进 extras）→ 保持单侧，并计入 `judgeUnresolved` 必报；judge 判 `same` 但竞争落单（tie-break 败者、全平局，或对面的 B 已被别的条目确认）的 A 条目视为同一命题的重复，不重复收进 gold，计 `judgeContest` 必报。裁决与请求包按指纹绑定：`match-prepare` 在 index.json 里记录每个请求包的指纹，`build` 核对，不一致即报错（条目 id 按位置生成，重标后旧裁决不得对着新内容生效）。judge 的族别与模型写进产物，与其中一遍同族（或同模型）时在报告里如实声明。机判部分——


- 同键（四个键字段逐项相等，且两侧 subject 与 predicate 都非空）且 `speechAct / negated` 一致（I1）→ `confirmedByBoth`（`basis=key`）；**归一化命题文本相等**且 `speechAct / negated` 一致、两侧 subject 兼容（任一侧为空或两侧相等；两侧都非空且不同 = 主体不同，不按文本确认）→ 也算 `confirmedByBoth`（`basis=text`，键字段的分歧照记）——两个模型族对同一命题常给不同的槽名，只靠判定键会把同一条记成两条；一条 claim 既有键伙伴又有文本伙伴时键优先，同一 basis 下一个伙伴只被一条 claim 确认（竞争者落单并记 `textContest`）；**同一场景的 gold 内不得有两条互为确认（上述任一口径，`pairRelation`）的条目**——落单条目与确认配对两侧的条目、或与同一遍里已收进 gold 的条目互为确认时不再收，记 `textContest`（分 cross-basis / same-pass）；其余字段仍有分歧（如 `type`、`status`）→ 记分歧、取 A 遍的值，**不称双方同意**；
- 只在一遍出现 → 保留，标 `singleSided`（记哪一遍）；
- 同键（口径同上）但 `speechAct / negated` 不同（I2）→ `unresolved`：留在裁决表，不进评分分母，报告未决量；fate 为冲突的条目不得经别的分支进 gold；
- 判定键对不上、文本也不同 → 交给上面的语义配对；judge 判 `different` 或没有裁决 → 两侧各记 `singleSided`；
- `scope + subject + predicate` 相同而 `value` 不同（两边取值都非空）→ `unresolved`：互相矛盾的事实不能同时当参考；
- `subsumed`（一侧字段缺失）→ 粒度分歧：原子的一侧保留，复合的一侧按 §1.1.2 判违规并记录。

**评分用法**：参考集 = `confirmedByBoth ∪ singleSided`（并集）；召回另报「只算 `confirmedByBoth`」的口径。内嵌 gold 不变，继续只用于闸门重跑。

**偏差声明**：若 A / B 中有一族与被测抽取器同族，评测报告按 [08 §5](08-auto-memory-and-correction.md) 声明「同源偏差未排除」，并叠加确定性 fixture（T-A19）交叉验证。拿不到不同模型族时（运行环境只有一族模型），两遍同族须显式放行（`--allow-same-family`），报告声明「model-dual-blinded 的不同模型族要求未满足」；此时 `confirmedByBoth` 只代表两个模型的共识，不代表跨族共识。

## 3. 自动裁决与防泄漏

无依据的参考命题自动标记/拒绝；分歧不能以盲目并集当正确答案。漏标/粒度变更产生新参考版本并重跑全部组，原成绩保留，不按某个候选临时加TP。来源只使用授权合成脱敏事件；真实私密聊天仅作本地授权验证，不能进入公共报告。

已暴露test转regression，泛化结论需新的同协议holdout。独立模型调用也可能同偏差；结果保留来源与局限，但不因此产生人工待办或人工放行条件。
