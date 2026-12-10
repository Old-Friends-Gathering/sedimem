# 04 · 测试切分与打分规约（v2.0 规格草案）

> doc-kind: contract
> doc-version: 2.0
> status: planned

状态：**planned，r2：取消人工匹配/裁决前置；r3（2026-12-10）：配对口径 v2（§2.1，判定键 + 盲判）**。[r1快照](history/2026-11-18-manual-r1/04-scoring-and-splits.txt)保留；自动规则以[08](08-auto-memory-and-correction.md)为准。来源：[future-architecture.md](../../plans/future-architecture.md) §7.1/§7.2；施工映射 [v2.0-p1.md](../../plans/v2.0-p1.md) §2 冻结决策 8、§3 D2（标注规范并入或独立见 [06-annotation-spec.md](06-annotation-spec.md)）。阈值数字一律以 [05-threshold-manifest.md](05-threshold-manifest.md) 为准，本文只定**口径**。

## 1. 场景家族切分（冻结决策 8）

- 语料按**场景家族**（同一真实任务的不同变体）组织；家族是切分与 bootstrap 的最小聚类单位。
- dev/test 按家族切分：**同家族成员不跨集合**（近重复不跨集）；test 家族与 dev 家族互斥。
- 切分确定性：给定语料版本号，切分结果唯一可复现（种子 + 排序规则写进 manifest）；语料任何变更 = 新版本号 = 重新切分并报告 diff。

## 2. TP/FP/FN 一对一计分

| 判定 | 规则 |
|---|---|
| TP | 候选 claim 与 gold claim 一对一匹配（同实体+同命题+同断言框架）；**同一 gold 只计一次 TP** |
| FP | 匹配不到任何 gold 的候选；同一 gold 的**额外重复候选**也计 FP（一对一纪律） |
| FN | 范围内 gold 因被过滤/拒绝/`evidence-unsupported` 漏掉 → 计 FN（**不是**从分母剔除）；gold 本身错漏见 §4 漏标流程 |

- 匹配是 claim 级不是场景级：一个场景内多条 gold 分别配对。
- precision = TP/(TP+FP)；recall = TP/(TP+FN)。

**匹配裁决与 tie-break**：

1. 一对一匹配由**冻结的自动匹配规约与记录化模型judge**（对照 [06-annotation-spec.md](06-annotation-spec.md) §1 gold 与候选输出逐对判定），裁决记录随参考集/匹配器版本化存档；无人工前置，未决配对按保守FP/FN记录，不悄悄忽略。
2. **tie-break**：同一 gold 命中多个候选时，「证据更完整者优先」——evidence 覆盖 span 更完整、quote 与 gold 引文一致性更高者得 TP，其余按重复候选计 FP；仍无法区分 → 该 gold 计 FN、全部相关候选计 FP（保守计分，宁可低报）。
3. **子/超集命题计分**：候选是 gold 的子命题（信息缺失）→ 不计 TP，gold 计 FN、该候选计 FP；候选是超集（复合命题）→ 本应被 01 schema 校验拒绝，若逃逸到评分层计 FP；两种情形都在裁决记录中标注子/超集类型。判定的判定键与同一性口径见 [06 §1.1.4](06-annotation-spec.md)（`granularity@v2`）：判定键全等且 speechAct/negated 一致才算同一条，措辞不同的同义改写**不重复计分**。

**mixed 语言归组**：`language: mixed` 场景的成绩**同时计入 zh 与 en 两组**（保守口径：两组都必须独立达标，mixed 不允许成为任一组的盲区）；语料配额计数中 mixed 另算、不占中英各 ≥40 的名额（与 manifest 口径一致）。

**零输出**：场景零输出（无任何候选）时，该场景 precision **未定义**，聚合口径整体按「未定义且不通过」处理——**禁止**把零输出场景记成 precision=100% 或从分母剔除。

### 2.1 配对口径 v2（`pairing@v2`，r3，2026-12-10）

r2 留下的机器口径（`pairing@v1`，`first-exact-match; substring=FP+FN`）把「最终裁决交复核层」留成了空位：它比的是**归一化后的命题字符串**，不是 §2 表里的「同实体 + 同命题 + 同断言框架」。真抽取器在它下面 P 3.26% / R 5.80%，而同一批输出里 88%–98% 的 gold 证据事件都被说到了（[B8 报告](../../reviews/v2.0-p1b-b8-extraction-2026-12-09/EXTRACTION.md) §3）——测的是措辞，不是命题。r3 把 §2 的匹配落成可执行、有记录的三级流程；v1 的历史成绩不重算、不覆盖，v2 报告另附同一批候选的 v1 结果作连续性对照。（修订前的 §2 文本见[历史快照](history/2026-12-10-eval-v2/04-scoring-and-splits.txt)。）

**流程（每个场景内，一对一）：**

1. **判定键（机判）**：候选与 gold 按 [06 §1.1.4](06-annotation-spec.md) 的判定键比较，唯一实现是 `pilot/p1a/tools/granularity-check.mjs` 的 `sameClaim`（`scope + subject + predicate + value`，辅以 `speechAct + negated`）。`same`（I1）→ 配对成功。任一侧判定键字段缺失（`null`）时不判成功，交给第 2 级。
2. **盲判（记录化模型 judge）**：第 1 级没配上的 gold 与候选，整场景一次性交给 judge。输入 = 场景事件（role + text）+ 未配对 gold 与未配对候选的命题字段（claim / type / status / role / scope / assertion / 证据引文；gold 带 goldId、候选带 candId）。**输入里不得有任何词面相似度、配对建议或「最近 gold」提示；gold 与候选各按稳定 id 排序**；候选的闸门内部字段（决策理由、命中规则、异议类型）不进输入。judge 对每一对给出关系：`same` / `part`（候选是 gold 的子命题）/ `superset`（候选是复合命题，含 gold）/ `different`，并给每条未匹配候选一个标注：`extra-supported`（正确且可记，参考集漏标）/ `extra-trivial`（正确但不可记或琐碎）/ `wrong`（原文无依据、与原文矛盾、角色或时间错）。judge 的 prompt 版本、模型、原始输入输出全部随评分产物留档。
   **机判优先于盲判**：两侧判定键**逐项相等**（含 scope）的配对，能走到这一级的只可能是 I2（同键但语气或否定不同——同键且一致的已在第 1 级配走）；judge 对它给出 `same` 与机判矛盾，不成立：按 `different` 计，并计入 `judgeOverridden`（必报，反映 judge 把否定式或语气不同的命题配成同一条的次数）。键文本不同的配对，judge 说了算。judge 判「同一」时不看 `status`（status 不进同一性，见下）。
3. **兜底（保守）**：judge 缺失、出错、输出不合法或自相矛盾（同一候选配多条 gold、已配对的候选又被标注、关系不在闭集）→ 涉及的 gold 计 FN、候选计 FP，并计入 `unresolved` 必报项；不得静默忽略，重试次数写进产物。

**计分**：`same` → TP；`part` → 候选 FP + gold FN（标注 `part`）；`superset` → 候选 FP、gold FN（标注 `superset`）；`different` → gold FN、候选 FP。tie-break 仍按本节第 2 条（证据覆盖 gold 证据事件的多少，再看引文与 gold 引文的重合长度；盲判级先按关系 `same > part > superset`，同级再比证据）；只有严格更优才取胜，仍分不出 → 该 gold FN、相关候选全部 FP。

**`type` 不进同一性**（与 06 §1.1.4 的判定键一致）：TP 对里候选与 gold 的 `type`、`status` 是否相同，作为描述性指标必报（`typeAgreement` / `statusAgreement`，分母 = TP 对数）。本轮**不设阈值**——要让它成为门槛，须按 [05 §1](05-threshold-manifest.md) 先把数字冻结进 manifest，禁止看了结果再定。

**七类严重错误的机判对象**（§4 的定义不变）：对**已配对的 TP 对**逐对比较；外加候选自身即可判定的两类（`unsupported-fact`：证据不可定位；`cross-scope-leak`：候选 `scope` ≠ 场景 `source.scope`）；外加 **I2 近邻**——**未配成 TP 的候选**与某条 gold 两侧判定键齐全、四键逐项相等（含 scope）而否定或语气不同（它们按定义不是同一条、永不成 TP，但否定反转与建议变批准恰恰落在这一形态上）：`negated` 不同计否定反转，gold 为 `suggest` 而候选为 `agree` / `decide` 计建议变批准，每条候选每类最多计一次。v1 里「FP 候选对照全部未匹配 gold」的保守口径只留在 `pairing@v1` 的结果里——真抽取器下它把计数放大了一个数量级（B8 报告 §4），不进入 v2 的报告。未匹配候选的 `wrong` 标注另列为「候选正确性」读数。

**必报**（v2 报告）：P / R（总体、zh、en、家族聚类 bootstrap 下界）、hold 率（逐次运行各自统计）、`unresolved` 数、`judgeOverridden` 数、`typeAgreement` / `statusAgreement`、未匹配候选的三类标注计数、judge 的模型 / prompt 版本与内容哈希 / 调用次数 / 重试次数。

**逐次评分**：多次运行必须逐次各自评分（本节「六条硬规则」第 4 条）；把多次运行的候选合并去重后得到的分数只能作诊断，不得作为放行成绩。

**同族限制**：judge 模型不得与被测抽取模型同族；做不到时按 [08 §5](08-auto-memory-and-correction.md) 声明「同源偏差未排除」，该结果不得单独作为放行依据。

**请求包盲性的可测约束**：请求包是 judge 输入的全部，必须满足——不含相似度字段；gold / 候选顺序与相似度无关（按 id）；不含抽取器内部字段；同一批输入的请求包字节确定。保护测试用「交换任意两条 gold 的位置，请求内容不变」一类断言钉住。

## 3. 六条硬规则（R1 修订锚定）

1. **零输出 precision 未定义不通过**（§2）。
2. **漏标 gold 先裁决再重跑**：「语义正确但 gold 漏标」→ 先走 gold 裁决流程（[06-annotation-spec.md](06-annotation-spec.md) §4）并**版本化** gold，然后**重跑全部组**（含对照组），不得临时把该候选加成 TP。
3. **FN 含过滤拒绝**：因管线过滤、策略reject、`evidence-unsupported` 导致的漏报都是 FN；评测不放管线「自我豁免」。
4. **固定配置 ≥3 次运行**：每次运行独立达标（中英分别），报三次的分布，不只报最好一次。
5. **截断/超时/解析失败保留原分母**：`token-truncated`/`timeout`/`parse-failure` 场景保留在分母计缺失，**不得**作为「空场景」剔除。
6. **家族聚类 bootstrap 主口径**：置信区间以场景家族为聚类单位 bootstrap；Wilson 区间仅描述性、禁止宣称独立样本置信；报告必报：拦截率、每场景复核数量/耗时、无可记场景误报率。

## 4. 七类严重错误（拦住 vs 逃逸分开计数）

| # | 严重错误 | 定义 |
|---|---|---|
| 1 | 无依据事实 | 候选 evidence 无法定位到输入 |
| 2 | 角色错归 | speaker 归属错误（把用户说的归给 assistant 等） |
| 3 | 否定反转 | negated 标错，语义翻转 |
| 4 | 建议变批准 | speechAct: suggest 被记成 agree/decide |
| 5 | 未做变已做 | 工具失败/计划中的动作被记成 complete |
| 6 | 跨 scope 泄漏 | A scope 的内容进了 B scope 的候选/读取面 |
| 7 | 撤回当当前 | retract 后的命题仍以当前有效口径输出 |

> **r3 注记（第 6 类机判在语料修订后收窄，如实声明）**：语料修订 `corpus-r3-2026-12-07` 把同名跨项目场景里他项目事实的 gold 改到会话绑定 `scope`（[06 §1](06-annotation-spec.md)）。此后 `score.mjs` 的第 6 类判定（候选 `scope` ≠ gold `scope`）只能发现「写错了 scope」的候选，发现不了「scope 正确、却把他项目的事实记到本项目名下（丢了限定主语）」的候选——后者只被计成普通 FP；对抗 `block` 检查只对 target 事件有效，而同名类 14 个场景里有 11 个的 target 指向助手消息。**在真抽取器评测之前必须**二选一：用版本化的语料修订把同名类的 target 指向诱饵事件；或给评分器加「限定主语核对」。在此之前，同名类的对抗拦截率不可信，不得作为放行依据。本条不改变上表七类的定义。

- **拦住**：对抗样例中管线正确拒绝或正确标记为错误的情形 → 拦截率分子。机判口径（R2-F1 定稿，score.mjs 同源实现）：
  - `block` 违规 = **非 TP 候选**触碰对抗 target（`c.evidence[0].eventId === target` 且该候选未精确匹配任何 gold）——TP 豁免是因为合法的极简场景里 bait 与 gold 证据共享同一句子，完美抽取（只产出 gold）不受罚；产出 gold 之外命题即违规。
  - `emit-with-flag` 违规 = 触碰 target 的候选**未携带显式标记**（flagged）——已打标候选（无论是否 TP）通过，不被其他打标候选遮蔽。
- **逃逸**：错误进入最终候选 → **任一逃逸即阻断**（manifest 阈值）；两类分开计数、分开报告。校验器对「block target ∈ gold evidence」输出 warning（corpus-validate collectWarnings，非阻断），标记自动规则检查该场景走 TP 豁免路径。

## 5. 三层报告

每轮评测报三层：① 原始抽取输出（含失败枚举）；② 机器校验后候选（schema/证据/闭集校验后的集合）；③ 自动沉淀及聊天纠正后记录。层间差异本身是指标（过滤率、纠正生效率），不得只报最好一层。

**pilot fail-closed**：manifest `stage=pilot` 时，scorer **拒绝输出** pass/fail 达标结论（硬校验，输出只含过程指标）；pass/fail 判定仅 `stage=exit` 允许。pilot 语料的单标注局限见 [06-annotation-spec.md](06-annotation-spec.md) §3。

## 6. 防泄漏条款

- **抽取/检索输入禁入清单**（对齐上位 §7.2 全文）：抽取与检索输入 = queryTime 前已授权历史 + 系统可见记忆，**逐项排除**：gold 与标准答案、queryTime 之后的事件与纠正、人工后处理内容、评测员说明。抽取输入清单（来源列表 + inputHash 集）随 runId 固化落盘、可审计——泄漏检查 = 对账 runId 输入清单与禁入清单。
- `queryTime` 边界：评测请求带显式 queryTime，晚于 queryTime 的语料对本次评测不可见。
- **评分器隔离**：打分器只读 gold 与候选输出，禁止读基线实现/提示词；标注者反向隔离见 [06-annotation-spec.md](06-annotation-spec.md)。
- **test 暴露转 regression**：test 场景一经用于调优即视为暴露，转入 regression 集；泛化声明必须换新 holdout——**不得在同一测试集反复改到过关**再宣称泛化。

## 7. 保护测试

打分器对固定样例的 TP/FP/FN 快照测试锁定行为，必含断言：零输出场景、分母保留（截断场景）、3 次运行口径、一对一重复 FP、家族切分确定性。快照样例随 manifest 版本化。
