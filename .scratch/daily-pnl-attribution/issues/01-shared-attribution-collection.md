# 01: 抽取共用归因采集层

**What to build:** 把 CLI 的归因采集逻辑抽为 CLI 与服务端共用的模块，slice 变动时间线的读取改为注入，使后续只读归因接口能调用同一采集而不与服务自身回环。用户可见行为不变：现有 CLI 命令对同一区间的输出与改动前一致（规格：[../spec.md](../spec.md)）。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] 采集逻辑成为不写死调用方式的共用模块；CLI 经回环请求提供 slice 时间线，注入点允许服务端后续以内部调用替代。
- [x] CLI 对同一台北区间的报告核心字段（资金费、Boros 结算、手续费、利息、两层合计、策略拆分）与改动前输出一致（以改动前快照对拍为准）。
- [x] 现有归因单元测试全部通过，不修改测试期望来掩盖行为变化。
- [x] 不新增用户可见功能、不新增任何接口；本票只做等价重构。

## Comments

- 2026-12-16：完成：采集抽为共用模块 `scripts/attribute_period_collect.ts`（slice 时间线经注入提供，CLI 走回环），纯核心行为不变；前后 `--from-dump` 快照字节一致，归因单测全过。提交 2e6bacc6。后续评审已将模块迁至 `src/core/attribution/`（scripts 为 re-export 垫片）。
