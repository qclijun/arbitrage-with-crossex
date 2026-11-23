"""Boros market plans behind an Opportunity pair: four-leg singles or a three-leg spread."""
import math
import re

CAPITAL = ('borosShortImUsd', 'borosLongImUsd', 'perpShortImUsd', 'perpLongImUsd', 'shortLeverageMax', 'longLeverageMax')
SPREAD_CAPITAL = ('borosSpreadImUsd',) + CAPITAL[2:]


def number(value):
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def label(value):
    # Report identifiers are bounded domain labels, never upstream prose/credentials.
    return value if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:+-]{1,48}', value) else None


def normalize_spread(pair, leg):
    # Three legs: one Boros spread market hedged by both perps. SHORT receives
    # fixed on spreadVenues[0] and so shorts that venue's perp.
    venues = leg.get('spreadVenues')
    if not isinstance(venues, list) or len(venues) != 2 or not all(label(v) for v in venues) or venues[0] == venues[1]:
        return pair, ['unsupported or incomplete Boros market plan']
    short_venue, long_venue = venues if leg['side'] == 'SHORT' else venues[::-1]
    result = dict(pair, plan='spread', borosSide=leg['side'])
    for side, venue in (('short', short_venue), ('long', long_venue)):
        perp = pair.get(side + 'Leg')
        if not isinstance(perp, dict) or label(perp.get('crossexVenue')) != venue:
            return pair, ['Boros and perpetual venue mismatch']
        result[side + 'Leg'] = dict(perp, marketId=leg['marketId'], execApr=leg.get('execApr'))
    capital = pair.get('capital')
    ims = capital.get('borosIms') if isinstance(capital, dict) else None
    if not isinstance(ims, list) or len(ims) != 1 or not isinstance(ims[0], dict) or ims[0].get('marketId') != leg['marketId']:
        return result, ['missing or mismatched Boros capital evidence']
    result['capital'] = dict(capital, borosSpreadImUsd=ims[0].get('imUsd'))
    return result, []


def normalize_pair(pair):
    # v1.7.5 separates perpetual legs from Boros markets and their IM values.
    if 'borosLegs' not in pair:
        return dict(pair, plan='singles'), []
    boros = pair['borosLegs']
    if (isinstance(boros, list) and len(boros) == 1 and isinstance(boros[0], dict) and type(boros[0].get('marketId')) is int and
            boros[0].get('side') in ('SHORT', 'LONG') and boros[0].get('spreadVenues') is not None):
        return normalize_spread(pair, boros[0])
    if (not isinstance(boros, list) or len(boros) != 2 or
            any(not isinstance(leg, dict) or type(leg.get('marketId')) is not int or leg.get('side') not in ('SHORT', 'LONG') or leg.get('spreadVenues') is not None for leg in boros) or
            {leg.get('side') for leg in boros} != {'SHORT', 'LONG'} or
            len({leg['marketId'] for leg in boros}) != 2):
        return pair, ['unsupported or incomplete Boros market plan']
    result = dict(pair, plan='singles')
    selected = {leg['side']: leg for leg in boros}
    for side in ('short', 'long'):
        perp = pair.get(side + 'Leg')
        market = selected[side.upper()]
        if not isinstance(perp, dict) or label(perp.get('venue')) != label(market.get('venue')):
            return pair, ['Boros and perpetual venue mismatch']
        result[side + 'Leg'] = dict(perp, marketId=market['marketId'], execApr=market.get('execApr'))
    capital = pair.get('capital')
    ims = capital.get('borosIms') if isinstance(capital, dict) else None
    if (not isinstance(ims, list) or len(ims) != 2 or
            any(not isinstance(item, dict) or type(item.get('marketId')) is not int for item in ims) or
            {item['marketId'] for item in ims} != {leg['marketId'] for leg in boros}):
        return result, ['missing or mismatched Boros capital evidence']
    by_market = {item['marketId']: item.get('imUsd') for item in ims}
    result['capital'] = dict(capital, borosShortImUsd=by_market[selected['SHORT']['marketId']],
                             borosLongImUsd=by_market[selected['LONG']['marketId']])
    return result, []


def identity(group, pair):
    short = pair.get('shortLeg') if isinstance(pair.get('shortLeg'), dict) else {}
    long = pair.get('longLeg') if isinstance(pair.get('longLeg'), dict) else {}
    raw = (group.get('underlying'), group.get('collateral'), group.get('tokenId'), group.get('maturity'), short.get('marketId'), long.get('marketId'), short.get('crossexVenue'), short.get('crossexSymbol'), long.get('crossexVenue'), long.get('crossexSymbol'))
    return tuple(v if type(v) in (str, int, float) else None for v in raw)


def pair_context(group, pair):
    context = {k: label(group.get(k)) for k in ('underlying', 'collateral')}
    context['maturity'] = group.get('maturity') if number(group.get('maturity')) else None
    for side in ('short', 'long'):
        leg = pair.get(side + 'Leg')
        leg = leg if isinstance(leg, dict) else {}
        context[side + 'Leg'] = {k: label(leg.get(k)) for k in ('venue', 'crossexVenue', 'crossexSymbol')}
        context[side + 'Leg']['marketId'] = leg.get('marketId') if type(leg.get('marketId')) is int and number(leg['marketId']) else None
    return context


def warning_evidence(data):
    warnings = data.get('warnings', [])
    if not isinstance(warnings, list) or any(not isinstance(w, str) for w in warnings):
        return None
    evidence = data.get('warningEvidence', [])
    if not isinstance(evidence, list) or len(evidence) != len(warnings) or any(not isinstance(item, dict) for item in evidence):
        return None
    return evidence


def group_warning_issues(group, pair):
    evidence = warning_evidence(group)
    if evidence is None:
        return ['group warning: missing or invalid machine evidence']
    selected = {leg.get('marketId') for side in ('short', 'long') if isinstance(leg := pair.get(side + 'Leg'), dict) and type(leg.get('marketId')) is int}
    issues = []
    for item in evidence:
        code, market_id = item.get('code'), item.get('marketId')
        spreads = group.get('spreads') if isinstance(group.get('spreads'), list) else []
        market = next((m for m in group['markets'] if isinstance(m, dict) and type(m.get('marketId')) is int and m['marketId'] == market_id), None)
        spread = next((m for m in spreads if isinstance(m, dict) and type(m.get('marketId')) is int and m['marketId'] == market_id), None)
        scoped = type(market_id) is int and ((market is not None and
                  ((code == 'unsupported-perp-venue' and not market.get('crossexVenue')) or
                   (code == 'missing-perp-symbol' and market.get('crossexVenue') and not market.get('crossexSymbol')))) or
                  # A spread names no perp itself; its missing perp shows on the pair's own legs.
                  (spread is not None and code == 'missing-perp-symbol'))
        if not scoped:
            issues.append('group warning: evidence requires review')
        elif market_id in selected:
            issues.append('selected market lacks a confirmed CrossEx perpetual contract')
    return issues
