# Dual-Slow-Book Offline Latency Validation

Date: 2026-12-12. Branch: `dev`, base commit `279799e6` (following Tickets 01–02).

## Reproduction

```bash
npx tsx tests/bench/dual-slow-book-latency.ts
npx tsx tests/bench/dual-slow-book-latency.ts --json
yarn vitest run --project unit tests/unit/dual-slow-book-benchmark.test.ts
python3 -m unittest discover -s tests/skills -v
```

Benchmark source: [`tests/bench/dual-slow-book-latency.ts`](../../tests/bench/dual-slow-book-latency.ts)  
Unit gate: [`tests/unit/dual-slow-book-benchmark.test.ts`](../../tests/unit/dual-slow-book-benchmark.test.ts)  
Review parser & tests: [`.agents/skills/review-open/obs_parser.py`](../../.agents/skills/review-open/obs_parser.py), [`tests/skills/test_review_open.py`](../../tests/skills/test_review_open.py), [`tests/skills/test_review_open_async.py`](../../tests/skills/test_review_open_async.py)

## Scenario Parameters

- Simultaneous public-book stalls on resting maker & hedge depth checks: `makerBookDelayMs = 1800 ms`, `hedgeBookDelayMs = 1800 ms`
- Execution timing parameters: `fastPollMs = 150 ms`, `orderReadDelayMs = 15 ms`, `hedgeCreateDelayMs = 20 ms`
- Mid-flight maker partial-fill offsets (`0.05` ETH on BUY `0.152` ETH `'best'` deal with `entryFloorBp: '-100'`): `[50, 200, 450, 800, 1200] ms`
- Bounded fast-poll hedge upper bound (`fastPollMs + 2 * orderReadDelayMs + hedgeCreateDelayMs`): `200 ms`

## Measured Baseline-vs-Fix Results

| Mode | p50 Fill→Hedge | p95 Fill→Hedge | Max Fill→Hedge | p50 Discovery | Max Sync Tick Wall | Interleaved Order Polls | Concurrent Dual Books |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `baseline-blocking-both` | 3185 ms | 3585 ms | 3585 ms | 3165 ms | 3635 ms | `[0, 0, 0, 0, 0]` | `false` |
| `baseline-blocking-maker` | 1385 ms | 1785 ms | 1785 ms | 1365 ms | 1835 ms | `[0, 0, 0, 0, 0]` | `false` |
| `nonblocking-dual` (`fix`) | 150 ms | 165 ms | 165 ms | 130 ms | 35 ms | `[1, 2, 3, 5, 8]` | `true` (all 5) |

Result: `PASS` (`fix.maxFillToHedgeMs = 165 ms <= 200 ms`; in all 5 `fix` samples `hedgedBeforeBooksReturned = true`, `makerBookPendingTicks >= 1`, `assertInvariants` passed with `aTrue = 0.05`, `bTrue = 0.05`). Under a `3000 ms` dual-book stall test in Vitest, `fix.maxFillToHedgeMs` stays `<= 200 ms` while baselines scale to `>= 2000 ms` / `>= 5000 ms`.

## Scope & Limitations

- Uses deterministic virtual timers, in-memory SQLite (`:memory:`), and scripted `FakeVenue` delays; no live network/venue calls or real funds are touched.
- Live exchange tail latency, HTTP/TLS queue contention, and rate-limit effects remain out of scope for offline verification.
