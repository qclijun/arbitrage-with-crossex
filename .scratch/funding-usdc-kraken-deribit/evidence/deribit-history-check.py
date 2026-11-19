"""Capture and audit 365 days of Deribit public get_funding_rate_history for the five FUNDING_ASSETS (read-only)."""
import datetime
import hashlib
import json
import os
import time
import urllib.request

H = 3_600_000
D = 24 * H
SPAN_HOURS = 720  # 30 days (< 744h per-call API cap)
COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE']
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CAPTURE_05 = os.path.join(BASE_DIR, 'deribit-capture-20261119.json')
OUT_FILE = os.path.join(BASE_DIR, 'deribit-history-20261119.json')
API = 'https://www.deribit.com/api/v2/public'


def fetch_json(url: str):
  for attempt in range(3):
    try:
      req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
      with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read()
      return raw, json.loads(raw)
    except Exception:
      if attempt == 2:
        raise
      time.sleep(0.5 * (attempt + 1))


def main():
  saved05 = json.load(open(CAPTURE_05, 'r', encoding='utf-8'))
  now_ms = int(time.time() * 1000)
  cutoff = (now_ms // H) * H
  floor = cutoff - 365 * D

  _, cur_chk = fetch_json(
      f'{API}/get_funding_rate_history?instrument_name=BTC_USDC-PERPETUAL&start_timestamp={cutoff}&end_timestamp={now_ms}'
  )

  report = {
      'capturedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z'),
      'cutoff': cutoff,
      'floor': floor,
      'inProgressHourCount': len(cur_chk.get('result', [])),
      'contracts': {},
  }

  for coin in COINS:
    name = f'{coin}_USDC-PERPETUAL'
    # 1. Immutability vs ticket 05 48h capture
    old_rows = saved05['coins'][coin]['history']['result']
    s0, e0 = old_rows[0]['timestamp'] - H, old_rows[-1]['timestamp']
    _, reread = fetch_json(
        f'{API}/get_funding_rate_history?instrument_name={name}&start_timestamp={s0}&end_timestamp={e0}'
    )
    reread_match = reread.get('result') == old_rows

    # 2. get_funding_rate_value exact agreement at latest, 30d ago, 300d ago
    value_checks = {}
    for label, t in [('latest', cutoff), ('30dAgo', cutoff - 30 * D), ('300dAgo', cutoff - 300 * D)]:
      _, h1 = fetch_json(
          f'{API}/get_funding_rate_history?instrument_name={name}&start_timestamp={t - H}&end_timestamp={t}'
      )
      _, v1 = fetch_json(
          f'{API}/get_funding_rate_value?instrument_name={name}&start_timestamp={t - H}&end_timestamp={t}'
      )
      hr = h1['result'][0]['interest_1h'] if h1.get('result') else None
      vr = v1.get('result')
      value_checks[label] = {
          'timestamp': t,
          'interest_1h': hr,
          'funding_rate_value': vr,
          'absDiff': abs(hr - vr) if (hr is not None and vr is not None) else None,
      }

    # 3. Full 365d paged pull in 30d (720h) chunks
    all_rows = []
    page_hashes = []
    end = cutoff
    while end > floor:
      start = max(floor, end - SPAN_HOURS * H)
      url = f'{API}/get_funding_rate_history?instrument_name={name}&start_timestamp={start}&end_timestamp={end}'
      raw, data = fetch_json(url)
      rows = data['result']
      page_hashes.append({'start': start, 'end': end, 'count': len(rows), 'sha256': hashlib.sha256(raw).hexdigest()})
      all_rows = rows + all_rows
      end = start
      time.sleep(0.08)

    times = [r['timestamp'] for r in all_rows]
    off_hour = [t for t in times if t % H != 0]
    gaps = [
        {'prev': times[i], 'next': times[i + 1], 'gapHours': (times[i + 1] - times[i]) / H}
        for i in range(len(times) - 1)
        if times[i + 1] - times[i] != H
    ]
    rates = [r['interest_1h'] for r in all_rows]
    report['contracts'][name] = {
        'pages': len(page_hashes),
        'count': len(all_rows),
        'expected365d': 365 * 24,
        'first': all_rows[0] if all_rows else None,
        'last': all_rows[-1] if all_rows else None,
        'offHourCount': len(off_hour),
        'gaps': gaps,
        'positiveCount': sum(1 for r in rates if r > 0),
        'zeroCount': sum(1 for r in rates if r == 0),
        'negativeCount': sum(1 for r in rates if r < 0),
        'minInterest1h': min(rates) if rates else None,
        'maxInterest1h': max(rates) if rates else None,
        'reread48hExactMatch': reread_match,
        'valueChecks': value_checks,
        'firstPageSha256': page_hashes[0]['sha256'] if page_hashes else None,
        'lastPageSha256': page_hashes[-1]['sha256'] if page_hashes else None,
    }

  with open(OUT_FILE, 'w', encoding='utf-8') as f:
    json.dump(report, f, indent=2)
  print('Wrote', OUT_FILE)
  for name, info in report['contracts'].items():
    print(
        name,
        f"count={info['count']}/{info['expected365d']}",
        f"gaps={len(info['gaps'])}",
        f"offHour={info['offHourCount']}",
        f"pos/zero/neg={info['positiveCount']}/{info['zeroCount']}/{info['negativeCount']}",
        f"min={info['minInterest1h']:.3e} max={info['maxInterest1h']:.3e}",
        f"rereadMatch={info['reread48hExactMatch']}",
    )


if __name__ == '__main__':
  main()
