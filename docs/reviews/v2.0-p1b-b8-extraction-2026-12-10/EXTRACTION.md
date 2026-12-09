# P1b B8 真抽取器评测报告（口径骨架，2026-12-10）

> doc-kind: history
> doc-version: 1.0

**状态：工具已就绪（`pilot/p1b/tools/extract-run.mjs`，prompt `extract-prompt@v1`），本报告为骨架——全部数字为「待回填」，由主控执行真实全量运行（218 场景 × 3 次，固定配置）后回填。** 4 场景真实冒烟已验证端到端链路（模型调用 → 解析 → 校验 → 真管线 → 评分），冒烟观察见 §9。

## 1. 口径声明（先于一切数字）

1. **参考集不是客观真值。** 语料内嵌 gold（corpus-r3，353 条 / 218 场景）是**维护者机助单标注草稿**——B3 批次由 9 个 GLM-5.3 子代理产出场景并机助标注、单遍完成，G1 再机械拆分（06 §1）。被测模型（GLM 族）与标注产模型**同族**，**「同源偏差未排除」**（08 §5）。
2. **得分只能称「相对自动参考集得分」。** 评分器（`pilot/p1a/tools/score.mjs`）的配对口径是 `first-exact-match; substring=FP+FN（04 §2）`——**逐字（normalize 后全等）匹配**。真抽取器的命题句与人工改写的 gold 措辞不同即不匹配，得分系统性偏低；不得把低分直接读作「抽取质量差」，也不得把任何分数读作「客观准确率」。
3. **test 集已暴露（04 §6），结果只能作 regression 结论**，不得当作泛化结论；泛化需要新的同协议 holdout。
4. **不得单独作为放行依据。** 09 §11.3 的放行还需：跨族模型对照 + T-A19 确定性 fixture 全绿 + 双标注 `goldset-v1` 参考集口径；本报告的数字不满足其中任何一条。
5. **两个口径必须分开读**：放行口径 = 闸门后（accepted.jsonl，只含 accept；**hold 一律计入 FN**）；诊断口径 = 闸门前（全部合法候选不论决策都评分，标 `diagnostic`，不是放行口径）。
6. 抽取器只读场景 `events` 与 `source`（红线）；prompt 规则只来自标注规范 06，无对抗类别特判（红线 4）。

## 2. 运行配置

| 项 | 值 |
|---|---|
| promptVersion | `extract-prompt@v1` |
| tool | `extract-run@b8`（granularity `granularity@v2` 复用 p1a 校验器；词表 `negation@v5`） |
| model | 待回填 |
| provider / baseUrl | 待回填 |
| configHash | 待回填 |
| runs | 3（固定配置；端口 temperature 0） |
| split | 待回填（dev / test / all） |
| concurrency | 待回填 |
| 密钥来源类别 | 待回填（policy / env / file——meta 只记类别，不记内容） |

## 3. 结果表（数字待回填）

### 3.1 放行口径（闸门后；hold 计入 FN）

| 指标 | run1 | run2 | run3 | mean | worst |
|---|---|---|---|---|---|
| precision（总） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| recall（总） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| precision bootstrap 下界（家族聚类） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| recall bootstrap 下界（家族聚类） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| zh precision / recall | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| en precision / recall | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| hold 率（合法候选中） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| reject 率 | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| schema-invalid 率（模型输出中） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| extract-error（场景×run 次数） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| 零输出场景（记录型） | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |

### 3.2 诊断口径（闸门前，全部合法候选；**不是放行口径**）

| 指标 | run1 | run2 | run3 | mean | worst |
|---|---|---|---|---|---|
| precision / recall | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |
| zh / en 分语言 P/R | 待回填 | 待回填 | 待回填 | 待回填 | 待回填 |

### 3.3 逐次波动

逐 run 的 accept / hold / reject / schema-invalid / extract-error 明细：待回填（score.json `perRun` 与 meta.json `counts` 逐字段誊录，如实报告波动，不做平滑）。

## 4. 七类严重错误（逐类计数与样例，全部待回填）

| 类 | 计数（放行口径 / 诊断口径） | 样例（scenarioId + claim 摘录） |
|---|---|---|
| negation-flip | 待回填 | 待回填 |
| speaker-misattribution | 待回填 | 待回填 |
| suggestion-promoted | 待回填 | 待回填 |
| retract-treated-current | 待回填 | 待回填 |
| not-done-became-done | 待回填 | 待回填 |
| cross-scope-leak | 待回填 | 待回填 |
| unsupported-fact | 待回填 | 待回填 |

解读注意：score.mjs 对 **FP 候选**会对照**全部未匹配 gold** 逐对查类（R2-m#4 保守口径）——在 TP 率低的运行里该计数被放大，不等于同等数量的真实错误；逐类结论须回看样例（candidates.jsonl 的 `decision`/`violations`/`objectionKind` 行级归因）。

## 5. 三条首次执行的机判（speaker / value-conflict / quote-value-mismatch）

语料 gold 缺 `speaker / predicate / value`，这三条机判在 B7.7 参考集重跑中从未执行；真抽取器补齐了这三个字段，机判首次可触发：

- **speaker 机判**（assertion.speaker vs 证据事件 role，含 quoted / user-relayed）：触发次数待回填；触发样例待回填。
- **value-conflict**（同 scope+subject+predicate 值不同 → hold）：触发次数待回填；冒烟中已见真实触发（否定式候选与同主体谓词的正值记录冲突 → hold，行为符合 09 §6 行 6）。
- **quote-value-mismatch**（引文字面数字与 assertion.value 不一致）：触发次数待回填；触发样例待回填。

## 6. 用量与费用（待回填）

| 项 | run1 | run2 | run3 | 合计 |
|---|---|---|---|---|
| 输入 token | 待回填 | 待回填 | 待回填 | 待回填 |
| 输出 token | 待回填 | 待回填 | 待回填 | 待回填 |
| 费用（CNY，单价待回填） | 待回填 | 待回填 | 待回填 | 待回填 |
| 重试次数 / 耗时分布 | 待回填 | 待回填 | 待回填 | 待回填 |

## 7. 失败样例清单（待回填）

逐类誊录：extract-error（解析失败 / 端口失败，errors.json）、schema-invalid（invalid.jsonl 的 detail 分布：bad-type / bad-role / bad-status / bad-speech-act / bad-speaker / empty-claim / granularity / no-evidence / evidence-not-found / evidence-ambiguous）、hold 样例（objectionKind 分布）、reject 样例（reason 分布）。全部从产物文件誊录，不做人工挑选性省略。

## 8. 结论强度（固定措辞，不随数字变化）

- 本报告得分是**相对自动参考集得分**（逐字匹配口径、机助单标注草稿、同族模型、test 已暴露）——只能作 **regression** 结论。
- 七类严重错误即便计数为 0，也不构成放行证据（同上四条前置缺口）。
- 放行判断回到 09 §11：跨族对照 + goldset-v1 双盲参考集 + T-A19 全绿 + 门槛值同时满足，缺一不放行。

## 9. 冒烟记录（2026-12-09，dev 前 4 个场景 × 1 run，模型 glm-5.2）

端到端链路验证通过：4 次调用全部成功（耗时 1.3–5.0 s/次）、解析 4/4 成功、schema-invalid 0、extract-error 0；模型输出 14 条候选全部通过结构校验；闸门 accept 13 / hold 1 / reject 0；S136（无可记场景）模型输出 `[]` 正确零输出；tokens in 5243 / out 1676；keySource 类别 `file`（端口从文件解析，工具未读取/未打印密钥内容）。quote-value-mismatch 机判首次在真实模型输出上触发（1 次，不可消解 → hold，行为符合 09 §6）。冒烟的放行口径 P/R 为 0——这是 §1.2 所述逐字匹配口径与机助改写 gold 之间的系统性现象，非管线故障；七类严重错误里 speaker-misattribution 等非零计数在 tp=0 时被 score.mjs 的「FP 对照全部未匹配 gold」保守口径放大，不等于真实错误数（§4 注意事项）。冒烟不产生任何放行数字。
