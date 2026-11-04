"""Verified ETH funding-gap history for the risk monitor (standard library
only, read-only). The gap identity is the terminal's fundingGapFingerprint
(src/core/risk.ts); proven floating two-leg quantity from a version-2 Risk
report (ticket 16) is used as given, never recomputed or widened."""
from decimal import Decimal
import json
import math
import re
import struct


def number(value):
    try:
        result = float(value)
        return result if math.isfinite(result) else None
    except (ValueError, TypeError):
        return None


def canonical_identity(value):
    """Same tagged IEEE-754 encoding as the terminal's canonicalRiskIdentity."""
    def encode(v):
        if isinstance(v, bool):
            return ['boolean', v]
        if isinstance(v, (int, float)):
            return ['number', struct.pack('>d', float(v) if v else 0.0).hex()]
        if isinstance(v, list):
            return ['array', [encode(x) for x in v]]
        if isinstance(v, dict):
            return ['object', [[k, encode(v[k])] for k in sorted(v)]]
        return ['null' if v is None else 'string', v]
    return json.dumps(encode(value), ensure_ascii=False, separators=(',', ':'))


def interrupt_funding_gap(state, now):
    """Preserve old verified history while marking a break in continuity."""
    if state.get('funding_gap'):
        state.setdefault('funding_gap_interrupted_at', now)


def record_funding_gap(data, config, state, now):
    """Record current verified legs; terminal visits cannot start or extend history."""
    risk = (data.get('farm') or {}).get('risk') or {}
    positions = data.get('positions') or {}
    root = str(config.get('root') or (data.get('agent') or {}).get('root') or '').lower()
    account_id = config.get('account_id', 0)
    if (risk.get('address', '').lower() != root or risk.get('accountId') != account_id
            or account_id != 0 or risk.get('positionsComplete') is not True or risk.get('stale')
            or not isinstance(positions.get('positions'), list) or not isinstance(positions.get('exposure'), list)):
        interrupt_funding_gap(state, now)
        return
    perps = [p for group in positions['exposure'] if group.get('base') == 'ETH' for p in group.get('legs', [])]
    markets = risk.get('positions', [])
    rows = positions['positions']
    prefix = root + f'{account_id:02x}'
    venue = re.compile(r'[A-Z0-9]+')
    # Same as the terminal (accountRiskSources.ts): every market sits in its own
    # token's pool; a spread is venue 1 minus venue 2, so it funds both venues.
    if (not isinstance(markets, list) or not all(isinstance(b, dict) for b in markets)
            or any(number(p.get('positionQty')) is None or not isinstance(p.get('symbol'), str) for p in rows)
            or sum(number(p['positionQty']) != 0 for p in rows) != sum(len(g.get('legs', [])) for g in positions['exposure'])
            or len({(str(b.get('marketAcc')).lower(), b.get('marketId')) for b in markets}) != len(markets)
            or any(b.get('base') not in ('ETH', 'BTC') or not isinstance(b.get('tokenId'), int) or isinstance(b['tokenId'], bool)
                   or not re.fullmatch(r'0x[0-9a-f]{52}', str(b.get('marketAcc')).lower())
                   or not str(b['marketAcc']).lower().startswith(prefix + f"{b['tokenId']:04x}")
                   or not (venue.fullmatch(str(b.get('venue'))) if b.get('spreadVenues') is None
                           else isinstance(b['spreadVenues'], list) and len(b['spreadVenues']) == 2
                           and all(venue.fullmatch(str(v)) for v in b['spreadVenues']) and b['spreadVenues'][0] != b['spreadVenues'][1])
                   or not isinstance(b.get('marketId'), int) or isinstance(b['marketId'], bool) or b['marketId'] <= 0 for b in markets)):
        interrupt_funding_gap(state, now)
        return
    boros = [leg for b in markets if b['base'] == 'ETH' for leg in (
        [b] if b.get('spreadVenues') is None else
        [{**b, 'venue': b['spreadVenues'][0]}, {**b, 'venue': b['spreadVenues'][1], 'side': 'LONG' if b.get('side') == 'SHORT' else 'SHORT'}])]
    quantities = [p.get('qty') for p in perps] + [b.get('sizeToken') for b in boros]
    if (any(not isinstance(q, (int, float)) or isinstance(q, bool) or not math.isfinite(q) or q <= 0 for q in quantities)
            or any(not isinstance(b.get('sizeBase'), str) or not re.fullmatch(r'\d+(\.\d+)?', b['sizeBase']) or Decimal(b['sizeBase']) <= 0 for b in boros)
            or any(p.get('side') not in ('LONG', 'SHORT') or not re.fullmatch(r'[A-Z0-9]+_FUTURE_ETH_(USDT|USDC|USD)', p.get('symbol', ''))
                   or p.get('exchange') != p['symbol'].split('_')[0] for p in perps)
            or len({p['symbol'] for p in perps}) != len(perps)
            or any(b.get('side') not in ('LONG', 'SHORT') or not isinstance(b.get('maturity'), (int, float)) or isinstance(b['maturity'], bool)
                   or not math.isfinite(b['maturity']) or b['maturity'] <= 0 for b in boros)):
        interrupt_funding_gap(state, now)
        return
    if 'fundingApplicability' in data and data['fundingApplicability'] is None:
        interrupt_funding_gap(state, now)
        return  # exemption UNKNOWN: neither extend nor restart the history on it
    floating = floating_exemptions(data.get('fundingApplicability'), perps)
    if floating is None:
        interrupt_funding_gap(state, now)
        return
    identity = {'root': root, 'account_id': account_id, 'perps': sorted([[p['symbol'], p['exchange'], p['side'], p['qty']] for p in perps]),
                # Stable sort by market id, as the terminal's: a spread keeps venue 1 first.
                'boros': sorted([[b['marketId'], b['venue'], b['side'], b['sizeToken'], b['maturity']] for b in boros], key=lambda b: b[0])}
    base_fingerprint = canonical_identity(identity)
    # Same identity as the terminal's fundingGapFingerprint: proven floating
    # quantity (ticket 16) joins it only when there is some.
    fingerprint = canonical_identity({**identity, 'floating': sorted([[s, side, float(q)] for (s, side), q in floating.items()])}) if floating else base_fingerprint
    # Exact decimals, as the terminal sums 18-dp strings: float subtraction
    # (4.03 - 3.67) would never equal its gap and the clock would stay UNKNOWN.
    # Per exchange and side, as the terminal sums 18-dp sizeBase strings.
    keys = {(p['exchange'], p['side']) for p in perps}
    quantity = float(sum((max(Decimal(0), sum((exact(p['qty']) - floating.get((p['symbol'], p['side']), Decimal(0))
                                               for p in perps if (p['exchange'], p['side']) == key), Decimal(0))
                              - sum((Decimal(b['sizeBase']) for b in boros
                                     if (b['venue'], b['side']) == key and b['maturity'] > now), Decimal(0)))
                          for key in keys), Decimal(0)))
    old = state.get('funding_gap') or {}
    # Old history is retained through a pause; only verified adjacent samples add time.
    prior = (isinstance(old.get('observed_at'), (int, float)) and 0 <= now - old['observed_at']
              and isinstance(old.get('started_at'), (int, float)) and 0 < old['started_at'] <= old['observed_at']
              and number(old.get('uncovered_eth')) is not None and quantity > 0)
    same = prior and old['uncovered_eth'] == quantity and old.get('fingerprint') == fingerprint
    # A changed exemption that leaves part of the same gap open keeps its clock:
    # proving some quantity floats must never restart the timer on the rest.
    narrowed = (prior and old.get('base_fingerprint', old.get('fingerprint')) == base_fingerprint
                and old.get('fingerprint') != fingerprint and quantity <= old['uncovered_eth'])
    interrupted = (state.pop('funding_gap_interrupted_at', None) is not None
                   or prior and (now - old['observed_at'] > 3600
                                  or number(state.get('observed_at')) is not None and state['observed_at'] > old['observed_at']))
    confirmed = (old.get('confirmed_seconds', old['observed_at'] - old['started_at'])
                 if same or narrowed else 0)
    if not isinstance(confirmed, (int, float)) or isinstance(confirmed, bool) or not math.isfinite(confirmed) or confirmed < 0:
        confirmed = 0
        interrupted = True
    if (same or narrowed) and not interrupted:
        confirmed += now - old['observed_at']
    state['funding_gap'] = {'fingerprint': fingerprint, 'base_fingerprint': base_fingerprint,
                            'started_at': old['started_at'] if same or narrowed else now,
                            'confirmed_seconds': confirmed,
                            'interruption_excluded': (interrupted or old.get('interruption_excluded', False)) if same or narrowed else False,
                            'observed_at': now, 'uncovered_eth': quantity}


def exact(value):
    """The decimal a JSON number was written as (its shortest repr)."""
    return Decimal(repr(float(value)))


def floating_exemptions(raw, perps):
    """ETH floating quantities the report proved, by (symbol, side); {} when
    there are none (a version-1 report), None when the list is malformed or
    claims more than a held leg."""
    if raw is None:
        return {}
    if not isinstance(raw, list):
        return None
    result = {}
    for entry in raw:
        if (not isinstance(entry, dict) or not isinstance(entry.get('symbol'), str) or entry.get('side') not in ('LONG', 'SHORT')
                or not isinstance(entry.get('qty'), str) or not re.fullmatch(r'\d+(\.\d+)?', entry['qty'])
                or not isinstance(entry.get('sliceIds'), list) or not all(isinstance(i, str) for i in entry['sliceIds'])):
            return None
        qty = Decimal(entry['qty'])
        if '_FUTURE_ETH_' not in entry['symbol']:
            continue  # other bases have their own report coverage
        held = next((p for p in perps if p['symbol'] == entry['symbol'] and p['side'] == entry['side']), None)
        key = (entry['symbol'], entry['side'])
        if held is None or qty <= 0 or result.get(key, Decimal(0)) + qty > exact(held['qty']):
            return None
        result[key] = result.get(key, Decimal(0)) + qty
    return result
