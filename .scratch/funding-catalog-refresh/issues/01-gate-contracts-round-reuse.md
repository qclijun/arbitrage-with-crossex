Type: task
Status: resolved

# 01：Gate contracts 同轮复用

**What to build：** 每个正常 `createFundingMarket.round()` 只下载一次 Gate `futures/usdt/contracts`，目录和当前资金费解析共享该轮同一份原始 JSON；不改变业务语义。

**Blocked by：** None (can start immediately)

规格：`../spec.md`。

- [x] 建立显式的轮次作用域共享机制，不得用无 TTL 的全局响应缓存冒充同轮复用。
- [x] 同一原始响应分别进入 `readOfficialInstruments` 的 Gate 目录解析和 Gate funding 解析；证据哈希、listing、live/delisting、rate/interval/nextAt 均来自该响应。
- [x] 成功路径每个 Gate contracts 端点每轮恰好一次请求。
- [x] 首次共享读取失败时，资金费可独立重试一次；目录和资金费分别走现有 last-good/失败语义，不复用不完整响应。
- [x] 保留目录和 feed 现有的不同过滤及行级容错；无效 funding 行仍跳过，全无效仍为 `empty`，非法 `create_time` 仍只是 listing=null。
- [x] 单 venue 失败不得污染其他 venue，恢复后更新各自时间与证据。
- [x] 测试至少覆盖：同轮单次传输与双解析一致、证据哈希、delisting、失败重试、last-good 不盖时间、恢复，以及 historyContext 一致性。
- [x] 验证 `yarn verify:fast` 与 funding/market 相关离线测试；不跑 live 交易测试。

## 完成边界

只消除同轮重复传输。跨轮 TTL、目录年龄门槛、preview blocker 和准入刷新属于工单 02，本工单不提前实现。

## Answer

**Status: resolved。** 新增 `src/core/funding/round.ts`，每次 `createFundingMarket.round()` 创建独立作用域；Gate 目录与当前资金费共享该轮同一份完整 contracts 原始响应，跨轮不复用。传输或目录完整性验证失败会清除共享 Promise，feed 保持独立重试；目录与 feed 各自的 last-good、过滤、行级容错和时间语义不变。

验证：`yarn verify:fast`；funding/market 子系统 89 个文件、681 项测试通过；完整后端离线套件 273 个文件、4,484 项通过、8 项跳过。Standards 与 Spec 双轴审查均无发现。未运行 live 交易测试，未实现工单 02。
