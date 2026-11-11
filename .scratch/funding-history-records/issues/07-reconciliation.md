# 07: 新旧评估对账

Type: task
Status: done
Blocked by: 05

**What to build:** 一次性切换没有回退路径，所以切换前必须证明“新模型算出的数和旧的一样”。用同一份旧缓存，分别用改动前和改动后的评估算出各腿各窗口的结果，双方都判完整的窗口必须逐位相等。

- [x] 在集成分支的**第一个**提交（新模型之前、基于当前 `dev`）加一个只读导出脚本 `scripts/history-windows.ts`：读一份 `funding-history.sqlite`，按腿、按 7/30/90/180/365 天输出窗口 JSON（覆盖率、总额、年化、原因、核验时间），不改任何生产代码。
- [x] 用当前 `data/funding-history.sqlite`（或其只读副本）在该提交上导出基线结果，归档到 `.scratch/funding-history-records/reconciliation/<date>-before.json`。
- [x] 05 完成后，在迁移后的同一份缓存上用同一脚本导出结果，归档为 `<date>-after.json`。
- [x] 加一个离线测试：读两份归档，对双方都判 `complete` 的每个腿窗口要求 `total` 与 `annualized` 字符串逐位相等；只一方 `complete` 的窗口逐条列出并给出解释（新增覆盖、旧模型滞后、缺口），不得静默忽略。
- [x] 结果报告写入 `.scratch/funding-history-records/reconciliation-<date>.md`：参与对账的腿与窗口数、相等数、差异清单与结论；有差异且无法解释时不得切换。
- [x] 归档不含凭据、不含账户数据；文件大小在 token 预算内（必要时按腿拆文件）。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q16。基线导出必须先于 01 合并，否则旧评估器已不在分支上。

- 2026-11-11：完成。`scripts/history-windows.ts`（新增可选 `cutoffMs`，默认行为不变）、归档 `reconciliation/2026-11-11-{before,after}.json` 与同缓存旧侧 `2026-11-11-before-frozen.json`、测试 `tests/unit/funding-history-reconciliation.test.ts`、报告 `reconciliation-2026-11-11.md`。实现与差异：
  - 判定对账没有直接拿 `before.json` 比：基线导出后旧服务进程仍在写实时缓存，到 04:15Z 已把 16:00Z 那次整年读取替换为起点晚 8 小时的读取，基线窗口的证明证据已不在盘上。改为从实时缓存 `backup` 一份冻结副本，用 `e8ba065` worktree 的旧评估器与当前新评估器跑同一份副本：35 腿 × 5 窗口，双方 `complete` 175/175，`total`/`annualized` 逐位相等 175/175，单边 0。
  - `before.json` 保留为历史基线；按其各窗口截止点复核：140 个双 complete 窗口全部相等，35 个 365 天窗口旧 complete → 新 unknown（`page-incomplete`、`schedule-unverified`），原因是缓存推进，不是评估器差异；HYPERLIQUID BTC 的 30/180 若强行按 16:00Z 会比较出差异，按基线自身 15:00Z 复算后完全相等。
  - 测试读取两份冻结归档，双 complete 要求 `total` 与 `annualized` 字符串逐位相等；任何单边窗口都必须登记解释，否则失败并列出窗口。
  - 归档不含凭据/账户数据；JSON 命中 `.token-budget.json` 的 `.scratch/**/reconciliation/*.json` ignore。`yarn typecheck`、该测试、文件大小检查通过。
