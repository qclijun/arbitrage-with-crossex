# 资金费历史：新旧评估对账（2026-11-11）

对应工单 [07](issues/07-reconciliation.md)（Q16）。结论：**同一份冻结缓存上，新旧评估对 175 个腿窗口（35 腿 × 7/30/90/180/365 天）的总额与年化逐位相等，可以切换。**

## 输入

| 输入 | 说明 |
|---|---|
| `reconciliation/2026-11-11-before.json` | 改动前基线：`e8ba065` 的旧评估器，实时缓存截止 2026-11-10T16:00Z |
| 冻结缓存副本 | 2026-11-11T04:15Z 从 `data/funding-history.sqlite` 做 sqlite backup；sha256 `ee04cf25…dcbde2`；v1 格式、35 腿；不提交（93 MB） |
| `reconciliation/2026-11-11-before-frozen.json` | `e8ba065` worktree 的旧评估器，跑冻结副本 |
| `reconciliation/2026-11-11-after.json` | 当前分支的新评估器，跑同一冻结副本（v2 store 在载入时完成 v1→v2 迁移） |

为什么不是直接拿 `before.json` 和 `after.json` 比：基线导出后实时缓存仍在被**改动前就已启动**的服务进程（11-10 23:47）写入。旧模型每轮重读整年，到 04:15Z 时已把 16:00Z 那次证明 365 天窗口的读取替换成 00:00Z（HL 为 04:00Z）的新读取，其范围起点比基线窗口起点晚 8 小时（HL 13 小时）。基线里的 365 天证据已不在磁盘上，两份不同截止的导出无法逐位比较。因此冻结一次缓存，用两个评估器跑同一份输入；这正是 Q16 要的“同一份旧缓存”。

## 结果：冻结缓存上的对账（判定用）

- 腿 35，窗口 175（每腿 5 个）。
- 双方都 `complete`：175 / 175。
- `total` 与 `annualized` 字符串逐位相等：175 / 175。
- 只有一方 `complete`：0。
- 归档由 `tests/unit/funding-history-reconciliation.test.ts` 读取并强制以上三点；任何新增的单边窗口都会列在失败信息里，必须写明原因，不能静默通过。

冻结副本比基线晚 8 小时（HYPERLIQUID 13 小时），窗口截止点不同，所以它与 `before.json` 的数值本来就不会逐位相同；判定用的是同一副本上的旧侧与新侧，而不是新侧与旧基线。

## 历史基线核对（不用于判定）

在基线的各窗口截止点上比较（HYPERLIQUID BTC 的 30/90/180/365 天基线截止 15:00Z，其余 16:00Z）：

- 双方都 `complete` 的 140 个窗口：总额与年化全部相等。若强行统一用 16:00Z，HYPERLIQUID BTC 的 30 天与 180 天会显示差异；按其基线截止 15:00Z 复算后完全相等，差异只是窗口端点不同。
- 只有旧模型 `complete`：35 个，即全部腿的 365 天窗口（旧 `complete` → 新 `unknown`，原因 `page-incomplete`、`schedule-unverified`）。原因是缓存里最新的整年读取起点晚于该窗口起点，旧基线所依据的读取已被旧进程替换。这是缓存状态变化，不是新模型丢证据。
- 没有新模型 `complete` 而旧模型不 `complete` 的窗口。

35 个单边窗口（`venue:contract:365`）：

```
ASTER:BTCUSDT:365        ASTER:DOGEUSDT:365      ASTER:ETHUSDT:365
ASTER:SOLUSDT:365        ASTER:XRPUSDT:365       BINANCE:BTCUSDT:365
BINANCE:DOGEUSDT:365     BINANCE:ETHUSDT:365     BINANCE:SOLUSDT:365
BINANCE:XRPUSDT:365      BYBIT:BTCUSDT:365       BYBIT:DOGEUSDT:365
BYBIT:ETHUSDT:365        BYBIT:SOLUSDT:365       BYBIT:XRPUSDT:365
GATE:BTC_USDT:365        GATE:DOGE_USDT:365      GATE:ETH_USDT:365
GATE:SOL_USDT:365        GATE:XRP_USDT:365       HYPERLIQUID:BTC:365
HYPERLIQUID:DOGE:365     HYPERLIQUID:ETH:365     HYPERLIQUID:SOL:365
HYPERLIQUID:XRP:365      LIGHTER:BTC:365         LIGHTER:DOGE:365
LIGHTER:ETH:365          LIGHTER:SOL:365         LIGHTER:XRP:365
OKX:BTC-USDT-SWAP:365    OKX:DOGE-USDT-SWAP:365  OKX:ETH-USDT-SWAP:365
OKX:SOL-USDT-SWAP:365    OKX:XRP-USDT-SWAP:365
```

## 复现

```
# 冻结（用 backup 带上 WAL；只在本地，不提交）
node --input-type=module -e "import {DatabaseSync,backup} from 'node:sqlite'; \
  const s=new DatabaseSync('data/funding-history.sqlite',{readOnly:true}); \
  await backup(s,'/tmp/funding-history-frozen.sqlite'); s.close()"
# 旧评估器（worktree 于 e8ba065）
MAIN=/home/jerel/workspace/GitHub/arbitrage-with-crossex
git worktree add --detach /tmp/arb-before e8ba065
(cd /tmp/arb-before && "$MAIN/node_modules/.bin/tsx" scripts/history-windows.ts /tmp/funding-history-frozen.sqlite)
# 新评估器
yarn tsx scripts/history-windows.ts /tmp/funding-history-frozen.sqlite
```

`scripts/history-windows.ts` 新增可选 `cutoffMs` 参数（不传时行为不变），用于把一次导出钉在某个基线截止点上；本次判定用的两份归档都用默认参数。

## 数据边界

归档只含场所、合约、天数、覆盖率、总额、年化与原因，不含凭据、账户或订单数据；`.scratch/**/reconciliation/*.json` 在 `.token-budget.json` 的 ignore 列表中。
