# 02: 报告 fresh 不强制重拉历史账本

**What to build:** 风险报告用 `fresh=1` 读取资产视图时，实时数据（账户、持仓、Boros 抵押）照常实时读取。过去 48 天的资金费/手续费窗口账本和 7 天资金费账本，则沿用按小时缓存的结果，不再每次重拉多页。

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

## 背景

目前这三个账本缓存（funding-window、fees-window、funding-7d）都按小时设键，TTL 300 s，但 `fresh` 会让它们全部不命中。报告每 300 s 跑一轮，结果每轮都要重拉 5 页。链路慢时，这一段从 3 s 拉长到 13.8–22.7 s。

## Acceptance criteria

- [ ] 连续两次 `fresh=1` 资产视图请求，第二次账本段命中缓存；实时数据段仍然重新读取。
- [ ] 资金费口径、手续费、7 天收益率和权益计算结果与改动前一致，有测试覆盖。
- [ ] 跨小时边界时窗口键会正常切换；账本被截断时仍然 fail-closed，不能按 0 处理。
- [ ] 用户在资产页手动强制刷新时，账本是否也跟着刷新：在工单里写明决定，并与实现一致。
- [ ] 离线验证和生产构建通过。

## 决定记录

- 资产页当前不向 `/api/asset-view/:address` 发送 `fresh=1`；即使通过 `?fresh=1` 请求（包括风险报告和任何强制刷新），也仅强制刷新实时数据（持仓、已平仓历史、Boros 市场与抵押、结算头与成交），`funding-window`、`fees-window`、`funding-7d` 三个多页账本统一沿用按小时设键与 `TTL.fills`（300 s）缓存，不随 `fresh=1` 强刷。
