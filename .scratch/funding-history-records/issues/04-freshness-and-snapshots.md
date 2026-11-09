# 04: 新鲜度、快照发布与准入

Type: task
Status: ready-for-agent
Blocked by: 01

**What to build:** “最新”从“有一次整段读取”改为“记录覆盖到了最近一次结算”，快照只在记录变化或截止点推进时更新，开仓的安全门槛与拦截原因保持不变。

- [ ] 腿在截止点 C 新鲜的条件：C 之前最后一次预期结算在记录表里有对应记录，且该记录由那次结算之后的一次读取确认；`snapshotCutoff(now) === cutoff`、`verifiedAt` 不早于 `observedAt` 等现有检查继续有效。
- [ ] 快照仅在记录变化（新增、修订、冲突出现或消解、缺口出现或消失）或截止点推进时发布新 `id`；否则沿用原快照与 `unchanged` 轮次报告，开仓预览绑定不变。
- [ ] 开仓预检仍要求两条腿都新鲜且覆盖到当前截止点、快照 `id` 未变；`history-cold-start`、`history-snapshot-superseded`、`history-cutoff-behind`、`history-leg-missing`、`history-restored`、`history-ineligible` 全部保留。两腿不再需要同一次读取，只需都覆盖到当前截止点。
- [ ] 重启：从缓存读回的已核验记录保持已核验，只等每条腿一次增量读取恢复新鲜；不再用 `carried`/`wider` 证明新鲜。
- [ ] 离线测试：两腿记录来自不同读取但都覆盖当前截止点时允许开仓；断网一轮后开仓被拒且原因为当前截止点未覆盖；记录无变化的轮次快照 `id` 不变、预览不失效；重启后未增量读取前开仓被拒。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q7、Q15、Q21；依赖 01 的记录级新鲜度输入。
