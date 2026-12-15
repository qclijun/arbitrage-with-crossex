"""Decimal calculations shared by entry and rotation scenarios."""

from collections import defaultdict
from decimal import Decimal, InvalidOperation

HORIZONS = (7, 14, 30)
SHOCKS = (('flat', 'flat', Decimal(0)), ('down10', '-10%', Decimal('-0.1')),
          ('up10', '+10%', Decimal('0.1')))
SIDES = ('short', 'long')
WARN = Decimal('1.15')
SPOT_FLOOR = Decimal('1.12')
MM_WARN = Decimal('2.0')


def dec(value):
    try:
        return Decimal(str(value))
    except InvalidOperation as exc:
        raise ValueError('invalid decimal') from exc


_MONEY_FIELDS = {
    'marginBalance', 'initialMargin', 'availableMargin', 'maintenanceMargin', 'equity', 'borrow',
    'cash', 'upnl', 'imHeldUsd', 'mmHeldUsd',
    'totalSingleSideNotional', 'totalIM', 'totalMM', 'notional', 'longNotional', 'shortNotional',
    'im', 'mm', 'qty', 'referencePrice', 'mid', 'bestBid', 'bestAsk', 'minNotional',
    'lotSize', 'minSize', 'maxMarketSize', 'maxLimitSize', 'positionValue',
}


def wire(value, field=''):
    """Keep monetary amounts as decimal strings at the JSON boundary."""
    if (isinstance(value, (int, float)) and not isinstance(value, bool)
            and (field in _MONEY_FIELDS or field.endswith(('Usd', 'Qty', 'DepthUsd24h')))):
        value = dec(value)
    if isinstance(value, Decimal):
        return format(value, 'f')
    if isinstance(value, dict):
        return {k: wire(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [wire(v) for v in value]
    return value


def apr(row):
    rates = row['apr30d'], row['apr7d']
    return min(map(dec, rates)) if None not in rates else None


def minimum_im(row, size, sides=SIDES):
    leverage = [row.get(side + 'MaxLeverage') for side in sides]
    if all(leverage):
        return sum(size / dec(x) for x in leverage)


def bucket_key(row, side, buckets):
    quote = row[side + 'Quote']
    key = (row[side + 'Venue'], quote)
    if key not in buckets and quote == 'USDT':
        key = ('CROSSEX', quote)
    return key if key in buckets else None


def borrow(account, trades):
    """Trades are (row, side, fee in USD, signed PnL). Net by bucket first."""
    if not account.get('interestRatesAvailable'):
        return None
    buckets = {(b['venue'], b['coin']): b for b in account['interestBuckets']}
    changes = defaultdict(Decimal)
    for row, side, fee, pnl in trades:
        key = bucket_key(row, side, buckets)
        if key is None:
            return None
        changes[key] += pnl - fee

    debt = annual = Decimal(0)
    details = []
    for key, change in changes.items():
        b = buckets[key]
        equity = dec(b['equity'])
        delta = max(0, -equity - change) - max(0, -equity)
        delta = max(-dec(b['borrow']), delta)
        cost = delta * dec(b['rateAprPct']) / 100
        debt += delta
        annual += cost
        details.append({'venue': key[0], 'coin': key[1], 'debtDeltaUsd': delta,
                        'annualInterestDeltaUsd': cost})
    return {'debtDeltaUsd': debt, 'annualInterestDeltaUsd': annual, 'buckets': details}
