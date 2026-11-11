# 02: 增量读取与滚动复核

Type: task
Status: done
Blocked by: 01

**What to build:** 收集器不再每次重拉整段历史，而是只读新增结算；每轮额外给每条腿重读一页更早历史做滚动复核。请求量与新增结算数成正比，而不是与窗口长度成正比，回填任务、续读进度和最多 60 天的分段都不再需要。

- [x] 有新增结算的腿，读取范围从该腿最新记录的 `settledAt` 往前 24 小时到当前 cutoff；不重拉整个窗口。
- [x] 重叠区逐条与已存记录比对：相同值不写新记录；不同值交给 01 的修订/冲突规则处理。重叠比对失败（缺失、无法解析）按 01 的原因进入诊断，不影响已存记录。
- [x] 每轮每条腿额外读一页更早历史（同一分页上限和请求证据），按轮转推进；一年数据约 1–2 周复核一遍。达到 366 天边界即停。
- [x] 删除 staged 回填任务相关机制：`CollectionProgress`、`retained`/`wider`/`carried`、`CachedHistoryLeg.backfill`、`history-stall.ts`、`HISTORY_BUDGET.maxPagesPerSegment`/`stalledRounds`。重启后只需一次增量读取即可恢复新鲜，不再恢复回填任务。
- [x] 额度优先级：①增量读取（含 24h 重叠）> ②缺口补读（03）> ③新腿首次回填与迁移确认 > ④滚动复核；额度或期限不足时从后往前砍，并照旧在 `HistoryRoundReport.venues[].stopped` 里报告原因。
- [x] 每场所 80、全局 240、4 分钟期限、每场所并发与请求间隔（`VENUE_SPACING_MS`）不变；场所适配器（`page()`/`context()`）不改。
- [x] 离线测试：稳态下每轮请求数与读取跨度随新增结算数变化，不随窗口长度变化；额度被截断时的执行顺序符合上面的优先级；滚动复核按轮转推进且不重复读同一页。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q4、Q5、Q12；依赖 01 提供的记录表与追加接口。
- 2026-11-11：完成（收集器 `src/core/funding/history-collector.ts`，分段与读取 `history-collection.ts`，额度与调用 `history-call.ts`；删除 `history-merge.ts`、`history-stall.ts`）。每轮按 ① 增量 → 提前发布 → ③ 新腿回填/确认 → ④ 复核，各阶段跨场所设屏障；②留给 03。与原表述的差异：
  - 复核每次读一个**分段**（按 7/30/90/180/365 天窗口边界切分，Lighter 另限 30 天），可能含多页，而不是严格一页；每腿每 12 小时一次（`HISTORY_BUDGET.reviewEveryMs`），Binance/Bybit 一年约 2.5 天轮完，Lighter 约 7 天。复核时钟与轮转位置只在内存，重启后从最新处重新开始（持久化归 05）。
  - 持久化仍为过渡编码（格式 v1）：`records:<start>` 存本进程已确认的区段，`restored:<start>` 存未确认的；载入后只有 head 标 `restored`，一次增量读取即恢复新鲜（测试 `funding-lighter-restore`）。旧收集器写的 `wider`/`retained:n` 视为迁移数据，按 ③ 重读确认；只有 `progress` 的腿直接丢弃并重新回填，不再判整个文件损坏。
  - HL 冷启动一年需 41 次请求（整段分页，无 staged 截断）。
  - 页面上的回填进度显示已提前删除（原属 06）；快照重发策略仍归 04。
  - 代码审查后修正：新腿在场所停止前未轮到时也进快照并带 `budget-exhausted`；新小时无到期腿时照常发布并落盘；场所停止截断的复核下一轮重试，不顺延 12 小时。
  - 实盘旧缓存（11-11）用新载入器导出：35 条腿、175 个窗口全部 `complete`。
