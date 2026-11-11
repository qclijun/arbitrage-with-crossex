# 04: 新鲜度、快照发布与准入

Type: task
Status: done
Blocked by: 01

**What to build:** “最新”从“有一次整段读取”改为“记录覆盖到了最近一次结算”，快照只在记录变化或截止点推进时更新，开仓的安全门槛与拦截原因保持不变。

- [x] 腿在截止点 C 新鲜的条件：C 之前最后一次预期结算在记录表里有对应记录，且该记录由那次结算之后的一次读取确认；`snapshotCutoff(now) === cutoff`、`verifiedAt` 不早于 `observedAt` 等现有检查继续有效。
- [x] 快照仅在记录变化（新增、修订、冲突出现或消解、缺口出现或消失）或截止点推进时发布新 `id`；否则沿用原快照与 `unchanged` 轮次报告，开仓预览绑定不变。
- [x] 开仓预检仍要求两条腿都新鲜且覆盖到当前截止点、快照 `id` 未变；`history-cold-start`、`history-snapshot-superseded`、`history-cutoff-behind`、`history-leg-missing`、`history-restored`、`history-ineligible` 全部保留。两腿不再需要同一次读取，只需都覆盖到当前截止点。
- [x] 重启：从缓存读回的已核验记录保持已核验，只等每条腿一次增量读取恢复新鲜；不再用 `carried`/`wider` 证明新鲜。
- [x] 离线测试：两腿记录来自不同读取但都覆盖当前截止点时允许开仓；断网一轮后开仓被拒且原因为当前截止点未覆盖；记录无变化的轮次快照 `id` 不变、预览不失效；重启后未增量读取前开仓被拒。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q7、Q15、Q21；依赖 01 的记录级新鲜度输入。
- 2026-11-11：完成（新鲜度与证明 `history.ts`/`history-records.ts`，发布策略 `history-collector.ts`，准入不变 `history-cache.ts`，补读到期 `history-due.ts`）。离线测试见 `tests/unit/funding-history-freshness.test.ts`。与原表述的差异：
  - 证明落在腿上：`recordsLeg` 算出 `settlementProof = { settledAt, confirmedAt }`（截止点前最后一次预期结算 + 确认它的这次进程读取的核验时间），评估器以它替代 `HistoryCarry`。`HistoryCarry`/`carryCovers`/`history-carry-invalid` 及页面文案一并删除。规则只推断到最新记录时，最后一段周期按“延续到下次读取”外推到截止点；记录里没有该结算时证明为空，腿退回自己的读取截止点（因此不会因为少一次读取就判新鲜或判完整）。
  - 记录里的 `restored` 变体不算确认：重启后从缓存读回的范围照常已核验，只有 head 标 `restored`，一次增量读取即恢复新鲜；迁移导入的 `restored` 记录要等这次进程的读取真正返回它（`confirmedAt` 晚于该结算）才算证明。`legDue` 也把“最后一次结算只有 restored 记录”视为到期。
  - 没有已证周期（`rules` 为空/推断不足）的观测腿保留旧语义：在截止点当小时内的整段读取即新鲜，否则陈旧；其余腿用记录证明。
  - 缺失最新结算的腿现在 `fresh = false`（旧模型只看读取时间，仍报新鲜）；窗口同时是 `partial`。这符合“最新 = 记录覆盖到最近一次结算”。
  - 发布：轮末比较已发布快照与新一轮腿。记录值（含冲突变体、restored 标记）、已证区间、缺口集合、来源状态/原因、规则与上市证据任一变化，或截止点推进，才发新 `id`；其余为 `unchanged`（可以有请求）。`remembered` 让复核轮转与缺口退避在 `unchanged` 轮里继续推进而不改动快照/预览绑定；新小时与重启后的提前发布保留。
  - 校验：`yarn typecheck`、unit+server 4186 通过、`check-file-size --all` 通过、`yarn --cwd web typecheck` 通过、web 测试仅剩已知失败 `InferredPairs.test.tsx`。
