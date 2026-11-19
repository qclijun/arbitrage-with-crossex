# 02: 测试共用 axios 响应桩

Type: task
Status: resolved

**What to build:** 测试里手写的完整 axios 响应对象收敛到 `tests/helpers/` 下一个 helper。

背景：Deribit 接入评审时发现 `{ data, status: 200, statusText: 'OK', headers: {}, config }` 在测试中反复手写：

- `tests/server/venue-book-diagnostics.test.ts`：11 处
- `tests/server/funding-deribit-book-samples.test.ts`：5 处
- `tests/server/venue-book-proxy.test.ts`：已有 `mockTransport(replies)`（含代理路由与 timeout 断言），形状相近

- [x] `tests/helpers/` 新增最小 helper（如 `axiosReply(config, data, status = 200)`），上述文件改用它。
- [x] `mockTransport` 的代理/timeout 断言是 proxy 测试专属，不要强行并入通用 helper。
- [x] 只改测试；用例数与断言不变，相关测试全过。

## Comments

- 2026-11-20：`tests/helpers/axios-reply.ts` 的 `axiosReply(config, data)` 替换 3 个 server 测试共 16 处手写 `{data,status,statusText,headers,config}`（diagnostics 11、deribit-book-samples 5、proxy 1）；`mockTransport` 只把成功回复改用 helper，代理路由与 2500ms timeout 断言仍在测试内。400/503 错误路径保持手写。commit 6e0a046。评审后去掉无人使用的 `status` 参数（否则非 2xx 仍标 `statusText: 'OK'`）。
