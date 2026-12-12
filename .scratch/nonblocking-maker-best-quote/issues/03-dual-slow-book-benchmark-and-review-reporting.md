# 03: Offline dual-slow-book latency benchmark and open-review async-receipt reporting

**What to build:** Provide a reproducible offline verification benchmark showing that maker fill-to-hedge latency stays bounded by the maker fast-poll cadence even when both maker-leg and hedge-leg public books stall simultaneously (1.5–1.8 s), and update the open-review collector's tick timeline reporting so async maker/hedge book receipts arriving after `tick-end` are clearly separated from synchronous tick wall duration.

**Blocked by:** 01: Non-blocking maker-leg best-quote reads during opening

**Status:** resolved

- [x] An offline benchmark simulates simultaneous slow maker-leg and slow hedge-leg book reads (e.g. ~1.8 s each) with a maker fill landing mid-flight, and records repeatable baseline-vs-fix measurements confirming fill-to-hedge stays bounded by the fast-poll interval rather than book latency.
- [x] The open-review observation parser distinguishes synchronous tick wall duration (`tick-end` minus `tick-start`) from async `public-book` receipts landing after `tick-end`, and summarizes both `maker-book-pending` and `hedge-book-pending` counts and interleaved maker order polls accurately.
- [x] Offline skill/parser tests cover observation traces containing async maker-book receipts, async hedge-book receipts, and concurrent in-flight windows without misattributing async receipt wait time to synchronous tick blocking.

## Answer

Implemented and merged on `dev` by commit `0201b21a` (dual-slow-book benchmark and async open-review parser).

- `tests/bench/dual-slow-book-latency.ts` simulates simultaneous ~1.8 s maker-leg and hedge-leg book reads with a mid-flight fill and compares baseline vs fix using `tests/unit/dual-slow-book-benchmark.test.ts`; results are recorded in `docs/validation/dual-slow-book-latency-2026-12-12.md`.
- `.agents/skills/review-open/obs_parser.py` separates synchronous tick wall duration (`tick-end` minus `tick-start`) from `public-book` receipts landing after `tick-end`, and summarizes `maker-book-pending` / `hedge-book-pending` counts with interleaved maker order polls.
- Verification (2026-12-12): `yarn vitest run tests/unit/dual-slow-book-benchmark.test.ts` and `python3 -m unittest tests.skills.test_review_open_async` passed (4 tests).
