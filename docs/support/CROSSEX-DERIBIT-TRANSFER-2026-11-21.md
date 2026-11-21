# Gate 支持工单 — CrossEx 划转 PENDING 未到账（SPOT → CROSSEX_DERIBIT）

- 状态：**已解决** —— 2026-11-21 10:31:24 CST 到账 98.69 USDC；下方工单正文保留为当时的原始记录
- 对象：Gate CrossEx 支持（在线工单 / `mm@gate.com`）
- 关联划转单：`38263941658466304`（text `t-trmwpe46ct`）
- 本地 job：`d706946246974f60`（`data/transfer.json` 后被 05:19 的 USDT 划转覆盖，应用没有留下这笔的结果）
- 本文不含 API Key / Secret；Gate 文档明确要求不要提交密钥

## 结果（2026-11-21）

| 项 | 值 |
| --- | --- |
| 状态 | `SUCCESS`，`actual_receive = "98.69"`，`fail_reason` 空 |
| 到账时间 | 2026-11-21 10:31:24 CST（`update_time` 1795228284498） |
| 时长 | 03:46:49 → 10:31:24 = 6 h 44 min 35 s |
| 手续费 | **1.31 USDC**（100 → 98.69）；Gate `/transfers/coin` 的 `est_fee` 只写 1 |
| 场所流水 | `2026-11-21T02:31:24Z DERIBIT TRANSFER_IN +98.69`，DERIBIT 现金 -0.6684 → 98.0216 |
| 维护窗口 | Deribit 公共 API 03:19 中断、05:25 恢复；恢复后没有立即完成，`update_time` 在 04:59:51 被碰过一次仍是 PENDING |
| 仍未答 | 1.31 与 `est_fee = 1` 的差额构成；后续规划按哪个数 |

> 发送前复核：`status` / `actual_receive` / `update_time` 与下面的 `balance` 可能已变化；若已到账或已失败，按最新读数改写结论再发。复现命令见文末「附录」。

---

## 中文版

**标题**：CrossEx 划转单 PENDING 超过 30 分钟未到账（SPOT → CROSSEX_DERIBIT，USDC，tx_id 38263941658466304）

**正文**

```
【问题描述】
2026-11-21 03:46:49 (CST, UTC+8) 通过 CrossEx API 发起一笔 USDC 划转：
SPOT → CROSSEX_DERIBIT，金额 100 USDC。
接口返回 200 并给出 tx_id，但该划转单至今（已超过 30 分钟）一直停留在 PENDING，
update_time 与 create_time 完全相同，actual_receive 为空，fail_reason 为空。
现货侧已扣款，Deribit 账户未入账，CrossEx 的 DERIBIT USDC 余额未变化。
看起来卡在 CrossEx 内部处理或 Deribit 场所入金，请协助确认并推进。

【Gate UID】
61177195

【账户模式】
CROSS_EXCHANGE（跨所保证金模式）

【请求 URI 和参数】
POST /api/v4/crossex/transfers
{
  "coin": "USDC",
  "amount": "100",
  "from": "SPOT",
  "to": "CROSSEX_DERIBIT",
  "text": "t-trmwpe46ct"
}

【响应内容】
HTTP 200，返回 tx_id = 38263941658466304，text = t-trmwpe46ct（无错误码）

【划转单当前状态】
GET /api/v4/crossex/transfers?order_id=38263941658466304
{
  "id": "38263941658466304",
  "text": "t-trmwpe46ct",
  "from_account_type": "SPOT",
  "to_account_type": "CROSSEX_DERIBIT",
  "coin": "USDC",
  "amount": "100",
  "actual_receive": null,
  "status": "PENDING",
  "fail_reason": null,
  "create_time": 1795204009675,
  "update_time": 1795204009675
}
说明：create_time 与 update_time 完全相同，均为 2026-11-21 03:46:49 CST，
即受理后从未有过状态推进。

【相关旁证】
1) 现货出账已完成：
   现货资金流水 2026-11-21 03:46:51，USDC -100，余额 51.57830793，code 170204。
2) Deribit 账户未入账：
   CrossEx 资产 exchange_type=DERIBIT, coin=USDC
   balance = -0.650415382157（与划转前一致，无 +100）
   liability = 180.7205553821569838（未因本次划转减少）
   该 USDC 负债仍在按小时计息（INTEREST_ISOLATED，最近一条 03:52:30，-0.003764933255）。
3) 同账号其他场所划转的正常耗时（create → update）：
   SPOT→CROSSEX_HYPERLIQUID 87 s / 181 s；
   SPOT→CROSSEX_LIGHTER 201 s；CROSSEX_LIGHTER→SPOT 156 s / 243 s。
   本单已超过 30 分钟，远高于上述水平。
4) 该账户此前从未有过 SPOT→CROSSEX_DERIBIT 的划转记录，本次是首次使用该通道；
   币种为 USDC，符合 API 文档 v1.0.8（2026-11-09）中
   “from 或 to 为 CROSSEX_DERIBIT 时仅支持 USDC”的约束。

【希望协助确认】
1) 这 100 USDC 目前在哪一步：CrossEx 内部记账未完成，还是已提交但卡在 Deribit 场所入金？
2) 资金是否安全、预计何时能到账，能否人工推进该划转单？
3) 若我们此时重新发起一笔相同划转，是否会重复扣款？（我们目前不会重试，请确认）
4) 该单最终完成或失败时，status / actual_receive / fail_reason 会正常回写吗？
5) 我们对 GET /api/v4/crossex/transfers 每 1 秒一次的轮询（用于跟踪该单）是否会影响处理，
   若需要降低频率请告知。

【备注】
未提供 API Key/Secret，请勿索取；如需更多日志我可以按需补充（不含密钥）。
```

---

## English version

```
Subject: CrossEx transfer stuck in PENDING >30 min (SPOT -> CROSSEX_DERIBIT, USDC, tx_id 38263941658466304)

Gate UID: 61177195
Account mode: CROSS_EXCHANGE

At 2026-11-21 03:46:49 CST (UTC+8) I created a CrossEx transfer:
POST /api/v4/crossex/transfers
{"coin":"USDC","amount":"100","from":"SPOT","to":"CROSSEX_DERIBIT","text":"t-trmwpe46ct"}
Response: 200, tx_id 38263941658466304.

The record has been PENDING ever since:
{"status":"PENDING","actual_receive":null,"fail_reason":null,
 "create_time":1795204009675,"update_time":1795204009675}
create_time == update_time, i.e. no state change after acceptance.

Evidence:
- Spot was debited: 2026-11-21 03:46:51, USDC -100, balance 51.57830793, code 170204.
- Not credited on Deribit: assets exchange_type=DERIBIT, coin=USDC,
  balance=-0.650415382157, liability=180.7205553821569838 (unchanged);
  USDC interest keeps accruing hourly (INTEREST_ISOLATED).
- Same account, other venues: SPOT->HYPERLIQUID 87s/181s, SPOT->LIGHTER 201s,
  LIGHTER->SPOT 156s/243s. This one is >30 min.
- First-ever SPOT->CROSSEX_DERIBIT transfer on this account; coin is USDC as required
  by API v1.0.8 (CROSSEX_DERIBIT supports USDC only).

Questions:
1) Which leg is stuck: CrossEx internal booking or Deribit venue funding?
2) Is the 100 USDC safe, what is the ETA, can it be pushed manually?
3) Would a retry double-debit? (I am not retrying.)
4) Will status/actual_receive/fail_reason be written back once resolved?
5) Does our 1s polling of GET /crossex/transfers affect processing?

No API key/secret included; please do not ask for it.
```

---

## 发送注意

- 附上上面「划转单当前状态」的 JSON 原文（Gate 排查最需要的字段）。
- 不要附 API Key / Secret，也不要附含密钥的截图或日志。
- 工单正文里的时间统一为 CST (UTC+8)；如需 UTC 请减去 8 小时（该单为 2026-11-20 19:46:49 UTC）。
- 发送后把工单号记录到本文件「状态」一行，便于后续对账。

## 附录：只读复现命令

以下查询全部为只读，不发起任何划转。使用仓库根目录 `.env` 中的 Gate API Key，
脚本放在仓库内任意临时目录（示例 `.scratch/`）以便解析依赖，用完删除。

```ts
import 'dotenv/config';
import { makeClients } from '../../src/core/clients';

const { crossEx, spot } = makeClients();
const id = '38263941658466304';

// 1) 划转单
const t = await crossEx.listCrossexTransfers({ coin: 'USDC', orderId: id });
console.log(t.body);

// 2) DERIBIT USDC 余额 / 负债
const a = await crossEx.getCrossexAccount();
console.log((a.body?.assets ?? []).filter((x: any) => x.coin === 'USDC'));

// 3) 现货出账流水
console.log((await spot.listSpotAccountBook({ currency: 'USDC', limit: 20 })).body);
```

判定口径：`status` 仍为 `PENDING` 且 DERIBIT 的 `balance` 未从 `-0.650415382157`
向正方向移动（`liability` 未从 `180.7205553821569838` 下降）即「未到账」。
