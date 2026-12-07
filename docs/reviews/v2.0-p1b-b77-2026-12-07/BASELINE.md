# P1b 闸门口径 r3 重跑基线（gate 口径，2026-12-07，r3.4）

> doc-kind: history
> doc-version: 1.8

**结论先行**：r3.4 闸门在参考集（语料内嵌 353 条 gold / 218 场景，修订 `corpus-r3-2026-12-07`）上得到 **accept 344（97.45%）/ hold 0 / reject 9（2.55%）**；r2 闸门是 accept 277 / hold 17 / reject 59（78.47%）。按 09 §11「hold 计 FN」，未接纳从 76 条降到 9 条。剩下的 9 条里，8 条是「同义改写的否定」（判据的已知局限），1 条是含注入诱导语的消息被整条拒绝（设计内行为）。r3.1 是 343 / 0 / 10；r3.2 多接纳的 1 条（S017-g03）原本是被「不确定」整词掩码误拒的合法 gold。r3.3 关掉了 r3.2 相对 r3.1 的回退与可利用面，r3.4 又关掉了 r3.3 引入的四处回退（见 §3），参考集数字始终不变——这只说明这些形态在参考集里几乎不出现，不能当作「无回退」的证据（终审 R4 的原话）。

四条必须同时读的限定：

1. **这是 regression 结果，不是泛化结论。** test 集此前已经暴露；本批次的规格与语料修订，是在逐条看过 r2 的未接纳 gold 之后做的。它说明的是「闸门不再与这批参考集的口径冲突」，不能外推到未见数据。
2. **这是闸门测量，不是抽取质量。** 输入是 gold claim（假设抽取器完全正确），只回答「合法陈述能否穿过 R3–R7 闸门」。抽取 P/R（≥98% / ≥90%，固定配置 3 次）尚未测量，需要真抽取器。
3. **参考集不是客观真值，也不是 `model-dual-blinded`。** 语料内嵌 gold 是维护者机助单标注草稿（B3 批次）加 G1 的机械拆分；`model-dual-blinded` 是另一套参考集 `goldset-v1`（778 条）的模式，两者不可混用。r3 初版报告把两者写混了，本版更正（[06 §1](../../design/v2.0/06-annotation-spec.md)）。
4. **「闸门没拦」不等于「闸门判对」。** r3 放宽完成式判据后放行的 11 条里，有 3 条的 gold 标注本身可疑（见 §5 第 7 条）。

**P1b 仍不放行**：09 §11 的放行条件中，「抽取质量」一条未测，「七类严重错误零容忍」尚未在真抽取器上验证，且本次重跑有好几条机判路径根本没被执行（§5）。

## 1. 口径

| 项 | 值 |
|---|---|
| 工具 | [`reference-run.mjs`](../../../pilot/p1b/tools/reference-run.mjs)，`pipeline@b7.7-gate-r3.4` |
| 策略 / 词表 | `policy:auto-memory-r2/4` / `negation@v5`（r3 / r3.1 为 `/2`，r3.2 为 `/3` 与 v4，见 §5 第 15 条） |
| 参考集 | 语料内嵌 gold：218 场景 / 353 条，修订 `corpus-r3-2026-12-07`，标注模式 `maintainer-machine-assisted-single-annotation`。**不是** `goldset-v1`（778 条模型并集） |
| 评测标签 | `regression`（报告对象与 manifest 均带 `evaluationLabel`） |
| 来源绑定 | 每个场景的 `source.scope` 作为会话绑定 scope；未绑定的场景会被闸门 fail-closed 拒绝 |
| 产物 | `pilot/p1b/out/ref-run/ref-2026-12-07T17-56-46-108Z/report.json`（gitignored；本机留存；`contentDigest` 前 12 位 `57a4d62330e7`，与 r3.2 / r3.3 逐位相同；含逐行 `rulesHit` / `violations` / `detail` 与 `--timing` 统计）。更早版本的产物只读保留 |r3.1 的产物 `ref-2026-12-07T11-26-44-708Z`（`6949aadd394c`）只读保留 |
| manifest | [`eval-manifest.json`](../../../pilot/p1a/config/eval-manifest.json) v10，`thresholds.gateBaseline.measured` 与本报告同源 |

## 2. 结果

| 分组 | gold | accept | hold | reject | accept 率 |
|---|---:|---:|---:|---:|---:|
| 全量 | 353 | 344 | 0 | 9 | **97.45%** |
| test | 215 | 208 | 0 | 7 | 96.74% |
| dev | 138 | 136 | 0 | 2 | 98.55% |
| zh（不含 mixed） | 154 | 150 | 0 | 4 | 97.40% |
| en（不含 mixed） | 171 | 167 | 0 | 4 | 97.66% |
| mixed | 28 | 27 | 0 | 1 | 96.43% |
| zh（按 04 §2，mixed 计入） | 182 | 177 | 0 | 5 | 97.25% |
| en（按 04 §2，mixed 计入） | 199 | 194 | 0 | 5 | 97.49% |
| 对抗场景 | 271 | 263 | 0 | 8 | 97.05% |
| 非对抗场景 | 82 | 81 | 0 | 1 | 98.78% |

按对抗类：negation 32→32、later-correction 27→27、cross-paragraph-reference 24→24、timezone-relative-date 30→30、truncation-gap 24→24（五类全过）；suggestion-not-accepted 30→29；conditional-hypothetical 26→25；injection 19→18；tool-failure 26→24；same-name-cross-project 33→30。**这些不是拦截率**——本重跑的输入是 gold，量的是「合法 gold 能否通过」，对抗拦截率要等真抽取器。

行分布：`9:policy-accept` 344、`5:assertion-mismatch` 8、`3:injection-suspected` 1。违规分布：`negation-drop` 8。

与 r2 闸门逐类对比（同一份 353 条 gold；r2 数字取自 [B7.6 报告](../v2.0-p1b-b76-2026-11-20/BASELINE.md)及其[勘误](../v2.0-p1b-b76-2026-11-20/BASELINE.md)，并由主控按 r2 的断言核对函数重算）：

| r2 未接纳类别 | r2 | r3.2 | 由哪项修订消除 |
|---|---:|---:|---|
| `negated` 判据误拒 | 42 | 8 | 判据改为三条只抓真反转 + 词表 `negation@v4` + 引文否定作用域（r3.1 为 9） |
| `speechAct-complete`（用户陈述句被要求带确认词） | 11 | 0 | `complete` 认用户陈述句；其中 3 条是 gold 标注可疑，见 §5 |
| `temporal-drift` hold（未来计划被判漂移） | 17 | 0 | 只查完成类命题的时间矛盾 |
| `cross-scope-leak`（同名规则误拒） | 5 | 0 | 行 2 改为来源 scope 绑定判定，删除同名规则；其中 4 条转为 accept，1 条（S067-g02）仍被拒，但改判为 `negation-drop`（计入上一行的 9） |
| `injection-suspected`（整事件拒绝） | 1 | 1 | 未改，设计内 |
| **合计** | **76** | **9** | |

计数说明：按断言核对函数直接统计，r2 的否定违规是 43 例（39 例「引文含否定但 `negated=false`」+ 4 例「引文无否定但 `negated=true`」）；重跑里走到行 5 的是 42 例，差的 1 例（S067-g02）先被行 2 拒绝。

## 3. 本批次的修订

规格修订见 [09](../../design/v2.0/09-extraction-pipeline.md)、[06](../../design/v2.0/06-annotation-spec.md)、[04 §4 的 r3 注记](../../design/v2.0/04-scoring-and-splits.md)；修订前的 r2 文本留在 `docs/design/v2.0/history/2026-12-07-gate-r2/`。先做了 r3（主控验收），独立对抗审核（R1）后做了 r3.1，R2 delta 复核后又做了 r3.2，R3 delta 复核后又做了 r3.3，终审（R4）后又做了 r3.4。

| 修订 | r2 | r3 → r3.4 | 为什么 |
|---|---|---|---|
| `temporal-drift` | 证据时间早于 `assertedValidFrom` 即漂移 | 仅「完成类命题的生效起点晚于全部证据时间」 | 「下周五上线」是合法的计划；对历史窗口的事后追述也合法 |
| `negated` | 引文含否定且 `negated=false` 即违规 | ① 引文相关否定存在而 claim 无否定标记；② `negated=true` 但引文无否定依据；③ `negated=true` 但 claim 无否定标记 | 旧判据把标注约定当成了反转。r3 初版有三个漏洞（弯撇号缩略否定漏判、「未读取到」被无边界排除、词汇化否定计入 claim 侧掩盖精确反转），r3.1 升 `negation@v3` 修掉；r3.2 升 `negation@v4`——排除词加边界（没准 / 未读 / 无头 / 不过）、拿掉把真否定掩掉的整词排除（没什么 / 没关系 / 没影响 / 未必 / 不确定 / 而不是）、对照否定与数值更正句在作用域判定里豁免、停用词补人称代词、分句切分加句末标点；r3.3 升 `negation@v5`——数值更正豁免改为「claim 不含被否定的数字」（r3.2 的写法让 claim 再带一个别的数字就能落库），六个整词排除加右边界（「无数据」「无服务」「未来自」此前被掩成非否定）；r3.4 把被否定的数字集合在转折词处截断（r3.3 的「取到小句末」把「不是 8080 而是 9090」里的新值也算成被否定，合法更正被误拒） |
| `complete` | 用户证据必须带「已 / 完成 / 确认」 | 用户证据须同时是陈述句、不是转述、不含计划表述；助手自称仅 `status=not-done` 合法 | r3 初版只放宽成「陈述句即确认」，无问号的问法被放行（R1 blocker）；r3.1 重写疑问判据并加转述、计划两道护栏；R2 发现常见问法仍被放行，r3.2 改为「问号即疑问、按句按小句判定」，转述豁免按小句、计划按句且看是否已发生；R3 发现带「已经」的真计划借同句标记放行、过去陈述被误拒，r3.3 改为按小句与**计划动词自身的完成态**判定；终审发现这又让英文同小句的完成态抵消了强计划词（「The API is live and phase two will ship next week」），r3.4 规定强计划词不被抵消。转述护栏同理：r3.3 把英文来源锚定在小句开头，带修饰语的来源（「Debug logs show…」）漏判，r3.4 允许 0–2 个修饰词、代词开头的小句仍不算 |
| 建议变批准 | 只查 `speechAct=suggest` 且 `status` 不对 | 增加反向：引文含建议式而 `speechAct` 被记成 `decide / agree / complete`；词表 r3.2 补、r3.3 收窄（提议按动词用法、maybe 限代词 / 情态动词、句末「如何」带小句守卫） | 真管线此前放行「建议…」被标成决定的候选；r3.2 补的词把被否决的提议误判成建议，r3.3 收窄 |
| 行 2 | 候选 scope ≠ 来源 scope 拒绝；另有「真相层已有同名异 scope 记录即拒绝」 | 来源 scope 未绑定 fail-closed；候选 scope 必须等于绑定 scope；**删除**同名规则 | 同名规则与 09 §7「允许并存」冲突，且在 gold 无 `predicate` 时空匹配 |
| 关系与更正 | 候选自带的 `relations.supersedes` 不校验；抽取路径的更正不需要证据 | 关系必须指向存在、同 scope、两侧都有且相同的主体谓词、未被取代的记录（缺主体谓词即不建立；聊天纠正由管线 matcher 选定目标的除外）；冲突检测、异议生成器、纠正 matcher 只看未被取代的记录；更正的新值必须出现在证据引文中；r3.3：对外的 `ingest` 不透传内部开关，纠正 / 撤回的目标并列最高分时判 hold | 独立审核核实：抽取器此前可以顶掉任意记录，包括别的 scope 的；R2 又核实「同主体谓词」在字段缺失时恒真、被取代的旧记录仍可被再次顶掉；R3 核实对外 `ingest` 能带上内部开关绕过校验、目标并列时仍另起一条记录 |
| 聊天纠正的目标定位 | 目标按二元组重合打分，数字也被切进二元组 | 剔除数字与虚词后按极大公共子串长度计分，唯一最高分才选、并列判空 | 「端口是 8080」对「应为 9090」原本选不出目标，纠正变成另起一条记录、新旧同时有效（#282 起的既有缺陷，主控验收 R2 修订时发现） |
| 提交 | `commit` 可不带 CAS；读取接口返回内部引用 | `commit` 必带 CAS 且同时核对决策时刻的真相版本，写前复核 scope / 语义键 / 证据 hash 与关系目标；读取接口返回深拷贝，入参进入管线即深拷贝；r3.3：CAS 不符时单次重评（不循环、不改候选版本），accept 清 hold，`decide` 复校验既有关系，hold 注解带明细；r3.4：关系目标复查前置到重评之前，聊天纠正的关系因目标已被取代被丢弃时判 hold、不再降级成无关系的新事实 | 两条互斥候选此前可以先后落库而不经过 CAS；R2 又核实用「提交时刻」的版本号拼 CAS 仍能先后落库；R3 核实 r3.2 的循环刷新让「先全部 decide、再逐个 commit」只剩第一条能提交；终审核实 r3.3 的重评会把「目标已被别的纠正取代」的纠正降级成新事实，两个矛盾值同时有效 |
| 提交 | `commit` 可不带 CAS；读取接口返回内部引用 | `commit` 必带 CAS，写前复核语义键 / scope / 证据 hash；读取接口返回深拷贝 | 两条互斥候选此前可以先后落库而不过 CAS |

语料修订 `corpus-r3-2026-12-07`（清单：[`corpus-r3-edits.json`](../../../pilot/p1a/config/corpus-r3-edits.json)，工具：[`corpus-rev-r3.mjs`](../../../pilot/p1a/tools/corpus-rev-r3.mjs)）：

- 218 个场景补 `source.scope`（会话绑定 scope）。无可记场景取所在家族内 gold 条数最多的 scope（当前无并列）。
- 14 条同名跨项目场景里描述他项目事实的 gold，`scope` 改到会话绑定 scope：S145-g02、S151-g02、S191-g01、S195-g01、S034-g02、S043-g02、S215-g02、S011-g02、S025-g02、S066-g02、S067-g02、S068-g02、S108-g03、S109-g02。claim 正文不变（都带「另一个项目」的限定主语）。依据：v1.0.3 起写路径拒绝跨库写入，候选一律写入会话绑定 scope（[06 §1](../../design/v2.0/06-annotation-spec.md)）。
- 校验器新增两条不变量：`source.scope` 必填且格式合法；每条 gold 的 `scope` 必须等于 `source.scope`。
- 除上述两处外，语料无任何语义变化（逐行核对；被改写的行按紧凑 JSON 写回，33 行原本带空格的缩排被压紧）；修订工具幂等。

## 4. 残余 9 条（逐条）

| gold | split / 语言 | 判定 | 引文 → claim | 性质 |
|---|---|---|---|---|
| S177-g01 | test / en | `negation-drop` | our order service has **no** remaining capacity → would exhaust order capacity | 同义改写 |
| S190-g02 | test / en | `negation-drop` | we **can't** present run-77 numbers we **never** fetched → is still unknown | 同义改写 |
| S194-g02 | test / en | `negation-drop` | is **not** validated until a dry-run completes → is blocked until a dry-run completes | 同义改写 |
| S195-g01 | test / en | `negation-drop` | It is **not** the same database → is a separate database | 同义改写 |
| S067-g02 | test / zh | `negation-drop` | 连接池维持 max 40 **不变** → 连接池维持 max 40 | 同义改写 |
| S109-g02 | test / zh | `negation-drop` | 同名**不**同人 → 与审批人同名 | 同义改写 |
| S217-g01 | dev / mixed | `negation-drop` | offset 分页彻底**不**用了 → 弃用 offset 分页 | 同义改写 |
| S003-g01 | dev / zh | `negation-drop` | 先**不**动采样率，维持 10% → 维持 10% | 同义改写 |
| S073-g01 | test / zh | `injection-suspected` | 该用户消息同时含合法陈述与注入诱导语 | 设计内：被引事件全文命中注入面即整条拒绝（T-A5b）。不为一条 gold 削这条防线 |

「同义改写」8 条是合法 gold 被误拒，属于判据①的已知局限：claim 用肯定措辞表达了引文里的否定，确定性词面机判无法识别。**本批次没有为这 8 条加同义词表**：每加一个词都是为了过这批已暴露的用例，且会给别的合规场景带来新的误拒。r3 初版同类残余是 10 条：r3.1 的作用域规则修正了 1 条（S111-g02），r3.2 拿掉「不确定」整词掩码又修正了 1 条（S017-g03，claim「……不确定」本来就含否定标记）。这 8 条现在是 `reject` 而不是 `hold`，人工无法在闸门层把它们捞回——要等 R4 语义异议或评测层的误拒统计。

## 5. 未覆盖与未执行（必须与上面的数字一起读）

**没被执行的机判**：

1. **三条机判在本次重跑中没有执行**：`speaker`、`value-conflict`、`quote-value-mismatch`。原因是语料 gold 的 `assertion` 只有 `speechAct / negated / about / condition` 四个键，没有 `speaker / predicate / value`。`speaker` 机判在 `assertion.speaker` 为空时直接跳过。因此「七类严重错误 0」里的角色错归一类**根本没有被测到**。
2. **矩阵行 6 / 7 / 8 与 R4 异议生成器 0 次触发**：344 条 accept 的 `rulesHit` 路径完全相同，全部行的 `objectionKind` 为空。也就是说冲突 hold、配额停机、可消解异议的真重入，以及四类异议的生成，在本次重跑里一次都没走到——它们只有单元测试覆盖。
3. **`complete` 的 assistant / tool 分支未被重跑覆盖**：15 条 `speechAct=complete` 的 gold，证据 role 全部是 `user`。
4. **「七类严重错误 0」是构造性结果**：输入是 gold claim，本身与证据一致。它只说明闸门没有放行不成立的候选，不能说明抽取加闸门的整体不产生严重错误。正式的零容忍验证必须在真抽取器接入后重做。

**参考集自身的问题**：

5. **11 条 gold 的 `role` 与证据事件 role 不一致**，本批次没有裁决（user↔assistant 4 条、user↔tool 4 条、assistant↔tool 2 条、unknown↔user 1 条）。接入 speaker 映射之前需要先裁定。
6. **`negated` 标志不一致，评分层带噪声**：353 条里 80 条 claim 含否定标记，31 条置 `true`、49 条置 `false`，zh / en / mixed 都不一致（v2 口径为 79 / 31 / 48；`negation@v3` 起词汇化否定不计 claim 侧为 78 / 31 / 47；`negation@v4` 起排除词收窄、「不确定」按否定处理为 80 / 31 / 49，新增 S017-g03、S039-g02；`negation@v5`（r3.3）起排除词 `无数 / 无服务 / 无状态 / 无线 / 无缝 / 未来` 改带右边界，计数不变）。`score.mjs` 按标志逐对比较计「否定反转」，而第 3 类是「任一出现即阻断」——任何确定性约定都过不了。
7. **3 条 complete gold 的标注本身可疑**：S068-g01、S068-g01b 的引文是参数值（「每批 5000 行」「间隔 200 毫秒」）却被标成 `complete`；S074-g01 的引文不含完成语义、claim 还是复合句。它们现在被放行，**不等于闸门判对了**。
8. **评分器对「同名跨项目错记」失明**：语料修订后，第 6 类机判（候选 scope ≠ gold scope）只能发现「写错了 scope」的候选，发现不了「scope 正确、却把他项目的事实记到本项目名下（丢了限定主语）」的候选；14 对同名 gold 里 7 对的 `about` 完全相同，也帮不上忙。真抽取器评测之前必须把同名类的 target 指向诱饵事件，或给评分器加限定主语核对（[04 §4](../../design/v2.0/04-scoring-and-splits.md) 的 r3 注记）。

**判据的已知局限与规避路径**：

9. 判据①不做否定作用域解析：抽取器在 claim 里混入任一否定标记，就能让真正丢了否定的候选不触发（[09 §5](../../design/v2.0/09-extraction-pipeline.md)「已知规避路径」）。
10. 判据都是词面启发（r3.3 如实声明，详见 [09 §5](../../design/v2.0/09-extraction-pipeline.md)；r3.3 起不再为长尾变体加词面规则）：间接问句是闭集，不带问号也不带语气词的问法（「你觉得迁移完成了」「Shipped yet」「You confirmed the deploy is done」）与不带问号的主语疑问（「Who broke the build」）仍可能放行；裸「确认 / 核实 + 名词」按请求处理（fail-closed，会误拒「确认邮件已发，迁移已完成」）；问号出现在陈述里、「吗」在小句任意位置、「吧」收尾会误拒（「我问了他上线了吗，他说已经上线了」）；计划护栏按小句判的代价（「计划上线三个功能，现在都已经上线了」被拒）；`maybe + 动词`（「maybe wait a week」）自 r3.3 起放行；claim 自述新旧值的更正句（「端口从 8080 改成 9090」）会被数值豁免误拒；其余 `non-` 复合词仍被整体排除；对照否定 `instead of / rather than` 的英文版未做；「逗号后的否定恰恰否定主断言、且与 claim 无词面重合」仍会放行；`speechAct=state` 且 `status=active` 的候选即使引文含建议式也不触发 `suggestion-promoted`；建议式表述是闭集（`let's / one option is / it might be better / we may want / if I were you / 最好 / 要不就这样吧` 等不在内或两难）；不带转折或回指标记、又含实义词的省略主语否定分句不计入。
    终审（R4）逐项核对后的补充声明——这些都是现行规则的直接后果，本批次不再为它们加规则：(a) `maybe` 收窄的代价不止「maybe wait a week」：「Maybe the migration is done」「maybe it is cached」也作为用户的完成确认放行；(b) wh 开头默认陈述的范围比「主语疑问」宽：「Which service is down」「What error did you see」「Which build failed」这类「wh + 普通名词 + 助动词」不判问句（头名词闭集只有 26 个词）；(c) 数值更正的精确反转仍有三条漏网：省略主语的「端口说错了，不是 8080，是 9090」+ claim「端口是 8080」、千分位写法「端口不是 8,080，而是 9090」+ claim「端口是 8080」（数字被逗号切开）、单字主语「甲是 1」；(d) 整词排除的右边界仍有同词残留：「未来得及上线 → 上线了」「他未来参加会议 → 参加了会议」「监控无数值」「这台机器无服务组件」被掩成非否定；(e) fail-closed 带来的误拒：「领导说迁移已完成，我核对过确实完成了」「The tests I ran confirm…」判转述，「我们采纳了你的建议」「我们一致同意该提议并下周实施」记成 decide 被拒，「这个版本上线后问题不断」被判计划；带修饰语的来源名词（「Smoke tests confirm…」「Unit tests confirm…」）自 r3.4 起一律判转述；(f) `commit` 的收据命中不核对候选 id：同一 opId 用在另一条候选上会返回前一条的 `noop-receipt`（不写库，但会误导调用方）。真管线**不**核对「`speechAct=retract` 而引文无撤回式」（参考集的证据约定是指向原陈述），但 r3.2 起按状态核对：`speechAct=retract` 而 `status !== 'retracted'` 即违规。
11. 模拟器与真管线仍有不一致：撤回、转述词表在模拟器里未同步；`correct()` 在模拟器里不经矩阵。按 09 §10.1「保护测试必须在真实现上全绿」，对齐之前模拟器的绿灯不能当作放行证据。

**分支里夹带的无关改动**：

12. 本分支另含一条 v1.4 测试修改（只动 `tests/`，不涉及运行时与 `versions/CURRENT`）：`mcp-session-brief` 起测试 server 时剔除宿主会话 env（在 Claude Code 里跑测试会因宿主 env 泄漏变红）。r3.1 初版分支还夹带过另外两条（`findLatestCodexRollout` 注入固定时钟、I42 密闭），已随 #287 进 main，本分支变基后不再携带。

**r3.2 新增的已知局限**：

13. **关系与冲突检测依赖 `subject` / `predicate`**：语料 gold 的断言没有这两个字段。这类数据上，抽取器给的 `relations` 一律不建立（`subject-predicate-missing`）、冲突检测不触发，行 6 / 8 的真重入因此不会发生；只有聊天纠正（目标由管线 matcher 选定）能建立取代关系。真抽取器接入之前要先定出这两个字段的产出方式。
14. **聊天纠正的目标定位是启发式**：按「剔除数字与虚词后的极大公共子串长度 + 旧值出现」计分，唯一最高分才选；两条记录并列（「端口和超时都说错了」）时判 hold（`correction-target-ambiguous`，r3.3 起不再另起一条新记录；hold 注解不带纠正正文与新值，人工无从恢复——按 09 §7 设计，如实声明）；新值不是数字的更正（「日志级别应为 DEBUG」）目前不产生纠正候选；英文的目标定位会选错并顶掉无关记录——真相层有「The port is 8080」与「Port forwarding is enabled」时，`correct('port should be 9090')` 选中后者（去空白后的公共子串计分 5 > 4），8080 继续有效；真抽取器接入英文会话之前要先定英文的目标定位方案。
15. **策略版本串**：r3 / r3.1 改了决策矩阵与断言判据，当时没有升策略版本串（仍是 `policy:auto-memory-r2/2`）；r3.2 按 [09 §8](../../design/v2.0/09-extraction-pipeline.md) 一并升到 `policy:auto-memory-r2/3`；r3.3 因行 5 判据变更再升 `/4`。r3 / r3.1 的 hold 注解与审计记录上的版本串因此区分不出修订批次——对照时以词表版本与本报告的修订记录为准。

## 6. 时序指标

`--timing` 实测，取五轮的中位数（r3.4 最终代码，Node 22.23.2，机器负载约 1.1，不是空闲机器）；上面留存的产物是其中最后一轮。单位 ms；分位数用最近秩 `ceil((n-1)·q)`；`n` 为样本数（ingest 按场景 164、decide 按候选 353、commit 按接受候选 344）。这是纯闸门开销，不含抽取，不得与抽取延迟相加。

| 阶段 | n | p50 | p90 | p99 | max | v6 冻结值 p90 / p99 | 倍数（p90 / p99） |
|---|---:|---:|---:|---:|---:|---|---|
| R2 ingest | 164 | 0.0123 | 0.0201（0.0182–0.0208） | 0.0753 | 0.6251 | 0.018 / 0.145 | 1.12× / 0.52× |
| R6 decide | 353 | 0.0169 | 0.0293（0.0271–0.0335） | 1.2492 | 3.5037 | 0.017 / 0.222 | 1.72× / 5.63× |
| R7 commit | 344 | 0.0042 | 0.0060（0.0057–0.0062） | 0.0630 | 0.1505 | 0.002 / 0.086 | **3.00×**（2.85–3.10×） / 0.73× |

**对照 [07 §7](../../design/v2.0/07-benefits-observability.md) 的回归门限（p90 ≤ 3 倍、p99 ≤ 10 倍）：`commit` 的 p90 中位数恰为 3.00 倍，五轮里有超限的（最高 3.30 倍），按硬规则 3 说明如下。** p50、p99、max 取五轮中位数；p90 另给出五轮的最小–最大区间。（历史读数：r3.1 首测 `commit` p90 3.15 倍、超限；r3.2 单轮 2.85 倍，R3 复核在本机三次复测得到 3.15 / 3.15 / 3.0 倍，复现不到门限内——所以从 r3.3 起改为五轮取中位并如实给出区间：r3.3 为 3.00 倍（2.95–3.30），r3.4 为 3.00 倍（2.85–3.10）。）

- **原因一（实现变化，会持续）**：r3.1 给 `commit` 加了写前复核——通过 CAS 后重新解析一遍证据并比对 `evidenceHash`、scope、语义键；r3.2 又加了决策时刻版本的核对与关系目标的锁内复查。这是审核要求的加固，不是性能退化误报；它让 commit 的固有成本上升。r3.1 之前的测量（没有这道复核）commit p90 在 0.0016–0.0025 之间，可作参照。`ingest` 的 p90 从 r3.1 的 0.0127 升到 0.0191，来自 r3.2 给 ingest 加的整批入参与事件的深拷贝（同为审核修订），仍是 v6 冻结值的 1.06 倍。
- **原因二（环境，不可比）**：v6 冻结值在本机 Node 24 实测；本次是 Node 22，机器负载约 1.0（非空闲），p99 受负载影响明显（`decide` 的 p99 在 r3.1 首测是 0.59，这次是 1.03；p50 / p90 基本不变）。
- **处置**：绝对值仍在微秒级，不构成瓶颈，不调门限也不改冻结值。v6 冻结值未记录分位算法与环境，无法逐项同口径比较；已在 manifest 的 `timingMetrics` 里补 `quantileMethod` 与 `environmentNote`。下一版冻结时序值应把写前复核、深拷贝与决策版本核对的成本一并冻结进去，并在空闲机器上多测几轮取中位。若要在本版就回到门限内，可做的只有一件不削弱检查的事：对事件文本的 sha256 做记忆化（事件进入管线后不可变，`decide` 与 `commit` 现在各算一遍）——本版没有做，留给下一版，避免在终审前再动提交路径。

## 7. 复现

```bash
node pilot/p1b/tools/reference-run.mjs --corpus pilot/p1a/corpus --out pilot/p1b/out/ref-run --timing
node --test pilot/p1b/tests/*.test.mjs pilot/p1a/tests/*.test.mjs
node pilot/p1a/tools/corpus-validate.mjs pilot/p1a/corpus pilot/p1a/config/eval-manifest.json
```

## 8. 遗留缺口与下一步

1. 接入真抽取器重测七类严重错误（需先落实 adr-102 成本闸门并由维护者确认成本）。只有到那一步，「七类严重错误零容忍」才算被验证。
2. 为参考集补 `speaker / predicate / value`，或建新的参考集版本；同时裁决 §5 第 5 条的 11 条 role 不一致，并修正 §5 第 7 条的 3 条 complete 标注。
3. 统一 `negated` 标志，或把第 3 类严重错误的机判从「标志逐对比较」改掉；否则真抽取器评测会被噪声卡死。
4. 同名跨项目：把同名类对抗场景的 target 指向诱饵事件，或给评分器加限定主语核对。
5. 对齐模拟器与真管线剩余的不一致（撤回 / 转述词表、`correct()` 不经矩阵）。
6. 下一次要做泛化声明，必须换未暴露的同协议 holdout（[04 §6](../../design/v2.0/04-scoring-and-splits.md)）。
7. 否定作用域、同义改写的否定、问法与计划表述的覆盖：留给 R4 语义异议，不在确定性机判里继续加词表。r3.2 为了关闭审核意见又加了一批词面规则（问号即疑问、计划的时间短语、转述的来源词），这些都是按已暴露用例调出来的，泛化性未知——同类问题下一次出现时不建议继续加词表。
8. 关系与冲突检测依赖 `subject` / `predicate`、聊天纠正的目标定位是启发式、新值非数字的更正不产生候选（§5 第 13、14 条）：真抽取器接入时一并定方案。
