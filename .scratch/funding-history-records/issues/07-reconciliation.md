# 07: 新旧评估对账

Type: task
Status: ready-for-agent
Blocked by: 05

**What to build:** 一次性切换没有回退路径，所以切换前必须证明“新模型算出的数和旧的一样”。用同一份旧缓存，分别用改动前和改动后的评估算出各腿各窗口的结果，双方都判完整的窗口必须逐位相等。

- [ ] 在集成分支的**第一个**提交（新模型之前、基于当前 `dev`）加一个只读导出脚本 `scripts/history-windows.ts`：读一份 `funding-history.sqlite`，按腿、按 7/30/90/180/365 天输出窗口 JSON（覆盖率、总额、年化、原因、核验时间），不改任何生产代码。
- [ ] 用当前 `data/funding-history.sqlite`（或其只读副本）在该提交上导出基线结果，归档到 `.scratch/funding-history-records/reconciliation/<date>-before.json`。
- [ ] 05 完成后，在迁移后的同一份缓存上用同一脚本导出结果，归档为 `<date>-after.json`。
- [ ] 加一个离线测试：读两份归档，对双方都判 `complete` 的每个腿窗口要求 `total` 与 `annualized` 字符串逐位相等；只一方 `complete` 的窗口逐条列出并给出解释（新增覆盖、旧模型滞后、缺口），不得静默忽略。
- [ ] 结果报告写入 `.scratch/funding-history-records/reconciliation-<date>.md`：参与对账的腿与窗口数、相等数、差异清单与结论；有差异且无法解释时不得切换。
- [ ] 归档不含凭据、不含账户数据；文件大小在 token 预算内（必要时按腿拆文件）。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q16。基线导出必须先于 01 合并，否则旧评估器已不在分支上。
