"""Read-only sources the carry review measures with.

Every settlement series and price this review multiplies comes from here:
Binance's hourly close (one series for both legs, because a cross-venue basis
is a few bp), and each venue's own settled funding — Lighter's unsigned percent
per hour with its `direction`, Deribit's additive `interest_1h`, and the rest
through scripts/funding_venues.py.

Kept apart from collect.py so both stay readable in one pass. Nothing here
knows about deals, intents or fees: it answers "what did this venue settle,
and at what price", and raises Gap when it cannot.
"""

import json
import math
import os
import sqlite3
import sys
import urllib.parse
import urllib.request
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'scripts'))

import funding_venues  # noqa: E402  public settled funding for 7 venues

HOUR_MS = 3_600_000
DAY_MS = 86_400_000
FUNDING_DB = ROOT / 'data/funding-history.sqlite'
EIGHT_HOUR_VENUES = {'BINANCE', 'BYBIT', 'OKX', 'GATE', 'ASTER'}
HOURS_IN_YEAR = 365 * 24


class Gap(Exception):
    """A leg or source that cannot be measured; reported, never filled with 0."""


def read_env_proxy():
    env = ROOT / '.env'
    if not env.exists():
        return None
    for line in env.read_text().splitlines():
        name, _, value = line.partition('=')
        if name.strip() == 'GATE_PROXY' and value.strip():
            return value.strip()
    return None


PROXY = read_env_proxy()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({'https': PROXY} if PROXY else {}))


def get_json(url, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data,
                                 headers={'Accept': 'application/json', 'Content-Type': 'application/json'})
    with OPENER.open(req, timeout=25) as reply:
        return json.loads(reply.read())


def api(path, timeout=20):
    """Terminal read-only endpoint on 127.0.0.1, never through the proxy. A route that
    refetches every venue feed needs a longer `timeout` than one that only reads the DB."""
    port = os.environ.get('PORT') or '6688'
    token = (ROOT / 'api-token').read_text().strip()
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', headers={'x-arb-token': token})
    with urllib.request.urlopen(req, timeout=timeout) as reply:
        body = json.loads(reply.read())
    if not body.get('ok'):
        raise Gap(f'GET {path}: {(body.get("error") or {}).get("message")}')
    return body['data']


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%Y-%m-%d %H:%M')


def price_series(coin, since_ms, now_ms):
    """Hourly close of Binance's <coin>USDT perp, one series for both legs:
    cross-venue basis is a few bp and cannot move a funding total by a percent."""
    out, start = {}, since_ms - 4 * HOUR_MS
    while start < now_ms:
        rows = get_json(f'https://fapi.binance.com/fapi/v1/klines?symbol={coin}USDT'
                        f'&interval=1h&startTime={start}&limit=1000')
        if not rows:
            break
        for row in rows:
            out[int(row[0])] = float(row[4])
        start = int(rows[-1][0]) + HOUR_MS
        if len(rows) < 1000:
            break
    if not out:
        raise Gap(f'no price series for {coin}USDT')
    return out


def hour_floor(ts):
    return ts - (ts % HOUR_MS)


def price_at(series, ts):
    key = hour_floor(ts)
    for _ in range(4):
        if key in series:
            return series[key]
        key -= HOUR_MS
    raise Gap(f'no price within 4h of {utc(ts)}')


def rates_public(http, venue, coin, since, now, quote=None):
    # Only Binance varies its contract by quote in this book's mapping (see
    # local_contract_id); ask for that exact contract instead of the USDT default.
    symbol = f'{coin.upper()}{quote.upper()}' if venue.upper() == 'BINANCE' and quote else None
    try:
        rows = funding_venues.history(http, venue, coin, since, now, symbol=symbol)
    except Exception as exc:  # noqa: BLE001 - any venue breakage is a coverage gap
        raise Gap(f'{venue} history: {exc}') from exc
    if not rows:
        raise Gap(f'{venue} history: empty for {coin}')
    return [(int(t), float(r), None) for t, r in rows]


def _finite_rate(raw, venue, symbol):
    try:
        rate = float(raw)
    except (TypeError, ValueError) as exc:
        raise Gap(f'{venue} current rate: no rate for {symbol}') from exc
    if isinstance(raw, bool) or not math.isfinite(rate):
        raise Gap(f'{venue} current rate: no rate for {symbol}')
    return rate


def _gate_current_apr(http, coin, quote):
    """Gate USDT perp's own current rate: the single-contract reply carries
    `funding_rate` per `funding_interval` seconds (the same fields the server
    bulk feed parses). Only the USDT contract is read — Gate lists no other
    quote in this book, so a USDC hold is a Gap, never the USDT stand-in."""
    if quote.upper() != 'USDT':
        raise Gap(f'GATE current rate: held contract {coin}{quote} is not read directly')
    contract = f'{coin.upper()}_USDT'
    host = funding_venues.VENUES['GATE'].host
    try:
        row = http('GATE', f'{host}/futures/usdt/contracts/{contract}')
    except Exception as exc:  # noqa: BLE001 - any venue breakage is a coverage gap
        raise Gap(f'GATE current rate: {exc}') from exc
    if not isinstance(row, dict) or row.get('name') != contract or row.get('in_delisting') is True:
        raise Gap(f'GATE current rate: reply is not for {contract}')
    rate = _finite_rate(row.get('funding_rate'), 'GATE', contract)
    raw_interval = row.get('funding_interval')
    try:
        seconds = float(raw_interval)
    except (TypeError, ValueError) as exc:
        raise Gap(f'GATE current rate: bad interval for {contract}') from exc
    if isinstance(raw_interval, bool) or not math.isfinite(seconds) or seconds <= 0:
        raise Gap(f'GATE current rate: bad interval for {contract}')
    return rate * HOURS_IN_YEAR / (seconds / 3600)


def current_apr(http, venue, coin, quote):
    """Annualised current funding (fraction) of the exact contract we hold.

    The spread page keeps one contract per venue and prefers USDT, so a held
    Binance USDC leg has no page rate. Read that contract direct instead of
    borrowing the USDT quote: premiumIndex for the rate, fundingInfo for its
    settlement interval (8 h default when the symbol is absent there, as the
    server feed does). A Gate leg the page is missing (its bulk feed failed
    that round) reads its single USDT contract the same way. Anything else —
    another venue, no quote, a mismatched or malformed reply — is a Gap,
    never the USDT stand-in."""
    if venue.upper() == 'GATE' and quote:
        return _gate_current_apr(http, coin, quote)
    if not quote or venue.upper() != 'BINANCE':
        raise Gap(f'{venue} current rate: held contract {coin}{quote or ""} is not read directly')
    symbol = f'{coin.upper()}{quote.upper()}'
    host = funding_venues.VENUES['BINANCE'].host
    try:
        premium = http('BINANCE', f'{host}/fapi/v1/premiumIndex?symbol={symbol}')
        info = http('BINANCE', f'{host}/fapi/v1/fundingInfo')
    except Exception as exc:  # noqa: BLE001 - any venue breakage is a coverage gap
        raise Gap(f'{venue} current rate: {exc}') from exc
    if not isinstance(premium, dict) or premium.get('symbol') != symbol:
        raise Gap(f'{venue} current rate: reply is not for {symbol}')
    rate = _finite_rate(premium.get('lastFundingRate'), 'BINANCE', symbol)
    if not isinstance(info, list):
        raise Gap(f'{venue} current rate: fundingInfo is not a list')
    hours = 8
    for row in info:
        if isinstance(row, dict) and row.get('symbol') == symbol:
            raw = row.get('fundingIntervalHours')
            try:
                parsed = float(raw)
            except (TypeError, ValueError) as exc:
                raise Gap(f'{venue} current rate: bad interval for {symbol}') from exc
            if isinstance(raw, bool) or not math.isfinite(parsed) or parsed <= 0 or parsed != int(parsed):
                raise Gap(f'{venue} current rate: bad interval for {symbol}')
            hours = int(parsed)
            break
    return rate * HOURS_IN_YEAR / hours


_LIGHTER = {}


def lighter_rate(raw, direction):
    """Lighter writes an unsigned percent per hour; `direction: short` means
    shorts pay, so the signed hourly fraction is negative."""
    value = float(raw or 0) / 100
    return -value if direction == 'short' else value


def lighter_page(since_ms, end_ms):
    """Whole-hour (start, end) in milliseconds. Lighter refuses a range that is
    not on hour boundaries, and caps a page at 30 days."""
    end = hour_floor(end_ms)
    return max(hour_floor(since_ms), end - 30 * DAY_MS), end


def funding_cash(side, qty, price, rate):
    """A short leg receives a positive rate; a long leg pays it."""
    return (1 if side == 'sell' else -1) * qty * price * rate


def rates_lighter(coin, since, now):
    if 'books' not in _LIGHTER:  # one market list per process
        _LIGHTER['books'] = get_json('https://mainnet.zklighter.elliot.ai/api/v1/orderBooks')
    market = next((b for b in _LIGHTER['books'].get('order_books') or []
                   if b.get('symbol') == coin and b.get('market_type') == 'perp'), None)
    if market is None:
        raise Gap(f'LIGHTER: no perp market for {coin}')
    rows, end = {}, hour_floor(now)
    while end > since:
        start, end = lighter_page(since, end)
        query = urllib.parse.urlencode({'market_id': market['market_id'], 'resolution': '1h',
                                        'start_timestamp': start // 1000,
                                        'end_timestamp': end // 1000, 'count_back': 0})
        data = get_json(f'https://mainnet.zklighter.elliot.ai/api/v1/fundings?{query}')
        if data.get('code') != 200 or data.get('resolution') != '1h':
            raise Gap(f'LIGHTER fundings: {data.get("message")}')
        batch = data.get('fundings') or []
        for row in batch:
            rows[int(row['timestamp']) * 1000] = lighter_rate(row.get('rate'), row.get('direction'))
        if not batch:
            break
        end = min(int(r['timestamp']) for r in batch) * 1000
    if not rows:
        raise Gap('LIGHTER: no funding rows')
    return [(t, r, None) for t, r in sorted(rows.items()) if t >= since]


def rates_deribit(coin, since, now):
    rows, end = {}, now
    while end > since:
        start = max(since, end - 30 * DAY_MS)
        url = ('https://www.deribit.com/api/v2/public/get_funding_rate_history'
               f'?instrument_name={coin}_USDC-PERPETUAL&start_timestamp={start}&end_timestamp={end}')
        data = get_json(url)
        if data.get('error'):
            raise Gap(f'DERIBIT: {data["error"].get("message")}')
        batch = data.get('result') or []
        for row in batch:
            rows[int(row['timestamp'])] = (float(row['interest_1h']), float(row.get('index_price') or 0))
        if not batch:
            break
        end = min(int(r['timestamp']) for r in batch) - HOUR_MS
    if not rows:
        raise Gap('DERIBIT: no funding rows')
    return [(t, r, p or None) for t, (r, p) in sorted(rows.items()) if t >= since]


def local_contract_id(venue, coin, quote=None):
    """Map (venue, coin[, quote]) to the contract_id stored in data/funding-history.sqlite."""
    v = venue.upper()
    c = coin.upper()
    q = (quote or 'USDT').upper()
    if v in ('LIGHTER', 'HYPERLIQUID'):
        return c
    if v == 'DERIBIT':
        return f'{c}_USDC-PERPETUAL'
    if v in ('BYBIT', 'ASTER'):
        return f'{c}USDT'
    if v == 'BINANCE':
        return f'{c}{q}'
    if v == 'OKX':
        return f'{c}-USDT-SWAP'
    if v == 'GATE':
        return f'{c}_USDT'
    if v == 'KRAKEN':
        return 'PF_XBTUSD' if c == 'BTC' else f'PF_{c}USD'
    return None


def rates_local(venue, coin, since, now, *, db_path=None, contract_id=None, quote=None,
                max_stale_ms=2 * HOUR_MS):
    """Read gap-free verified settled funding rows from local SQLite, or None if unusable."""
    path = Path(db_path) if db_path is not None else FUNDING_DB
    if not path.exists():
        return None
    cid = contract_id or local_contract_id(venue, coin, quote)
    if not cid:
        return None
    v = venue.upper()
    try:
        with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True)) as con:
            cur = con.cursor()
            leg = cur.execute('SELECT id, cutoff FROM legs WHERE venue=? AND contract_id=?', (v, cid)).fetchone()
            if not leg:
                return None
            leg_id, cutoff = int(leg[0]), int(leg[1])
            if cutoff > now + HOUR_MS:
                return None
            if max_stale_ms is not None and now - cutoff > max_stale_ms:
                return None
            upper = min(now, cutoff)
            if upper < since:
                return None
            gap_count = cur.execute(
                'SELECT COUNT(*) FROM gaps WHERE leg_id=? AND settled_at >= ? AND settled_at <= ?',
                (leg_id, since, upper),
            ).fetchone()[0]
            if gap_count > 0:
                return None
            rows = cur.execute(
                "SELECT settled_at, rate FROM records "
                "WHERE leg_id=? AND kind='regular' AND status='settled' AND restored=0 AND variant=0 "
                "AND settled_at >= ? AND settled_at <= ? ORDER BY settled_at",
                (leg_id, since, upper),
            ).fetchall()
    except sqlite3.Error:
        return None
    if not rows:
        return None
    step = 8 * HOUR_MS if v in EIGHT_HOUR_VENUES else HOUR_MS
    if int(rows[0][0]) > since + step:
        return None
    return [(int(ts), float(rate), None) for ts, rate in rows]


def rates(http, venue, coin, since, now, *, db_path=None, contract_id=None, quote=None):
    """[(ms, rate, own price or None)]. Prefer fresh local SQLite, else venue API, else stale local."""
    fresh_ms = 9 * HOUR_MS if venue.upper() in EIGHT_HOUR_VENUES else 2 * HOUR_MS
    local = rates_local(venue, coin, since, now, db_path=db_path, contract_id=contract_id,
                        quote=quote, max_stale_ms=fresh_ms)
    if local is not None:
        return local
    try:
        if venue == 'LIGHTER':
            return rates_lighter(coin, since, now)
        if venue == 'DERIBIT':
            return rates_deribit(coin, since, now)
        return rates_public(http, venue, coin, since, now, quote=quote)
    except Exception as exc:  # noqa: BLE001 - 503, maintenance, schema drift, SSL EOF
        fallback = rates_local(venue, coin, since, now, db_path=db_path, contract_id=contract_id,
                               quote=quote, max_stale_ms=None)
        if fallback is not None:
            return fallback
        if isinstance(exc, Gap):
            raise
        raise Gap(f'{venue}: {exc}') from exc


def cadence_gap(rows):
    """Largest gap between settlements as a multiple of the series' own cadence."""
    times = [t for t, _, _ in rows]
    if len(times) < 2:
        return None
    diffs = [b - a for a, b in zip(times, times[1:])]
    step = sorted(diffs)[len(diffs) // 2]
    return max(diffs) / step if step else None
