# 01: 结算记录表与窗口证据

Type: task
Status: done
Blocked by: None (can start immediately)

**What to build:** 每条腿维护一张只追加的结算记录表。窗口是否完整，改为“按结算规则应有的每一次结算，在记录表里都有一条已核验记录”，记录可以来自不同时间、不同截止点的读取。修订、冲突、缺口、恢复状态都在记录上表达，不再靠“同一次读取”的整段证据。本票是纯核心改动，不改场所适配器、不改持久化文件格式、不改页面。

- [x] 记录以 `(settledAt, kind)` 为键，保存 `rate`、`intervalHours`、`status`、来源证据（请求 + 返回哈希）、首次观测时间、最近一次确认时间，以及确认它的读取的 cutoff。同一键出现不同值时，并列保留所有变体，不静默覆盖（沿用 `history-merge.ts` 的“不覆盖修订”意图）。
- [x] 冲突规则：窗口内存在未消解的变体时 `coverage = unknown`，原因 `settlement-conflict`。连续两次独立读取（`verifiedAt` 不同）都只返回同一个新值、且旧值不再出现时，才采用新值，并在记录上留下“已修订”痕迹（旧值 + 采用时间），供诊断显示。
- [x] 窗口完整性：窗口内每个预期结算（`schedule()` 按规则推算）都必须有 `settled` 的常规记录，缺失记 `missing-settlement`（该窗口 `partial`）；规则/间隔矛盾仍报 `settlement-rule-mismatch`；来源、分页、核验、非法记录等检查与原因名保持不变。不再要求两条腿、也不要求单条腿的窗口来自同一个 cutoff。
- [x] 每条腿只保留最近 366 天记录（写入时清理更早的）；清理不影响任何窗口结果，最长的 365 天窗口仍有完整依据。
- [x] 结算周期与上市时间推断改为基于该腿全部记录（`inferFundingCadence` 的规则、`CONFIRMATIONS` 阈值、`inferred` 标记不变）。
- [x] `restored` 记录照常显示，但不算新鲜、不能开仓；`history-restored` 拦截原因保留。
- [x] 现有纯评估测试按新输入改写；新增确定性用例：同一 90 天窗口的三段记录分别来自三次不同 cutoff 的读取，结果仍为 `complete` 且总额不变。改动前“必须来自同一次读取”的用例改为断言新规则。
- [x] `yarn verify` 通过（已知失败 `web/src/panels/funding/InferredPairs.test.tsx` 不计入）。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应规格“证明模型”“记录表”两节与 Q2、Q6、Q9、Q11、Q14。
- 2026-11-11：完成于 `6f090ab`（`src/core/funding/history-records.ts`）。过渡期记录表由每条腿现有的已核验读取（leg/wider/retained）折叠而来，不改持久化格式；02 起改为收集器直接追加。实盘缓存（11-11 00:00）对账：171/171 可比窗口逐位相等，4 个 HL BTC 窗口由上一小时推进到当前小时。修复 Lighter/HL 每小时 :00–:15 长窗口 UNKNOWN。
- 2026-11-11：验收项逐条核对完毕，全部勾选。与原表述的差异：窗口的 `verifiedAt` 取覆盖窗口末端的最新一次读取（它证明截止点），不再是该窗口各段各自的核验时间；一条腿记录停在较早截止点时，整对按较早截止点显示（不新鲜、不可开仓），不再显示 UNKNOWN。已随 `cf469f0` 提前合入 `dev`（见[工作地图](../map.md)）。
