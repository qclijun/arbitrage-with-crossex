# 资金费与四腿两腿入场价差保护

全部工单已 resolved。集成分支：`integration/funding-basis-guard`。v1 基线 `6d5d6db`；02 入口扩展基线 `23d3907`。

## 任务图与关闭

- [01 定案](issues/01-entry-basis-guard.md)：resolved。
- [03 OPENING 引擎](issues/03-engine-opening-guard.md)：resolved，`7409190`。
- [04 CONVERTING 引擎](issues/04-engine-converting-guard.md)：resolved，`d6bc3ef`。
- [05 确认页与建单](issues/05-funding-confirm-floor.md)：resolved，`0326618`、`8db223c`。
- [06 deal 弹窗](issues/06-deal-dialog-floor.md)：resolved，`0ea50a2`。
- [v1 审查修复](review-resolution.md)：resolved，`e07f621`。
- [02 四腿入口](issues/02-four-leg-perp-entry-guard.md)：resolved，`3429a82`；[审查修复](review-resolution-02.md) `ce411bf`，测试时间预算 `530ea58`。

## 验收与证据

[v1 历史验收](validation.md)保留原始阶段证据；[02 最终验收](validation-02.md)记录当前完整门禁：4146 个后端测试、2703 个前端测试、类型检查、文件预算与生产构建通过。全部审查发现已修复并复查通过。逐票与修复交接保存在 `/tmp/funding-basis-guard-*handoff.md`；02 的详细工作指针为 `/tmp/funding-basis-guard-02-context.md`。

## 最终阶段交接

资金费与四腿永续两腿 maker 入口均已完成保护接入，无遗留工单。引擎按真实剩余量或取整 clip 检查深度，新挂意图与旧在挂价格均受保护，对冲始终优先；四腿入口按实际 Boros 归属识别，保留 best、touch、固定报价政策。入口默认下限减十 bp，未知不虚构，确认值随请求写入并支持既有弹窗修改。重试修复使新阶段独立于被替代的旧请求，未决意图跨重挂载仍保持 ID 与下限，乱序完成不损伤较新请求。最终完整验证与双轴复查通过；提交和历史证据保留，未实盘、未推送。本阶段仅清理两个已合入的临时工作树，保留全部分支。
