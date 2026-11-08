Type: task
Status: resolved

# 03：引擎——入场价差下限与 OPENING 保护

**What to build：** pair 带入场价差下限时，OPENING 下若按 maker 意图价格与对冲侧深度加权吃单价算出的入场价差低于下限，就撤掉在挂 maker、不再挂新单，回到下限以内后恢复。

**Blocked by：** 无

**Status：** resolved

规格：`../spec.md`（「计算」「行为」两节）。

## 要点

- pair 新增可空列（如 `entry_floor_bp`，十进制字符串）。`create.ts` 接受该参数，null 表示不保护。已有行不迁移。
- 引擎的 venue 接口目前只有 `touch` / `bestQuote` / `refPrice`（`src/engine/types.ts`），需新增按数量取深度加权吃单价的读取，深度不足时返回 null。均价语义同 `src/core/funding/scenario.ts` 的 `walk`（精确小数，不外推）。只对带下限的 pair 发起这次读取。
- `decide.ts` 保持纯函数：新读数经 `DecideCtx` 传入；判断放在 maker 放单与跟价之前，沿用盘口中断暂停（`decide.ts` 中 ticket 04 那段）的 idle 原因模式。超出下限时在挂 maker 立即 cancel；已发起的 cancel 先确认。
- 计算、fail closed 与对冲不受限，均按规格执行。对冲判断不得读取下限。
- 恢复挂单受现有 `REPRICE_MIN_INTERVAL_MS` 与配额约束，不加滞回。

## 验收标准

- [x] 下限为 null 的 pair 行为不变（现有测试不改）。
- [x] 'best' 与 'fixed' 两种 maker：价差 ≥ 下限时正常挂单；< 下限时不挂单；已挂则撤单；原因为「入场价差超出下限，暂停挂单」。
- [x] B 盘口缺失或深度不足时按超出处理。
- [x] 部分成交后超出：已成交部分照常对冲，剩余部分暂停；回到下限以内后重新挂剩余数量。
- [x] 暂停期间 maker 超时照常计时。
- [x] 深度加权均价的单测覆盖：单档、跨档、深度不足、买/卖方向。
- [x] `yarn verify` 通过（由整合分支统一执行；本工单聚焦离线检查已通过）。

## Comments

2026-11-08：ticket_03 claimed。负责 nullable 下限、数量深度报价与 OPENING 保护；确认测试 seam 为 pure decide、venue depth quote、offline engine fake venue。

## Answer

Wayfinding: resolved

已实现 nullable `entryFloorBp`（ledger v7，旧行 NULL）、全数量精确有理数深度报价，以及 OPENING 的固定价/最优价入场下限保护。缺失/不足深度暂停；保护取消立即执行并计入已有跟价配额，恢复服从 60 秒间隔和配额。对冲优先且不读取下限，暂停期间 maker 超时与 post-only 转换路径照常。部分成交按 maker 未成交数量报价，恢复只重挂余量；新挂深度数量按 lot 向下取整。

复用入口：`entry-spread.ts` 的 `entrySpreadBelowFloor` / `openingQuoteQty(pair, projection)`，`VenuePort.takerQuote`，`DecideCtx.entryQuoteA/B`（从 `decide.ts` 兼容导出）。未实现 04 CONVERTING 保护；06 可复用报价输入，但当前报价尚无只读 getter。

验证：聚焦 8 个离线文件 97 测试通过；`yarn typecheck` 通过；文件预算 1161 文件通过；`git diff --check` 通过。完整整合 `yarn verify` 与 UI bundle 由主代理最终执行。红绿证据与完整交接：`/tmp/funding-basis-guard-03-handoff.md`。

## Comments — 最终集成验收（2026-11-08）

已在集成分支完成全量验收：`yarn verify` 通过（234 个后端文件、4135 测试通过、8 跳过；143 个前端文件、2679 测试通过），`yarn --cwd web build` 通过。三项 Spec 问题、两项维护建议及两处迁移配套问题均由 `e07f621` 修复并复查通过。最终证据与关闭记录见 `../validation.md`；未执行 live 测试、未推送。
