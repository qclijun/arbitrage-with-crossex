"""Settled-funding windows and the coverage behind them — pure, minus the formula it borrows.

The annualisation is the carry review's own (`collect.spread_apr`): one definition of "what
this pair's funding would earn in a year", so the two skills can never disagree. Everything
else here answers "how much of the window is actually covered": a window annualised off
three 8 h settlements is not the same reading as off 24 hourly ones, and a series whose
newest settlement is older than its own cadence describes an older market.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / '.agents/skills/review-two-leg-carry'))

import collect  # noqa: E402
from funding_sources import HOUR_MS  # noqa: E402


def window_apr(short_rows, long_rows, hours, now):
    """Annualised short-minus-long over the last `hours`, or None with no settlement."""
    cut = now - hours * HOUR_MS
    if not any(t > cut for t, _, _ in short_rows) or not any(t > cut for t, _, _ in long_rows):
        return None
    return collect.spread_apr(short_rows, long_rows, hours, now)


def coverage(rows, hours, now):
    """How many settlements landed in the window and how old the newest one is."""
    cut = now - hours * HOUR_MS
    inside = [t for t, _, _ in rows if t > cut]
    return {'settlements': len(inside), 'last': max(inside) if inside else None,
            'age_hours': (now - max(inside)) / HOUR_MS if inside else None}


def cadence_hours(rows):
    diffs = sorted(b - a for a, b in zip([t for t, _, _ in rows], [t for t, _, _ in rows][1:]))
    return diffs[len(diffs) // 2] / HOUR_MS if diffs else None


def staleness(rows, now):
    """Age in hours of the newest settlement when the series is more than two of its own
    steps behind, else None. Its window averages still hold; they describe an older market."""
    step = cadence_hours(rows)
    if not rows or step is None:
        return None
    age = (now - max(t for t, _, _ in rows)) / HOUR_MS
    return age if age > 2 * step + 0.5 else None
