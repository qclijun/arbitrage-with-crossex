Type: task
Status: resolved

# 04：引擎——CONVERTING 下的入场价差保护

**What to build：** pair 带入场价差下限时，CONVERTING 下若 A、B 两腿按本次 clip 数量的深度加权吃单价算出的入场价差低于下限，就不发 A 腿 taker clip，等回到下限以内再继续。

**Blocked by：** 03

**Status：** resolved（ticket_04，2026-11-08）

规格：`../spec.md`（「计算」「行为」两节）。

## 要点

- 复用 03 的深度读取，A、B 两腿都按 clip 数量（已按 `maxClip`、最小名义规模取整后）取均价。
- 原因为「入场价差超出下限，暂停转 taker」；不设超时，不转 STOPPING。
- 三条进入路径（maker 到期、用户「立即转 taker」、连续 20 次 post-only 拒单）走同一段判断。
- 对冲 clip 不受限。

## 验收标准

- [x] 三条进入路径下，价差低于下限时都不发 A 腿 clip；回到下限以内后继续。
- [x] A 或 B 任一侧盘口缺失或深度不足时按超出处理。
- [x] 已成交的 A 照常对冲到位。
- [x] 下限为 null 的 pair 行为不变。
- [x] `yarn verify` 通过。

## Answer

CONVERTING 的唯一 A clip 分支在精确价差低于下限时 idle，沿用原模式且不新增超时或告警。`convertingClipQty` 统一提交与报价数量，先应用 maxClip、lot、minSize、minNotional；`entry-quotes.ts` 在取得 refA 后按此数量读取 A/B 深度。优先撤单或欠对冲时跳过入场深度，已成交 A 的对冲不受下限约束。null 下限沿用旧行为。三个转换入口、恢复、两腿缺失/不足深度、精确 clip、最小名义限制、对冲与 legacy 路径均有离线覆盖。

已通过 10 文件 195 测试、TypeScript、文件预算与 diff 检查。红绿证据 `/tmp/04-red-{1,2,3}.log`、`/tmp/04-green-{1,2,3}.log`；最终验证 `/tmp/04-focused-final.log`、`/tmp/04-typecheck.log`、`/tmp/04-size.log`。完整 `yarn verify` 和 web build 由集成阶段执行；未运行 live 测试。交接 `/tmp/funding-basis-guard-04-handoff.md`。

## Comments — 最终集成验收（2026-11-08）

已在集成分支完成全量验收：`yarn verify` 通过（234 个后端文件、4135 测试通过、8 跳过；143 个前端文件、2679 测试通过），`yarn --cwd web build` 通过。三项 Spec 问题、两项维护建议及两处迁移配套问题均由 `e07f621` 修复并复查通过。最终证据与关闭记录见 `../validation.md`；未执行 live 测试、未推送。
