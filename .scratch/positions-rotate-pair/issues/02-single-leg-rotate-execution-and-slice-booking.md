# 02: 单腿换仓执行与策略切片保留腿迁移记账

**What to build:** 打通单腿「换仓」端到端可执行闭环：将“平旧`变动腿`（`reduceOnly`）+ 开新`变动腿`”作为同一笔两腿混合 deal 交由单一写入者 reconcile 循环执行（保持`永续价格净敞口`逐 tick 对冲，支持用户任选旧变动腿或新变动腿作 Maker 或双 Taker，复用`入场价差下限`、60s 单次绑定 `previewId`、写前客户端幂等键、重启与刷新恢复）；同时扩展`策略切片`账本记账逻辑，在途期间显式锁定`保留腿`可减量与并发冲突，每 tick 严格按累计成交量扣减旧切片旧腿、记入新切片新腿，并按 `paired = min(oldFilled, newFilled)` 增量将`保留腿`归属从旧切片迁入新切片（`slice_movement.kind = 'rotate'`），弹窗内可长按确认下单、查看实时执行进度与回执，并在完成后刷新 Position 页新旧切片卡片。

**Blocked by:** 01: Position 页「换仓」入口与单腿换仓只读预览

**Status:** ready-for-agent

- [ ] 确认换仓后在同一准入事务内复核 `admission_switch = ON`、`plainDealLock`、`transferSettling`、60s 单次 `previewId`、客户端幂等键 `intentId`（重复提交只返回同一回执，不重复创建）、三条合约对账与并发锁，原子创建目标`策略切片`与一笔混合两腿 deal（旧变动腿 `reduceOnly: true` + 新变动腿 `reduceOnly: false`，`保留腿`不下任何订单），并在 SQLite 账本登记 `(from_slice_id, to_slice_id, retained_leg)`；活跃换仓 deal 同时反向阻塞新启动 TWAP / Rebalance。
- [ ] 支持用户任选旧变动腿或新变动腿作 Maker（默认慢场所或点差更大一侧）及双 Taker，`pair.leverage` 仅设置新开腿，绝不动旧变动腿与`保留腿`杠杆；reconcile 循环复用 `decide.ts` 逐 tick 将两条`变动腿`按同方向真实价格敞口对冲成交并受`入场价差下限`保护（不引入单独恢复状态机），中途重启或停机后仍从持久化状态无缝收敛或安全停止。
- [ ] 账本在途期间同步扣减源切片`保留腿`的 `reducible`，并将`保留腿`纳入在途并发冲突拦截（禁止对同一`保留腿`并发平仓、换仓或`归属认领`）；每 tick 按累计成交量增量扣减源切片旧变动腿、记入目标切片新变动腿，并按 `paired = min(oldFilled, newFilled)` 的增量将`保留腿`归属从源切片迁入目标切片（`slice_movement.kind = 'rotate'`）；无论是全额成交、部分成交还是早停产生尾差，尾差如实留在多成交变动腿所属切片上，`保留腿`在切片账本中的总解释量严格守恒、不重复计数且不产生`归属差异`。
- [ ] 换仓弹窗复用 Funding 开仓的 `HoldToConfirmButton`（800ms 长按防误触）、`localStorage` 写前登记 `intentId` 与未知响应只查不重发机制，与 Funding 开仓共享页面级未决提交阻塞；弹窗内实时展示 deal 进度、每条`变动腿`成交均价/已换数量及`入场价差下限`暂停状态，关闭或完成后 Position 页自动刷新并分别呈现剩余旧切片与新生成切片。
- [ ] 覆盖全成、部分成交、早停尾差、`保留腿`并发拦截、断电/重启恢复、幂等重放与未知响应查证的离线引擎/服务端测试及前端交互测试全部通过。

## Comments
