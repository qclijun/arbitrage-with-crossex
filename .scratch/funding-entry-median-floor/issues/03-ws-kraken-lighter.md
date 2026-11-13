Type: task
Status: ready-for-agent

# 03：采样器接入 KRAKEN、LIGHTER

**What to build：** 中位数查询对 KRAKEN、LIGHTER 参与的交易所组合也能返回结果。

**Blocked by：** 01

**Status：** ready-for-agent

规格：`../spec.md`。

- [ ] 先查官方文档。如果没有前 5 档快照频道，在"本地维护前 5 档"和"这两家每分钟用 REST 拉一次兜底"之间二选一，把选择和理由写进本票的 `## Answer`。
- [ ] 如果选本地维护，要有序号或校验和检查，发现不一致就重新取快照。
- [ ] 沿用 01 的采样器结构，查询接口不变。每家都有解析测试，数量换算与现有 REST 盘口一致。
