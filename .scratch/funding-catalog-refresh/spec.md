# 资金费目录刷新：同轮复用、TTL 与开仓新鲜度

来源：2026-11-23 grilling；接续 a4cebc3 的后台公共行情 DIRECT 灰度。

**最终决策（2026-11-23 第二轮 grilling）：只实施阶段一，阶段二已回退。** 实测目录每分钟读取的 JMS 基线仅约 0.365 GB/天，5 分钟 TTL 理论节省约 0.292 GB/天（8.8 GB/月），不足以抵偿准入改造与新增失败模式；DIRECT 流量节省不计入本项目的收益门槛。下列阶段二内容保留为评审历史，不是待实施规格。

## 背景

`createFundingMarket.round()` 每 60 秒先读 CrossEx rules 和各 venue 官方目录，再读当前资金费。最终只保留五个资金费资产，但完整目录已经下载。Gate 的 `/futures/usdt/contracts` 在同轮被目录和资金费各下载一次；实测每份约 1.337 MB。

目录同时承载合约身份、base/quote、listing、live/delisting 和证据哈希。preview/acceptance 当前通过后台目录 `legOf` 取得 venue-native leg，并没有独立的目录年龄门槛；preview 60 秒和 acceptance fresh evidence 10 秒都不覆盖目录年龄。

## 阶段一：Gate 同轮复用

- 每轮仍刷新；成功时 Gate `contracts` 只传输一次，同一份原始 JSON 分别进入现有目录与资金费解析器。
- 不把筛选后的目录当作资金费输入，不拼接不同响应的身份、listing、live/delisting、证据哈希或资金费字段。
- 保留目录与资金费各自的行级容错、last-good、失败记录和时间语义。特别是不给资金费额外增加 `status` 过滤。
- 成功路径严格一次；首次共享读取失败时，资金费允许独立重试一次，避免把现有两次独立读取的可用性回退成耦合失败。失败重试不得复用不完整响应。
- 本阶段不改变 preview、acceptance、历史或交易语义。

## 阶段二：目录 TTL 与开仓新鲜度

- 2026-11-23 实测九家官方目录端点和 CrossEx rules 均无 ETag/Last-Modified；不实现条件请求、304 或 `validatedAt` 逻辑。
- CrossEx rules 和各 venue 官方结构目录使用进程内 5 分钟 TTL；当前资金费刷新周期不变。
- 跨轮只复用结构元数据，不复用旧资金费。后台新合约发现最多延迟约 5 分钟。
- 缓存只存内存，重启重新读取；不进入 SQLite，不增加迁移或恢复状态。
- 每个实际数据源分别记录最后成功时间：CrossEx rules 一份，各 venue 各自一份。整轮完成时间不能掩盖单 venue 的陈旧快照。
- 新开仓涉及的 CrossEx rules 和两腿 venue 目录均不得超过 120 秒。过期时只刷新这些必要来源，不全市场扫描；未过期来源复用已验证快照。
- 刷新失败或仍过期时，preview 返回明确的 `catalog-stale` / `catalog-refresh-failed` blocker；acceptance 再次拦截且不写新开仓 intent。
- 展示与历史继续使用 last-good，读取失败不当成下架；平仓、reduce-only 和历史查询不受新开仓目录门槛影响。

## 验收

- 同轮复用后，同一输入产生的目录映射、拒绝原因、资金费、历史快照、preview 和准入结果不变。
- TTL 到期前不重读，到期后重读；资金费仍更新，目录证据保持原始内容语义。
- 单来源失败不影响其他来源；last-good 不更新成功时间，新开仓不会无限使用旧目录。
- 准入刷新只读取必要来源；任何必要来源失败都不能产生新开仓 intent。
- 两阶段分别提交和灰度，先验证阶段一，再实施阶段二。

## 不做

- 不实现条件请求，不持久化目录，不把读取失败视为下架。
- 不改变交易执行、订单传输或已有 deal 的持久化条款。
- 不为节省流量删除平仓或风险降低路径所需的读取。
