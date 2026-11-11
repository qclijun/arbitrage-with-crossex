# 06: 页面按腿显示记录状态

Type: task
Status: done
Blocked by: 04, 05

**What to build:** 去掉“回填进度”，改为按腿显示记录状态：记录覆盖到哪个时间、缺口数、冲突数、最近一次复核时间。上一轮加的“读取失败原因”保留，页面请求仍然只读内存。

- [x] 每条腿的诊断显示：记录覆盖到的时间（最后一条已核验结算）、缺口数、冲突数、最近一次复核（滚动重读）时间、最近一次读取失败原因与详情（沿用 `lastAttempt`）。
- [x] 移除回填进度字段与其展示（已补天数、待补天数、页数、`backfill`），以及只对旧模型有意义的文案。
- [x] 汇总 chip 保留 `pairs observed only` 与 `History collection paused · <venue>`；若存在未消解冲突或长期缺口，给出可读提示，数量来自后端而不是前端推算。
- [x] 候选详情的 “Why not ranked” 继续逐条解释原因；`settlement-conflict`、`missing-settlement`、`history-restored` 等新老原因都有可读文案，冲突时能看出是哪次结算的哪个值有分歧。
- [x] 页面打开不触发任何场所请求；不发新请求即可看到上述状态。
- [x] 组件测试覆盖新诊断字段、失败原因展示与冲突文案；`yarn --cwd web build` 通过。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q18；依赖 04 的快照/新鲜度语义与 05 的持久化字段。

- 2026-11-11：完成（服务端 `src/server/funding/leg-diagnostics.ts` + `board.ts`/`settlements.ts`；页面 `VenueSettlementHistory.tsx`、`CandidateDetail.tsx`、`HistoryDiagnostics.tsx`；测试见 `tests/server/funding-{opportunities,settlements}.test.ts`、`web/src/panels/{FundingOpportunitiesPanel.status,funding/VenueSettlementHistory}.test.tsx`）。实现与差异：
  - 每条腿的诊断由后端从已发布快照的记录表算出：`coveredThrough`（最新一条 `settled` 记录）、`gaps`（登记的缺口）、`retriedGaps`（已定点补读失败、仍未返回的缺口，即“长期缺口”）、`conflicts`（同一结算键仍有多个值）、`reviewedAt`（真正发生过滚动复核的时间；`review.end === null` 只是复核时钟起点，不算复核）。
  - 排名页每行两条腿带 `diagnostics`，候选详情每个窗口的腿格有提示条（覆盖到、缺口、冲突、最近复核）；场所结算历史表每行显示同样四项，并保留 `lastAttempt` 的原因与 `detail`。冲突在 “Why not ranked” 里按腿去重后逐条列出结算时间与所有分歧值（含间隔，费率相同但间隔不同也看得出来）。
  - 汇总 chip：`pairs observed only`、`History collection paused · <venue>` 保留；新增 `History records · N conflicting settlements · M gaps after a refill`，计数来自 `FundingBoard.recordDiagnostics`（后端按快照全部腿汇总，含腿数），`Data status` 也因它展开。
  - 回填进度在 02 已从资金费页面移除；本票只清掉了 `CandidateDetail` 里最后一处 “backfill page” 文案。资产页的 `coverage.backfilling` 属于持仓账本，不在本票范围。
  - 页面仍然只读内存：新增字段全部来自 `history.snapshot()`，服务端测试断言结算/机会请求不增加 `sourceCalls`。
  - 代码审查（standards/spec 双轴）发现并已修：`BoardLegHistory` 里每腿覆盖/复核字段无人读取 → 移到 `BoardLeg.diagnostics` 并在候选详情提示条渲染；`reviewedAt` 误把复核时钟起点算作复核；相同费率、不同间隔的冲突只显示“0.0003 vs 0.0003” → 冲突值带间隔；同一冲突在 5 个窗口重复 5 次 → 去重；`longGaps` 改名为含义明确的 `retriedGaps`；汇总类型改为 `BoardRecordDiagnostics`，`legs` 用于 chip 提示条；页面复数文案收敛到 `labels.count`，测试缺口字面量收敛到 `tests/helpers/funding-ranking-fixture.ts` 的 `recordGap`。
  - 校验：`yarn typecheck`、unit+server 4204 通过、`yarn --cwd web typecheck`、web 测试 2707 通过（仅剩已知无关失败 `InferredPairs.test.tsx`）、`yarn --cwd web build` 通过、token 预算通过。
