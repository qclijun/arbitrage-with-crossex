# 01: Preserve fresh quotes and split protective-cancel budgets

Type: task
Status: resolved
Blocked by: None

Implement the contract in `../spec.md` without changing median admission or UNKNOWN's 1-second fail-closed boundary.

- [x] Preserve last-good quote and original receipt time across failed refreshes; disarm background polling on failure.
- [x] Coalesce identical in-flight price reads.
- [x] Add durable independent entry-floor protective-cancel budget and v7→v8 migration.
- [x] Preserve safe public-book diagnostics and render them beside UNKNOWN.
- [x] Display best-quote and entry-floor counters independently.

## Answer

Implementation is deployed with `backgroundEntryQuote` disabled. The production-rate read check and live sample remain open acceptance work under `../spec.md`; this task did not enable the switch or place orders.

Verification: `yarn verify` passed (backend 271 files / 4472 passed / 8 skipped; web 150 files / 2755 passed), `yarn --cwd web build` passed, and the engine subsystem passed 32 files / 463 tests. Restart migrated the live ledger v7→v8 with a verified backup; health is OK and the historical deal retains `repriceCount: 17` with the new counter at its documented default zero.
