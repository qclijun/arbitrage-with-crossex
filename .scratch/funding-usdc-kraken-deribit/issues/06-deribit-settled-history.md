# 06: Deribit 已结算历史，让 Deribit 配对参与 7–365 天窗口排名

Type: task
Status: ready-for-agent
Blocked by: 05

**What to build:** Deribit 5 个币种的配对在 7/30/90/180/365 天窗口按官方历史排名，而不是显示 history-leg-missing。

背景（2026-11-19 实测）：`/api/v2/public/get_funding_rate_history?instrument_name=BTC_USDC-PERPETUAL&start_timestamp&end_timestamp` 每小时一行 `{timestamp, interest_1h, interest_8h, index_price, prev_index_price}`。

- [ ] 先证明该历史是实际计入持仓的最终资金费（连续计息的小时累计），且与 05 选定的周期模型一致；不成立就停下报告，不接入。
- [ ] 缺期、重复、超出请求范围、分页停滞明确报错；周期由时间戳推算，不回填。
- [ ] 若某窗口超出接口可回溯范围，显示"不支持"原因而非数据缺失。
- [ ] 只对 5 个币种读取，不超出 Deribit 公共接口限额；把 Deribit 加入 `yarn sim:funding` 容量模拟并通过；重启后从已保存历史恢复。
- [ ] 离线回归覆盖正/零/负费率、局部失败、与 8h 场所的周期归一化配对；`yarn verify` 和生产构建通过。
