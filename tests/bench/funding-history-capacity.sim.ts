/**
 * Ticket 08 capacity acceptance, offline: 20 coins × 9 venues through one
 * simulated day (144 ten-minute rounds) of the production refresher, on fake
 * venues that page and settle like the real ones. Writes the report the ticket
 * asks for to .scratch/funding-history-records/capacity-<simulated day>.md.
 *
 * Run: yarn sim:funding  (vitest project `sim`; not part of `yarn verify`)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CAPACITY_VENUES, DAY, HOUR, simulate, type CapacityResult, type RoundCapture } from '../helpers/funding-capacity';
import { HISTORY_BUDGET, VENUE_SPACING_MS } from '../../src/core/funding/history-collector';

/** The 20 coins are a capacity assertion only: they never enter FUNDING_ASSETS or the page. */
const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'ADA', 'AVAX', 'LINK', 'DOT',
  'LTC', 'BCH', 'TRX', 'SUI', 'TON', 'ARB', 'OP', 'ATOM', 'NEAR', 'APT'];
/** A simulated Monday 00:01 UTC: rounds run at every HH:01/HH:11/... like production's offset. */
const START = Date.UTC(2026, 10, 5, 0, 1);
const ROUNDS = 144;
/** One settlement OKX withholds for an hour: the collector must find the gap and refill it. */
const DROPS = [{ venue: 'OKX', contractId: 'BTC', at: START + 8 * HOUR - 60_000, until: START + 9 * HOUR }];
/** How long a full rolling review takes at one segment per 12 hours, by segment length. */
const REVIEW_DAYS = { default: 2.5, DERIBIT: 7, LIGHTER: 7 };

const clock = (at: number) => new Date(at).toISOString().slice(11, 16);
const seconds = (ms: number) => `${(ms / 1_000).toFixed(1)}s`;
const max = (values: number[]) => Math.max(...values);

function roundVenues(round: RoundCapture): string {
  return Object.entries(round.venues)
    .filter(([, tally]) => tally.requests > 0)
    .map(([venue, tally]) => `${venue} ${tally.requests}${tally.stopped ? `（${tally.stopped}）` : ''}`)
    .join(' · ');
}

function render(result: CapacityResult): string {
  const day = new Date(START).toISOString().slice(0, 10);
  const rounds = result.rounds;
  const steady = rounds.filter((round) => round.steady);
  const stops = rounds.filter((round) => Object.values(round.venues).some((venue) => venue.stopped));
  const cutoff = rounds.at(-1)!.cutoff;
  const tightest = steady.reduce((worst, round) => (round.requests > worst.requests ? round : worst), steady[0]!);
  const total = (venue: string) => rounds.reduce((sum, round) => sum + (round.venues[venue]?.requests ?? 0), 0);
  const allRequests = rounds.reduce((sum, round) => sum + round.requests, 0);
  /** Every leg's first complete time, grouped: the same clock time for a whole group of coins. */
  const completions = (venue: string) => {
    const groups = new Map<string, string[]>();
    for (const leg of result.legs.filter((item) => item.venue === venue)) {
      const at = leg.completeAt === null ? '未完成' : clock(leg.completeAt);
      groups.set(at, [...(groups.get(at) ?? []), leg.contractId]);
    }
    return [...groups].map(([at, coins]) => `${at}（${coins.length === COINS.length ? '全部' : coins.join('、')}）`).join(' · ');
  };
  const reviewDepth = (venue: string) => {
    const ends = result.legs.filter((leg) => leg.venue === venue).map((leg) => leg.reviewed)
      .filter((at): at is number => at !== null);
    return ends.length ? `${((cutoff - ends.reduce((sum, at) => sum + at, 0) / ends.length) / DAY).toFixed(1)} 天` : '—';
  };
  const reviewShare = (venue: string) => {
    const ends = result.legs.filter((leg) => leg.venue === venue).map((leg) => leg.reviewed)
      .filter((at): at is number => at !== null);
    return ends.length ? `${((100 * (cutoff - ends.reduce((sum, at) => sum + at, 0) / ends.length) / (365 * DAY))).toFixed(1)}%` : '—';
  };
  const spread = (venue: string) => CAPACITY_VENUES.find((item) => item.venue === venue)?.maxSegmentDays;
  return [
    `# 容量验收模拟 ${day}`,
    '',
    `工单：[08：容量验收模拟](issues/08-capacity-simulation.md)。离线运行 \`yarn sim:funding\`（\`tests/bench/funding-history-capacity.sim.ts\`，vitest 项目 \`sim\`，不进入 \`yarn verify\`）。`,
    '',
    `- 规模：${COINS.length} 币 × ${CAPACITY_VENUES.length} 场所 = ${result.legs.length} 条腿；1 天 × ${rounds.length} 轮（每轮 10 分钟，首轮 ${clock(START)} UTC）。`,
    `- 场所：${CAPACITY_VENUES.map((venue) => `${venue.venue} ${venue.everyHours}h / 每页 ${venue.limit} 行`).join('、')}。`,
    '- 起点：冷启动（无缓存），每条腿有 400 天历史、365 天回填下限；OKX/BTC 08:00 的结算被扣留到 09:00，制造一个缺口。',
    `- 额度：全局 ${HISTORY_BUDGET.globalRequests}、每场所 ${HISTORY_BUDGET.venueRequests}、期限 ${HISTORY_BUDGET.deadlineMs / 60_000} 分钟、每场所并发 ${HISTORY_BUDGET.venueConcurrency}、真实请求间隔（${CAPACITY_VENUES.map((venue) => `${venue.venue} ${VENUE_SPACING_MS[venue.venue] ?? 1_000}ms`).join('、')}）。`,
    `- 断言：${result.violations.length ? `未通过 —— ${result.violations.join('；')}` : '全部通过（无违规）'}；整轮模拟耗时约 ${(result.elapsedMs / 1_000).toFixed(0)}s（真实时钟）。`,
    '',
    '## 结论',
    '',
    `- 单轮最多 ${max(rounds.map((round) => round.requests))} 次请求（额度 ${HISTORY_BUDGET.globalRequests}）、单轮最长 ${seconds(max(rounds.map((round) => round.durationMs)))}。没有任何请求在期限后开始；收尾最多再等一次请求（超时 ${HISTORY_BUDGET.timeoutMs / 1_000}s + 抖动 ${HISTORY_BUDGET.retryJitterMs[1] / 1_000}s）。`,
    `- 稳态（第 ${result.steadyRound} 轮起，回填与缺口都已处理）：单轮最多 ${max(steady.map((round) => round.requests))} 次请求（最紧的是 ${clock(tightest.at)}，占额度 ${((100 * tightest.requests) / HISTORY_BUDGET.globalRequests).toFixed(0)}%）、最长 ${seconds(max(steady.map((round) => round.durationMs)))}（占期限 ${((100 * max(steady.map((round) => round.durationMs))) / HISTORY_BUDGET.deadlineMs).toFixed(0)}%），没有一轮被额度或期限截断。`,
    `- 增量读取：一轮内到期的 ${rounds.reduce((sum, round) => sum + round.due, 0)} 次读取全部落地，从未被挤掉（\`missedIncremental\` 全空）。`,
    `- 截断只发生在冷启动回填：第 ${stops.map((round) => round.index).join('、')} 轮被截断，下一轮接着读；${result.legs.filter((leg) => leg.completeAt !== null).length}/${result.legs.length} 条腿的 365 天窗口在当天补齐（最晚 ${clock(max(result.legs.filter((leg) => leg.completeAt !== null).map((leg) => leg.completeAt!)))}）。`,
    '- 长窗口：一旦 365 天被证明，之后每一轮快照都保留它，从未退回 UNKNOWN；被扣留的结算让 OKX/BTC 在 08:01–09:01 显示 `partial`（缺口），补齐后恢复 `complete`。',
    `- 每小时抽样的 365 天配对（${CAPACITY_VENUES.length - 1} 个场所对 BINANCE）在稳态下全部 \`complete\`、\`fresh\`、\`historyEligible\`；只有缺口未补的那一小时是 \`partial\`。`,
    '- 未调整任何调度参数：轮转步长、复核频率、退避上限、请求额度与期限都保持原值。',
    '',
    '## 每轮请求数',
    '',
    '`时间` 是该轮开始的模拟时刻（UTC）；括号内是场所停止原因。请求数为 0 的轮次只推进截止点，不发请求。',
    '',
    '| 轮 | 时间 | 请求 | 耗时 | 场所 |',
    '|---|---|---|---|---|',
    ...rounds.map((round) => `| ${round.index} | ${clock(round.at)} | ${round.requests} | ${round.requests ? seconds(round.durationMs) : '—'} | ${roundVenues(round)} |`),
    '',
    '## 逐场所请求量',
    '',
    `一天共 ${allRequests} 次请求。`,
    '',
    '| 场所 | 请求 | 占比 | 说明 |',
    '|---|---|---|---|',
    ...CAPACITY_VENUES.map((venue) => `| ${venue.venue} | ${total(venue.venue)} | ${((100 * total(venue.venue)) / allRequests).toFixed(0)}% | ${venue.maxSegmentDays ? '每小时 20 次增量；冷启动 13 段/腿' : `${venue.everyHours}h 结算：每天 ${24 / venue.everyHours} 次增量/腿；冷启动按 7/30/90/180/365 天切段`} |`),
    '',
    '## 各腿 365 天窗口首次完整',
    '',
    '"首次完整" 指该腿记录覆盖 365 天、且窗口内没有缺口的第一个快照。同一时刻补齐的腿合并显示；冷启动时 8 小时场所先完成，1 小时场所（Hyperliquid、Kraken、Deribit、Lighter）页数或限额不同，完成时间随之错开。',
    '',
    '| 场所 | 首次完整（该时刻补齐的币） |',
    '|---|---|',
    ...CAPACITY_VENUES.map((venue) => `| ${venue.venue} | ${completions(venue.venue)} |`),
    '',
    '## 滚动复核的覆盖进度',
    '',
    '复核每 12 小时把该腿的游标往前推一个分段，分段边界跟着 7/30/90/180/365 天窗口走（Lighter 另有 30 天上限）。进度取决于分段边界，而不是请求额度。复核时钟从每腿第一次读取开始，所以这 24 小时里每腿只赶上 12:01 的那一次，推进的正好是第一段（7 天）；按每 12 小时一段算，一年 5 段在 2.5 天内走完（Lighter 约 7 天）。',
    '',
    '| 场所 | 一天后复核到 | 约占一年 | 一年复核一遍约需 |',
    '|---|---|---|---|',
    ...CAPACITY_VENUES.map((venue) => `| ${venue.venue} | ${reviewDepth(venue.venue)} | ${reviewShare(venue.venue)} | ${REVIEW_DAYS[venue.venue as keyof typeof REVIEW_DAYS] ?? REVIEW_DAYS.default} 天${spread(venue.venue) ? '（30 天分段）' : '（按窗口边界分段）'} |`),
    '',
    '## 模拟的取与舍',
    '',
    '- 假场所只实现 `page()`/`context()`，行格式与分页上限沿用真实适配器，结算落在 1h/4h/8h 的 UTC 整点网格上；随机源固定为 0（没有重试抖动）。',
    '- Gate 与 OKX 的官方归档在真实适配器里另有 overlap 校验与逐月分页请求；这里按每页一次请求计，冷启动轮次的归档请求量因此偏低。90/180 天以内的增量与复核读取走 REST，不受影响。',
    '- 场所 `context()` 的文档与合约读取（Hyperliquid 文档每 5 分钟一次、Lighter 的 orderBooks 每小时一次）没有计入，合计约每小时 2 次，远小于每轮余额。',
    '- 时间是模拟时钟，页面请求立即返回：轮次耗时只反映额度、期限与请求间隔，不含真实网络延迟，也不影响容量结论。',
    '',
  ].join('\n');
}

it('reports one simulated day of 20 coins across nine venues inside the caps', async () => {
  vi.useFakeTimers({ now: START });
  try {
    const result = await simulate({ coins: COINS, start: START, rounds: ROUNDS, sampleEvery: 6, drops: DROPS });
    expect(result.violations).toEqual([]);
    expect(result.legs.filter((leg) => leg.completeAt === null)).toEqual([]);
    // Outside the hour a venue withheld a settlement, every sampled 365-day pair is whole.
    const settled = Math.max(...result.legs.map((leg) => leg.completeRound!));
    const gapOpen = (at: number) => DROPS.some((drop) => at >= drop.at && at < drop.until);
    const late = result.samples.filter((sample) => sample.index > settled && !gapOpen(sample.at)
      && (sample.coverage !== 'complete' || !sample.fresh || !sample.eligible));
    expect(late).toEqual([]);
    const dir = path.join('.scratch', 'funding-history-records');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `capacity-${new Date(START).toISOString().slice(0, 10)}.md`), render(result), 'utf8');
  } finally {
    vi.useRealTimers();
  }
}, 900_000);
