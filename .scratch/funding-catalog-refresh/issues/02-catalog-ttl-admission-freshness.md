Type: task
Status: wontfix

# 02：目录 TTL 与开仓准入新鲜度

**What to build：** 为后台结构目录增加进程内 5 分钟 TTL，并为新开仓增加逐数据源 120 秒目录新鲜度保护；资金费刷新和展示/历史 last-good 语义保持独立。

**Blocked by：** 01

规格：`../spec.md`。

- [x] CrossEx rules 和各 venue 官方结构目录分别缓存 300 秒、分别记录最后成功时间；当前资金费仍按既有周期读取。
- [x] 缓存仅在内存，重启后 cold 并重读；不持久化、不实现条件请求或 304。
- [x] TTL 内不重读，到期后才重读；失败保留 last-good 和原成功时间，不把失败视为下架或重盖新鲜度。
- [x] preview/acceptance 开仓时检查 CrossEx rules 与两腿 venue 目录，任一相关来源超过 120 秒则只刷新必要来源。
- [x] 未过期来源不重读；不得为一次准入下载全部 venue 目录。
- [x] 刷新失败或仍过期时 preview 返回明确 `catalog-stale` / `catalog-refresh-failed` blocker；acceptance 再次拦截且不写新开仓 intent。
- [x] 页面展示与历史继续使用 last-good；已有持仓平仓、reduce-only 和历史查询不受新开仓目录门槛影响。
- [x] 跨轮缓存不包含当前资金费；Gate 当前资金费不得复用旧 contracts 响应。
- [x] 测试覆盖可控时钟 TTL 边界、逐来源年龄、部分失败、恢复、新开仓刷新范围、preview blocker、acceptance 无写入及平仓不受阻。
- [x] 验证 `yarn verify:fast` 与 funding preview/intents/services/catalog 相关离线测试；若共享 API 类型或 web 展示改变，再运行相应 web 检查。

## 完成边界

以正确的新鲜度和失败语义为先，再减少目录读取。不得为了 5 分钟 TTL 让新开仓无限沿用旧 live/delisting 状态，也不得把旧资金费当作当前值。

## Comments

- 2026-11-23：第二轮 grilling 后决定取消并回退。收益门槛是显著减少 JMS，而非 DIRECT 总流量；实测目录每分钟读取的 JMS 基线约 0.365 GB/天，5 分钟 TTL 理论节省约 0.292 GB/天（8.8 GB/月），不足以抵偿长期维护与新增失败模式。条件请求亦因相关端点无 ETag/Last-Modified 而不可行。
- 已用 `47f527a` 回退复审修复 `b6905db`，用 `e871523` 回退实现 `a5b4d2c`；工单 01 的 Gate 同轮复用 `f22822e` 保留。以下 Answer 是回退前的实施历史，不代表当前代码仍包含该功能。

## Answer

**Status: resolved。** `createOfficialFundingCatalog` 现在为 CrossEx rules 和各 venue 分别保存进程内 300 秒快照及真实成功时间；逐来源 single-flight 合并后台与准入并发读取。`ensureFresh` 只为开仓定向刷新 rules 和两腿 venue，刷新后 `legOf` 立即使用新映射，失败继续展示 last-good 且不盖成功时间。Gate 当前资金费仍每轮读取，TTL 内不会复用旧 contracts 响应。

funding preview 接入 `catalog-stale` / `catalog-refresh-failed` blocker；acceptance 重查目录，并在写 intent 前无 await 地再次检查实际来源年龄，过期则拒绝并生成刷新后的新 preview，不产生 intent。普通 reduce-only 平仓不调用目录门槛。市场发布层 `contracts.at` 使用实际来源最老成功时间，`lastAttempt` 单独记录本轮尝试。

验证：`yarn verify:fast`；funding/market/preview/intents/close 子系统 92 个文件、694 项测试通过；完整后端离线套件 276 个文件、4,500 项通过、8 项跳过。双轴初审发现并发覆盖、acceptance 期间过期和缓存时间重盖三项问题，均已补测试修复；复审无发现。未运行 live 交易测试。
