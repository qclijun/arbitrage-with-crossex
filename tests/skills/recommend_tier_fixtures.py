"""Synthetic public CrossEx contract rules for offline screening tests."""


def tier(lev=20, rate='0.01', start=0, stop=1000000, deduction=0):
    return dict(min_risk_limit_value=str(start), max_risk_limit_value=str(stop),
                leverage_max=str(lev), maintenance_rate=str(rate), quick_cal_amount=str(deduction))


def rule(lev=20, rate='0.01', lot='1', **kw):
    return {'riskTiers': [tier(lev, rate)], 'lotSize': lot, **kw}


def public_rows(names):
    return [{'symbol': s, 'tiers': [tier()]} for s in names]
