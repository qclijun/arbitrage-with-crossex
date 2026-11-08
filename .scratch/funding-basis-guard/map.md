# 资金费两腿入场价差保护

目标与范围见 [spec](spec.md)。集成分支：`integration/funding-basis-guard`，基线 `6d5d6db`（dev）。

## 任务图

- [01 定案](issues/01-entry-basis-guard.md)：resolved。
- [03 OPENING 引擎](issues/03-engine-opening-guard.md)：resolved，`7409190` 已合入 `0eac666`；97 个定向离线测试、类型与文件预算检查通过。
- [04 CONVERTING 引擎](issues/04-engine-converting-guard.md)：依赖已解除，已认领，在独立工作树 TDD 实现中。
- [05 确认页与建单](issues/05-funding-confirm-floor.md)：依赖已解除，已认领，在独立工作树 TDD 实现中。
- [06 deal 弹窗](issues/06-deal-dialog-floor.md)：依赖已解除，已认领，在独立工作树 TDD 实现中。
- [02 四腿入口](issues/02-four-leg-perp-entry-guard.md)：v2，本次规格之外，保留 needs-triage。

## 验证与证据

按各票验收边界进行 TDD：纯决定函数、深度报价、离线引擎；请求通过 app.inject()；浏览器表单与弹窗。集成后执行 yarn verify 和 web production build，再按 Standards/Spec 双轴审查。无实盘测试。

工作指针与覆盖核验：`/tmp/funding-basis-guard-context.md`；各票交接保存至 `/tmp/funding-basis-guard-<NN>-handoff.md`。

## 03 阶段交接

已完成可空下限、ledger v7、精确深度报价与 OPENING 保护。保护撤单立即执行，恢复受六十秒与现有配额约束；部分成交先对冲，剩余数量按在挂单未成交量报价。fixed 保护单也记录挂单时间。当前接口与测试证据见 `/tmp/funding-basis-guard-03-handoff.md`，合并记录见 `/tmp/funding-basis-guard-merge-03.md`。04–06 已按任务图解除阻塞；实时观测、实际价差与转 taker 保护由后续票补齐，完整验证和双轴审查仍待集成。
