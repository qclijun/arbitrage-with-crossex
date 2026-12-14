# 01: Position 页「换仓」入口与单腿换仓只读预览

**What to build:** 在终端 Position 页已归属的浮动 `永续两腿资金费策略` 卡片上新增「换仓」按钮与弹窗（多切片卡片先选单一`策略切片`；未归属的「经济配对」卡片展示不可执行提示，引导先完成`归属认领`或手动拆平，不作盲目猜测），并在 `src/core/funding/` 新增纯 TypeScript 换仓经济学、借款桶扣息与 IM 覆盖率/缓冲模拟模块作为服务端单一真值，实现单腿换仓只读预览接口：严格限定目标与选中切片共享一条同合约同方向`保留腿`（不做双腿全换），按两条`变动腿`共同步长与最小下单量/名义校对可换数量，计算并展示交易成本、扣息日增收、换仓回本天数、按 Maker 方向区分的换前/峰值/换后 IM 覆盖率与缓冲，以及全部阻塞项（`admission_switch`、全局锁、合约未对账、在途 deal、冲突挂单、IM `< 1.05` 触线、`执行可行性` 未知等），全程只读不下单、不写库。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Position 页仅对已归属 `funding-two-leg` 的「浮动利差」卡片提供可执行「换仓」按钮（保留原有平仓按钮，不改动 Boros 展期按钮）；未归属的「经济配对」卡片展示不可执行提示，引导先完成`归属认领`或手动拆平；多切片卡片进入时先选定单一`策略切片`，不对称切片按 `min(旧变动腿.reducible, 保留腿.reducible)` 封顶。
- [ ] 目标选择严格限定为与选中切片共享一条同合约同方向`保留腿`的跨场所组合（同币种、`FUNDING_ASSETS`、乘数 `1`，仅允许可交易合约，不做双腿全换）：旧变动腿允许从禁用场所换出，新变动腿禁止禁用场所，`保留腿`位于禁用场所时允许换出另一条腿并显式告警；同合约已有同向持仓且目标杠杆变化时复用 `leverage-change` 警告，禁止 `opposite-position`。
- [ ] 在 `src/core/funding/` 实现纯 TypeScript 换仓经济学、借款桶扣息（对齐 `plan.ts` 含 Hyperliquid `$10,000` 免息额度与 `CROSSEX/USDT` 回退）与 IM 覆盖率/缓冲模拟模块；数量按两条`变动腿`共同步长、单笔限额及最小下单量/最小名义规整，部分换仓导致旧切片剩余量落入 `(0, minSize 或 minNotional)` 不可单独平仓残渣区间时给橙色告警（不硬阻断）。
- [ ] 预览输出扣息后预期日增收、当期换腿成本与未来退出成本差、换仓回本天数、`±10%` 借款压力与高息薄净值桶/扩大 USDT 负债风险明细，以及按 Maker 方向区分的换前/峰值/换后 IM 覆盖率与缓冲（新腿 Maker：`beforeIm + newLegIm`；旧腿 Maker：`max(beforeIm, afterIm)`；双 Taker 旧先平取 `max(beforeIm, afterIm)`、新先开取 `max(beforeIm, afterIm) + min(1, maxClip/qty) * newLegIm`）。
- [ ] 证据缺失采用两层分级：实时盘口深度、合约规则/步长/限额、手续费、杠杆上限、实时持仓/在途 deal/冲突挂单、账户保证金、`/api/account/interest` 借款桶与三条涉及合约对账状态任一缺失一律标 `UNKNOWN` 并硬阻断（`previewId = null`）；缺失 7d `book-samples.sqlite` 退出中位（如 `ASTER` 或新终端）时未来退出按实时盘口吃单保守估算并明确标注，缺 30d/7d APR 时将日增收与回本天数标 `UNKNOWN` 并要求风险提示而不阻断提交。
- [ ] 硬阻断与闸门：遵守 `admission_switch = ON`、`plainDealLock`、`transferSettling`、三条涉及合约任一 `not-reconciled`（已对账合约上的额外已解释未归属余量不阻断）、在途 deal/冲突挂单，以及 IM 硬底线（`availableAfterReserve < 0` 或 `peakCov < 1.05` 或 `afterCov < 1.05`）；`1.15` 预警线非硬阻断点，落入 `[1.05, 1.15)` 时按 `RISK_REDUCTION_ONLY` / 预警提醒放行。预览全程零副作用，返回 60s 单次绑定 `previewId` 与默认`入场价差下限`（复用 `defaultEntryFloorBp`）。
- [ ] 对应纯 TS 经济学/IM/预览逻辑与服务端只读路由离线单测、以及 Position 页「换仓」入口与预览表单前端组件测试全部通过。

## Comments
