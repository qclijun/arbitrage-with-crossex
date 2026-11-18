# Funding 确认循环修复

目标：解决开仓时 preview-changed 反复要求确认。已用 HTTP 注入和合成盘口复现：默认 best 在提交时重新报价；实时保证金、成本估算也被整份内容哈希冻结。失败证据：/tmp/funding-confirmation-red.log。

修改：提交沿用预览的 maker 价格；完整内容哈希继续校验用户确认的预览，新读数仅比较订单条款、费率、借款/汇率状态及风险提示，允许估算变化。最新保证金不足仍拒绝，数量或风险提示变化仍需确认。移除前端重复确认提示。

验证：新增七项 HTTP 回归通过；完整 yarn verify 通过，后端 3962 通过、8 跳过，前端 2650 通过。生产构建通过。完整证据：/tmp/funding-confirmation-verify.log、/tmp/funding-confirmation-build.log；相关回归见同前缀 guards.log、web.log。

已在 dev 提交 8eb434d，仅含本次七个文件，未推送；未重启生产服务，未真实下单。其他 Funding 改动保留，无调试日志。

## 2026-11-19 更新（b677938）

「提交沿用预览的 maker 价格」只对 typed（fixed）价格成立。best 报价的 maker 价是预估：engine 挂单本来就用实时最优价（`src/engine/entry-spread.ts` `makerIntentPrice`），所以确认时按新的最优价重新校验，`orderTerms` 比较时也不再包含 best 的 makerPrice。旧的 `boundPrice` 在盘口有利地穿过预览价时会误报 `maker-price-crosses-book` 并拒绝确认，不要再加回来。确认后最优价往不利方向移动不会触发风险提示（估算不含入场价），保护来自生成预览时固定的入场下限，见 `tests/server/funding-confirmation.test.ts`。
