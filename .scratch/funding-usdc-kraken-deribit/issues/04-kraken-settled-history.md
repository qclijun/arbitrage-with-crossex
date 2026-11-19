# 04: Kraken 已结算历史，让 Kraken 配对参与 7–365 天窗口排名

Type: task
Status: ready-for-agent
Blocked by: 03

**What to build:** Kraken 5 个币种的配对在 7/30/90/180/365 天窗口按官方已结算历史排名，而不是显示 history-leg-missing。

背景（2026-11-19 实测）：`/derivatives/api/v4/historicalfundingrates?symbol=PF_XBTUSD` 每小时一行 `{timestamp, fundingRate, relativeFundingRate}`；`fundingRate` 是**每张合约的绝对 USD 金额**（如 1.27），`relativeFundingRate` 才是比例（如 2.04e-5/h）。

- [ ] 先证明该接口返回的是已结算的最终费率；不成立就停下报告，不接入。
- [ ] 只使用 `relativeFundingRate`；把绝对值误当比例的情况由回归防住。
- [ ] 周期由已结算时间戳推算（每小时），不回填今天的周期；缺期、重复、合约不符、分页停滞明确报错。
- [ ] 若某窗口超出接口可回溯范围，显示"不支持"原因而非数据缺失。
- [ ] 只对 5 个币种、临近结算时读取，不超出 Kraken 公共接口限额；把 Kraken 加入 `yarn sim:funding` 容量模拟并通过；重启后从已保存历史恢复。
- [ ] 离线回归覆盖正/零/负费率、局部失败、与 8h 场所的周期归一化配对；`yarn verify` 和生产构建通过。
