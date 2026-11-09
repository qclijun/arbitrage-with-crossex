# 资金费历史记录表工作地图

2026-11-10：用户确认 Q1–Q21 并批准拆分，按[规格](spec.md)发布本地工单。

## 实施方式

- 从 `dev` 开集成分支（建议 `feature/funding-history-records`），工单按编号依次合并到集成分支。
- 全部工单完成、[07 对账](issues/07-reconciliation.md)通过后，整条分支一次合入 `dev`；中途不合入 `dev`（Q4：一次切换，不允许两套证明模型并存于生产）。
- 每票合并前：`yarn verify` 通过（已知失败：`web/src/panels/funding/InferredPairs.test.tsx`，与本改造无关）、涉及页面时 `yarn --cwd web build` 通过、文件 token 预算通过。

## 工单

| 工单 | 类型 | 分诊状态 | 依赖 |
|---|---|---|---|
| [01：结算记录表与窗口证据](issues/01-settlement-records.md) | task | ready-for-agent | None |
| [02：增量读取与滚动复核](issues/02-incremental-reads.md) | task | ready-for-agent | 01 |
| [03：缺口定点补读](issues/03-gap-refill.md) | task | ready-for-agent | 02 |
| [04：新鲜度、快照发布与准入](issues/04-freshness-and-snapshots.md) | task | ready-for-agent | 01 |
| [05：缓存文件 v2、迁移与保留](issues/05-cache-v2-and-migration.md) | task | ready-for-agent | 02, 03, 04 |
| [06：页面按腿显示记录状态](issues/06-diagnostics-ui.md) | task | ready-for-agent | 04, 05 |
| [07：新旧评估对账](issues/07-reconciliation.md) | task | ready-for-agent | 05 |
| [08：容量验收模拟](issues/08-capacity-simulation.md) | task | ready-for-agent | 02, 03 |

## 结论

（实施后在此记录每票的验收结论与证据链接。）
