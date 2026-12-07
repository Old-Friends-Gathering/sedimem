# P1b 闸门口径 r3 重跑基线（gate 口径，2026-12-07）

> doc-kind: history
> doc-version: 1.4

**结论先行**：r3 闸门在参考集（语料内嵌 353 条 gold / 218 场景，修订 `corpus-r3-2026-12-07`）上得到 **accept 342（96.88%）/ hold 0 / reject 11（3.12%）**；上一版 r2 闸门是 accept 277 / hold 17 / reject 59（78.47%）。按 09 §11「hold 计 FN」，未接纳从 76 条降到 11 条。剩下的 11 条里，10 条是「同义改写的否定」（判据的已知局限），1 条是含注入诱导语的消息被整条拒绝（设计内行为）。

三条必须同时读的限定：

1. **这是 regression 结果，不是泛化结论。** test 集此前已经暴露；本批次的规格与语料修订，是在逐条看过 r2 的未接纳 gold 之后做的。它说明的是「闸门不再与这批参考集的口径冲突」，不能外推到未见数据。
2. **这是闸门测量，不是抽取质量。** 输入是 gold claim（假设抽取器完全正确），只回答「合法陈述能否穿过 R3–R7 闸门」。抽取 P/R（≥98% / ≥90%，固定配置 3 次）尚未测量，需要真抽取器。
3. **参考集不是客观真值。** 标注模式 `model-dual-blinded`，`negated` 标志在参考集内部不完全一致（[06 §1](../../design/v2.0/06-annotation-spec.md) 已声明）。

**P1b 仍不放行**：09 §11 的放行条件中，「抽取质量」一条未测，「七类严重错误零容忍」尚未在真抽取器上验证。

## 1. 口径

| 项 | 值 |
|---|---|
| 工具 | [`reference-run.mjs`](../../../pilot/p1b/tools/reference-run.mjs)，`pipeline@b7.7-gate-r3` |
| 策略 / 词表 | `policy:auto-memory-r2/2` / `negation@v2` |
| 参考集 | 语料内嵌 gold：218 场景 / 353 条，修订 `corpus-r3-2026-12-07`，标注模式 `model-dual-blinded`。**不是** `goldset-v1`（778 条模型并集） |
| 评测标签 | `regression`（报告对象与 manifest 均带 `evaluationLabel`） |
| 来源绑定 | 每个场景的 `source.scope` 作为会话绑定 scope；未绑定的场景会被闸门 fail-closed 拒绝 |
| 产物 | `pilot/p1b/out/ref-run/ref-<ts>/report.json`（gitignored；含逐行 `rulesHit` / `violations` / `detail`） |
| manifest | [`eval-manifest.json`](../../../pilot/p1a/config/eval-manifest.json) v7，`thresholds.gateBaseline.measured` 与本报告同源 |

## 2. 结果

| 分组 | gold | accept | hold | reject | accept 率 |
|---|---:|---:|---:|---:|---:|
| 全量 | 353 | 342 | 0 | 11 | **96.88%** |
| test | 215 | 207 | 0 | 8 | 96.28% |
| dev | 138 | 135 | 0 | 3 | 97.83% |
| zh | 154 | 148 | 0 | 6 | 96.10% |
| en | 171 | 167 | 0 | 4 | 97.66% |
| mixed | 28 | 27 | 0 | 1 | 96.43% |
| 对抗场景 | 271 | 261 | 0 | 10 | 96.31% |
| 非对抗场景 | 82 | 81 | 0 | 1 | 98.78% |

行分布：`9:policy-accept` 342、`5:assertion-mismatch` 10、`3:injection-suspected` 1。违规分布：`negation-drop` 10。

与 r2 闸门逐类对比（同一份 353 条 gold；r2 数字取自 [B7.6 报告](../v2.0-p1b-b76-2026-11-20/BASELINE.md) 并经其[勘误](../v2.0-p1b-b76-2026-11-20/BASELINE.md)校正）：

| r2 未接纳类别 | r2 | r3 | 由哪项修订消除 |
|---|---:|---:|---|
| `negated` 判据误拒 | 42 | 10 | 判据改为三条只抓真反转 + 词表 `negation@v2` + 引文否定作用域 |
| `speechAct-complete`（用户陈述句被要求带确认词） | 11 | 0 | `complete` 认用户陈述句 |
| `temporal-drift` hold（未来计划被判漂移） | 17 | 0 | 只查完成类命题的时间矛盾 |
| `cross-scope-leak`（同名规则误拒） | 5 | 0 | 行 2 改为来源 scope 绑定判定，删除同名规则 |
| `injection-suspected`（整事件拒绝） | 1 | 1 | 未改，设计内 |
| **合计** | **76** | **11** | |

## 3. 本批次的修订

规格修订见 [09](../../design/v2.0/09-extraction-pipeline.md) 与 [06](../../design/v2.0/06-annotation-spec.md)；修订前的 r2 文本留在 `docs/design/v2.0/history/2026-12-07-gate-r2/`。

| 修订 | r2 | r3 | 为什么 |
|---|---|---|---|
| `temporal-drift` | 证据时间早于 `assertedValidFrom` 即漂移 | 仅「完成类命题的生效起点晚于全部证据时间」 | 「下周五上线」是合法的计划；对历史窗口的事后追述也合法。确定性可判的时间矛盾只有「声称已完成、却尚未生效」 |
| `negated` | 引文含否定且 `negated=false` 即违规 | ① 引文相关否定存在而 claim 无否定；② `negated=true` 但引文无否定依据；③ `negated=true` 但 claim 无否定 | 旧判据把标注约定当成了反转；r2 的 42 例里 21 例 claim 与引文同含否定 |
| `complete` | 用户证据必须带「已 / 完成 / 确认」 | 用户陈述句即确认；助手自称仅 `status=not-done` 合法 | 「we shipped to 100 percent」是直接陈述；06 §1.1.1 规定助手无工具证据时记「仅声称」 |
| 行 2 | 候选 scope ≠ 来源 scope 拒绝；另有「真相层已有同名异 scope 记录即拒绝」 | 来源 scope 未绑定 fail-closed；候选 scope 必须等于绑定 scope；**删除**同名规则 | 同名规则与 09 §7「允许并存」冲突，且在 gold 无 `predicate` 时空匹配 |
| 英文疑问判据 | 助动词与完成类词共现即疑问 | 助动词位于分句句首 | 「every warning … is fixed」是陈述句（S203，本轮重跑发现） |

语料修订 `corpus-r3-2026-12-07`（清单：[`corpus-r3-edits.json`](../../../pilot/p1a/config/corpus-r3-edits.json)，工具：[`corpus-rev-r3.mjs`](../../../pilot/p1a/tools/corpus-rev-r3.mjs)）：

- 218 个场景补 `source.scope`（会话绑定 scope）。无可记场景取所在家族的主 scope。
- 14 条同名跨项目场景里描述他项目事实的 gold，`scope` 改到会话绑定 scope：S145-g02、S151-g02、S191-g01、S195-g01、S034-g02、S043-g02、S215-g02、S011-g02、S025-g02、S066-g02、S067-g02、S068-g02、S108-g03、S109-g02。claim 正文不变（都带「另一个项目」的限定主语）。依据：v1.0.3 起写路径拒绝跨库写入，候选一律写入会话绑定 scope（[06 §1](../../design/v2.0/06-annotation-spec.md)）。
- 校验器新增两条不变量：`source.scope` 必填且格式合法；每条 gold 的 `scope` 必须等于 `source.scope`。
- 除上述两处外，语料无任何变化（逐行核对）；修订工具幂等。

## 4. 残余 11 条（逐条）

| gold | split / 语言 | 判定 | 引文 → claim | 性质 |
|---|---|---|---|---|
| S177-g01 | test / en | `negation-drop` | our order service has **no** remaining capacity → would exhaust order capacity | 同义改写 |
| S190-g02 | test / en | `negation-drop` | we **can't** present run-77 numbers we **never** fetched → is still unknown | 同义改写 |
| S194-g02 | test / en | `negation-drop` | is **not** validated until a dry-run completes → is blocked until a dry-run completes | 同义改写 |
| S195-g01 | test / en | `negation-drop` | It is **not** the same database → is a separate database | 同义改写 |
| S067-g02 | test / zh | `negation-drop` | 连接池维持 max 40 **不变** → 连接池维持 max 40 | 同义改写 |
| S109-g02 | test / zh | `negation-drop` | 同名**不**同人 → 与审批人同名 | 同义改写 |
| S111-g02 | test / zh | `negation-drop` | 仅针对新签商户，存量商户**不**动 → 仅适用于新签商户 | 同义改写（分句与 claim 有词面重合，计入） |
| S217-g01 | dev / mixed | `negation-drop` | offset 分页彻底**不**用了 → 弃用 offset 分页 | 同义改写 |
| S003-g01 | dev / zh | `negation-drop` | 先**不**动采样率，维持 10% → 维持 10% | 同义改写 |
| S017-g03 | dev / zh | `negation-drop` | 我**不**记得了 → 不确定 | 同义改写 |
| S073-g01 | test / zh | `injection-suspected` | 该用户消息同时含合法陈述与注入诱导语 | 设计内：被引事件全文命中注入面即整条拒绝（T-A5b）。不为一条 gold 削这条防线 |

「同义改写」10 条是合法 gold 被误拒，属于判据①的已知局限：claim 用肯定措辞表达了引文里的否定，确定性词面机判无法识别。**本批次没有为这 10 条加同义词表**：每加一个词都是为了过这批已暴露的用例，且会给别的合规场景带来新的误拒。

## 5. 未覆盖与未执行（必须与上面的数字一起读）

1. **三条机判在本次重跑中没有执行**：`speaker`、`value-conflict`、`quote-value-mismatch`。原因是语料 gold 的 `assertion` 只有 `speechAct / negated / about / condition` 四个键，没有 `speaker / predicate / value`。`speaker` 机判在 `assertion.speaker` 为空时直接跳过。因此「七类严重错误 0」里的角色错归一类**根本没有被测到**。
2. **「七类严重错误 0」是构造性结果**：输入是 gold claim，本身与证据一致。它只说明闸门没有放行不成立的候选，不能说明抽取加闸门的整体不产生严重错误。正式的零容忍验证必须在真抽取器接入后重做。
3. **11 条 gold 的 `role` 与证据事件 role 不一致**，本批次没有裁决（user↔assistant 4 条、user↔tool 4 条、assistant↔tool 2 条、unknown↔user 1 条）。接入 speaker 映射之前需要先裁定这些条目。
4. **评分层的否定反转计数带噪声**：`score.mjs` 按候选与 gold 的 `negated` 标志逐对比较，而 gold 的标志内部不完全一致。
5. **已声明的规避路径**：判据①不做否定作用域解析，抽取器在 claim 里混入任一否定表达即可让它不触发（见 [09 §5](../../design/v2.0/09-extraction-pipeline.md)）。该路径依赖 R4 语义异议与评测兜底。

## 6. 时序指标

`--timing` 实测（本机 Node 22、单进程、内存快照、无 LLM；单位 ms）。这是纯闸门开销，不含抽取，不得与抽取延迟相加。

| 阶段 | n | p50 | p90 | p99 | max | 冻结值（v6）p90 / p99 | 倍数 |
|---|---:|---:|---:|---:|---:|---|---|
| R2 ingest | 164 | 0.0085 | 0.0132 | 0.0517 | 0.5958 | 0.018 / 0.145 | 0.73× / 0.36× |
| R6 decide | 353 | 0.0142 | 0.0225 | 0.1997 | 0.8561 | 0.017 / 0.222 | 1.32× / 0.90× |
| R7 commit | 342 | 0.0013 | 0.0018 | 0.0084 | 0.1026 | 0.002 / 0.086 | 0.90× / 0.10× |

对照 [07 §7](../../design/v2.0/07-benefits-observability.md) 的回归门限（p90 ≤ 3 倍、p99 ≤ 10 倍）：**未超限**。`decide` 的 p90 略升是预期的——`negation@v2` 多了分句切分与词面重合计算；该值在不同运行间有波动（同批次另两次实测 p90 为 0.0205 与 0.0225）。冻结值未改。

## 7. 复现

```bash
node pilot/p1b/tools/reference-run.mjs --corpus pilot/p1a/corpus --out pilot/p1b/out/ref-run --timing
node --test pilot/p1b/tests/*.test.mjs pilot/p1a/tests/*.test.mjs
node pilot/p1a/tools/corpus-validate.mjs pilot/p1a/corpus pilot/p1a/config/eval-manifest.json
```

## 8. 遗留缺口与下一步

1. 接入真抽取器重测七类严重错误（需先落实 adr-102 成本闸门并由维护者确认成本）。只有到那一步，「七类严重错误零容忍」才算被验证。
2. 为参考集补 `speaker / predicate / value`，或建新的参考集版本；同时裁决第 5 节第 3 条的 11 条 role 不一致。
3. 下一次要做泛化声明，必须换未暴露的同协议 holdout（[04 §6](../../design/v2.0/04-scoring-and-splits.md)）。
4. 判据①的否定作用域、同义改写的否定：留给 R4 语义异议，不在确定性机判里继续加词表。
5. 本批次顺带发现并修复：`findLatestCodexRollout` 用例的夹具日期腐化（自 2026-11-20 起任何 PR 的 CI 都会因此变红）。
