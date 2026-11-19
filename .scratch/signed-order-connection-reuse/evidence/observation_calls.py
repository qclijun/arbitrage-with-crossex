"""Read-only: per-run SDK call latency, in-flight concurrency and hedge exposure from engine observation files.

Usage: python3 -I observation_calls.py DATA/engine-observation/details
A call is a send-entry/receipt pair with the same (run, operation, startedMonoMs).
Concurrency counts overlapping signed SDK calls (sdk-*) within one run on the
monotonic clock; that is what shares the engine pool's sockets. Sends without a
receipt are counted separately and treated as in flight to the end of their run.
Hedge exposure reuses latency_report.execution_report, so its validity gates apply.
"""
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'scripts'))
from latency_report import execution_report  # noqa: E402

SLOW_MS = 600


def pct(values, q):
    s = sorted(values)
    return s[min(len(s) - 1, int(q * (len(s) - 1) + 0.5))] if s else None


def calls(rows):
    """Paired calls, plus sends that never got a receipt."""
    open_, out = {}, []
    for r in rows:
        op, stage = r.get('operation'), r.get('stage')
        if not isinstance(op, str) or stage not in ('send-entry', 'receipt'):
            continue
        key = (r['run'], op, r.get('startedMonoMs'))
        if stage == 'send-entry':
            open_[key] = r
        elif key in open_:
            s = open_.pop(key)
            out.append({'run': r['run'], 'op': op, 'venue': r.get('venue'), 'start': s['startedMonoMs'],
                        'end': r['monoMs'], 'ms': r['monoMs'] - s['startedMonoMs'],
                        'outcome': (r.get('outcome'), r.get('errorCategory'), r.get('httpStatus'))})
    return out, list(open_.values())


def max_overlap(intervals):
    events = sorted([(a, 1) for a, _ in intervals] + [(b, -1) for _, b in intervals], key=lambda e: (e[0], e[1]))
    cur = peak = 0
    for _, d in events:
        cur += d
        peak = max(peak, cur)
    return peak


def main(directory):
    rows = []
    for f in sorted(Path(directory).glob('*.jsonl')):
        for line in f.read_text().splitlines():
            try:
                rows.append(json.loads(line))
            except ValueError:
                pass
    rows.sort(key=lambda r: (r.get('run', ''), r.get('seq', 0)))
    cs, unmatched = calls(rows)
    sdk_all = [c for c in cs if c['op'].startswith('sdk-')]
    unmatched_sdk = [r for r in unmatched if str(r.get('operation')).startswith('sdk-')]
    print(f'signed calls={len(sdk_all)} unmatchedSends={len(unmatched_sdk)}')
    for k, v in sorted(Counter((c['op'],) + c['outcome'] for c in sdk_all).items(), key=str):
        print(f'  outcome {v:5} {k}')
    run_end = defaultdict(float)
    for r in rows:
        run_end[r.get('run')] = max(run_end[r.get('run')], r.get('monoMs') or 0)
    for run in sorted({c['run'] for c in cs}):
        sdk = [c for c in sdk_all if c['run'] == run]
        intervals = [(c['start'], c['end']) for c in sdk] + \
            [(r['startedMonoMs'], run_end[run]) for r in unmatched_sdk if r['run'] == run]
        print(f'run {run[:8]} sdk={len(sdk)} peakSdkInFlight={max_overlap(intervals)}')
        stats = defaultdict(list)
        for c in sdk:
            stats[(c['op'], c['venue'])].append(c['ms'])
        for (op, venue), v in sorted(stats.items(), key=str):
            print(f'  {op:18} {str(venue):12} n={len(v):5} p50={pct(v, .5):7.0f} p95={pct(v, .95):7.0f} max={max(v):7.0f}')
    print(f'slow (> {SLOW_MS} ms, excluding sdk-leverage-read): seconds since previous sdk-create in the run')
    for c in sdk_all:
        if c['ms'] > SLOW_MS and c['op'] != 'sdk-leverage-read':
            creates = [p['end'] for p in sdk_all if p['run'] == c['run'] and p['op'] == 'sdk-create' and p['end'] <= c['start']]
            since = round((c['start'] - max(creates)) / 1000, 1) if creates else None
            print(f'  {c["op"]} {c["ms"]:.0f} ms, {since}')
    print('hedge fills (latency_report validity gates; venue clock maker last fill -> hedge fill)')
    for deal in execution_report(rows, []):
        for seg in deal['exchangeTime']:
            print(f'  {deal["run"][:8]} {deal["deal"][:8]} gaps={deal["gaps"]} qty={seg["quantityBase"]:>8} '
                  f'{seg["status"]:7} makerFillToHedgeFillMs={seg["makerFillToHedgeFillMs"]}')


if __name__ == '__main__':
    main(sys.argv[1])
