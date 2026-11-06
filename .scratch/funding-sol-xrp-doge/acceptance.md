# Funding 扩币验收记录

## 实现与范围

五币范围：BTC、ETH、SOL、XRP、DOGE。新增币种沿用后台行情采集、历史缓存、候选排名与 API/UI 筛选流程。为 Binance、Bybit、OKX、Gate、原生 Hyperliquid、Lighter 的三个新增币种补充十八条精确产品证明；不推断别名、倍率产品、包装币或 HIP-3 产品。原有交易白名单保持 ETH/HYPE/BTC，新币只能观察，不能通过 Funding 预览取得可执行凭证。

## 验证

- 范围测试首先失败，仅得到 BTC/ETH；扩币后通过。
- 真实页面发现新币仍被标为 underlying not proven；新增身份回归先失败，再补精确产品证明，服务测试改用真实 mapper。
- `yarn verify` 通过：后端 224 文件，4034 通过、8 跳过；前端 139 文件，2665 通过。包含根及前端类型检查和全树文件预算检查。沙箱内首次文件预算检查因 git EPERM 未执行完，宿主重跑通过。
- `yarn --cwd web build` 通过，保留非阻断的大包体积提示。
- Binance 当前费率每轮五次逐币 premiumIndex，加一次 fundingInfo，共六次；正常间隔 60 秒。新增三币每轮各一次有离线断言。合成五币历史首轮每所 25 次请求，低于 40 次预算，并行不超过 2；无新结算再次刷新不增加历史请求。
- Standards 与 Spec 两轴独立审查，未确认 Funding 功能缺陷。钱包 skill 的审查意见未用于修改官方内容；官方 skill 已依用户要求改为本地安装、Git 忽略。

## 运行页面验收

2026-11-06 20:41–20:42（台北），独立实例绑定 127.0.0.1:17888，保留 API token、Host/Origin 检查，只接入相同公开合约发现和行情/历史采集，不接入账户 client、执行引擎或历史持久化。

筛选项出现 BTC、DOGE、ETH、SOL、XRP，交易所项出现 Binance、Bybit、Gate、Hyperliquid、Lighter、OKX。冷启动阶段历史正确显示 UNKNOWN；随后逐币筛选确认 SOL、XRP、DOGE 均产生真实候选并显示 Ranked · inferred、Observe only。未下单、未修改仓位，未重启生产终端。

## 证据及限制

本机完整日志：/tmp/funding-assets-verify.log、/tmp/funding-assets-build.log；页面快照：/tmp/funding-acceptance-doge.txt、/tmp/funding-acceptance-final-refs.txt；审查：/tmp/uncommitted-review-20261106/standards.md、/tmp/uncommitted-review-20261106/spec.md。

官方资产页面引用记录：/tmp/funding-economic-product-review.json。部分直连遇到 202/403，Binance/Gate 官方具名资产页另经网页工具核对；Bybit XRP 使用 ripple 路径。Hyperliquid/Lighter 六条引用的静态页面只有通用标题，未独立留存具名资产、项目及单位的完整渲染证据；这是验证限制，不等于确认映射错误。候选成功渲染和排名也不代替经济身份证明。实际采集仍可能遇到上游失败、预算截断和历史不足，沿用 UNKNOWN/覆盖率诊断。

生产实例仍运行旧进程，加载新代码后才会显示本次扩币结果。
