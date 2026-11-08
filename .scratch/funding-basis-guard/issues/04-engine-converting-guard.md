Type: task
Status: ready-for-agent

# 04：引擎——CONVERTING 下的入场价差保护

**What to build：** pair 带入场价差下限时，CONVERTING 下若 A、B 两腿按本次 clip 数量的深度加权吃单价算出的入场价差低于下限，就不发 A 腿 taker clip，等回到下限以内再继续。

**Blocked by：** 03

**Status：** ready-for-agent

规格：`../spec.md`（「计算」「行为」两节）。

## 要点

- 复用 03 的深度读取，A、B 两腿都按 clip 数量（已按 `maxClip`、最小名义规模取整后）取均价。
- 原因为「入场价差超出下限，暂停转 taker」；不设超时，不转 STOPPING。
- 三条进入路径（maker 到期、用户「立即转 taker」、连续 20 次 post-only 拒单）走同一段判断。
- 对冲 clip 不受限。

## 验收标准

- [ ] 三条进入路径下，价差低于下限时都不发 A 腿 clip；回到下限以内后继续。
- [ ] A 或 B 任一侧盘口缺失或深度不足时按超出处理。
- [ ] 已成交的 A 照常对冲到位。
- [ ] 下限为 null 的 pair 行为不变。
- [ ] `yarn verify` 通过。
