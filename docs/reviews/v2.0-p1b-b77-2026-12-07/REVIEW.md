# B7.7 对抗审核记录（闸门口径 r3 版本化修订）

> doc-kind: history
> doc-version: 1.5

对象：分支 `p1b/gate-r3`（issue #285），起于 main `5b2d84f`，R1 收口后变基到 `484183e`（#287；只多了 v1.4 的 LLM 默认值修复，`pilot/` 与规格文档逐字节未变，重跑摘要同为 `6949aadd394c`）。下文「main 上」的行为均指基线 `5b2d84f`。规格修订见 [09](../../design/v2.0/09-extraction-pipeline.md)、[06](../../design/v2.0/06-annotation-spec.md)、[04 §4 的 r3 注记](../../design/v2.0/04-scoring-and-splits.md)；重跑结果见 [BASELINE](BASELINE.md)。

## 安排

| 轮 | 审核者 | 视角 | 结论 |
|---|---|---|---|
| R1 | glm-5.4 独立实例 ×2（只读 + 探针） | ① 规则一致性、安全与可绕过性；② 评测有效性、语料修订、结论是否过度声明 | 均 REQUEST_CHANGES：① 2 blocker + 6 major + 5 minor；② 4 major + 10 minor |
| R2 | glm-5.4 独立实例 ×1 | 对 R1 修订做 delta 复核 | 待回填 |

开发由 glm-5.3-flash 子 agent 分任务实现（A1–A7），主控负责规格、任务书、原型验证、验收与集成。审核者与被审代码不是同一个模型；审核者与语料 gold 的产出模型（B3 批次的 GLM 子代理）同族，**同源偏差未排除**——两位审核者都指出，「10 条残余属同义改写」「48 条 negated=false 属标注不一致而非 gold 错标」这类语义等价判断可能与标注者共享同一种读法。

主控对 R1 的每一条意见都先用探针在代码上复现，全部成立后才派修订；没有照单修改，也没有仅凭审核者描述就改代码。

## R1 处置

「处置」取值：已修（代码或文档已改，有测试或文档证据）／声明（属已知局限或需另行裁决，已在规格或基线报告里如实写明，本批次不修）；R1 的全部意见在本记录成文时已关闭，无遗留。

### 视角一：规则一致性、安全与可绕过性

| 编号 | 严重度 | 问题 | 主控复现 | 处置 |
|---|---|---|---|---|
| B1 | blocker | 词表漏判引文里的真否定：弯撇号缩略否定（don’t）不识别；「未读取到」「没准备好」因无边界排除被当成非否定 → 否定反转落真相层 | 复现（三例均通过并落库） | 已修（A5）：撇号归一；带边界的排除；`negation@v3` |
| B2 | blocker | 完成式放宽后，无问号的问法（上线了吧 / 何时上线 / did the deploy go through…）被当成完成确认，9 例在 main 上原被拒 | 复现（9 例全部 accept + commit） | 已修（A5）：疑问判据重写；完成式另加转述、计划两道护栏 |
| M1 | major | 候选自带的 `relations.supersedes` 不校验：可顶掉无关记录、异 scope 记录；目标不存在也 accept | 复现（目标不存在仍 `correction-applied`） | 已修（A6）：关系逐条校验，不合法丢弃并记 `droppedRelations` |
| M2 | major | 用户转述「文档里写着已完成」被当作用户直接确认 | 复现 | 已修（A5）：`user-relayed`（完成式与 speaker 两处），第一人称自指除外 |
| M3 | major | `temporal-drift` 收紧后，`assertedValidFrom` 为空或不可解析的完成类命题没有「未做变已做」护栏 | 复现 | 部分修复（A5）：引文或 claim 含计划词表即拒（`future-plan-as-complete`）；词表覆盖不到的计划表述仍会放行——[BASELINE §5](BASELINE.md) 第 10 条声明 |
| M4 | major | 模拟器与真管线是两套判据：09 §10 自己举的注入例句真管线放行；建议句标 decide 真管线放行；撤回无撤回式真管线放行；模拟器否定判据读错引文；同批 ingest 下标错位 | 复现（注入例句、建议句均 `policy-accept`） | 部分修复（A6）：注入 / 建议 / 否定 / 完成词表共享，策略版本从真管线导入，下标错位修正；撤回与转述词表在模拟器里未同步、`correct()` 在模拟器里不经矩阵——[BASELINE §5](BASELINE.md) 第 11 条声明。真管线**不**加「撤回式缺失即违规」：参考集对被撤回命题的证据约定是指向原陈述，加了会误拒合法记录（规格 09 §5 已注明） |
| M5 | major | 多处变异没有用例变红：报告字段、词表逐词、停用词、「首分句恒计入」、`correct()` 的未绑定守卫 | 采信（审核者跑了 45 个变异） | 已修（A5 / A6）：词表逐项一例（约 300 条断言）、报告字段逐键断言、`timingStat` 固定样本、首分句规则向量、`T-C45` 未绑定守卫；主控另做三轮变异自检 |
| M6 | major | 真相层写路径缺复核：`addTruthRecord` 绕过矩阵写任意 scope；`commit` 不带 `expected` 完全跳过 CAS；`get()` 返回内部引用可改 scope | 复现（任意 scope 进 `packInputs`） | 已修（A6）：`seedTruthRecord` 仅测试使用；主控收口时进一步改为只在显式开 `testHooks` 的管线上挂载，生产管线对象上没有这个入口（T-C46）；`expected` 必填；写前复核语义键 / scope / 证据 hash；读取接口全部深拷贝、`ingest` 入参进入管线即深拷贝（T-C47；主控探针发现入参与真相层读取接口原先仍是引用） |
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
| M4 | major | `negated` 标志不一致只有定性声明，没有量化与后果 | 复现（31 true / 48 false） | 已修：[BASELINE §5](BASELINE.md) 第 6 条、[06 §1](../../design/v2.0/06-annotation-spec.md)；统一标志或改第 3 类机判列为真抽取器评测前置 |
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

## R2

待回填。
