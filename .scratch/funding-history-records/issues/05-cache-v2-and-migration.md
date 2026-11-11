# 05: 缓存文件 v2、迁移与保留

Type: task
Status: done
Blocked by: 02, 03, 04

**What to build:** `funding-history.sqlite` 按记录表存储，格式版本加一。上线时把旧缓存里已核验的结算行导入为 `restored` 记录并集中确认一遍，长窗口立即可见但暂不可开仓，而不是从零回填几小时。

- [x] 文件按记录存储：结算记录（键、费率、间隔、状态、来源证据、观测/确认时间）、变体与修订痕迹、缺口与退避状态、每条腿的读取覆盖与复核轮转位置；仍是可重建缓存，`user_version` 加一，版本不符即整体丢弃重建（不写双向兼容）。
- [x] 迁移：启动时若读到 v1 文件，导入其中已核验的结算行作为 `restored` 记录（保留原始时间戳与来源证据），随后按新格式重建文件；导入失败按损坏处理，整体丢弃。
- [x] 迁移后集中确认：导入且未核验的区段按优先级 ③ 重读，几轮内确认完；确认前相关窗口照常显示数值但 `history-restored` 阻止开仓，确认后清除 `restored`。
- [x] 366 天保留在保存时执行；更早的记录与其证据一并删除，数据库大小受控。
- [x] 读取校验保持严格：任何一行、一个字段读不回来就整体丢弃，绝不部分信任；IO/权限错误只报告 `unavailable`，不删文件。
- [x] 写入仍按腿分事务、让出事件循环，不阻塞引擎；保存失败不影响已发布快照与页面读取。
- [x] 离线测试：v1 → v2 迁移后长窗口立即显示且被 `history-restored` 拦截；集中确认后开仓放行；超出 366 天的记录被清理且窗口仍 `complete`；损坏文件被丢弃并重建；版本不符被丢弃。

## Comments

- 2026-11-10：用户批准 Q1–Q21 后发布。对应 Q3、Q10、Q11、Q17、Q20；依赖 02 的读取优先级、03 的缺口模型、04 的 restored 语义。

- 2026-11-11：完成（`history-store.ts` 生命周期/写入、`history-store-codec.ts` v2 行编码与校验、`history-store-v1.ts` 旧格式读取；测试 `tests/server/funding-history-store.test.ts`、`tests/server/funding-history-migrate.test.ts`，v1 夹具 `tests/helpers/funding-history-v1.ts`）。实现与差异：
  - v2 表：`legs`（`cutoff` + 描述 JSON + `head`/`review`/`background`）、`records`（键 `settled_at,kind,variant`，费率/间隔/状态/来源证据/`first_seen_at`/`confirmed_at`/`confirmed_cutoff`/`restored`）、`revisions`、`ranges`（`covered`/`confirmed`，带 `start/end`）、`gaps`（`before/after/found_at/tried_at/attempts`）。来源证据按记录直接存字符串，不再有 v1 的字符串字典表。
  - 冲突确认计数（`streaks`）不入库：重启后未消解的冲突需要两次新的独立读取重新确认。保守方向，不会提前采用新值；同票未列该字段。
  - 保存按腿一个事务，记录按 `(settledAt, kind)` 逐键比对：只重写新增/确认时间变化的键；修订、区间、缺口变化时整体重写（都很小）。每次写入前后让出事件循环 8ms。保存失败仍由 services 层记录 `lastSave`，已发布快照与页面读取不受影响。
  - 迁移把 v1 每条已证读取的全部结算行（含旧的 `wider`/`retained`/`restored` 区段）导入为 `restored`，`confirmed` 置空，并当场把文件重写为 v2；因此 v1 里“本进程已确认”的 `records:` 区段也走 ③ 重读确认（与 Q10 的集中确认一致）。只有 `progress` 的腿丢弃。旧文件为空壳（打开过但从未保存）时也重写为 v2 并返回 `empty`。
  - 366 天保留在编码写入时执行：更早的记录、修订、区间与缺口一并剔除。
  - 读取校验按字段严格检查；校验失败整体丢弃并重建，IO/权限失败只报 `unavailable` 且不动文件（目录占位测试覆盖）。
  - 代码审查（standards/spec 两轴）发现并已修：空壳 v1 文件迁移后 `sql` 未重建、后续保存会抛错（`rebuildSchema()` 现在同时准备语句，并加回归测试）。另按审查意见收敛了重复：共享 `clipRanges`、`decodeStrings`、区间/缺口列用带引号的 `start/end/before/after` 免去列名映射、写入/导入共用一个 `yielder()`、测试夹具与 `userVersionOf` 提取到 helpers。
