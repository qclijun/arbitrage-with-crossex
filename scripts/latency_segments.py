"""Maker fill -> hedge fill on the venue clock, per deal. Standard library only.

Venue times come from receipt `sourceTime`: the read order's LAST update time,
so a fill is timed by the read that confirmed it, never per venue trade. Only
the venue-venue segment is measured; venue-vs-local segments stay UNKNOWN
because the two clocks are not calibrated.

A maker read's time counts only when its venue state shows the order still open
or FILLED: a cancelled (or ambiguous FINISHED/CLOSED) order's last update may be
the cancel, and a read without a state can't tell, so those fills stay UNKNOWN.
One read can still carry several trades; its time is then the latest of them.
"""
import re
from decimal import Decimal

UNKNOWN = 'UNKNOWN'
BASIS = 'last-order-update'
FILL_TIMED = re.compile(r'NEW|OPEN|PARTIAL(LY)?[-_ ]?FILL(ED)?|FILLED', re.I)


def _venue_time(row):
    value = row.get('sourceTime')
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None


def exchange_segments(events, valid, quantity):
    """One entry per confirmed hedge fill; `events` are one deal's rows in seq order."""
    read, filled, makers, local, result = {}, {}, [], {}, []
    for row in events:
        stage, leg, client = row.get('stage'), row.get('leg'), row.get('client')
        if stage == 'receipt' and isinstance(client, str):
            read[client] = (_venue_time(row), row.get('sourceState'))
        elif stage == 'registered' and leg == 'B':
            local.setdefault(client, {})['registeredUtcMs'] = row['utcMs']
        elif stage == 'send-entry' and leg == 'B' and row.get('operation') == 'create':
            local.setdefault(client, {}).setdefault('sendUtcMs', row['utcMs'])
        elif stage == 'fill-confirmed' and leg in ('A', 'B'):
            cumulative = quantity(row.get('cumulative'))
            delta = cumulative - filled.get((leg, client), Decimal(0))
            if delta <= 0:
                continue
            filled[(leg, client)] = cumulative
            if leg == 'A':
                time, state = read.get(client, (None, None))
                makers.append([delta, time if isinstance(state, str) and FILL_TIMED.fullmatch(state) else None, row['utcMs']])
                continue
            covered, first, remaining = [], None, delta
            while remaining and makers:  # FIFO: this hedge covers the oldest unhedged maker fills
                used = min(remaining, makers[0][0])
                first = first or makers[0]
                makers[0][0] -= used
                remaining -= used
                covered.append(makers[0][1])
                if not makers[0][0]:
                    makers.pop(0)
            maker, hedge = (first[1] if first else None), read.get(client, (None,))[0]
            span = hedge - maker if maker and hedge and hedge >= maker else None
            ok = valid and not remaining and None not in covered and span is not None
            result.append({'quantityBase': str(delta), 'status': 'PASS' if ok else UNKNOWN,
                           'makerFillTimeBasis': BASIS, 'makerFillVenueMs': maker,
                           'detectUtcMs': first[2] if first else None,
                           'registeredUtcMs': local.get(client, {}).get('registeredUtcMs'),
                           'sendUtcMs': local.get(client, {}).get('sendUtcMs'),
                           'hedgeFillVenueMs': hedge, 'makerFillToHedgeFillMs': span if ok else None,
                           'makerFillToDetectMs': None, 'sendToHedgeFillMs': None, 'crossClockStatus': UNKNOWN})
    return result
