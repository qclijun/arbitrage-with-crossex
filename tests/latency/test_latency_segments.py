"""Offline: maker fill -> hedge fill on the venue clock, per deal, with cross-clock segments UNKNOWN."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('latency_report', ROOT / 'scripts/latency_report.py')
reporter = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reporter)


def event(seq, stage, at, **fields):
    return dict(version=1, run='r', deal='d', tick=1, seq=seq, stage=stage, monoMs=at, utcMs=1000 + at,
                dropped=0, writeFailures=0, rotationFailures=0, **fields)


def deal(maker_venue=(5000,), hedge_venue=5700, anchored=True, maker_state=('OPEN',)):
    rows = [event(1, 'projection', 0, aFilled='0', bFilled='0', bReserved='0', unreserved='0', outcome='ok')] if anchored else []
    seq, at, cum = 2, 10, 0
    for venue, state in zip(maker_venue, maker_state * len(maker_venue) if len(maker_state) == 1 else maker_state):
        # each read of the maker reports a partial fill, the order's last update time and its venue state
        cum += 1
        read = dict(operation='order-read', leg='A', client='a', startedMonoMs=at - 5)
        rows += [event(seq, 'send-entry', at - 5, **read),
                 event(seq + 1, 'receipt', at, **read, outcome='ok', sourceTime=venue, **({'sourceState': state} if state else {})),
                 event(seq + 2, 'fill-confirmed', at, leg='A', client='a', cumulative=f'0.{cum}', quantity='0.1')]
        seq, at = seq + 3, at + 10
    hedge = f'0.{cum}'
    rows += [event(seq, 'registered', 100, leg='B', client='b', quantity=hedge),
             event(seq + 1, 'send-entry', 105, operation='create', leg='B', client='b', startedMonoMs=105),
             event(seq + 2, 'receipt', 900, operation='create', leg='B', client='b', startedMonoMs=105, outcome='ok',
                   **({'sourceTime': hedge_venue} if hedge_venue else {})),
             event(seq + 3, 'fill-confirmed', 900, leg='B', client='b', cumulative=hedge, quantity=hedge)]
    return reporter.summarize(rows)['execution'][0]['exchangeTime']


class ExchangeTimeTest(unittest.TestCase):
    def test_reports_every_stage_and_maker_to_hedge_fill_on_the_venue_clock(self):
        [hedge] = deal()
        self.assertEqual(hedge, {
            'quantityBase': '0.1', 'status': 'PASS', 'makerFillTimeBasis': 'last-order-update',
            'makerFillVenueMs': 5000, 'detectUtcMs': 1010, 'registeredUtcMs': 1100, 'sendUtcMs': 1105,
            'hedgeFillVenueMs': 5700, 'makerFillToHedgeFillMs': 700,
            'makerFillToDetectMs': None, 'sendToHedgeFillMs': None, 'crossClockStatus': 'UNKNOWN'})

    def test_partial_maker_fills_start_exposure_at_the_earliest_read_update(self):
        [hedge] = deal(maker_venue=(5000, 5400))
        self.assertEqual((hedge['quantityBase'], hedge['makerFillVenueMs'], hedge['makerFillToHedgeFillMs']), ('0.2', 5000, 700))

    def test_missing_or_inconsistent_venue_time_is_unknown_not_guessed(self):
        for rows in (deal(hedge_venue=None), deal(hedge_venue=4999), deal(anchored=False)):
            self.assertEqual((rows[0]['status'], rows[0]['makerFillToHedgeFillMs']), ('UNKNOWN', None))

    def test_a_maker_read_showing_a_fully_filled_order_times_the_fill(self):
        self.assertEqual(deal(maker_state=('FILLED',))[0]['status'], 'PASS')

    def test_maker_time_from_a_cancelled_or_unknown_state_read_is_unknown_not_the_cancel_time(self):
        # A cancelled (or ambiguous FINISHED) order's last update may be the cancel; no state = the data can't tell.
        for state in ('CANCELLED', 'FINISHED', None):
            [hedge] = deal(maker_state=(state,))
            self.assertEqual((hedge['status'], hedge['makerFillToHedgeFillMs']), ('UNKNOWN', None), state)
        [hedge] = deal(maker_venue=(5000, 5400), maker_state=('OPEN', 'CANCELLED'))
        self.assertEqual((hedge['status'], hedge['makerFillVenueMs']), ('UNKNOWN', 5000))


if __name__ == '__main__':
    unittest.main()
