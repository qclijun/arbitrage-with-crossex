# 02: A 对冲腿执行时间统计与提示

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: none
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 规格"A：对冲腿执行时间提示"。按交易所统计 CrossEx 订单历史中已成交市价 IOC 单的交易所侧创建→成交时长（样本数、中位数、最大值），在资金费两腿开仓预览两条腿上显示；对冲腿中位数比另一腿高 ≥300ms 且两侧都有记录时显示非阻塞提示与双方样本数。

## Acceptance criteria
- [x] 只读、缓存（可复用 `TTL.historyOrders`）；一笔记录即显示并带样本数，无记录为 UNKNOWN。
- [x] 统计放在 `judgement.content` 之外，不进入 `contentHash`（`previews.ts:33`），不改变 Maker 腿、判定、成本或准入。
- [x] 经 `app.inject()` 的路由测试（禁止真实 HTTP）+ `PreviewSummary.tsx` 前端测试；四腿 UI 仅可并列显示同一统计（可选，不改 ADR 0001 选择）。
- [x] `yarn verify` 与前端构建通过。

## Answer
- `src/server/funding/execution-time.ts` 按交易所统计已成交 FUTURE 市价 IOC 的 `updateTime − createTime`（样本数/中位数/最大值）；`FundingReads.historyOrders()` 只读分页（最近 ≤1000 笔），路由经 `deps.cache`（`TTL.historyOrders`）缓存，读失败为 UNKNOWN。
- 统计作为 `previewView` 的同级字段 `executionTime` 返回，不在 `content`/`contentHash` 内，也不在接受判定的时间窗内读取；路由测试验证读失败时 contentHash 与 blockers 不变。
- `PreviewSummary` 每条腿显示 "中位 / 最大 ms · N fills"，对冲腿中位数高出 ≥300ms 且两侧都有记录时显示非阻塞 `role="status"` 提示。四腿 UI 未改（可选项，跳过）。


## Comments
- Review fix (ticket/hel-review-fixes): 去掉 "Spec A" 注释；`executedQty` 改用 `fx` 判定（异常行跳过不报错）；300ms 阈值命名为 `SLOW_HEDGE_MS`。
