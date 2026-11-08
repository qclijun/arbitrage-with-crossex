# 资金费两腿入场价差保护

目标与范围见 [spec](spec.md)。集成分支：`integration/funding-basis-guard`，基线 `6d5d6db`（dev）。

## 任务图

- [01 定案](issues/01-entry-basis-guard.md)：resolved。
- [03 OPENING 引擎](issues/03-engine-opening-guard.md)：已认领，独立工作树 TDD 实现中。
- [04 CONVERTING 引擎](issues/04-engine-converting-guard.md)：等待 03。
- [05 确认页与建单](issues/05-funding-confirm-floor.md)：等待 03。
- [06 deal 弹窗](issues/06-deal-dialog-floor.md)：等待 03。
- [02 四腿入口](issues/02-four-leg-perp-entry-guard.md)：v2，本次规格之外，保留 needs-triage。

## 验证与证据

按各票验收边界进行 TDD：纯决定函数、深度报价、离线引擎；请求通过 app.inject()；浏览器表单与弹窗。集成后执行 yarn verify 和 web production build，再按 Standards/Spec 双轴审查。无实盘测试。

工作指针与覆盖核验：`/tmp/funding-basis-guard-context.md`；各票交接保存至 `/tmp/funding-basis-guard-<NN>-handoff.md`。
