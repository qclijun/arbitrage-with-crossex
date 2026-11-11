# 资金费历史记录表工作地图

2026-11-10：用户确认 Q1–Q21 并批准拆分，按[规格](spec.md)发布本地工单。

## 实施方式

- 从 `dev` 开集成分支（建议 `feature/funding-history-records`），工单按编号依次合并到集成分支。
- 全部工单完成、[07 对账](issues/07-reconciliation.md)通过后，整条分支一次合入 `dev`；中途不合入 `dev`（Q4：一次切换，不允许两套证明模型并存于生产）。
- 每票合并前：`yarn verify` 通过（已知失败：`web/src/panels/funding/InferredPairs.test.tsx`，与本改造无关）、涉及页面时 `yarn --cwd web build` 通过、文件 token 预算通过。

## 工单

| 工单 | 类型 | 分诊状态 | 依赖 |
|---|---|---|---|
| [01：结算记录表与窗口证据](issues/01-settlement-records.md) | task | done | None |
| [02：增量读取与滚动复核](issues/02-incremental-reads.md) | task | done | 01 |
| [03：缺口定点补读](issues/03-gap-refill.md) | task | done | 02 |
| [04：新鲜度、快照发布与准入](issues/04-freshness-and-snapshots.md) | task | done | 01 |
| [05：缓存文件 v2、迁移与保留](issues/05-cache-v2-and-migration.md) | task | done | 02, 03, 04 |
| [06：页面按腿显示记录状态](issues/06-diagnostics-ui.md) | task | done | 04, 05 |
| [07：新旧评估对账](issues/07-reconciliation.md) | task | done | 05 |
| [08：容量验收模拟](issues/08-capacity-simulation.md) | task | done | 02, 03 |

## 结论

- 2026-11-11 例外（用户批准）：01 单独先合入 `dev`，以修复 Lighter/HL 每小时长窗口 UNKNOWN。生产中只有一套证明模型（记录表），旧收集器仅作为读取来源，故不违背 Q4 的本意；02–08 仍在本分支继续，按原规则合入。基线 `reconciliation/2026-11-11-before.json` 已在 `e8ba065` 归档。
- 01：done（`6f090ab`），结论见工单评论。
- 02：done（本分支，未合入 `dev`），差异见工单评论。
- 03：done（本分支，未合入 `dev`），差异见工单评论。
- 04：done（本分支，未合入 `dev`），差异见工单评论。
- 05：done（本分支，未合入 `dev`），差异见工单评论。
- 06：done（本分支，未合入 `dev`），差异见工单评论。
- 07：done（本分支，未合入 `dev`）。同一冻结缓存上新旧评估 175/175 窗口逐位相等，见[对账报告](reconciliation-2026-11-11.md)；基线归档因实时缓存推进不再作为判定输入。
- 08：done（本分支，未合入 `dev`）。20 币 × 7 场所模拟一整天：冷启动第 7 轮补齐 140/140 条腿，稳态最紧一轮 200/240 次请求、117s/240s，到期增量读取无一被挤掉，未改任何调度参数。见[容量报告](capacity-2026-11-05.md)。
- 全部工单 done。2026-11-11 整条分支合入 `dev`（`c7b1642`，父提交 `0953f0a` + `75f9559`），Q4 的一次切换完成：生产中只有记录表这一套证明模型。
  - 合并后 `yarn verify`：类型检查与 token 预算通过；后端 242 文件 / 4209 通过 / 8 跳过；前端 2707 通过，唯一失败 `web/src/panels/funding/InferredPairs.test.tsx` 已确认在合并前的 `dev`（`0953f0a`）上同样失败，与本改造无关。`yarn --cwd web build` 通过。
  - `feature/funding-history-records` 分支保留未删；`dev` 尚未推送（`origin/dev` 落后）。
