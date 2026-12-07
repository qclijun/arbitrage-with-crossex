import type { PeriodReport } from './attribute_period_core';

const fmt = (n: number, digits = 2) => (n >= 0 ? '+' : '') + n.toFixed(digits);
const fmt4 = (n: number) => fmt(n, 4);
const fmtOpt = (n: number | null, digits = 2) => (n === null ? '未知' : fmt(n, digits));
const pct = (n: number | null) => (n === null ? '未知' : `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)}%`);
const bps = (n: number | null) => (n === null ? '—' : `${n >= 0 ? '+' : ''}${n.toFixed(1)} bps`);
const money = (n: number | null) => (n === null ? '未知' : n.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ','));

const stamp = (sec: number) =>
  new Date(sec * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Taipei', hour12: false });

const widthOf = (text: string) =>
  [...text].reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1), 0);
const padTo = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - widthOf(text)));
const padL = (text: string, width: number) => ' '.repeat(Math.max(0, width - widthOf(text))) + text;

function fmtTriple(a: number, b: number | null, c: number): string {
  return `${fmt(a)} / ${b === null ? '—' : fmt(b)} / ${fmt(c)}`;
}

const SECTION_NUMS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const;

/** Render a concise, CJK-aligned Chinese period attribution report. */
export function formatPeriodReport(r: PeriodReport): string {
  const out: string[] = [];
  let secIdx = 0;
  const heading = (title: string) => `\n【${SECTION_NUMS[secIdx++] ?? String(secIdx)}、${title}】`;
  out.push(`期间收益归因  ${stamp(r.fromSec)} → ${stamp(r.toSec)}（台北，${r.days.toFixed(2)} 天 / ${r.hours.toFixed(0)}h）· 快照 ${stamp(r.observedAt)}`);
  out.push(
    `现货参考价（期初→期末→现价）：ETH ${r.prices.start.ETH ?? '未知'} → ${r.prices.end.ETH ?? '未知'} → ${r.prices.now.ETH}`
    + ` · BTC ${r.prices.start.BTC ?? '未知'} → ${r.prices.end.BTC ?? '未知'} → ${r.prices.now.BTC}`,
  );

  // 1. Core realized carry
  out.push(heading('已实现息差汇总（资金费 vs Boros 结算）'));
  const venues = r.funding.byVenue.map((f) => `${f.venue} ${fmt(f.usd)}`).join(' / ') || '无';
  const borosPools = r.boros.pools
    .map((p) => `${p.pool.replace(' cross', '')} ${p.native >= 0 ? '+' : ''}${p.native.toFixed(6)} (${fmt(p.usdAtTime)})`)
    .join(' / ') || '无';
  const feeVenues = r.tradingFee.byVenue.map((f) => `${f.venue} ${fmt(f.usd)}`).join(' / ') || '无';
  const intVenues = r.interest.byVenue.map((f) => `${f.venue} ${fmt(f.usd)}`).join(' / ') || '无';

  out.push(`  资金费：       ${padL(fmt4(r.funding.usd), 10)} USD（${venues}）`);
  out.push(`  Boros 结算：   ${padL(fmt4(r.boros.usdAtTime), 10)} USD（结算时价；期末价 ${fmt4(r.boros.usdAtEnd)} / 现价 ${fmt4(r.boros.usdAtNow)}）· ${borosPools}`);
  out.push(`  毛净收益：     ${padL(fmt4(r.netExclFeesUsd), 10)} USD`);
  out.push(`  交易手续费：   ${padL(fmt4(r.tradingFee.usd), 10)} USD（${feeVenues}）`);
  out.push(`  借款利息：     ${padL(fmt4(r.interest.usd), 10)} USD（${intVenues}）`);
  out.push(`  扣费后净收益： ${padL(fmt4(r.netInclFeesUsd), 10)} USD（日均 ${fmt4(r.perDayUsd)} · 舍入误差 ${r.roundingErrorUsd.toFixed(4)}）`);
  const eqLine = [
    `月/期均加权权益 ${money(r.equity.avgTotalUsd)} → 年化 ${pct(r.equity.annualizedOnAvgEquity)}`,
    `期末权益 ${money(r.equity.endTotalUsd)} → 年化 ${pct(r.equity.annualizedOnEndEquity)}`,
    ...(r.equity.overrideUsd !== null ? [`指定权益 ${money(r.equity.overrideUsd)} → 年化 ${pct(r.equity.annualizedOnOverrideEquity)}`] : []),
  ].join(' · ');
  out.push(`  折权益年化：   ${eqLine}`);
  if (r.excludedTransfers > 0) out.push(`  已排除本金划转：${r.excludedTransfers} 笔`);

  // 2. Coin x Strategy
  out.push(heading('币种 × 策略拆解（逐笔还原仓位与切片，不含账户利息）'));
  out.push(`  ${padTo('币种', 8)}${padTo('固定利差 (资金费/Boros/净)', 30)}浮动利差 (资金费/费用/净)`);
  for (const row of r.byStrategy) {
    const fixedStr = row.fixed ? fmtTriple(row.fixed.fundingUsd, row.fixed.borosUsd, row.fixed.netUsd) : '—';
    const floatStr = row.floating ? fmtTriple(row.floating.fundingUsd, row.floating.feeUsd, row.floating.netUsd) : '—';
    out.push(`  ${padTo(row.base, 8)}${padTo(fixedStr, 30)}${floatStr}`);
  }
  if (r.strategyUnplaced) {
    const u = r.strategyUnplaced;
    out.push(`  ${padTo('未归类', 8)}${fmtTriple(u.fundingUsd, u.borosUsd, u.netUsd)}（费用 ${fmt(u.feeUsd)}）`);
  }
  const tf = r.strategyTotals.fixed;
  const tl = r.strategyTotals.floating;
  out.push(`  ${padTo('小计', 8)}${padTo(fmtTriple(tf.fundingUsd, tf.borosUsd, tf.netUsd), 30)}${fmtTriple(tl.fundingUsd, tl.feeUsd, tl.netUsd)}`);

  // 3. Weekly
  if (r.weekly.length > 0) {
    out.push(heading('按周演变'));
    out.push(`  ${padTo('周期', 18)}${padL('资金费', 8)}${padL('Boros', 8)}${padL('毛净', 8)}${padL('手续费', 8)}${padL('利息', 8)}${padL('净收益', 8)}${padL('日均', 8)}`);
    for (const w of r.weekly) {
      out.push(
        `  ${padTo(w.label, 18)}${padL(fmt(w.fundingUsd), 8)}${padL(fmt(w.borosUsd), 8)}${padL(fmt(w.grossUsd), 8)}`
        + `${padL(fmt(w.feeUsd), 8)}${padL(fmt(w.interestUsd), 8)}${padL(fmt(w.netUsd), 8)}${padL(fmt(w.perDayUsd), 8)}`,
      );
    }
  }

  // 4. Execution basis & transfer friction
  out.push(heading('开平仓基差与调仓摩擦'));
  for (const c of r.execution.byCoin) {
    const basisTxt = c.balanced ? `${fmt(c.basisUsd ?? 0)} (${bps(c.basisBps)})` : '非中性跳过';
    out.push(
      `  ${padTo(c.coin, 6)} 买名义 ${padL(c.buyNotionalUsd.toFixed(0), 7)} / 卖名义 ${padL(c.sellNotionalUsd.toFixed(0), 7)}`
      + ` · 费用 ${padL(fmt(c.feeUsd), 7)} · 基差 ${basisTxt}`,
    );
  }
  const fxDetail = r.execution.fxByVenue.map((x) => `${x.venue} ${fmt(x.usd)}`).join(' / ') || '无';
  out.push(
    `  开平仓基差合计：${fmtOpt(r.execution.totalTradeBasisUsd)} USD`
    + (r.execution.unbalancedCoins.length > 0 ? `（非中性跳过：${r.execution.unbalancedCoins.join(', ')}）` : '')
    + ` · 换汇价差 ${fmt(r.execution.fxSpreadUsd)}（${fxDetail}）· 内部提币费 ${fmt(r.execution.internalBridgeFeesUsd)}`,
  );
  if (Math.abs(r.execution.closeRealizedPnlUsd) > 0.005) {
    out.push(`  平仓账面实现盈亏：${fmt(r.execution.closeRealizedPnlUsd)} USD（已由残余持仓 UPNL 反向抵消，不计入策略收益）`);
  }

  // 5. Equity bridge
  out.push(heading('全口径账户净值桥接'));
  const cx = r.bridge.crossEx;
  out.push(
    `  CrossEx 现金：期初 ${cx.startCashUsd.toFixed(2)} + 净转入 ${fmt(r.execution.externalDepositsCreditedUsd)}`
    + ` + 息差 ${fmt(r.funding.usd + r.tradingFee.usd + r.interest.usd)} + 换汇/内部费 ${fmt(r.execution.fxSpreadUsd + r.execution.internalBridgeFeesUsd)}`
    + ` + 平仓实现 ${fmt(r.execution.closeRealizedPnlUsd)} = 期末 ${cx.endCashUsd.toFixed(2)}（校验残差 ${fmt4(cx.cashBridgeResidualUsd)}）`,
  );
  if (cx.startEntryBasisUsd !== null && cx.endEntryBasisUsd !== null) {
    out.push(`  CrossEx 锁定基差：期初 ${fmt(cx.startEntryBasisUsd)} → 期末 ${fmt(cx.endEntryBasisUsd)}`);
  }
  if (r.bridge.boros) {
    const b = r.bridge.boros;
    out.push(
      `  Boros 抵押品（假设无充提，不含利率估值 UPNL）：期初 ${b.startUsd.toFixed(2)} → 期末 ${b.endUsd.toFixed(2)}`
      + `（结算@期末价 ${fmt(r.boros.usdAtEnd)} + 币价 MTM ${fmt(b.collateralPriceMtmUsd)}）`,
    );
  }
  out.push(
    `  三层收益：核心已实现息差 ${fmt(r.netInclFeesUsd)} · 策略经济净收益 ${fmtOpt(r.bridge.economicNetUsd)}`
    + ` · 含 Boros 抵押品跌涨全口径 ${fmtOpt(r.bridge.fullUsdChangeInclBorosMtm)}`,
  );

  for (const g of r.gaps) out.push(`⚠ ${g}`);
  return out.join('\n');
}
