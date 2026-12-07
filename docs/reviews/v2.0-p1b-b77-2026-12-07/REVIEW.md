# B7.7 对抗审核记录（闸门口径 r3 版本化修订）

> doc-kind: history
> doc-version: 1.7

对象：分支 `p1b/gate-r3`（issue #285），起于 main `5b2d84f`，R1 收口后变基到 `484183e`（#287）。下文「main 上」的行为均指基线 `5b2d84f`；当前重跑摘要为 `57a4d62330e7`（accept 344 / hold 0 / reject 9；r3.2 与 r3.3 逐位相同）。规格修订见 [09](../../design/v2.0/09-extraction-pipeline.md)、[06](../../design/v2.0/06-annotation-spec.md)、[04 §4 的 r3 注记](../../design/v2.0/04-scoring-and-splits.md)；重跑结果见 [BASELINE](BASELINE.md)。

## 安排

| 轮 | 审核者 | 视角 | 结论 |
|---|---|---|---|
| R1 | glm-5.4 独立实例 ×2（只读 + 探针） | ① 规则一致性、安全与可绕过性；② 评测有效性、语料修订、结论是否过度声明 | 均 REQUEST_CHANGES：① 2 blocker + 6 major + 5 minor；② 4 major + 10 minor |
| R2 | glm-5.4 独立实例 ×1（只读 + 探针） | 对 R1 修订做 delta 复核 | REQUEST_CHANGES：1 blocker + 10 major + 9 minor；R1 的 27 条处置里 24 条属实、3 条只部分属实 |
| R3 | glm-5.4 独立实例 ×1（只读 + 探针 + 58 个变异） | 对 R2 修订做 delta 复核 | REQUEST_CHANGES：1 blocker + 6 major + 5 minor；R2 的处置 20 行里 19 行属实，M1 的后半与主控发现的第 2 行不属实 |
| R4 | glm-5.4 独立实例 ×1 | 对 R3 修订做 delta 复核 | 待回填 |

开发由 glm-5.3-flash 子 agent 分任务实现（A1–A10），主控负责规格、任务书、原型验证、验收与集成。审核者与被审代码不是同一个模型；审核者与语料 gold 的产出模型（B3 批次的 GLM 子代理）同族，**同源偏差未排除**——两位审核者都指出，「10 条残余属同义改写」「48 条 negated=false 属标注不一致而非 gold 错标」这类语义等价判断可能与标注者共享同一种读法。

主控对 R1、R2、R3 的每一条意见都先用探针在代码上复现，全部成立后才派修订；没有照单修改，也没有仅凭审核者描述就改代码。修订交付后主控再独立重跑审核者的探针与变异，验收时发现的额外问题由主控自己修或追加派发（见「R2」一节末尾）。

## R1 处置

「处置」取值：已修（代码或文档已改，有测试或文档证据）／声明（属已知局限或需另行裁决，已在规格或基线报告里如实写明，本批次不修）；R1 的全部意见在 r3.1 成文时已关闭；R2 复核后对其中 4 条、R3 复核后又对其中 2 条作了更正（见各行末尾的「R2 复核 / R3 复核」注记）。

### 视角一：规则一致性、安全与可绕过性

| 编号 | 严重度 | 问题 | 主控复现 | 处置 |
|---|---|---|---|---|
| B1 | blocker | 词表漏判引文里的真否定：弯撇号缩略否定（don’t）不识别；「未读取到」「没准备好」因无边界排除被当成非否定 → 否定反转落真相层 | 复现（三例均通过并落库） | 已修（A5）：撇号归一；带边界的排除；`negation@v3` |
| B2 | blocker | 完成式放宽后，无问号的问法（上线了吧 / 何时上线 / did the deploy go through…）被当成完成确认，9 例在 main 上原被拒 | 复现（9 例全部 accept + commit） | 已修（A5）：疑问判据重写；完成式另加转述、计划两道护栏。R2 复核：R1 所举例句已拒，但常见问法仍被放行——r3.2 重写为疑问判据 v4（见 R2 B1、M8） |
| M1 | major | 候选自带的 `relations.supersedes` 不校验：可顶掉无关记录、异 scope 记录；目标不存在也 accept | 复现（目标不存在仍 `correction-applied`） | 已修（A6）：关系逐条校验，不合法丢弃并记 `droppedRelations`。R2 复核：「同主体谓词」在字段缺失时恒真，无关记录仍可被顶掉——r3.2 补（见 R2 M1） |
| M2 | major | 用户转述「文档里写着已完成」被当作用户直接确认 | 复现 | 已修（A5）：`user-relayed`（完成式与 speaker 两处），第一人称自指除外 |
| M3 | major | `temporal-drift` 收紧后，`assertedValidFrom` 为空或不可解析的完成类命题没有「未做变已做」护栏 | 复现 | 部分修复（A5）：引文或 claim 含计划词表即拒（`future-plan-as-complete`）；词表覆盖不到的计划表述仍会放行——[BASELINE §5](BASELINE.md) 第 10 条声明 |
| M4 | major | 模拟器与真管线是两套判据：09 §10 自己举的注入例句真管线放行；建议句标 decide 真管线放行；撤回无撤回式真管线放行；模拟器否定判据读错引文；同批 ingest 下标错位 | 复现（注入例句、建议句均 `policy-accept`） | 部分修复（A6）：注入 / 建议 / 否定 / 完成词表共享，策略版本从真管线导入，下标错位修正；撤回与转述词表在模拟器里未同步、`correct()` 在模拟器里不经矩阵——[BASELINE §5](BASELINE.md) 第 11 条声明。真管线**不**加「撤回式缺失即违规」：参考集对被撤回命题的证据约定是指向原陈述，加了会误拒合法记录（规格 09 §5 已注明） |
| M5 | major | 多处变异没有用例变红：报告字段、词表逐词、停用词、「首分句恒计入」、`correct()` 的未绑定守卫 | 采信（审核者跑了 45 个变异） | 已修（A5 / A6）：词表逐项一例（约 300 条断言）、报告字段逐键断言、`timingStat` 固定样本、首分句规则向量、`T-C45` 未绑定守卫；主控另做三轮变异自检 |
| M6 | major | 真相层写路径缺复核：`addTruthRecord` 绕过矩阵写任意 scope；`commit` 不带 `expected` 完全跳过 CAS；`get()` 返回内部引用可改 scope | 复现（任意 scope 进 `packInputs`） | 已修（A6）：`seedTruthRecord` 仅测试使用；主控收口时进一步改为只在显式开 `testHooks` 的管线上挂载，生产管线对象上没有这个入口（T-C46）；`expected` 必填；写前复核语义键 / scope / 证据 hash；读取接口全部深拷贝、`ingest` 入参进入管线即深拷贝（T-C47；主控探针发现入参与真相层读取接口原先仍是引用）。R2 复核：写前复核的语义键 / scope 两项无可达的测试路径、`commit` 不核对 `expected` 是否来自决策时刻、`decide()` 首次返回的 `evidenceHash` 为空——r3.2 补（见 R2 M3、M9、M10） |
| m1 | minor | 作用域与词表造成合规候选误拒（「我没时间，端口是 8080」）；逗号后短否定漏判（but not yet） | 复现 | 已修（A5）：分句同一规则 + 回指省略式；无标记又含实义词的省略主语否定分句仍不计入——已声明 |
| m2 | minor | 英文疑问判据误伤陈述句（the patch, once approved, was deployed…）；中文「呢」误判 | 复现 | 已修（A5） |
| m3 | minor | 文档与记录漂移：REVIEW 变异表不准；09 决策样例仍是 r2/1；模拟器策略版本未升；注释写 `--scenarios` 实现只认 `--only`，照注释跑会静默全量并落盘；分位算法与环境未入 manifest | 复现 | 已修（A6）：样例、策略版本、别名、未知选项报错；本文件变异表已按实测重写；manifest 的分位算法与环境说明——已修（A7：manifest v7 的 `quantileMethod` / `environmentNote`） |
| m4 | minor | 新测试文件含裸 NUL 字节，git 视为二进制 | 复现（字节偏移 2775） | 已修（A7：改成转义写法，全仓扫描无 NUL 字节） |
| m5 | minor | 抽取路径的「更正」证据绑定弱于聊天纠正路径：新值无任何证据也能顶掉旧值 | 复现 | 已修（A6）：行 6 / 行 8 都要求新值绑定证据，`T-C8` / `T-C19` 夹具改为带更正句 |

### 视角二：评测有效性、语料修订、结论是否过度声明

| 编号 | 严重度 | 问题 | 主控复现 | 处置 |
|---|---|---|---|---|
| M1 | major | 参考集标注模式错标：语料内嵌 gold 被标成 `model-dual-blinded`（那是 goldset-v1 的模式） | 属实（沿用自 B7.6 的同类错误） | 已修：[BASELINE](BASELINE.md) 限定 3 与 §1、[06 §1](../../design/v2.0/06-annotation-spec.md)「语料内嵌 gold 的来源」；manifest 的 `annotationMode`——已修（A7）；B7.6 报告勘误——已修（A7，第 5 条） |
| M2 | major | 语料修订后评分器识别不了「同名跨项目错记」（scope 正确但丢限定主语）；同名类 target 多指向助手消息；7/14 对同名 gold 的 `about` 相同 | 属实 | 声明：[04 §4 r3 注记](../../design/v2.0/04-scoring-and-splits.md)、[06 §1](../../design/v2.0/06-annotation-spec.md)「同名跨项目区分的边界」、[BASELINE §5](BASELINE.md) 第 8 条。不在本批次修评分器：需要版本化的语料修订（把 target 指向诱饵事件）或给评分器加限定主语核对，列为真抽取器评测的硬前置 |
| M3 | major | 「complete 11→0 全是判据过严」归因不全：其中 3 条 gold 的引文不表达完成 | 复现 | 已修：[BASELINE](BASELINE.md) §2 表与 §5 第 7 条、[06 §1](../../design/v2.0/06-annotation-spec.md)；这 3 条的标注留待新参考集版本修正 |
| M4 | major | `negated` 标志不一致只有定性声明，没有量化与后果 | 复现（31 true / 48 false） | 已修：[BASELINE §5](BASELINE.md) 第 6 条、[06 §1](../../design/v2.0/06-annotation-spec.md)；统一标志或改第 3 类机判列为真抽取器评测前置。R2 复核：计数是 v2 词表口径，r3.2 按 v4 实测改为 80 / 31 / 49（见 R2 m1） |
| m1 | minor | 对比表与旧报告勘误三处不准：cross-scope 实为 4 转 accept + 1 改判；B76 的「43（34+9）」拆分不对；计划 B7.6 行仍写 15.3% | 复现（r2 精确拆分 39 + 4） | 已修（BASELINE 对比表与计数说明）；B76 追加勘误与计划行——已修（A7：勘误第 6 条；计划 B7.6 行改为 21.5%） |
| m2 | minor | manifest 的 `frozenAt` 早于它所冻结的数字 | 属实 | 已修（A7：取实跑回填时刻） |
| m3 | minor | 时序表主行数字对不上任何留存产物；未提示 Node 22 与 Node 24 的环境差异 | 属实 | 已修：主行绑定到留存产物，补环境说明；`commit` p90 超 3 倍门限并按硬规则解释 |
| m4 | minor | 修订工具三处不严谨：被触行格式被压紧未说明；不校验 `to` 是否等于绑定 scope；经符号链接路径调用时静默不执行且 exit 0（`corpus-validate` 同样） | 复现（经 `/tmp` 路径调用 exit 0 无输出） | 已修（A7：p1a 的 9 个工具由 A7 替换；p1b 的 `reference-run.mjs` 由主控替换并加 R6-15，变异自检恢复旧判断 → R6-15 变红）：JSDoc 说明、落盘前校验、统一的 `isMain` 入口判断（10 个工具） |
| m5 | minor | 新测试文件含 NUL 字节 | 同视角一 m4 | 已修（A7：改成转义写法，全仓扫描无 NUL 字节） |
| m6 | minor | 模拟器策略版本串没有随 r3 升级 | 属实 | 已修（A6） |
| m7 | minor | 陈旧陈述：p1a README 的测试数、p1b README 的「goldset」措辞、09 决策样例、重跑工具注释 | 属实 | 09 与注释——已修（A6）；两个 README——已修（A7） |
| m8 | minor | 「无可记场景取家族主 scope」没有定义 | 属实（14 个家族无并列） | 已修：[06 §1](../../design/v2.0/06-annotation-spec.md) 写死规则 |
| m9 | minor | 分组未按 04 §2（mixed 计入 zh / en）；未执行清单不全（行 6 / 7 / 8 与异议生成器 0 次触发；complete 的 assistant / tool 分支未覆盖） | 属实 | 已修：[BASELINE](BASELINE.md) §2 补 04 口径两行，§5 补第 2、3 条 |
| m10 | minor | 分支夹带了与 #285 无关的 v1.4 测试改动 | 属实 | 声明：[BASELINE §5](BASELINE.md) 第 12 条（都只动 `tests/`）。其中两条（时钟夹具、I42 密闭）已随 #287 进 main，变基后分支只剩 `mcp-session-brief` 一条 |

### 审核者确认成立、无需修订的要点

两位审核者各自独立复跑了参考集，数字与报告逐项一致；确认以下声明如实：regression 标注到位、闸门测量不等于抽取质量、七类严重错误 0 是构造性结果、三条机判未执行、判据①的规避路径、语料修订未引入错误归因（14 条 claim 都带他项目限定主语）、修订工具可复现且幂等、manifest 阈值数值未变。

## 变异自检

09 §10.2 要求保护测试能被破损实现打红。本批次在临时副本上复核（仓库文件零修改）：

| 破损 | 变红的测试 |
|---|---|
| 注释掉 `negationViolations` 里的 `negation-drop` | T-A19 第 2 例；`assertion-checks.test.mjs` 的 negation-drop 用例 |
| 删除 `pipeline.mjs` 的「未绑定 → reject」 | T-C2c、R6-8 |
| 删除 `ingest` 的关系校验 | T-C37 |
| 同时删除行 6 与行 8 的证据绑定（两处互为冗余，单删一处另一处兜住） | T-C41 |
| 删除 `commit` 的「`expected` 必填」 | T-C38 |
| 把 `seedTruthRecord` 的 `testHooks` 守卫改成恒真（生产管线又有了绕过矩阵的写入口） | T-C46 |
| 读取接口改回浅拷贝、`ingest` 不再深拷贝入参 | T-C47 |

r3.2 修订（R2）的变异自检——A9 的 15 个、A8 的 6 组、主控的 3 项，全部变红；下表是其中代表性的几行（完整清单见 [基线报告](BASELINE.md) §3 与 p1b README）：

| 破损 | 变红的测试 |
|---|---|
| `validateRelation` 去掉 `subject-predicate-missing` / `ambiguous-target` / `target-already-superseded` / 重复目标去重 | T-C50 / T-C51 / T-C52 / T-C53 |
| `findConflict` 不排除已取代记录；`commit` 去掉关系目标的锁内复查 | T-C52；T-C60 |
| `casMatch` 不核对决策时刻的版本 | T-C59 |
| `events` 改回按引用持有；`ingest` 撤销整批预拷贝 | T-C40、T-C63；T-C47、T-C64 |
| 写前复核去掉 `E_SCOPE_MISMATCH` / `E_CANDIDATE_MUTATED` | T-C55 / T-C56 |
| 聊天纠正的关系按抽取器关系校验（去掉 `pipelineGenerated`） | T-C65 |
| 纠正目标定位：数字放回参与匹配 / 去虚词剔除 / 长度 1 也计分 / 去并列判空 | T-C66 / T-C68 / T-C70 / T-C67、T-C71 |
| 疑问判据去掉问号规则；自指豁免改回整段；计划护栏去掉「已经发生」标记 | `assertion-checks.test.mjs` 的三条「r3.2 变异钉住」用例 |
| 计划护栏去掉 claim 侧 / 去掉 `not-done` 豁免 / `PROMOTABLE_ACTS` 去掉 `agree` | 主控补充的三条用例 |

r3.3 修订（R3）的变异自检——A10a 的 17 个、A10b 的 12 个，全部变红；代表性几行：

| 破损 | 变红的测试 |
|---|---|
| 数值豁免改回「claim 含另一个数字」 | r3.3 数值更正句用例 |
| 确定型恒为计划不再不可抵消；去掉过去时间标记 / 定语化 / 英文完成态 | 计划必须拒；计划误拒收窄；计划变异钉住 |
| 无数改回整词排除；转述「确认」删除；英文来源去掉行首锚定 | 排除词右边界两例；转述来源用例 |
| 提议 / maybe 的收窄回退；句末「如何」去掉「不」守卫 | SUGGEST_RE 收窄；suggestion-promoted 误拒修复 |
| 附加问强制带问号；小句「了」结尾不再抵消 | 结构 pin；EN_TAG；r3.2 计划误伤修复 |
| 对外 ingest 透传内部开关 | T-C72 |
| 去掉重评；重评后不核对候选版本；hash 维降级（null 视为相符） | T-C59；T-C75；T-C13、T-C24 |
| accept 不清 hold；去掉 decide 的关系复校验 | T-C74；T-C60 |
| hold 注解去掉明细（两种 hold 各一处） | T-C13、T-C75；T-C60 |
| 去掉 tie 判定；并列退化到缺 predicate 池；tie 标志恒 false | T-C76、T-C77；C-15、C-16；C-15、C-16、T-C71 |
| 纠正 matcher 不排除已取代记录 | T-C80 |

## R2

R2 是对 R1 修订（r3.1）的 delta 复核：glm-5.4 独立实例，只读 + 探针，核实 27 条 R1 处置并在修订里找新问题。结论 REQUEST_CHANGES：1 blocker + 10 major + 9 minor。主控把审核者的探针（问句 68 例、否定、转述 / 计划、管线综合、决策记录、关系校验）在当前代码上逐条重跑，全部复现属实；修订分两个任务并行（A8 断言层、A9 管线层），各自带逐条验收探针与参考集回归硬约束，交付后主控独立重跑探针与变异。

### 处置

「处置」取值同 R1。与 R1 不同的是：本表所列意见**没有声明项**——除 m9 的后半截（见该行）之外全部已修；r3.2 新增的已知局限单列在 [BASELINE §5](BASELINE.md) 第 13–15 条。

| 编号 | 严重度 | 问题 | 主控复现 | 处置 |
|---|---|---|---|---|
| B1 | blocker | 疑问判据 v3 仍把常见问法与确认请求当成「用户的完成确认」，accept 并 commit（「上线了？」「啥时候上线」「请确认迁移已完成」「And is the migration done?」「It's done, no?」） | 复现（68 例探针：问句漏判 33、陈述误伤 18；端到端 10 例全部 accept + commit） | 已修（A8）：疑问判据 v4——问号即疑问、按句切分、中文按小句、英文逗号后不再触发助动词规则、补祈使式 / 附加问 / 间接问。同一探针现为漏判 0、误伤 0 |
| M1 | major | 关系「同主体谓词」在 `subject` / `predicate` 缺失时恒真（`undefined === undefined`），无关记录仍可被顶掉 | 复现（两条无关记录被同时标 superseded） | 已修（A9）：任一侧缺字段即不建立关系（`subject-predicate-missing`）。主控补充：聊天纠正的目标由管线 matcher 选定、候选断言继承自目标，不受此限（`validateRelation` 的 `pipelineGenerated`，只有 `correct()` 内部可用，对外的 `ingest` 不暴露；T-C65） |
| M2 | major | 「未被取代」只在 ingest 时校验：A 被 B 取代后，C 再指向 A 仍生效，B、C 同时有效 | 复现（异议生成器把 `supersedes → A` 加了回去） | 已修（A9）：冲突检测、异议生成器、纠正 matcher 只看未被取代的记录；decide 追加关系复用同一校验；`commit` 锁内复查关系目标，被取代则 hold（`relation-target-superseded`） |
| M3 | major | `commit` 不核对 `expected` 是否来自决策时刻；两条互斥候选用「提交时刻」的版本号拼 CAS 仍可先后落库 | 复现（X、Y 都 committed，同时有效） | 已修（A9）：`decide` 记下决策时刻的 `candidateVersion / evidenceHash / expectedTruthRevision`，CAS 同时核对当前版本与决策时刻版本，不等即真刷新重评；`reference-run` 改用 `decide()` 的返回值 |
| M4 | major | 排除词仍掩掉真否定（没准时 / 未读消息 / 毫无头绪 / 不确定 / 没影响 / 不过审 / 而不是）；同一批词又让 `negated=true` 的合法 claim 被拒 | 复现（B 段 8 例通过并落库；B-10 / B-11 被拒） | 已修（A8）：`negation@v4`——「没准 / 未读 / 无头 / 不过」加边界，拿掉六个整词排除，`non-compliance` 类按否定处理；B-1 ~ B-9 全拒、B-10 / B-11 通过。其余 `non-` 复合词仍整体排除——声明（09 §5）。R3 复核：另六项整词排除（无数 / 无服务 / 无状态 / 无线 / 无缝 / 未来）仍掩掉真否定，r3.3 加右边界（见 R3 M4） |
| M5 | major | 否定作用域误拒两类合法候选：人称代词不在英文停用词表；数值更正句「端口不是 8080，而是 9090」 | 复现（E-1 ~ E-4） | 已修（A8）：停用词补人称代词与所有格；否定词紧跟数字且 claim 含另一个数字时不计入；另补句末标点切分与英文轻量词干。E-1 ~ E-6 通过，E-7（claim 含同一个数字）保持拒 |
| M6 | major | 转述护栏：换说法即放行（22 个变体）；第一人称豁免没有作用域；「没有其他说明」被误判 | 复现（A 段 22 条全过；B 段 3 条被豁免；C 段 6 条误拒） | 已修（A8）：转述词表补「来源 + 动词」「人称 + 动词」（他 / 带左边界）、`I was told / per the docs / as mentioned in`；自指豁免按小句；被否定的转述不算转述；`isRelayedQuote` 是唯一实现（`checkSpeaker` 与完成式共用）。A 段全拒、B 段全拒、C 段全过 |
| M7 | major | 计划护栏：`we'll / by Friday / 这周五上线` 等基本排期放行；「按计划已完成」「no pending work」类陈述被误拒 | 复现（D 段 23 条放行；「计划误伤」6 条被拒） | 已修（A8）：计划按句判定——补时间短语 + 动词、`'ll / by Friday / aim to / hope to / planned for` 等；同句有完成态标记不算计划；`按计划 / as scheduled / pending work` 等固定短语排除。D 段全拒、误伤 7 条全过。R3 复核：「已发生标记」按整句判，带「已经」的真计划放行、过去陈述被误拒，r3.3 改为按小句与动词完成态（见 R3 M1） |
| M8 | major | 疑问判据误伤明确的完成陈述（「The patch, once approved, was released」「无论如何，迁移已经完成了」等 18 例） | 复现 | 已修（A8）：同 B1——逗号后不触发助动词规则、句首 wh 后紧跟代词不算问句、「是否……由……决定」等嵌入式不算、无论 / 不管 / 哪怕开头不算 |
| M9 | major | r3.1 新增的多项检查变异后没有测试变红（关系校验的三个丢弃理由、写前复核的语义键 / scope、新值的数值比较、计划护栏的 claim 侧与 `not-done` 豁免、读取接口深拷贝、`contentDigest`） | 复现（主控复做其中 5 个，全绿） | 已修（A8 / A9 / 主控）：逐项补用例；A9 的 15 个、A8 的 6 组、主控的 3 项变异全部变红（见「变异自检」） |
| M10 | major | `decide()` 首次返回的决策记录 `evidenceHash` 为 `null`，照 09 §6 用它拼 CAS 必然 hold；`reference-run` 为此绕开它读 `get()` | 复现 | 已修（A9）：返回对象在求值之后组装 |
| m1 | minor | `negated` 标志的计数是 v2 词表口径（79 / 31 / 48），v3 实为 78 / 31 / 47 | 属实 | 已修：按 v4 实测改为 80 / 31 / 49（[BASELINE §5](BASELINE.md) 第 6 条、06 §1）。与 v2 的差异来自 `aborted`（S033-g02）只算词汇化否定线索；与 v3 的差异来自「不确定」等词重新计入 |
| m2 | minor | 时序表取自早于最后两个提交的产物；p99 比值 1.155 写成 1.15 | 属实 | 已修（主控）：在 r3.2 最终代码上重测并改写 [BASELINE §6](BASELINE.md)（三项都在门限内，`commit` 的 p90 为 2.85 倍）；比值按实算写 |
| m3 | minor | `doc-version` 未随内容变更递增（本文件、B7.6 报告的勘误节） | 属实 | 已修（主控）：本文件 1.6、基线 1.6、B7.6 报告 1.5 |
| m4 | minor | 生产管线对象上仍挂着 `failAuditOnOp / clearAuditPending / forceReceiptDrift` | 复现（`forceReceiptDrift` 后同一 opId 可落两条记录） | 已修（A9）：三个故障注入接口与新加的 `mutateCandidate` 只在 `testHooks` 下挂载；三者都不能落没过矩阵的记录（审核者已验证） |
| m5 | minor | `events / snapshots` 仍按引用持有：决策后只改事件 role，`commit` 照常落库 | 复现 | 已修（A9）：`events` 进入管线即深拷贝。快照仓是带方法的对象，按引用持有并在代码里写明：调用方后续 `put` 只会让写前复核抛 `E_EVIDENCE_CHANGED`，不会放行 |
| m6 | minor | `structuredClone` 遇函数 / Symbol 抛未分类的 `DataCloneError`，且同批前半已入库 | 复现 | 已修（A9）：整批先预拷贝，任一条不可克隆 → `E_INVALID_ARG`（写明第几条），不留半批 |
| m7 | minor | `r2-sim.mjs` 注释仍写 `negation@v2`；调用 `completeEvidenceViolation` 未传 `claimText` | 属实 | 已修（A9）：注释改为指向 `NEGATION_LEXICON_VERSION`，调用与真管线同参 |
| m8 | minor | `reference-run.test.mjs` 的 `CORPUS` 是相对路径，从 `pilot/` 下跑会变红；p1b README 的红线 1 与测试不符 | 复现 | 已修（A9 / 主控）：语料路径相对仓库根解析；README 红线措辞更正 |
| m9 | minor | `SUGGEST_RE` 不含「提议 / what if / let us / maybe + 动词」；补「提议」会误拒 S212-g02，属两难 | 属实 | 部分修复（主控）：补「要不（要不然除外）/ 提议（过去式「提议过」除外，S212-g02 不受影响）/ what if / maybe / 句末如何、怎么样」。`let's / one option is / it might be better / we may want / if I were you / 最好` 加了会把用户的联合决定误判成建议——声明不加（09 §5）。R3 复核：r3.2 补的词把被否决的提议误判成建议，r3.3 收窄（见 R3 M5） |

### 审核者对两个保留判断的意见

- **(1) 真管线不加「`speechAct=retract` 而引文无撤回式即违规」**：审核者同意不加（5 条 retract gold 里 4 条的引文指向原陈述），但指出按 manifest 的 `candidateComboRules.retract` 可以**按状态判**。已采纳：`speechAct=retract` 而 `status !== 'retracted'` → `retract-status-mismatch`，对 5 条 gold 零误拒。
- **(2) 不为同义改写的否定加同义词表**：审核者同意，并提醒两点——真抽取器的 claim 改写率可能高于人工 gold，9 / 353 可能低估实际误拒，要在真抽取器评测里量；这些残余现在是 `reject` 而不是 `hold`，人工无法在闸门层捞回。两点都已写进 [BASELINE §4](BASELINE.md)。

### 主控验收 R2 修订时的发现（已修，不计入 R2 的条数）

| 发现 | 处置 |
|---|---|
| **聊天纠正的目标定位把数字切进了二元组**：「端口是 8080」对「应为 8081」因 `80` / `08` 重合而命中，对「应为 9090」选不出目标——纠正于是另起一条记录，新旧同时有效。这是 #282 起就有的缺陷，不在 R1 / R2 的意见里（R2 的探针输出里能看到，但未列为发现） | 已修（A9 追加）：剔除数字与虚词后按极大公共子串长度计分，唯一最高分才选、并列判空；既有用例保持，新增 T-C66 ~ T-C71；R3 复核：目标并列时原本仍另起一条记录，r3.3 改判 hold（见 R3 m1） |
| A9 按规则 6 让聊天纠正在旧记录缺 `subject` / `predicate` 时不再建立取代关系（它自己报告为偏离） | 已修（主控）：关系校验区分来源——抽取器给的严格校验，管线 matcher 选定目标的聊天纠正不按字段校验（T-C65）。R3 复核：对外的 `ingest` 把这个开关透传了出去，r3.3 堵上（见 R3 M2） |
| A8 的祈使式规则把「确认了，迁移已完成」「确认完毕」这类陈述式确认也当成请求 | 已修（主控）：裸「确认 / 核实」紧跟了 / 过 / 完毕 / 收到 / OK / 好 → 算陈述；带礼貌前缀或裸「确认 + 宾语」仍是请求 |
| 审核探针 G-7（「要不等等看？我提议等一周」被记成决定）由 reject 翻转为 accept——原先靠「要不」里的否定误打误撞拦住 | 已修（主控）：见 m9 |
| r3 / r3.1 改了决策矩阵与断言判据，策略版本串没有升（09 §8 要求矩阵改动即版本变更） | 已修（主控）：`policy:auto-memory-r2/3`；[BASELINE §5](BASELINE.md) 第 15 条如实说明 r3 / r3.1 的版本串区分不出修订批次 |

## R3

R3 是对 R2 修订（r3.2）的 delta 复核：glm-5.4 独立实例，只读 + 探针 + 58 个变异。结论 REQUEST_CHANGES：1 blocker + 6 major + 5 minor。这一轮暴露的是规律性问题——**r3.2 相对 r3.1 有回退**（豁免写宽、新规则按整句判、新加的词误拒合法输入），以及 r3.2 新加的 8 条规则里没有一条有用例。主控逐条复现属实后，修订任务书（A10a / A10b）改变了原则：**只修回退与可利用面、只收窄误拒、不再新增任何词面规则**，并把前两轮审核者的探针固定成回归底线。

### 处置

| 编号 | 严重度 | 问题 | 主控复现 | 处置 |
|---|---|---|---|---|
| B1 | blocker | 数值更正豁免可被利用：claim 再带一个数字，对被否定数字的精确反转就放行落库（「端口不是 8080，超时是 30 秒」+ claim「端口是 8080，超时是 30 秒」；单谓词多数字 22.6.1 / 8000 到 8080 / 2026-12-07 同） | 复现（9 例 accept + committed） | 已修（A10a）：豁免改为「claim 的数字里没有被否定的那个」；被否定的数字集合取到小句末。已知代价：claim 自述新旧值的更正句（「端口从 8080 改成 9090」）会被误拒——声明（[BASELINE §5](BASELINE.md) 第 10 条） |
| M1 | major | 计划护栏的「已发生标记」按整句判，带「已经 / is done」的真计划借同句标记落库；r3.2 新加的时间短语规则又把过去陈述误拒 | 复现（3 例落库；13 条带「已经」的真计划 12 条放行；「去年上线的服务」等被拒） | 已修（A10a）：按小句判，以**计划动词自身的完成态**为准；「确定 / 定 / 安排 + 时间短语」恒为计划；过去时间标记与定语化（「上线的功能」）不算计划。13 条全部拒、过去陈述不再误拒；代价：「计划上线三个功能，现在都已经上线了」被拒——声明 |
| M2 | major | 对外的 `ingest` 透传 `pipelineRelations`，抽取器可借此绕过主体谓词校验、顶掉无关记录 | 复现（无关记录被标 superseded） | 已修（A10b）：对外 `ingest` 只取 `{ runKey, claims }` |
| M3 | major | 决策版本核对与循环刷新合起来：合法候选一经交错提交就永久无法提交（「先全部 decide、再逐个 commit」只剩第一条）；陈旧关系不清；hold 注解无明细 | 复现（n=4 只提交 1 条；重新 decide 后提交抛 `E_HOLD_UNRESOLVED`） | 已修（A10b）：CAS 不符 → 单次重评（不循环、不改候选版本），重评仍 accept 且候选未被改写才落库；accept 清 hold；`decide` 开头复校验既有关系；hold 注解带 `mismatched / expected / actual / supersededBy`。`T-C13` 按新语义改写（旧断言「刷新必须递增版本」钉住的正是循环刷新的缺陷） |
| M4 | major | `negation@v4` 的六项整词排除仍掩掉真否定（无数 / 无服务 / 无状态 / 无线 / 无缝 / 未来）：「接口无数据返回 → 接口有数据返回」落库 | 复现（5 例落库） | 已修（A10a）：六项加右边界。其余排除词本批次未动——若还有同类问题归入声明 |
| M5 | major | r3.2 扩充的建议式词表误拒合法决定（「这项提议被否了」「Maybe it took longer, but we shipped it」「无论结果如何」） | 复现（9 例被拒） | 已修（A10a）：`提议` 按动词用法、`maybe` 限后接代词 / 情态动词、句末「如何 / 怎么样」带小句守卫。R2 探针里的「maybe wait a week」因此放行——有意的收窄，声明 |
| M6 | major | r3.2 新加的 8 条规则变异后没有任何测试变红 | 复现（主控抽做 2 个） | 已修（A10a / A10b）：逐条补用例；A10a 17 个、A10b 12 个变异全部变红（见「变异自检」） |
| m1 | minor | 纠正目标并列时并非 fail-closed：仍以无关系的新记录落库，旧值继续有效 | 复现 | 已修（A10b）：并列最高分 → 不建候选、判 hold（`correction-target-ambiguous`）；无候选时仍作为新事实落库（旧值从未入账时更正就是新事实） |
| m2 | minor | 疑问判据残余：语气词后带尾词（「上线了嘛现在」）；r3.1 拦、r3.2 丢的间接问句；wh 开头默认当问句误拒陈述；裸「确认 / 核实 + 名词」被当请求 | 复现 | 部分修复（A10a）：前两项已修；wh 开头改为默认陈述（不带问号的主语疑问「Who broke the build」因此放行）——声明；裸「确认 / 核实 + 名词」保持 fail-closed（会误拒「确认邮件已发」）——声明 |
| m3 | minor | 转述护栏中英不一致：「测试报告确认」「CI confirms」不算转述；「I updated the docs to state…」被误判 | 复现 | 已修（A10a）：中文补来源 + `确认 / 写道`，英文来源锚定在小句开头并补 `CI / tests / pipeline / build`。「我看了监控，迁移已完成」按用户自己核对后的确认处理——声明 |
| m4 | minor | 文档计数与陈旧陈述：本记录称 R1「5 条」实为 4 行；06 §1 的 `doc-version` 未随 r3.2 递增；01 的 hold 样例仍写 `r2/1` | 属实 | 已修（主控 / A10a）：更正条数改为 4；06 升 2.1；01 样例改为当前策略版本并升 2.1 |
| m5 | minor | 时序结论贴线：`commit` 的 p90 审核者三次实测 3.15 / 3.15 / 3.0 倍，报告值 2.85 倍复现不到门限内 | 属实 | 已修（主控）：五轮取中位并给出区间——p90 中位 3.00 倍（2.95–3.30），按 07 §7 硬规则 3 如实说明；不调门限、不改冻结值（[BASELINE §6](BASELINE.md)） |

### 主控验收 R3 修订时补充的处置

- A10a 报告的与任务书的五处偏离（`提议` 的动词用法写法、只有「确定 / 定 / 安排 + 时间短语」不可抵消、wh 头名词后的主语从句守卫、「间隔出现的完成标记」抵消、13 条真计划的清单位置）——主控逐条核对，都是按事实实现且不扩张词表，接受。
- A10b 把 `normalizeClaim / makeCandidateId / hashInput / semanticKey` 拆到 `candidate-id.mjs`（`pipeline.mjs` 触到 900 行硬线）；`semanticKey` 仍从 `pipeline.mjs` 再导出，导入路径不变。
- 策略版本：r3.3 改了行 5 的判据，按 09 §8 升到 `policy:auto-memory-r2/4`；manifest 升 v9（重跑结果与 v8 逐位相同）。
- 时序：五轮实测见 [BASELINE §6](BASELINE.md)。`commit` 的 p90 贴在 3 倍门限上，本版没有为了回到门限内去动提交路径（可做的是对事件文本哈希做记忆化，列为下一版的可选项）。

## R4

待回填。
