# 运维口径（引擎启停 / 费率档位 / 复盘 / 行情采集流量）

本文由 2026-11-20 ~ 11-24 的几次实测整理，原先是长期记忆里的条目。凡是「当前值」都注明了实测日期与复核方式 —— 换成可证伪的形式，环境变了能被一条命令推翻，而不是被当成结论复用。

## 引擎的启动与停止

- 本机引擎**不是** systemd 常驻服务：`~/.config/systemd/user/` 里没有 `arb-engine` 单元，仓库里也搜不到 `arb-engine` / `systemd-run`。
- 正确姿势：`yarn stop`（`scripts/stop.sh`，pkill `src/server/index[.]ts` + 端口兜底）然后 `yarn start`（先 `yarn --cwd web build`，再 `ENGINE_OBSERVATION=1 tsx src/server/index.ts`）。`package.json` 只有 `start`/`stop`，**没有 `restart`**，`yarn restart` 直接失败。
- 重启前先 `pgrep -af 'src/server/index[.]ts'` 判断当前是 `yarn start`、`yarn dev` 还是某个 transient unit；别拿 `systemctl --user restart` 往上套。
- 历史坑（2026-11-21）：`arb-engine.service` 是某个 agent 会话用 `systemd-run --user --collect --quiet --unit=arb-engine …` 临时拉起的 **transient** 单元。`--collect` 意味着停止即被 GC，所以 `yarn stop` 之后 `LoadState=not-found`，看着像「服务消失」。第一次用 `bash -lc` 还因用户管理器 PATH 里没有 nvm node 而 exit 127。

## CrossEx 费率档位（手续费）

- **这是 CrossEx 账户的费率表，全 venue 统一**，不是各所原生费率。当前 `/api/fees` 六个所都是 **maker 0.00018 / taker 0.00042**（Spot 8.5 / 9 bp）。
- 切换点：`fi-8891fb07`（DOGE，Lighter 卖 / Bybit 买）首笔成交 **2026-11-21 05:02 +08**（UTC 11-20 21:02:24）之后由 VIP5 升到 VIP6。依据是 `/api/trades` 每笔的 `feeRate` 加上 `src/core/estimate/crossexFeeTiers.ts` 的 `BASE_LADDER`（VIP5 = 0.0002/0.00045，VIP6 = 0.00018/0.00042，VIP7 = 0.00016/0.000375）。
- 档位按月成交量，**可能退回上一档**；没有任何接口暴露 VIP 标签，只能从费率对反推。
- 复核：`curl -s $API/api/fees | jq`，或看最近成交的 `feeRate`。
- 历史复盘里的 0.045% / 0.02% 只对它们自己的日期有效（11-04 / 11-07 / 11-19 / 11-20 的 ETH/BTC/DOGE 复盘都在 VIP5 期）。新写的成本估算用 **0.042%**，否则平仓成本高估约 0.6 bp。`/api/trades` 里 `feeRate=0` 的行是 USDC↔USDT 兑换（`*_CONVERT_*`），统计时剔除。

## 复盘口径（预览 vs 实际）

- 对照方式是**预览 vs 实际**：预期取 `/api/funding/intents/:id` 的 `content`（`entrySpreadBp`、`amounts.oneTime/daily`、`payback`、`fees`），实际取 `/api/deals` 的 `reportJson.actualEntrySpreadBp` + `/api/trades` 的成交明细。**入口价差与手续费分列**，不要合并成一个「成本」。
- entry floor（`src/server/funding/entry-floor.ts`）：`max(当前价差, 历史上中位价差) − max(2 bp, 3 × 对冲腿一跳 bp)`。低价币上「3 跳」很宽：DOGE 在 Bybit 一跳 1.89 bp，floor 就等于 **−5.68 bp ≈ 2.5 天资金费**。floor 只在挂单期间对着当时的对手价检查，检查频率 = tick 频率（实测 1.4–4.5 s），成交落在 tick 盲区里就会贴着 floor 甚至略微越过。
- 延迟口径：**发现成交** = FILLED 查单 receipt − 该单最后一笔成交的 venue 时间；**单腿敞口** = 对腿成交 − 挂单腿成交（都用 venue 成交时间）。分界取 `data/engine-observation/details/*.jsonl` 的 stage 记录，不要用引擎自己的 receipt 当成交时间。
- 结论只用可重复的钱表达（资金费 − 手续费 − 入口价差）；**标记价价差是浮动噪声，不当收益**；金额按名义 USDC，不混算 USDT。

## 公共行情采集的流量（xcollect）

- `~/.config/systemd/user/entropy-xcollect.service` 现设 `HTTPS_PROXY=http://127.0.0.1:7898`（Clash 的 DIRECT listener）、`NO_PROXY=api.rh.lighter.xyz,localhost,127.0.0.1`；`tools/xcollect.py` 的两处 `aiohttp.ClientSession` 已加 `trust_env=True`，websockets 17.3 自动读代理环境变量。
- 效果（2026-11-23 09:00 生效）：Arcus / Hyperliquid / mainnet Lighter 走 DIRECT；`api.rh.lighter.xyz` **直连不通**（DOC 5s 超时），只能落回 TUN → `exchange` → JMS，约 3-4 GB/天，是当前 JMS 配额的单一最大消耗项。复核：`clashctl route api.rh.lighter.xyz`。
- 流量旋钮是**市场数**，不是 `--interval` / `--depth-usd`（那两个只影响落盘抽样）：每市场约 **0.28 GB/天**。319 个市场曾经烧到 81 GB/天并打爆 500 GB/月的机场配额；`tools/xcollect.symbols.txt` 的 top-30 allowlist 把它压到 18 GB/天。
- 判断「谁在烧配额」用 `clashctl usage --days 1`，不要用 `tcpdump` 或 `/proc/net/dev` 的字段序号（第 2 列才是 rx_bytes，读错会得出「0 MB/s = 已止损」的假结论）。
- 换节点没有用：c18s3/c18s4 同属一个 service，共用一个计量。
