#!/usr/bin/env python3
"""One-shot read-only Risk report; no monitor locks, state writes or messages."""
import argparse
import datetime as dt
import json
import math
from pathlib import Path
import re
import subprocess
import sys

from risk_monitor import Collector, DEFAULT_CONFIG, ROOT

STATUSES = ('CRITICAL', 'WARNING', 'UNKNOWN', 'OK', 'PAUSED')
KEY_METRICS = {
    'gate.equity_usd': 'Gate 账户权益',
    'gate.upnl_usd': 'Gate 当前浮盈亏',
    'gate.loss_equity_ratio': 'Gate 浮亏/权益',
    'boros.equity_usd': 'Boros 账户权益',
    'boros.mtm_loss_equity_ratio': 'Boros 浮亏/权益',
    'boros.settlement_net_24h_usd': 'Boros 24h净流入',
    'boros.settlement_net_24h_eth': 'ETH 24h净流入',
    'boros.settlement_net_24h_btc': 'BTC 24h净流入',
    'boros.buffer_runway_days': '流出池最短历史续航',
    'hedge.perp_net_btc': '永续净 BTC 敞口',
    'hedge.residual_usd': '永续残余绝对美元敞口',
    'hedge.residual_equity_ratio': '永续残余敞口/Gate权益',
    'boros.pool_available_nonnegative': '逐池可用抵押品非负',
    'gate.im_coverage': 'Gate 初始保证金覆盖',
    'gate.mm_health_ratio': 'Gate 维持保证金覆盖',
    'gate.liability_usdt': 'USDT 借款',
    'gate.liability_usdc': 'USDC 借款',
    'gate.interest_daily_usd': '预估每日利息',
    'boros.im_coverage': 'Boros 初始保证金覆盖',
    'boros.mm_health_ratio': 'Boros 维持保证金覆盖',
    'boros.available_eth': 'Boros 可用 ETH',
    'boros.rate_mtm_usd': 'Boros 利率估值盈亏',
    'hedge.perp_net_eth': '永续净 ETH 敞口',
    'hedge.maturity_match': 'Boros到期持仓检查',
    'execution.unhedged_eth': '执行未对冲残留',
    'rollover.days_to_maturity': '距到期天数',
    'agent.gas_balance_usd': 'Gas 余额',
}


def read_object(path, optional=False):
    path = Path(path)
    if optional and not path.exists():
        return {}
    if path.stat().st_size > 1024 * 1024:
        raise ValueError('Oversized local configuration/state')
    result = json.loads(path.read_text())
    if not isinstance(result, dict):
        raise ValueError('Invalid local configuration/state')
    return result


def collect(config_path):
    config = read_object(ROOT / 'scripts/risk-monitor-config.example.json')
    config.update(read_object(config_path))
    # Keep the same previous CRITICAL/hysteresis evidence as the background service.
    state = read_object(Path(config.get('state_dir', ROOT / 'data/risk-monitor')) / 'state.json', optional=True)
    return Collector(config).collect_report(state)


def sanitize(report):
    checks = report.get('checks')
    stamp = report.get('observedAt')
    if (report.get('version') not in (1, 2) or not isinstance(checks, list) or not checks
            or not isinstance(report.get('complete'), bool)
            or not isinstance(stamp, (int, float)) or isinstance(stamp, bool) or not math.isfinite(stamp)):
        raise ValueError('Malformed shared Risk report')
    account = (report.get('collection') or {}).get('account') or {}
    scope = report.get('scope') or {}
    # Identity only: `pool` is a category name ('account', 'ETH-cross') and redacting
    # it would blank the word out of every source and reason string.
    secrets = [str(v) for v in [account.get('userId'), scope.get('credentialId'), scope.get('address')]
               if isinstance(v, str) and len(v) >= 6]

    def clean(value):
        if isinstance(value, str):
            value = re.sub(r'0x[0-9a-fA-F]{40,64}\b', '[redacted]', value)
            for secret in secrets:
                value = value.replace(secret, '[redacted]')
            return re.sub(r'\b\d+:[A-Za-z0-9_-]{20,}', '[redacted]', value)
        if isinstance(value, dict):
            return {k: clean(v) for k, v in value.items()}
        if isinstance(value, list):
            return [clean(v) for v in value]
        return value

    visible = []
    for check in checks:
        if (not isinstance(check, dict) or check.get('status') not in STATUSES
                or not isinstance(check.get('id'), str) or not isinstance(check.get('metrics'), dict)):
            raise ValueError('Malformed shared Risk check')
        metrics = {}
        for key, metric in check['metrics'].items():
            if not isinstance(metric, dict):
                raise ValueError('Malformed shared Risk metric')
            metrics[key] = {k: metric.get(k) for k in ('value', 'unit', 'observedAt', 'ttlSeconds', 'complete', 'reason', 'source', 'applicability', 'details', 'lowerBound', 'upperBound')}
        visible.append(clean({'id': check['id'], 'label': check.get('label', check['id']),
                              'status': check['status'], 'reason': check.get('reason', ''),
                              'recommendedAction': check.get('recommendedAction', ''), 'metrics': metrics}))
    counts = {status: sum(c['status'] == status for c in visible) for status in STATUSES}
    status = next((s for s in STATUSES[:3] if counts[s]), 'OK')
    if status == 'OK' and (not report['complete'] or report.get('errors')):
        status = 'UNKNOWN'
    collection = report.get('collection') or {}
    evidence = collection.get('fundingEvidence') or {}
    diagnostics = report.get('diagnostics') or {}
    safe_evidence = {k: evidence.get(k) for k in ('known', 'evaluatedAt', 'maxAgeSeconds', 'reasons')} if evidence else None
    if safe_evidence is not None:
        safe_evidence.update({key: {k: (evidence.get(key) or {}).get(k) for k in ('observedAt', 'ageSeconds')}
                              for key in ('positions', 'slices')})
    safe_diagnostics = {'completedAt': diagnostics.get('completedAt'), 'sources': {
        name: [{k: attempt.get(k) for k in ('startedAt', 'completedAt', 'durationMs', 'result', 'observedAt', 'ageSeconds', 'stages')}
               for attempt in attempts if isinstance(attempt, dict)]
        for name, attempts in (diagnostics.get('sources') or {}).items() if isinstance(attempts, list)}} if diagnostics else None
    floating = collection.get('fundingApplicability')
    return {'fundingEvidence': clean(safe_evidence), 'diagnostics': clean(safe_diagnostics),
            'fundingApplicability': clean([{k: row.get(k) for k in ('symbol', 'side', 'qty')} for row in floating]) if isinstance(floating, list) else None,
            'status': status, 'observedAt': stamp, 'complete': report['complete'], 'counts': counts,
            'errors': {key: 'Read failed or stale' for key in (report.get('errors') or {})}, 'checks': visible}


def carry_equity(report):
    if not report.get('complete') or report.get('errors'):
        return None
    values = {}
    for check in report.get('checks', []):
        for key in ('gate.equity_usd', 'boros.equity_usd'):
            metric = check.get('metrics', {}).get(key)
            if metric is not None:
                values[key] = metric
    if set(values) != {'gate.equity_usd', 'boros.equity_usd'}:
        return None
    amounts = []
    for metric in values.values():
        value = metric.get('value')
        if metric.get('complete') is not True or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            return None
        amounts.append(value)
    total = sum(amounts)
    return total if math.isfinite(total) and total > 0 else None


def run_carry(report, risk_code):
    equity = carry_equity(report)
    command = ['yarn', '-s', 'attribute:carry']
    if equity is None:
        print('收益归因权益不可用；以下仅报绝对收益，不计算权益年化。')
    else:
        command += ['--equity', repr(equity)]
    try:
        result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=False)
    except OSError:
        print('收益归因查询失败（无法启动归因命令）；上方风险快照仍然有效。')
        return 1
    if result.stdout:
        print(result.stdout, end='')
    if result.returncode not in (0, 2):
        print('收益归因查询失败；不要将其部分输出当作当前收益结论。')
        return 1
    return 2 if risk_code == 2 or result.returncode == 2 else 0


def markdown(report, include_diagnostics=False):
    stamp = report.get('observedAt')
    when = dt.datetime.fromtimestamp(stamp, dt.timezone(dt.timedelta(hours=8))).isoformat(timespec='seconds') if stamp else 'UNKNOWN'
    lines = [f"风险总结：**{report['status']}**", f'快照时间：{when}（台北时间）']
    if not report.get('counts'):
        return '\n\n'.join(lines + [report['reason'], '数据不可验证，不能判断当前持仓安全。'])
    lines += [' · '.join(f'{s} {n}' for s, n in report['counts'].items()),
              f"数据覆盖：{'完整' if report['complete'] else '不完整'}。"]
    if report.get('diagnostics'):
        diagnostics = report['diagnostics']
        if include_diagnostics:
            lines += [f"采集完成时间：{diagnostics.get('completedAt')}（Unix秒）。"]
        for name, attempts in diagnostics.get('sources', {}).items():
            visible = attempts if include_diagnostics else [a for a in attempts if a.get('result') != 'ok']
            lines += [f"来源 {name}：{a.get('durationMs')}ms / {a.get('result')} / 最终年龄 {a.get('ageSeconds')}s"
                      + (f"（分段 {', '.join(f'{k} {v}ms' for k, v in a['stages'].items())}）" if isinstance(a.get('stages'), dict) else '') + '。'
                      for a in visible]
    if report.get('fundingEvidence'):
        evidence = report['fundingEvidence']
        lines += [f"资金归属证据：{'已核验' if evidence.get('known') else 'UNKNOWN'}；最终年龄 positions={evidence.get('positions', {}).get('ageSeconds')}s、slices={evidence.get('slices', {}).get('ageSeconds')}s。"]
        if evidence.get('reasons'):
            lines += ['归属拒绝原因：' + '；'.join(evidence['reasons'])]
    if report['errors']:
        lines += ['读取失败或过期的来源：' + '、'.join(report['errors'])]
    rows = ['| 指标 | 当前值 | 判定 |', '|---|---:|---|']
    for check in report['checks']:
        for key, metric in check['metrics'].items():
            if key not in KEY_METRICS:
                continue
            value = metric['value']
            if metric.get('applicability') == 'NA':
                shown = 'NA'
            elif value is None:
                shown = 'UNKNOWN'
            elif isinstance(value, (int, float)) and not isinstance(value, bool):
                shown = f'{value:.6g}'
            else:
                shown = str(value)
            rows.append(f"| {KEY_METRICS[key]} | {shown} {metric.get('unit') or ''} | {check['status']} |")
            for detail in metric.get('details') or []:
                detail_value = detail.get('value')
                detail_shown = 'UNKNOWN' if detail_value is None else f'{detail_value:+.6g}' if isinstance(detail_value, (int, float)) and not isinstance(detail_value, bool) else str(detail_value)
                detail_label = detail.get('label', '')
                if key == 'hedge.maturity_match' and detail.get('reason'):
                    detail_label += f"（{detail['reason']}）"
                rows.append(f"| ↳ {detail_label} | {detail_shown} {detail.get('unit', '')} | {check['status']} |")
    lines.append('\n'.join(rows))
    attention = [c for c in report['checks'] if c['status'] in STATUSES[:3]]
    for check in attention:
        lines.append(f"- **{check['status']} {check['label']}**：{check['reason']}；建议：{check['recommendedAction']}")
    if not attention and report['status'] == 'OK':
        lines.append('当前共享风险判定未触发预警；这不是未来风险保证。')
    operational = [c for c in report['checks'] if c['id'] in ('service.http_ok', 'monitor.heartbeat_age_s', 'notify.last_success_at')]
    lines.append('服务与通知：' + '；'.join(f"{c['label']} {c['status']}" for c in operational))
    paused = [c for c in report['checks'] if c['status'] == 'PAUSED']
    if paused:
        lines.append('暂停检查：' + '、'.join(c['label'] for c in paused) + '；暂停不等于已通过。')
    lines.append('Telegram OK 表示已确认送达历史与最新采集状态有效，不是当前通道连通性探测。本次仅查询，未调整仓位或发送消息。')
    return '\n\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', default=str(DEFAULT_CONFIG))
    output = parser.add_mutually_exclusive_group()
    output.add_argument('--json', action='store_true', help='Print a sanitized report instead of Markdown')
    output.add_argument('--carry', action='store_true', help='Also run carry attribution using equity from this report')
    parser.add_argument('--diagnostics', action='store_true', help='Include successful per-source collection diagnostics')
    args = parser.parse_args(argv)
    try:
        report = sanitize(collect(args.config))
        code = 0 if report['status'] == 'OK' else 2
    except Exception as exc:
        report = {'status': 'UNKNOWN', 'observedAt': None, 'complete': False, 'counts': None,
                  'checks': [], 'reason': f'风险查询失败（{type(exc).__name__}）；检查终端、配置及本机访问权限。'}
        code = 1
    print(json.dumps(report, ensure_ascii=False, allow_nan=False) if args.json else markdown(report, args.diagnostics))
    return run_carry(report, code) if args.carry and code != 1 else code


if __name__ == '__main__':
    sys.exit(main())
