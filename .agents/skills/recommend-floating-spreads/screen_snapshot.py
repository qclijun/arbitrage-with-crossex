"""Local model inputs only: normalized rows, aggregate account and allowlisted market data."""
from hashlib import sha256
import json
import os
import re
from pathlib import Path

from screen_cash import HORIZONS, dec, wire
from screen_economics import enrich_report
from screen_scoring import score_and_classify

VERSION = 2


def _select(data, fields):
    return {key: data[key] for key in fields.split() if key in data}


def model_inputs(header, bases, picks, positions, rules, horizon):
    # Raw positions, orders, account responses and slices never cross this boundary.
    # No live books are captured: pricing is sampled-book medians in the rows.
    fields = 'symbol positionSide positionQty positionValue initialMargin leverage maxLeverage'
    return wire({
        'header': header, 'horizon': horizon, 'candidates': list(picks), 'rows': list(bases.values()),
        'positions': [_select(p, fields) for p in (positions or {}).get('positions') or []],
        'rules': {k: _select(r, 'lotSize minSize minNotional maxMarketSize maxLimitSize')
                  for k, r in rules.items()},
    })


def _gap_code(gap):
    """Structured reason code for a gap: scope + kind, never the free text.

    Keeps exactly what a replay reader needs to tell a timeout from an
    HTTP 502 from UNKNOWN checks (and which symbol/venue), while dropping
    remote error bodies, paths and any other free-form text.
    """
    text = str(gap)
    scope = text.split(':', 1)[0].split(' ', 1)[0]
    if scope.startswith('risk_report'):
        m = re.search(r'exit=(\d+)', text)
        if m:
            code = f'exit-{m.group(1)}'
        elif 'timed out' in text or 'timeout' in text.lower():
            code = 'timeout'
        elif 'invalid json' in text:
            code = 'invalid-json'
        elif 'status UNKNOWN' in text:
            code = 'unknown-status'
        else:
            m = re.search(r'has (\d+) UNKNOWN', text)
            code = f'unknown-checks-{m.group(1)}' if m else 'unavailable'
        return f'risk_report: {code}'
    # books:<SYMBOL>: HTTP Error 502: ... / symbols:<SYMBOL>: ...
    m = re.match(r'((?:books|symbols|selected|rotation-unpriced):[^:]*):', text)
    if m:
        scope = m.group(1)
    m = re.search(r'HTTP Error (\d+)', text)
    if m:
        code = f'http-{m.group(1)}'
    elif 'timed out' in text or 'timeout' in text.lower():
        code = 'timeout'
    elif 'not found' in text:
        code = 'not-found'
    elif 'stale' in text:
        code = 'stale'
    elif 'UNKNOWN' in text:
        code = 'unknown'
    else:
        code = 'unavailable'
    return f'{scope}: {code}'


def _redacted(inputs):
    # Omit free text from remote errors and risk labels, retaining gap scope.
    header = dict(inputs['header'])
    account = dict(header['account'])
    if account.get('interestRatesError'):
        account['interestRatesError'] = 'unavailable'
    if account.get('risk'):
        account['risk'] = _select(account['risk'], 'status counts imCoverage mmHealthRatio equityUsd bufferToWarn115Usd')
        account['risk']['nonOkChecks'] = []
    header['account'] = account
    header['gaps'] = [_gap_code(g) for g in header['gaps']]
    rows = []
    for row in inputs['rows']:
        clean = dict(row)
        if clean['executionBlockers']:
            clean['executionBlockers'] = ['blocked']
        rows.append(clean)
    return {**inputs, 'header': header, 'rows': rows}


def _digest(data):
    payload = json.dumps(data, sort_keys=True, separators=(',', ':'), allow_nan=False)
    return sha256(payload.encode()).hexdigest()


def save_snapshot(path, inputs):
    data = _redacted(inputs)
    encoded = json.dumps({'version': VERSION, 'sha256': _digest(data), 'inputs': data},
                         ensure_ascii=False, allow_nan=False).encode()
    # Exclusive creation also refuses symlinks and existing account/config files.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(encoded)


def evaluate(inputs, horizon=None, top=None):
    header = inputs['header']
    rows = inputs['rows']
    ids = set(inputs['candidates'])
    picks = [row for row in rows if row['id'] in ids]
    days = inputs['horizon'] if horizon is None else horizon
    size = dec(header['notionalUsd'])
    if (days not in HORIZONS or not size.is_finite() or size <= 0
            or len(picks) != len(ids) or len(ids) != header['boardMeta']['evaluatedCount']):
        raise ValueError('invalid screening inputs')
    classified = score_and_classify(picks, header['account'], notional_usd=size)
    report = {
        **header, 'top': header['top'] if top is None else top,
        'rotationSources': [dict(x) for x in header['rotationSources']],
        'recommended': classified['recommended'], 'watchOrRotate': classified['watch_or_rotate'],
        'avoidTraps': classified['avoid_traps'],
    }
    enrich_report(report, rows, days, {'positions': inputs['positions']}, inputs['rules'])
    return wire(report)


def replay(path, horizon=None, top=None):
    try:
        envelope = json.loads(Path(path).read_bytes())
        if (type(envelope['version']) is not int or envelope['version'] != VERSION
                or envelope['sha256'] != _digest(envelope['inputs'])):
            raise ValueError('snapshot version or checksum mismatch')
        report = evaluate(envelope['inputs'], horizon, top)
    except (KeyError, TypeError, ValueError, ArithmeticError, AttributeError, IndexError) as exc:
        raise ValueError('invalid or incompatible screening snapshot') from exc
    return {**report, 'offlineReplay': True}
