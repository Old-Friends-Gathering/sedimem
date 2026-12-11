# v2.0 规格包（规划）

> doc-kind: contract
> doc-version: 2.0
> status: planned

本目录是 **v2.0 目标契约的规格暂存区**：全部文件 planned，不是 v1.4 现行行为；冻结与 CURRENT 切换时按 [docs/11](../../11-doc-governance.md)「规划契约暂存区」条款同步进现行契约文档。上位权威：[future-architecture.md](../../plans/future-architecture.md)；施工计划：[v2.0-p1.md](../../plans/v2.0-p1.md)。

## 当前策略修订 r2（2026-11-18）

用户明确取消人工复核/人工标注前置。当前权威：[08自动记忆与历史纠正](08-auto-memory-and-correction.md)。默认自动接纳、按聊天证据纠正；不自动提升来源trust，不要求手工promote才能使用结构化记忆。

下面九项冻结表是**r1已交付资产记录**，不是r2实现放行。受影响的1a/1b/5/8及评测流程须按08补自动接纳/纠正保护测试并重冻结；其他资产复用。取消人工前置不抹去旧标注来源限制，也不放宽数值/安全阈值。

## 闸门口径修订 r3（2026-12-07）

参考集重跑逐条核对 `rulesHit` 后修订四项口径：`temporal-drift` 只查完成类命题的真实时间矛盾，不再把「晚于证据时间的未来计划」当异议（[09 §5](09-extraction-pipeline.md) r3）；`negated` 机判升三条只拦真反转的判据（词表 r3.2 为 `negation@v4`），`negated=false` 而正文自带否定归标注约定问题（[06 §1](06-annotation-spec.md) 已声明该标志的内部不一致）；`complete` 认 role=user 的陈述式完成，助手自称完成仍拦；矩阵行 2 改为来源 `scope` 绑定判定（未绑定 fail-closed），移除与 09 §7「允许并存」冲突的同名跨项目规则。重跑结果与残余清单见 [B7.7 基线报告](../../reviews/v2.0-p1b-b77-2026-12-07/BASELINE.md)。

**r3.1（独立对抗审核修订，2026-12-07）**：词表升 `negation@v3`（弯撇号否定、带边界排除、词汇化否定不计入 claim 侧），疑问判据与完成式护栏重写；候选自带 `relations` 逐条校验、更正必须绑定证据、提交必带 CAS 且写前复核。

**r3.2（独立对抗审核 R2 修订，2026-12-07）**：词表升 `negation@v4`（排除词加边界、拿掉掩掉真否定的整词排除、对照否定 / 数值更正的作用域豁免）；疑问判据 v4（问号即疑问、按句按小句）；转述与计划护栏按小句 / 按句；撤回按状态核对。管线层：关系校验在缺 `subject` / `predicate` 时不建立、取代链只指向当前有效记录、提交核对决策时刻的版本、聊天纠正的目标定位改按极大公共子串计分；策略版本升 `policy:auto-memory-r2/3`。重跑 accept 344 / hold 0 / reject 9（regression）。

**r3.3（独立对抗审核 R3 修订，2026-12-07）**：关掉 r3.2 的回退与可利用面、不加新词面规则——数值更正豁免改为「claim 不含被否定的数字」；计划护栏按小句与计划动词的完成态；六个整词排除加右边界；建议式与疑问判据收窄；管线层提交改为单次重评、对外 `ingest` 不透传内部开关、纠正目标并列判 hold。策略版本升 `policy:auto-memory-r2/4`。重跑数字不变。

**r3.4（独立对抗审核 R4 终审修订，2026-12-07）**：关掉 r3.3 引入的四处回退——英文转述允许来源名词前带修饰语（代词开头的小句仍不算）、英文强计划词不被同小句的完成态抵消、被否定的数字集合在转折词处截断、提交把关系目标复查前置并禁止把纠正降级成新事实。不新增词面规则；判据与策略版本不变。

## 评测口径修订 r3 / r4（2026-12-10）

B8 真抽取器评测（[报告](../../reviews/v2.0-p1b-b8-extraction-2026-12-09/EXTRACTION.md)）测出：逐字配对（`pairing@v1`）下真抽取器的 P/R 恒在个位数，测的是措辞不是命题；`goldset-v1` 与语料内嵌 gold 都缺判定键字段，接不住真抽取器的输出。维护者裁决后做一次版本化修订（维护者 2026-12-10 裁决「配对口径 v2 与参考集 v2 一起做」）：

- [04 §2.1](04-scoring-and-splits.md)：`pairing@v2` = 判定键（唯一实现 `sameClaim`）→ 盲判（记录化模型 judge，输入不带词面提示）→ 保守兜底；`type` 不进同一性，另报一致率；七类严重错误只对 TP 对机判。
- [06 §2.1](06-annotation-spec.md)：`goldset-v2` = 双族盲标 + 判定键裁决（`union-policy@v2`），`subject / predicate / value / speaker` 必填。
- [05](05-threshold-manifest.md)：P / R 数值阈值不变；新增配对规约、参考集版本两行与一节描述性指标（不设阈值）。
- [09 §11](09-extraction-pipeline.md)：放行报告钉死的版本从 v1 换到 v2；v2 冻结后 P1b 期间不再更换。

v1 的全部资产（`pairing@v1` 评分器与保护测试、`goldset-v1`、依它们出的报告）保留只读，成绩不重算。修订前的规格文本见[历史快照](history/2026-12-10-eval-v2/README.txt)。

**r5（2026-12-11，参考集 v2 两遍语义配对）**：两遍条目先按判定键与归一化文本比对，对不上的再做两遍之间的语义配对（盲判：`goldset-v2.mjs match-prepare` → 裁决 → `build --match-decisions`）。[06 §2.1](06-annotation-spec.md) 补齐口径——请求包构成（候选侧 = 需要盲判的 A 条目，gold 侧 = 该场景全部 B 条目）、`judgeUnmatched` 与 `judgeUnresolved` 分开报、`judgeContest`（judge 判 same 但竞争落单的 A 条目不重复进 gold）、同一场景 gold 内不得有两条互为确认的条目、裁决与请求包按指纹绑定、拿不到不同模型族时两遍同族的显式放行。运行环境的模型族限制与维护者裁决（接受全 GLM 并声明同源偏差）记在[计划文档](../../plans/v2.0-p1.md) §7 的 B10 / B11 行。修订前的文本见[历史快照](history/2026-12-11-goldset-match/README.txt)。

**r5（2026-12-11，B12 闸门与抽取修订；[09](09-extraction-pipeline.md) §2 / §5 / §6）**：B8 真抽取器评测与 [B11 前半](../../reviews/v2.0-p1b-b11-eval-v2-2026-12-11/EVALUATION.md)在真实输出上确认了四处闸门误拒真命题，据此修订——§6 行 6 的**冲突对象**收窄（被撤回的旧说法、未获接受的建议、否定式对肯定式、语气不同、一侧取值缺失都不再算冲突，排除原因留稳定代码；判定是唯一实现）；§6 行 3 的注入检查覆盖**证据所在事件的完整文本**；§5 R4 的 `quote-value-mismatch` 比较前归一中文数字与时刻；§2 抽取 prompt 升 `extract-prompt@v2`（标签与 [06](06-annotation-spec.md) 对齐、更正句的标法、`negated` 的用法、输入里的指令不当事实、相对日期带条件）并补 speaker 必填与更长的端口超时。策略版本随之升 `policy:auto-memory-r2/5`，决策矩阵的任何改动都按 §6 末条做版本化 diff 与回归。不新增词面特判、不给否定词表加词。修订前的文本见[历史快照](history/2026-12-11-b12-r5/README.txt)。

## 索引

| 文件 | 冻结决策（计划 §2） | 内容 |
|---|---|---|
| [01-candidate-schema.md](01-candidate-schema.md) | 1a 候选状态机 / 1b 幂等协议 / 3 双时间 / 4 kind 映射 | 候选对象、状态机、幂等五元组、CAS、失败枚举、闭集类型 |
| [02-evidence-and-deletion.md](02-evidence-and-deletion.md) | 2 证据范围与删除语义 | 规范化算法、sourceEpoch、stale、删除动作表、数据级回滚 |
| [03-trust-promotion.md](03-trust-promotion.md) | 5 来源信任 r2 | 自动接纳不提权，T2结构化陈述可用；待r2冻结 |
| [04-scoring-and-splits.md](04-scoring-and-splits.md) | 8 测试切分与打分规约 | 家族切分、TP/FP/FN、六硬规则、七类严重错误、防泄漏 |
| [05-threshold-manifest.md](05-threshold-manifest.md) | 8（数字部分） | 阈值清单与变更协议；机读镜像见 pilot/p1a/config/eval-manifest.json |
| [06-annotation-spec.md](06-annotation-spec.md) | D2 标注规范 | 参考字段、自动盲评/裁决、来源声明、防泄漏（r2）；r3 新增场景字段 `source.scope`（会话绑定 scope，必填，全部 gold 的 scope 必须等于它）并声明 `negated` 标志的已知局限 |
| [07-benefits-observability.md](07-benefits-observability.md) | P1b/P1c 新增范围（非原九项冻结） | 收益看板、任务对照、报告导出、token/净成本/质量口径；planned，未实现 |
| [08-auto-memory-and-correction.md](08-auto-memory-and-correction.md) | 用户修订r2，替代人工前置 | 自动沉淀/聊天纠正/自动评测；planned，尚未实现生产管线 |
| [09-extraction-pipeline.md](09-extraction-pipeline.md) | P1b 施工（r2） | 阶段 R0–R8、自动决策矩阵、聊天纠正规则、恢复与幂等、r2 保护测试 T-A1..T-A16、P1b 放行条件；r3 修订四项口径：temporal-drift 只查真矛盾、negation@v3 只抓真反转、complete 认用户陈述式、行 2 来源 scope 绑定判定 |
| [adr-101-tokenizer.md](adr-101-tokenizer.md) | 6 tokenizer | DeepSeek 计数 + 生成模型声明；zai 查证记录 |
| [adr-102-cost-quota.md](adr-102-cost-quota.md) | 7 成本/容量上限 | 闸门、额度项、出站安全、配置就绪验收 |

机读阈值：`pilot/p1a/config/eval-manifest.json`（manifestVersion 12，2026-12-11 冻结）。v12 变更：`thresholds.gateBaseline` 的管线与策略版本随 B12 闸门 r5 更新（`pipeline@b12-gate-r5` / `policy:auto-memory-r2/5`），重跑数字与 v11 逐位相同（344 / 0 / 9）；阈值数值未变。v11 变更：新增 `thresholds.pairingRuleSet`（`judgement-key+blind-judge@v2`）、`thresholds.goldset`（`goldset-v2`，双族盲标）、`thresholds.reportedMetrics`（描述性、不设阈值）；阈值数值未变。v10 变更：工具版本 b7.7-gate-r3.4，其余与 v9 相同。v9 变更：词表 negation@v5、策略版本 auto-memory-r2/4、工具版本 b7.7-gate-r3.3，重跑结果与 v8 相同；阈值数值未变。v8 变更：`thresholds.assertionLexicon` 升 negation@v4，`thresholds.gateBaseline` 更新为 r3.2 闸门重跑结果（344 / 0 / 9，`policy:auto-memory-r2/3`）并仍标 `regression`；阈值数值未变。v7 变更：新增 `thresholds.assertionLexicon`（negation@v3，唯一实现 assertion-checks.mjs）；`thresholds.gateBaseline` 更新为 r3 闸门重跑基线并标注 `regression`（test 集已暴露，不得当作泛化结论）；语料修订 `corpus-r3-2026-12-07`（218 场景补 `source.scope`，14 条同名跨项目 gold 改到会话绑定 scope）——阈值数值均未变。

## r1九项冻结核验表（对齐计划 §2）

| # | 冻结决策 | 规格/ADR | 冻结证据 | 状态 |
|---|---|---|---|---|
| 1a | 候选状态机 | [01](01-candidate-schema.md) §2 | [01 §2](01-candidate-schema.md) + [protocol-sim.test.mjs](../../../pilot/p1a/tests/protocol-sim.test.mjs)（状态机非法迁移/终态用例） | frozen（2026-11-18） |
| 1b | 幂等协议 | [01](01-candidate-schema.md) §3 | [01 §3](01-candidate-schema.md) + [protocol-sim.test.mjs](../../../pilot/p1a/tests/protocol-sim.test.mjs)（同输入重放 noop / CAS 冲突 / 收据重放） | frozen（2026-11-18） |
| 2 | 证据范围与删除语义 | [02](02-evidence-and-deletion.md) | [02](02-evidence-and-deletion.md) + [corpus-validate.test.mjs](../../../pilot/p1a/tests/corpus-validate.test.mjs)（span 解析/PII/quote 唯一） | frozen（2026-11-18） |
| 3 | 双时间字段 | [01](01-candidate-schema.md) §5 | [01 §5](01-candidate-schema.md) + [contract-guards.test.mjs](../../../pilot/p1a/tests/contract-guards.test.mjs)（双时间守卫：asserted* 不得作系统区间、asOf 穿越反例） | frozen（2026-11-18） |
| 4 | kind 映射（闭集 6 类） | [01](01-candidate-schema.md) §4 | [01 §4](01-candidate-schema.md) + [corpus-validate.test.mjs](../../../pilot/p1a/tests/corpus-validate.test.mjs)（闭集枚举校验） | frozen（2026-11-18） |
| 5 | 信任提升路径 | [03](03-trust-promotion.md) | [03](03-trust-promotion.md) + [protocol-sim.test.mjs](../../../pilot/p1a/tests/protocol-sim.test.mjs)（真相层 trust 恒 T2） | frozen（2026-11-18） |
| 6 | tokenizer | [adr-101](adr-101-tokenizer.md) | [adr-101](adr-101-tokenizer.md)（accepted）+ [contract-guards.test.mjs](../../../pilot/p1a/tests/contract-guards.test.mjs)（计数快照：同输入同计数 + TOKENIZER_DECLARATION）+ [v2.0-p1.md §6](../../plans/v2.0-p1.md) 查证记录 | frozen（2026-11-18） |
| 7 | 成本/容量上限 | [adr-102](adr-102-cost-quota.md) | [adr-102](adr-102-cost-quota.md)（accepted）+ [contract-guards.test.mjs](../../../pilot/p1a/tests/contract-guards.test.mjs)（闸门：无配置拒绝发起 / 超上限显式停机）+ [eval-manifest.json](../../../pilot/p1a/config/eval-manifest.json) | frozen（2026-11-18） |
| 8 | 测试切分与打分规约 | [04](04-scoring-and-splits.md) + [05](05-threshold-manifest.md) | [04](04-scoring-and-splits.md) + [05](05-threshold-manifest.md) + [score.test.mjs](../../../pilot/p1a/tests/score.test.mjs) + [split-corpus.test.mjs](../../../pilot/p1a/tests/split-corpus.test.mjs) | frozen（2026-11-18）；r3 修订（2026-12-10）：04 §2.1 配对口径 v2、05 新增三行，v1 资产保留 |

出口核验：`node pilot/p1a/tools/exit-check.mjs .`只检查r1资产完整性、语料及参考产物；annotation-dual保留历史键名，模型参考模式允许通过但必须标来源，缺产物才pending，不等人工标注。工具ok不代表r2实现/质量通过。

## 冻结说明（2026-11-18）

- **冻结日期**：2026-11-18（九项全部 frozen，见上表逐行状态）。
- **冻结前置 = 保护测试绿**，实测：pilot 测试 79/79 绿（`pilot/p1a/tests/` 下 protocol-sim、corpus-validate、baseline-runner、score、review、split-corpus、annotation-pass 七个文件）；exit 语料校验 0 errors（218 场景 / 353 gold（G1 粒度拆分后） / split 校验通过）；门禁 quality 15/15 + security 9/9 + docs-drift 无 finding。设计审核 R1/R2/R3 三轮通过（[REVIEW.md](../../reviews/v2.0-design-spec-2026-11-18/REVIEW.md)）。
- **冻结 ≠ 实现完成**：P1b 起按本规格包实现；任何规格修订须出新版本并保留旧版（[docs/11](../../11-doc-governance.md) 规划契约暂存区条款）。
- **历史r1说明**：当时要求人工标注；该要求现已由用户取消，旧产物保留原annotationMode，不能冒充人工真值。

## 2026-11-18 收益展示增补与当前限制

规格07是用户新授权的后续交付范围，**未冻结**，不修改九项冻结或manifest。P1a已有runner/score/基线复用；P1b采集、P1c看板/对照/报告待开发。

最新出口实跑：9✅+1⚠️，标注为`model-dual-blinded`（[执行证据](../../reviews/v2.0-p1a-exit-2026-11-18/ANNOTATION.md)），不是`dual-independent`；r2不再等待人工标注/复核。两套gold版本不可混用，自动粒度规范与聊天纠正测试待补；不宣称人工gold或客观真实准确率。
