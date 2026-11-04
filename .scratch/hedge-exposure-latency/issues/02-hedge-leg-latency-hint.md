# 02: A 对冲腿执行时间统计与提示

Status: ready-for-agent
Progress: open
Source: [规格](../spec.md)
Blocked by: none
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"A：对冲腿执行时间提示"。按交易所统计 CrossEx 订单历史中已成交市价 IOC 单的交易所侧创建→成交时长（样本数、中位数、最大值），在资金费两腿开仓预览两条腿上显示；对冲腿中位数比另一腿高 ≥300ms 且两侧都有记录时显示非阻塞提示与双方样本数。

## Acceptance criteria
- [ ] 只读、缓存（可复用 `TTL.historyOrders`）；一笔记录即显示并带样本数，无记录为 UNKNOWN。
- [ ] 统计放在 `judgement.content` 之外，不进入 `contentHash`（`previews.ts:33`），不改变 Maker 腿、判定、成本或准入。
- [ ] 经 `app.inject()` 的路由测试（禁止真实 HTTP）+ `PreviewSummary.tsx` 前端测试；四腿 UI 仅可并列显示同一统计（可选，不改 ADR 0001 选择）。
- [ ] `yarn verify` 与前端构建通过。
