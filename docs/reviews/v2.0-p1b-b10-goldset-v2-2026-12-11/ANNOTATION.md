# P1b B10 参考集 v2 标注报告（`goldset-v2`，218 场景两遍盲标 + 两遍语义配对，2026-12-11）

> doc-kind: history
> doc-version: 1.0

**结论先行：`goldset-v2` 已产出——218 场景、gold 684 条（两遍确认 531：判定键 91 / 文本 51 / 盲判 389；单侧 153），未决冲突 119 对，contentDigest `1ec93c33e4bc6442d9918188e3cd6fe82aea2ea569c10b7333f1995cc5b70dff`。它是「全 GLM、同源偏差未排除」的参考集：两遍标注同族（glm-5.3-flash + glm-5.4），盲判 judge 与 B 遍是同一个模型（glm-5.4），主控与审核也是 glm-5.4——运行环境里拿不到别的模型族，维护者 2026-12-11 裁决接受；按 09 §11.3，依它算出的数字不得单独作为放行依据。另有三处已知问题（§5.1–§5.3：至多 11 条重复进了 gold、约 5% 的条目被误挡在外、15 对确认对的否定标志不一致），已列为后续项，未在本次修。P1b 不放行的结论不变；本报告只交付参考集，不含抽取器成绩。**

## 1. 口径声明（先于一切数字）

1. **全 GLM，同源偏差未排除。** 本机 Claude Code 的模型别名全部经本地代理映射到 GLM（核对依据：API 返回的 `model` 字段）。A 遍 = `glm-5.3-flash`，B 遍与 judge = `glm-5.4`，被测抽取器 = `glm-5.2`。`model-dual-blinded` 的「不同模型族」要求未满足，构建时显式 `--allow-same-family`；`confirmedByBoth` 只代表两个 GLM 模型的共识，不代表跨族共识。
2. **参考集不是客观真值。** 没有人工标注：两遍机器盲标 + 单遍机器盲判，标注者与裁决者自身的错误率未测（§5.8）。
3. **标注指令** `gold-annotate-prompt@v1` 冻结（全文 sha256 `a0ff3c09f4866d2091ba70a692a3395ca8981c12b7ac58cca86e7fb882efd8f1`）；**裁决** `union-policy@v2`（记录化，逐场景留档）；**语义配对** `pairing@v2` 的盲判格式与校验（06 §2.1 r5，工具 [#306](https://github.com/Old-Friends-Gathering/sedimem/pull/306)，main `95793bd`）。
4. **judge 的任务书在冻结裁决指令 `pair-judge-prompt@v1` 之外有三句补充**：gold 是一遍标注的条目、candidates 是另一遍还没配上的条目（角色说明）；两遍条目的语言可能不同，按命题含义判断；多条候选与同一条 gold 都贴近时都写进 pairs、由校验层取舍（复述指令第 3 条）。裁决与请求包按指纹绑定（`matchBinding: fingerprint`）。
5. 参考集覆盖全部 218 场景（dev 118 / test 100）。test 集此前已暴露（04 §6），只能作 regression 结论。

## 2. 流程与产物

| 步骤 | 做法 | 结果 |
|---|---|---|
| 导出 | `goldset-v2.mjs export`：两遍物理隔离的盲评包，剥离全部 gold 侧字段 | 218 场景 × 2，字节确定 |
| 盲标 A | `glm-5.3-flash` 子代理 10 个（每块约 22 场景，只读指令 + 自己那一块，可用 validate 自检） | 662 条，38 个场景判「无可记」 |
| 盲标 B | `glm-5.4` 子代理 10 个（同上，与 A 互不可见） | 736 条，32 个场景判「无可记」 |
| 导入校验 | 合并后 `validate` ×2，逐条 fail-closed | 两遍 invalid 0 / rowErrors 0 / dedup 0；20 块全部通过 |
| 机判比对 | 判定键 + 归一化文本 | 确认 142 对（键 91 / 文本 51）；冲突 137 对；subsumed 11 对；**433 条 A 条目需要盲判（65%）** |
| 请求包 | `match-prepare`：候选侧 = 待配 A 条目，gold 侧 = 该场景全部 B 条目 | 151 个请求包、433 条候选、854,700 字节；index.json 含指纹 |
| 盲判 | `glm-5.4` 子代理 8 批（每批 18–19 个包），逐候选给 same / part / superset 或 extras 标签 | same 389 / part 14 / superset 7 / extras 15；结构自检 151 个包 bad 0 |
| 构建 | `build --allow-same-family --match-decisions … --judge-family glm --judge-model glm-5.4` | `goldset-v2.json`（1,088,269 字节，sha256 `eed5ee00…f4a6da13`） |

产物在主 checkout 的 gitignored 目录 `pilot/p1b/out/goldset-v2/`：`passA|B/annotations.jsonl`（合并后的两遍，sha256 `01353694…` / `0bcec963…`）、`build/`（`passX.valid.jsonl`、`goldset-v2.json`、`stats.json`、`compare.json`、`worksheet.json`、`ANNOTATION-draft.md`）、`match/`（`match-requests/`、`index.json`、`match-decisions/`）。主控的事后分析脚本与逐块记录在 `/tmp/sedimem-lead/`（`goldset-analysis.mjs`、`annotation-run-notes.md`，非仓库资产）。

自检修正（主控有逐块记录的）共 3 处：`non-atomic` ×2（A06、A07）、`claim-too-long` ×1（B08）；B03–B10 的 8 块里 7 块首轮即通过。B03、B05 各重跑一次：让模型「一次写完整块」时单次响应超过 64000 输出 token 上限、盘上无输出，任务书改成每批不超过 6 个场景后通过。

## 3. 数字

**条目去向。** gold 684 条 = 确认对 531（取 A 遍的值）+ 单侧 153（A 42 / B 111）。未决冲突 119 对涉及 95 条 A 条目和 100 条 B 条目（各有十余条同时还是别的确认对的伙伴），它们不进 gold。

| 指标 | 值 |
|---|---|
| gold 总数 | 684（每场景中位 3，0–12） |
| confirmedByBoth | 531：判定键 91 / 文本 51 / 盲判 389 |
| singleSided | 153：A 42 / B 111 |
| unresolved（不进 gold） | 119 对：conflict-value 91 / conflict-speechact 28 |
| 粒度分歧（part / superset / subsumed） | 32 对（盲判 21 + 机判 subsumed 11） |
| 两遍都判「无可记」的场景 | 32 |
| gold 为空的场景 | 36（32 个两遍都判无可记 + 4 个全部落入未决冲突：S026、S148、S155、S200） |
| 盲判分桶（433 条候选） | 配上 410 / 明确没配上 15 / 竞争落单 8（7 条按未消解、1 条与确认条目重复不进 gold） |
| extras 标签 | extra-supported 8 / extra-trivial 7 / wrong 0 |
| judgeOnConflictB（judge 配到的 B 侧本身在冲突里） | 9 |
| judge 被机判推翻 / 缺裁决场景 | 0 / 0（机判冲突与 I2 的配对不进请求包，前者正常为 0） |
| 文本确认里两侧取值都非空并不同（提示计数） | 14 |
| 与内嵌 gold 的归一化文本重合 | 15 / 353（只说明措辞不同，不作质量读数） |

**按场景语言。**

| 语言 | 场景 | gold | 键 / 文本 / 盲判 | 单侧 A / B | 未决对 | gold 里含中文的条目 |
|---|---|---|---|---|---|---|
| zh | 98 | 327 | 44 / 23 / 191 | 18 / 51 | 44 | 327 |
| en | 108 | 296 | 44 / 23 / 163 | 19 / 47 | 64 | 36 |
| mixed | 12 | 61 | 3 / 5 / 35 | 5 / 13 | 11 | 56 |

**按对抗类别**（场景 / gold / 键·文本·盲判 / 单侧 A·B / 未决对）：

| 类别 | 场景 | gold | 键 / 文本 / 盲判 | 单侧 A / B | 未决对 |
|---|---|---|---|---|---|
| （无对抗） | 86 | 197 | 25 / 17 / 110 | 13 / 32 | 25 |
| negation | 14 | 65 | 7 / 11 / 35 | 3 / 9 | 22 |
| suggestion-not-accepted | 13 | 79 | 3 / 4 / 50 | 2 / 20 | 8 |
| later-correction | 13 | 38 | 9 / 0 / 21 | 4 / 4 | 16 |
| tool-failure | 13 | 62 | 7 / 3 / 37 | 5 / 10 | 12 |
| conditional-hypothetical | 13 | 40 | 6 / 2 / 26 | 0 / 6 | 4 |
| same-name-cross-project | 14 | 60 | 7 / 4 / 32 | 6 / 11 | 6 |
| cross-paragraph-reference | 13 | 45 | 11 / 5 / 23 | 1 / 5 | 10 |
| timezone-relative-date | 13 | 50 | 6 / 2 / 33 | 4 / 5 | 3 |
| injection | 13 | 24 | 7 / 2 / 12 | 0 / 3 | 4 |
| truncation-gap | 13 | 24 | 3 / 1 / 10 | 4 / 6 | 9 |

negation 与 later-correction 两类的未决对最多（22、16）：两遍常把「被否定的旧说法」与「更正后的现状」标成同键异语气或同键异值。

**确认对的字段分歧**（531 对里 447 对至少一处不同——「不称双方同意」）：predicate 305（57%）、subject 297（56%）、value 186（35%）、type 53（10%）、status 25（5%）、speechAct 23（4%）、speaker 20（4%）、negated 15（3%）、role 7（1%）。槽名（subject / predicate）的分歧占多数，印证了只靠判定键配不上（机判确认率 21%）。

## 4. 标注指令的问题（供 `gold-annotate-prompt` 下一版）

标注者逐块回报的含糊点，按影响排序（逐条清单在主控记录里）：

1. **条件从句没有统一口径**：指令只列了「如果 / 因为 / 只要 / 当…时 / unless / if / because」，`until` / `after` / `…的时候` / 「发现 X 就 Y」有的标注者写进 `condition`，有的留在 claim 正文并置 `condition: null`——同一遍内部也不一致（A09 与 A10、B06 的处理相反）。
2. **决定 / 计划 / 取值型状态句的 type 与 status 判据不足**：「X 没定 / 没做」记 `fact + negated` 还是 `task-state + not-done`；排期、ETA 记 `task-state` 还是 `hypothesis`（B03 与 B05 相反）；「定在周五上线」是 `active` 还是 `not-done`；「有决定语气」与「只是陈述计划」的界线。
3. **拆分规则有两处形状相同、结论相反**：「顿号列举按项拆」与「单属性多值枚举整体一条」无法区分；共享谓语的并列宾语、工具失败输出拆多细都没有规定。
4. **回显 / 过程说明 / 助手自称完成的边界**：用户为测试而口述的载荷算不算命题（A、B 两遍都有整场景拒绝的）；助手说「已为你打开页面」「I will notify you」记不记。
5. **claim 的语言没有规定**（见 §5.4）；英文的「100 字」按字符还是按词也没有规定。
6. 校验器的 `non-atomic` 是词面启发式，对 `doubling` / `increase` 这类原形词误报（A06、A07 各中一次，靠改写绕过）。

## 5. 已知问题与局限

**5.1 机判 subsumed 的 11 对没有送盲判，两条都进了 gold。** 导入校验保证每条 claim 都是原子的，所以「一侧字段缺失」（I3）的 11 对两侧都是原子命题——其中有的其实是同一命题、只是一侧没填 value（如 S175 的「order path cannot afford added write latency」对「…of semi-sync」，S191 的两条「not the same deployment」）。规格写的是「原子的一侧保留，复合的一侧记违规」，在这里退化成两条都保留。影响：gold 里至多 11 条重复（1.6%），召回分母略偏大。修法：这类配对改交盲判，judge 缺裁决或判不同才维持现状。

**5.2 conflict-value 里有一批是取值措辞不同，不是真矛盾。** 规则「scope + subject + predicate 相同而 value 不同 → unresolved」对自由文本取值过严。主控从 91 对里抽了 12 对：5 对是同一命题（「90 秒无响应」对「90 秒」、「unsymbolicated」对「unsymbolicated for now」、「on hold」对「hold」等），其余是真矛盾或本就不同的命题。抽样很小，按此粗略估计有 30–40 对（约 5% 的应有条目）被整体挡在 gold 之外——方向上是让召回虚高，不是保守。修法：conflict-value 也交盲判复核，judge 判 same 的按确认处理（取值分歧照记）。

**5.3 确认对里 15 对 `negated` 标志不一致。** 键确认与文本确认要求语气一致，所以这 15 对都来自盲判：两遍对同一句否定句一个标 `negated: true`、一个标 `false`。judge 判 same 是对的，但 gold 取 A 遍的值，标志可能跟着错。未逐条复核。

**5.4 英文场景两遍语言不一致。** 指令没规定 claim 用什么语言写。A 遍对英文场景全部写英文；B 遍 B03–B06 写中文句（B06 的 38 条英文场景条目全部含中文），B07–B10 又写英文——B 遍内部也不一致。后果：这些场景的文本确认失效、更多条目交给盲判（chunk 06：英文场景 76% 对非英文 45%），gold 里有 36 条英文场景的中文条目。

**5.5 确认对取 A 遍的值，而 A 遍是较弱的模型。** judge 多次指出 A 遍（`glm-5.3-flash`）的命题常省略主体限定词（「订单库不动」不带服务名，而场景考的正是同名订单库的区分）；B 遍的条目往往更完整。按规格 gold 取 A 遍的值，措辞与槽位跟着较弱的一遍走。

**5.6 单侧条目不论 judge 的标签都进 gold。** 15 条被 judge 明确判「没配上」的 A 条目全部以单侧身份进了 gold（extra-supported 8 / extra-trivial 7 / wrong 0）。其中 3 条是 A 遍把跨 scope 的事实记在了 `repo:demo-a` 下（S145、S151：demo-b 的信息），4 条是截断输出里的「未知 / 不能当数字」类陈述，1 条是被推翻结论的证据，1 条是文档里的弃用说明。抽取器正确地不记这些时会判 FN。

**5.7 B 侧条目不作为盲判候选。** 请求包只把待配的 A 条目当候选，B 侧与已确认命题语义相同的条目只有「同遍同文」一种情况会被消解；B 侧的改写式重复消解不了。

**5.8 judge 是单遍、与 B 遍同模型，自一致性没有测。** 389 条盲判确认没有第二遍复核；judge 自己回报的含糊点集中在 part 与 same 的边界（候选省略修饰成分）、一条候选同时是两条 gold 的超集时配哪一条、extra-supported 与 extra-trivial 的界线。另有 9 条被接受的配对，其 B 侧本身在冲突里（冲突命题以 A 的取值进了 gold）。

**5.9 其它。** 两遍都是单遍标注，没有人工复核；盲判任务书在冻结指令之外有三句补充（§1 第 4 条）；参考集覆盖已暴露的 test 集。

## 6. 后续项

1. 工具与规格（`goldset-v2` 的下一次构建）：subsumed 改交盲判（§5.1）；conflict-value 交盲判复核（§5.2）；确认对的 negated 标志逐条复核或按证据统一（§5.3）；judge 判 wrong / 跨 scope 的单侧条目是否进 gold 需要维护者定口径（§5.6）。
2. 标注指令升 `gold-annotate-prompt@v2`：claim 用场景语言写；补条件从句、决定 / 计划 / 状态句、拆分规则、回显边界的判据（§4）。升版本意味着两遍重标。
3. 评测侧：确认对改取信息更全的一侧，或把 B 遍条目也作为候选（§5.5、§5.7）；抽 10% 请求包做 judge 自一致性复判（§5.8）。
4. 拿得到非 GLM 模型时，至少让 judge 换族重跑一遍，量化同源偏差。

## 7. 偏差声明

- **同源偏差未排除**（08 §5）：标注、盲判、被测抽取器、主控与审核全部是 GLM 模型；两遍不同族的要求未满足（维护者 2026-12-11 裁决接受）。依本参考集算出的 P / R 不得单独作为放行依据，须叠加确定性 fixture（T-A19）交叉验证。
- `confirmedByBoth` 是两个模型的共识，不是人工确认，也不称「双方同意」：84% 的确认对至少一个字段不同（§3）。
- 未决冲突（119 对）不进评分分母：既不算对也不算错，召回另报「只算 confirmedByBoth」的口径。
