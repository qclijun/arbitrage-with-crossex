#!/usr/bin/env python3
"""Repeat a read-only Risk report read to tell a transient metric gap from a real one.

A metric that drops to UNKNOWN once in a while is usually two snapshots compared
as if they were one; a metric that is always UNKNOWN is a broken producer. A few
samples of one metric answer that without touching the monitor's lock, state,
heartbeat, queue or notifications.

    python3 scripts/risk_sample.py --metric gate.interest_daily_usd --count 30

Exit codes: 0 every sample complete, 2 some sample incomplete (read the output),
1 the query itself failed (terminal down, bad config) -- never read as safe.
"""
import argparse
import datetime as dt
import json
import math
import sys
import time
from collections import Counter

from risk_monitor import DEFAULT_CONFIG
from risk_report import collect, sanitize


def sample_metric(config, metric):
    report = sanitize(collect(config))
    for check in report['checks']:
        if metric in check['metrics']:
            return {**check['metrics'][metric], 'check': check['id'], 'status': check['status'],
                    'observedAt': report['observedAt']}
    raise ValueError(f'metric {metric} is absent from the shared report')


def samples(config, metric, count, interval):
    out = []
    for index in range(count):
        if index and interval:
            time.sleep(interval)
        try:
            out.append(sample_metric(config, metric))
        except Exception as exc:
            out.append({'failed': f'{type(exc).__name__}: {exc}'})
    return out


def stamp(seconds):
    if not isinstance(seconds, (int, float)) or isinstance(seconds, bool):
        return 'UNKNOWN'
    return dt.datetime.fromtimestamp(seconds, dt.timezone(dt.timedelta(hours=8))).isoformat(timespec='seconds')


def finite(row):
    value = row.get('value')
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def summary(metric, rows, unit):
    failed = [row for row in rows if 'failed' in row]
    answered = [row for row in rows if 'failed' not in row]
    ok = [row for row in answered if row.get('complete') and finite(row)]
    gaps = [row for row in answered if row not in ok]
    if not answered:
        return f'{metric}：查询失败（{failed[-1]["failed"]}）。不能据此判断持仓安全。'
    values = [row['value'] for row in ok]
    shown = 'UNKNOWN' if not values else (
        f'{values[0]:.6g}' if len(set(values)) == 1 else f'{min(values):.6g} .. {max(values):.6g}')
    lines = [f'{metric}：complete {len(ok)}/{len(rows)}，incomplete {len(gaps)}'
             + (f'，查询失败 {len(failed)}' if failed else '')
             + f'（{stamp(rows[-1].get("observedAt"))} 台北）',
             f'取值区间 {shown}' + (f'（{unit}）' if unit else '')]
    for reason, times in Counter(row.get('reason') or 'no reason given' for row in gaps).most_common():
        lines.append(f'- {times} 次 incomplete：{reason}')
    for failure, times in Counter(row['failed'] for row in failed).most_common():
        lines.append(f'- {times} 次查询失败：{failure}')
    if gaps and ok:
        lines.append('偶发 incomplete 优先怀疑两个快照被当成一个在比对（竞态），不是数据缺失；'
                     '每次都 incomplete 才是生产者或读取的问题。生产者见 web/src/lib/riskSources.ts '
                     '与 scripts/risk_monitor.py。')
    return '\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--metric', required=True, help='metric id, e.g. gate.interest_daily_usd')
    parser.add_argument('--count', type=int, default=20, help='samples to take (default 20)')
    parser.add_argument('--interval', type=float, default=2.0, help='seconds between samples (default 2)')
    parser.add_argument('--config', default=str(DEFAULT_CONFIG), help='same config file risk_report.py reads')
    parser.add_argument('--json', action='store_true', help='print the raw samples instead of a summary')
    args = parser.parse_args(argv)
    if args.count < 1:
        parser.error('--count must be at least 1')
    rows = samples(args.config, args.metric, args.count, max(0.0, args.interval))
    unit = next((row.get('unit') for row in rows if row.get('unit')), '')
    print(json.dumps({'metric': args.metric, 'samples': rows}, ensure_ascii=False, allow_nan=False, default=str)
          if args.json else summary(args.metric, rows, unit))
    if not any('failed' not in row for row in rows):
        return 1
    return 0 if all(row.get('complete') and finite(row) for row in rows) else 2


if __name__ == '__main__':
    sys.exit(main())
