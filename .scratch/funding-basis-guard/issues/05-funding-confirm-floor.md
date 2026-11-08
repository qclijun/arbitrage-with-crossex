Type: task
Status: claimed

# 05：资金费确认页与建单——入场价差与下限

**What to build：** 资金费确认页显示预览当刻的入场价差，提供「入场价差下限 (bp)」输入（默认为预览价差 − 10 bp），确认后新建的两腿 deal 带上这个下限。

**Blocked by：** 03

**Status：** ready-for-agent

规格：`../spec.md`（「入口与展示」一节）。

## 要点

- 预览价差按规格计算：maker 价格对 B 侧吃单深度加权均价（预览数量）。B 侧盘口可复用预览已有的盘口证据（`src/core/funding/scenario.ts`）。
- 下限随请求提交（`src/server/funding/request.ts`），写入预览内容并绑定在哈希里（同 `makerPrice`）。经 `accept.ts` 传给 `create.ts`。
- 默认偏移 10 bp 是浏览器与服务端共用的单一常量（参照 maker 超时默认值的共享方式）。
- 接受时价差已低于下限：照常建单，确认页提示「当前价差已低于下限，deal 会暂停挂单直到回到下限以内」。
- 文案使用「入场价差」「入场价差下限」；在 GLOSSARY 中登记该术语。

## 验收标准

- [ ] 确认页显示入场价差（bp）与默认下限，下限可修改。
- [ ] 修改下限后，预览哈希改变；用旧哈希接受被拒。
- [ ] 新建 deal 的 pair 行带有用户确认的下限。
- [ ] 价差已低于下限时仍能建单，并有提示。
- [ ] 服务端测试覆盖请求校验（非数字、缺省）、哈希绑定、建单写入；`yarn verify` 与 `yarn --cwd web build` 通过。

## Comments

- 2026-11-08：ticket05 claimed；从 integration 0eac666 开始，使用已确认的 API 与表单测试接缝。
