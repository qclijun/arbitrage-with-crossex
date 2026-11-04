# 01: 引擎启动配置文件（C/D/B 开关的唯一入口）

Status: ready-for-agent
Progress: resolved
Source: [规格](../spec.md)
Blocked by: none
Notes: /tmp/hedge-exposure-latency/notes.md

**What to build:** 新增启动时读取一次的本机引擎配置（探索建议：`src/server/engineConfig.ts` 读取 `.env` 旁的 `engine-config.json`，仿 `disclaimer.json`）。一次性定下全部键，后续工单只接线、不改形状：
- `signedPool: { enabled: boolean, maxConnections: 1–16 整数 }`，默认关闭（C）
- `makerFastPoll: boolean`，默认 true（D）
- `hedgeNotionalLowerBound: boolean`，默认 false（B；规格"默认值保持现状"）

## Acceptance criteria
- [x] 文件缺失 → 全部默认值，无告警；文件或某键无效 → 该项取默认（C 保持关闭）并经既有渠道告警（`console.error('⚠️ …')` + `store.alert('warn', …, {once:true})`，见 notes §2）。
- [x] 只在启动时读取；无环境变量、HTTP、运行时后门。
- [x] 本票只产出解析后的配置对象并在 `src/server/index.ts` 启动处读取一次，不接线到行为（由 03/04/05 接线）。
- [x] 单元测试覆盖默认、有效、各类无效（maxConnections 0/17/1.5/字符串、非布尔）。

## Answer
Commit 5c4b26c (branch `ticket/hel-01`): `src/server/engineConfig.ts` `readEngineConfig(envPath)` reads `engine-config.json` beside `.env` → `{ config, warnings }`; defaults `signedPool {enabled:false, maxConnections:4}`, `makerFastPoll:true`, `hedgeNotionalLowerBound:false`.
signedPool needs boolean `enabled` + integer `maxConnections` 1–16 or it stays off; non-boolean flags, unknown keys and unparseable/non-object files warn and fall back to defaults. `src/server/index.ts` reads it once after Store creation; each warning → `console.error('⚠️ …')` + `store.alert('warn', …, {once:true})`. `engineConfig` not wired yet (03/04/05).
Tests: `tests/server/engine-config.test.ts` (16 cases).
