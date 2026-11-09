# 06: 页面按腿显示记录状态

Type: task
Status: ready-for-agent
Blocked by: 04, 05

**What to build:** 去掉“回填进度”，改为按腿显示记录状态：记录覆盖到哪个时间、缺口数、冲突数、最近一次复核时间。上一轮加的“读取失败原因”保留，页面请求仍然只读内存。

- [ ] 每条腿的诊断显示：记录覆盖到的时间（最后一条已核验结算）、缺口数、冲突数、最近一次复核（滚动重读）时间、最近一次读取失败原因与详情（沿用 `lastAttempt`）。
- [ ] 移除回填进度字段与其展示（已补天数、待补天数、页数、`backfill`），以及只对旧模型有意义的文案。
- [ ] 汇总 chip 保留 `pairs observed only` 与 `History collection paused · <venue>`；若存在未消解冲突或长期缺口，给出可读提示，数量来自后端而不是前端推算。
- [ ] 候选详情的 “Why not ranked” 继续逐条解释原因；`settlement-conflict`、`missing-settlement`、`history-restored` 等新老原因都有可读文案，冲突时能看出是哪次结算的哪个值有分歧。
- [ ] 页面打开不触发任何场所请求；不发新请求即可看到上述状态。
- [ ] 组件测试覆盖新诊断字段、失败原因展示与冲突文案；`yarn --cwd web build` 通过。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q18；依赖 04 的快照/新鲜度语义与 05 的持久化字段。
