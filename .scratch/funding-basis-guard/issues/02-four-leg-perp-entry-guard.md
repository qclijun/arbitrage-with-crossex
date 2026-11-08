Type: task
Status: needs-triage

# 02：四腿永续对冲 deal 的入场价差保护（v2）

**What to build：** 把 01 的入场价差保护扩展到四腿流程里的永续对冲 deal（`pricePolicy: 'best'` 的 maker+对冲 deal），使它在入场价差低于下限时同样暂停挂单。

**Blocked by：** 03, 04, 05, 06

**Status：** needs-triage

## 背景

- 01 的 v1 只覆盖资金费机会页新建的两腿 deal（grilling Q7 定案）。引擎判断逻辑是共用的，v2 主要补四腿流程的入口：下限的默认值、确认与修改方式。
- 四腿/Boros 归属由 deal 的 `purpose` 和切片判断，不看报价方式（见 `docs/agents/architecture.md`）。

## 验收标准

- [ ] 待 01 的 `spec.md` 定稿后细化。
