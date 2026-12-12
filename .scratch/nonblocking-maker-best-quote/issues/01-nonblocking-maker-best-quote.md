# 01: Non-blocking maker-leg best-quote reads during opening

**What to build:** Make maker-leg best-of-book quote reads non-blocking during opening (`best` deals and `touch` deals with re-peg enabled), using the same in-flight poll, immediate-wake, expiration, and exit-cleanup lifecycle already proven for hedge-leg entry depth reads (`fix/nonblocking-maker-book`). While a maker-leg book read is in flight, opening ticks yield immediately with `maker-book-pending` so resting maker fill polling, confirmed-fill hedging, and resting entry-floor cancellations proceed without waiting on slow public book latency (such as Hyperliquid 0.5–1.8 s spikes). Both maker-leg and hedge-leg book reads can stay in flight concurrently, 30-second book-outage pause protection remains intact, and an opening deal whose maker target is already exactly filled and fully hedged finishes directly without a trailing maker-leg book read.

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] During opening, slow maker-leg best-quote reads do not block the tick: an in-flight read yields `maker-book-pending`, and subsequent ticks continue polling the resting maker order for fills at the fast-poll cadence and immediately hedge confirmed fills without waiting for the maker book to return.
- [x] When an opening deal also enforces an entry spread floor, maker-leg best-quote reads and hedge-leg entry-depth reads can run concurrently in flight; if the hedge-leg quote is ready while the maker-leg book is still pending, an entry-floor breach on a resting maker still cancels the resting maker immediately rather than waiting for the maker book.
- [x] When an in-flight maker-leg book read completes, the loop scheduler immediately wakes a check for that deal; each receipt is consumed at most once, expires after 1 second (including failures), and is discarded and cleaned up on stop, convert, finish, or maker-order replacement so late receipts never trigger stale placements or cancels.
- [x] Book-outage pause semantics for `best` deals remain intact: a normal in-flight read (`maker-book-pending`) neither starts nor clears an outage; a failed/curtailed receipt or an in-flight read hanging past the outage cancel threshold grades outage duration from the request start time and requests cancellation once the threshold is reached, while a fresh valid receipt clears the outage marker.
- [x] When an opening deal has zero remaining maker residual, no live maker order, and zero unhedged exposure, it finishes directly without issuing a trailing maker-leg book read (while still fetching a price when a positive sub-minimum residual requires minimum-notional sizing).
- [x] Engine observation traces record `maker-book-pending` alongside `hedge-book-pending` with the same async-receipt semantics (receipt may follow `tick-end`, decision fields appear on the consuming tick), engine observation and rollout documentation are updated, and offline unit/server tests cover all concurrency, wake, expiry, cleanup, outage-pause, and direct-finish paths.

## Answer

Implemented and merged on `dev` by commits `ddb49ef1` (non-blocking opening maker best-quote reads), `bc8263cd` (review findings), `8a5f64e1` (pending `entrySpreadBp` observation/exports) and `5310f9f1` (fast-poll test and abort cleanup).

- `src/engine/opening-quote-poll.ts` + `opening-maker-quote.ts` give maker-leg best-quote reads the same in-flight/late-receipt lifecycle as hedge-leg depth reads: an in-flight read yields `maker-book-pending`, the scheduler wakes the deal on receipt, receipts are consumed once and expire after 1 s.
- Loop cleanup discards pending maker receipts on stop/convert/finish/maker-order replacement; maker and hedge book reads may stay in flight concurrently.
- Book-outage pause for `best` deals is graded from request start time and unaffected by normal `maker-book-pending`; an already fully filled and hedged maker target finishes without a trailing book read.
- Observation traces and `docs/ENGINE-OBSERVATION.md` / `docs/ENGINE-OPTIMIZATION-ROLLOUT.md` document `maker-book-pending` semantics.
- Verification (2026-12-12): `yarn vitest run tests/unit/engine-maker-quote-nonblocking.test.ts tests/unit/engine-maker-quote-outage-observation.test.ts tests/unit/engine-maker-quote-traces.test.ts tests/server/maker-best-quote-nonblocking.test.ts tests/server/engine-maker-fast-poll-reads.test.ts` passed.
