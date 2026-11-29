"""What the book holds and what of it is locked — pure, no IO.

Two jobs, both fed by callers that did the reading:

  * the pair book: slices give the sides, live venue positions give the size the slices do
    not book (an unbooked remainder is a real position, never dropped);
  * the Boros cover: which pair a live Boros leg still hedges, at what rate it locked, and
    what is left of a Boros book nobody covers.

A Boros leg past its maturity hedges nothing — that is the rule that turns a perp back into
a floating position when its rate side expires, so it lives here rather than in the reader.
"""
EPS = 1e-8
# A Boros leg under this notional is dust, not an unhedged rate position worth a warning.
DUST_USD = 50


def parts(contract):
    """`VENUE_FUTURE_BASE_QUOTE` -> (venue, base, quote). Anything else is not a leg we can price."""
    bits = contract.split('_')
    if len(bits) != 4 or bits[1] != 'FUTURE':
        raise ValueError(f'not a CrossEx futures contract: {contract}')
    return bits[0], bits[2], bits[3]


def booked_pairs(slices):
    """(base, short venue, long venue) -> qty from the open `funding-two-leg` slices,
    plus what each contract's slices account for. The sides come from the slice, so a
    pair opened the other way round is still read as short-vs-long."""
    pairs, booked, gaps = {}, {}, []
    for s in slices:
        if s.get('kind') != 'funding-two-leg':
            continue
        legs = [l for l in s.get('legs') or [] if float(l.get('qty') or 0) > 0]
        if not legs:
            continue
        if len(legs) != 2:
            gaps.append(f"slice {s.get('id')}: {len(legs)} open legs, expected 2")
            continue
        short = [l for l in legs if l.get('side') == 'short']
        long_ = [l for l in legs if l.get('side') == 'long']
        if len(short) != 1 or len(long_) != 1:
            gaps.append(f"slice {s.get('id')}: legs are not one short and one long")
            continue
        sv, base, _ = parts(short[0]['contract'])
        lv, lbase, _ = parts(long_[0]['contract'])
        if base != lbase:
            gaps.append(f"slice {s.get('id')}: two different coins ({base}/{lbase}), not a spread")
            continue
        qs, ql = float(short[0]['qty']), float(long_[0]['qty'])
        if abs(qs - ql) > EPS * max(1.0, qs, ql):
            gaps.append(f"slice {s.get('id')}: legs differ in size ({qs} vs {ql}), counting the smaller")
        pairs[(base, sv, lv)] = pairs.get((base, sv, lv), 0.0) + min(qs, ql)
        for l in legs:
            booked[l['contract']] = booked.get(l['contract'], 0.0) + float(l['qty'])
    return pairs, booked, gaps


def unbooked_pairs(live, booked):
    """Live contracts holding more than their slices book -> the extra paired up per
    coin, largest first. An unbooked remainder is a real position carrying real funding,
    so it is reported as its own pair (or as an unpaired leg, never dropped)."""
    rest = {}
    for contract, qty in live.items():
        extra = abs(qty) - booked.get(contract, 0.0)
        if extra > EPS * max(1.0, abs(qty)):
            rest[contract] = extra
    pairs, gaps = {}, []
    sides = {}
    for contract, extra in rest.items():
        venue, base, _ = parts(contract)
        side = 'short' if live[contract] < 0 else 'long'
        sides.setdefault(base, {'short': [], 'long': []})[side].append([venue, extra])
    for base, by_side in sides.items():
        by_side['short'].sort(key=lambda x: -x[1])
        by_side['long'].sort(key=lambda x: -x[1])
        while by_side['short'] and by_side['long']:
            amount = min(by_side['short'][0][1], by_side['long'][0][1])
            key = (base, by_side['short'][0][0], by_side['long'][0][0])
            pairs[key] = pairs.get(key, 0.0) + amount
            by_side['short'][0][1] -= amount
            by_side['long'][0][1] -= amount
            if by_side['short'][0][1] <= EPS:
                by_side['short'].pop(0)
            if by_side['long'][0][1] <= EPS:
                by_side['long'].pop(0)
        for side in ('short', 'long'):
            for venue, amount in by_side[side]:
                gaps.append(f'unpaired {base} {side} on {venue}: {amount:g} has no opposite leg')
    return pairs, gaps


def page_spread(row, short, long, accepted):
    """Our pair's own two legs off the spread page, short minus long, in percent per year.
    `accepted` maps each venue to the quotes we actually hold there; a page quoting the
    other one (USDT vs USDC) is a gap, not a guess."""
    if row is None:
        return None, 'the spread page has no row for this coin'
    by_venue = {v['venue']: v for v in row['venues']}
    for venue in (short, long):
        quote = by_venue.get(venue)
        if quote is None:
            return None, f'{venue} has no current rate on the spread page'
        have = parts(quote['symbol'])[2]
        want = accepted.get(venue) or set()
        if want and have not in want:
            return None, f'the spread page quotes {venue} {have}, the position is {venue} {" or ".join(sorted(want))}'
    return (by_venue[short]['apr'] - by_venue[long]['apr']) * 100, None


def boros_pair(leg):
    """The (short venue, long venue) pair a Boros SPREAD leg hedges, or None for a single
    leg. A short spread position on X-Y hedges short-X / long-Y — the pairing the Position
    page forms, and the one this book's own legs confirm."""
    venues = [v.upper() for v in (leg.get('spreadVenues') or [])]
    if len(venues) != 2:
        return None
    return (venues[0], venues[1]) if leg['side'] == 'SHORT' else (venues[1], venues[0])


def net_carry(leg):
    """The rate this leg locked in, as a fraction of notional, net of its settlement fee:
    a SHORT leg receives the fixed rate, a LONG leg pays it, and the fee accrues either way."""
    entry = leg.get('entryApr')
    if entry is None:
        return None
    return (entry if leg['side'] == 'SHORT' else -entry) - float(leg.get('settleFeeApr') or 0)


def boros_cover(legs, short, long_, qty, now_sec):
    """The part of this pair a live Boros leg still hedges: qty, locked rate (fraction of
    notional), maturity, markets. A leg past its maturity hedges nothing and is skipped.
    A spread leg covers both sides at once; singles need one on each side; when several
    cover, each contributes what it holds, so a partly covered pair blends only the
    covered size."""
    live = [l for l in legs if l['maturity'] > now_sec and net_carry(l) is not None]
    spreads = [l for l in live if boros_pair(l) == (short.upper(), long_.upper())]
    if spreads:
        covered, carry, ids = 0.0, 0.0, []
        for leg in sorted(spreads, key=lambda l: abs(float(l['sizeToken']) - qty)):
            take = min(float(leg['sizeToken']), qty - covered)
            if take <= EPS:
                continue
            covered += take
            carry += take * net_carry(leg)
            ids.append(leg['marketId'])
            if qty - covered <= EPS:
                break
        return {'qty': covered, 'rate': carry / covered, 'maturity': best_maturity(live, ids),
                'markets': ids, 'kind': 'spread'}
    singles = [l for l in live if not l.get('spreadVenues')]
    shorts = [l for l in singles if l['venue'].upper() == short.upper() and l['side'] == 'SHORT']
    longs = [l for l in singles if l['venue'].upper() == long_.upper() and l['side'] == 'LONG']
    if not shorts or not longs:
        return None
    cap_short = sum(float(l['sizeToken']) for l in shorts)
    cap_long = sum(float(l['sizeToken']) for l in longs)
    covered = min(qty, cap_short, cap_long)
    if covered <= EPS:
        return None
    blend = lambda group, cap: sum(float(l['sizeToken']) * net_carry(l) for l in group) / cap  # noqa: E731
    return {'qty': covered, 'rate': blend(shorts, cap_short) + blend(longs, cap_long),
            'maturity': min(l['maturity'] for l in shorts + longs),
            'markets': [l['marketId'] for l in shorts + longs], 'kind': 'singles'}


def best_maturity(live, ids):
    """The maturity of the spread legs that were used — the later one when a lock is
    blended across markets, because that is when the last of it stops paying."""
    used = [l['maturity'] for l in live if l['marketId'] in ids]
    return max(used) if used else None


def unmatched_boros(boros, locked, now_sec):
    """Boros legs still in term with no perp pair against them: a locked rate without its
    hedge is an open rate position, so it is named rather than silently dropped."""
    out = []
    for base, legs in sorted(boros.items()):
        live = [l for l in legs if l['maturity'] > now_sec and l.get('entryApr') is not None]
        spread_live = sum(float(l['sizeToken']) for l in live if boros_pair(l))
        spread_used = sum(r['qty'] for r in locked if r['base'] == base and r['kind'] == 'spread')
        if spread_live - spread_used > 1e-3 * spread_live:
            out.append(f'{base}: {spread_live - spread_used:g} 的 Boros spread 没有永续对上（多出来的利率腿）')
        hedged = {(r['base'], r['short'].upper(), 'SHORT') for r in locked} | \
                 {(r['base'], r['long'].upper(), 'LONG') for r in locked}
        for leg in live:
            if boros_pair(leg) or float(leg['notionalUsd']) < DUST_USD:
                continue
            if (base, leg['venue'].upper(), leg['side']) not in hedged:
                out.append(f'{base}: Boros {leg["side"]} {leg["venue"]} '
                           f'{float(leg["sizeToken"]):g} 没有对应的永续腿')
    return out
