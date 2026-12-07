# B7.7 对抗审核记录（闸门口径 r3 版本化修订）

> doc-kind: history
> doc-version: 1.4

对象：分支 `p1b/gate-r3`（issue #285），基于 main `5b2d84f`。规格修订见 [09](../../design/v2.0/09-extraction-pipeline.md)、[06](../../design/v2.0/06-annotation-spec.md)；重跑结果见 [BASELINE](BASELINE.md)。

## 安排

| 轮 | 审核者 | 视角 | 状态 |
|---|---|---|---|
| R1 | glm-5.4 独立实例 ×2（只读 + 探针） | ① 规则一致性、安全与可绕过性；② 评测有效性、语料修订、结论是否过度声明 | 进行中 |
| R2 | glm-5.4 独立实例 ×1 | 对 R1 修订做 delta 复核 | 待 R1 关闭 |

开发由 glm-5.3-flash 子 agent 分任务实现（A1–A4），主控负责规格、任务书、验收与集成。审核者与被审代码不同模型；审核者与参考集的标注模型同族（GLM），**同源偏差未排除**。

## R1

（待回填：意见编号、严重度、处置、证据）

## 变异自检

09 §10.2 要求保护测试能被破损实现打红。本批次在临时副本上复核（仓库文件零修改）：

| 破损 | 变红的测试 |
|---|---|
| 注释掉 `negationViolations` 里的 `negation-drop` | T-A19 第 2 例（模拟器，A4 之前对模拟器不可见）；`assertion-checks.test.mjs` 7 条否定用例 |
| 删除 `pipeline.mjs` 的「未绑定 → reject」 | T-C2c（T-C31 走同一矩阵行连带变红） |
