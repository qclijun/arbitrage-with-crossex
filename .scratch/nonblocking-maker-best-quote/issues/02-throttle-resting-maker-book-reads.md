# 02: Throttle resting maker-leg book reads when reprice and re-peg cannot fire

**What to build:** Reduce unnecessary public-book polling on the maker leg while a maker order is resting in windows where automatic reprice or re-peg cannot fire, cutting public-API churn and `maker-book-pending` noise without weakening 30-second book-outage protection or delaying placement and eligible reprices.

**Blocked by:** 01: Non-blocking maker-leg best-quote reads during opening

**Status:** resolved

- [x] For `touch` deals with re-peg enabled, skip maker-leg best-quote reads while a maker order is resting inside its re-peg cooldown window or already has cancellation requested, and resume immediately once re-peg is eligible or no maker order is resting.
- [x] For `best` deals while a maker order is resting inside the auto-reprice minimum interval (60 s) or after auto-reprice quota is exhausted, throttle non-blocking maker-leg best-quote health checks to a bounded slower cadence (instead of every 1 s) that still guarantees timely detection within the 30-second book-outage cancel threshold and escalates promptly if a check fails or hangs.
- [x] Normal best-quote refresh cadence resumes immediately as soon as the deal needs to place a new maker order, enters an eligible auto-reprice window with remaining quota, or enters an active book outage needing recovery confirmation.
- [x] Offline unit tests verify reduced maker-leg book read count during non-repriceable resting periods alongside unchanged auto-reprice responsiveness, re-peg timing, and 30-second book-outage cancellation behavior.

## Answer

Implemented and merged on `dev` by commits `e7f5b639` (throttle resting maker-leg book reads) and `279799e6` (preserve entry spread snapshot and explicit skip reasons on throttled quotes).

- `touch` deals with re-peg enabled skip maker-leg reads while the resting maker sits in its re-peg cooldown or already has cancellation requested, and resume as soon as re-peg is eligible or nothing is resting.
- `best` deals throttle health checks to a bounded slower cadence while a resting maker is inside the 60 s repricing interval or its auto-reprice quota is exhausted, still detecting an outage within the 30 s cancel threshold and escalating on failed/hanging checks.
- Normal refresh cadence resumes immediately when a new maker order must be placed, an eligible repriced window with quota opens, or an outage needs recovery confirmation.
- Verification (2026-12-12): `yarn vitest run tests/unit/engine-maker-quote-throttle.test.ts tests/unit/engine-maker-quote-throttle-outage.test.ts tests/unit/engine-entry-quote-refresh.test.ts tests/server/engine-maker-fast-poll-reads.test.ts` passed.
