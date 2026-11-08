Type: task
Status: ready-for-agent

# 03：引擎——入场价差下限与 OPENING 保护

**What to build：** pair 带入场价差下限时，OPENING 下若按 maker 意图价格与对冲侧深度加权吃单价算出的入场价差低于下限，就撤掉在挂 maker、不再挂新单，回到下限以内后恢复。

**Blocked by：** 无

**Status：** ready-for-agent

规格：`../spec.md`（「计算」「行为」两节）。

## 要点

- pair 新增可空列（如 `entry_floor_bp`，十进制字符串）。`create.ts` 接受该参数，null 表示不保护。已有行不迁移。
- 引擎的 venue 接口目前只有 `touch` / `bestQuote` / `refPrice`（`src/engine/types.ts`），需新增按数量取深度加权吃单价的读取，深度不足时返回 null。均价语义同 `src/core/funding/scenario.ts` 的 `walk`（精确小数，不外推）。只对带下限的 pair 发起这次读取。
- `decide.ts` 保持纯函数：新读数经 `DecideCtx` 传入；判断放在 maker 放单与跟价之前，沿用盘口中断暂停（`decide.ts` 中 ticket 04 那段）的 idle 原因模式。超出下限时在挂 maker 立即 cancel；已发起的 cancel 先确认。
- 计算、fail closed 与对冲不受限，均按规格执行。对冲判断不得读取下限。
- 恢复挂单受现有 `REPRICE_MIN_INTERVAL_MS` 与配额约束，不加滞回。

## 验收标准

- [ ] 下限为 null 的 pair 行为不变（现有测试不改）。
- [ ] 'best' 与 'fixed' 两种 maker：价差 ≥ 下限时正常挂单；< 下限时不挂单；已挂则撤单；原因为「入场价差超出下限，暂停挂单」。
- [ ] B 盘口缺失或深度不足时按超出处理。
- [ ] 部分成交后超出：已成交部分照常对冲，剩余部分暂停；回到下限以内后重新挂剩余数量。
- [ ] 暂停期间 maker 超时照常计时。
- [ ] 深度加权均价的单测覆盖：单档、跨档、深度不足、买/卖方向。
- [ ] `yarn verify` 通过。
