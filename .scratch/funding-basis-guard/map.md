# 资金费两腿入场价差保护

目标见 [spec](spec.md)。集成分支：`integration/funding-basis-guard`；开发基线 `6d5d6db`（dev），功能与修复头 `e07f621`。

## 任务图与关闭

- [01 定案](issues/01-entry-basis-guard.md)：resolved。
- [03 OPENING 引擎](issues/03-engine-opening-guard.md)：resolved，`7409190`。
- [04 CONVERTING 引擎](issues/04-engine-converting-guard.md)：resolved，`d6bc3ef`。
- [05 确认页与建单](issues/05-funding-confirm-floor.md)：resolved，`0326618`、`8db223c`。
- [06 deal 弹窗](issues/06-deal-dialog-floor.md)：resolved，`0ea50a2`。
- [审查修复](review-resolution.md)：resolved，`e07f621`。
- [02 四腿入口](issues/02-four-leg-perp-entry-guard.md)：v2，本次规格之外，保留 needs-triage。

## 验收与交接

[最终验收](validation.md)记录全量验证、双轴复查与证据：4135 后端测试、2679 前端测试、类型检查、文件预算和生产构建通过。逐票交接保留于 `/tmp/funding-basis-guard-<NN>-handoff.md`，合并记录为同前缀 merge 文件。

已完成全部 v1 要求及审查修复，无遗留 v1 待办。03 的关键数量修复是使用在挂单未成交量而非扣除预约后为零的 residual；04 两腿读取使用真实取整 clip；05 默认下限绑定后保持确认语义，行情下穿仍可建单；06 使用引擎只读快照并展示平均成交价投影。复查另补上旧挂价独立保护、对冲前跳过慢深度读取与共享小数规范化。全部提交保留，未实盘、未推送；下一步若扩展四腿入口，先细化 02。
