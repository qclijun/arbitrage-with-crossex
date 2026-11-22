# Entry quote UNKNOWN cancels

## Incident

`fi-e561f8a1` (DOGE short LIGHTER / long DERIBIT, 2026-11-22) placed 18 makers with zero fills. The engine initiated the first 17 cancels; the user stopped the 18th. Deribit book reads failed 53/128 times. All known spreads were above the floor, so these were UNKNOWN-triggered protective cancels, not best-quote chasing or measured floor breaches.

## Agreed contract

- Keep the 7-day entry-spread median as a hard admission anchor. Do not cancel or soften it in this effort.
- Do not add an UNKNOWN exposure grace period. A hedge quote older than the existing 1-second freshness bound remains fail-closed.
- Keep `backgroundEntryQuote` disabled until offline failure injection, a 10-minute read-only production-rate check, and a separately approved live sample pass.
- A failed refresh preserves the last successful quote and its original receipt time. Failure never refreshes that timestamp; the quote is usable only inside the existing 1-second bound.
- A failed refresh disarms the background polling chain. An expired quote still forces a synchronous tick read. Identical in-flight price reads coalesce; cooldown never fabricates UNKNOWN for a risk decision.
- Entry-floor protective cancels have a durable counter independent from best-quote repricing. Keep the 5-second recovery interval and a separate 20-cycle cap. The cap blocks maker re-placement, never a risk-reducing cancel, and never converts to taker by itself.
- Preserve safe public-book diagnostics (`httpStatus`, category, stage, allowlisted error code). The deal view distinguishes a read failure from a measured spread breach and displays the two counters separately.
- Ledger v8 adds `entry_floor_reprice_count` with default zero. Historical counts are not reclassified.

## Verification

Required before closing implementation: offline tests for last-good freshness, stale fail-closed behavior, single-flight reads, independent counters and caps, v7→v8 migration, diagnostics, and UI rendering; backend/frontend typechecks; engine subsystem tests; full offline verification for the shared API change.

Still required before enabling the switch: the 10-minute read-only rate check and a separately approved real open. No live order is authorized by this specification.
