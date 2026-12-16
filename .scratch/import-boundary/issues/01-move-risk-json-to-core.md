# 01: 把风险监控 JSON 搬进 src/core/，守卫零例外

**What to build:** `scripts/risk-monitor-rules.json` 与 `scripts/risk-monitor-metrics.json` 迁入 `src/core/`（与消费者 `risk.ts` 同目录），全部读取方（`src/core/risk.ts`、`scripts/risk_monitor.py`、`scripts/risk_monitor_evidence.py`、Python 单测、`tests/unit/risk-parity.test.ts` 内嵌路径、契约文档）改指新路径；删除守卫脚本的 JSON 豁免并更新其测试，使 `src/` 对 `scripts/` 的引用为零（规格：[../spec.md](../spec.md)）。

**Blocked by:** import-boundary guard（`187563ee`，已合入集成分支）

**Status:** ready-for-agent

- [ ] 两个 JSON 以 `git mv` 迁入 `src/core/`，内容不变；token-budget baseline 随路径改名（纯搬家、不新增债务）。
- [ ] `src/core/risk.ts` 改为同目录 import；`risk_monitor.py` / `risk_monitor_evidence.py` 改指 `src/core/` 下的文件。
- [ ] 守卫脚本删除 JSON 豁免（注释同步），其单测改为断言 JSON import 同样违规、模内 JSON 正常。
- [ ] `scripts/risk-monitor-config.example.json` 等操作员示例留在 `scripts/` 不动（不被 `src/` 引用）。
- [ ] 文档路径更新：`docs/RISK-MONITOR-CONTRACTS.md`、`docs/DAILY-RISK-CHECKLIST.zh-CN.md`（历史评审 `docs/review/*` 不动）。
- [ ] 验证：`yarn verify:fast`（含守卫零例外全树通过）、risk-parity 与守卫单测、`tests/monitor` Python 单测、风险相关 TS 单测全过。
