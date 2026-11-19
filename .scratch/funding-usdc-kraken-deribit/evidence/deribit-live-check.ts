/** Read-only live check of the ticket 05 Deribit wiring (public endpoints only).
 * Run from the repo root: yarn -s tsx .scratch/funding-usdc-kraken-deribit/evidence/deribit-live-check.ts */
import { FUNDING_FEEDS } from '../../../src/core/funding/feeds';
import { createOfficialFundingCatalog } from '../../../src/core/funding/official-catalog';

const rule = (symbol: string) => ({ symbol, exchangeType: 'DERIBIT', businessType: 'FUTURE', state: 'live', delistTime: '0' });
void (async () => {
const catalog = createOfficialFundingCatalog({ rules: async () =>
  ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'].map((c) => rule(`DERIBIT_FUTURE_${c}_USDC`)) });
const { listings, rejected } = await catalog.contracts();
console.log('listings', listings.map((l) => [l.symbol, l.contractId, l.underlying?.id, l.rateBasis?.id]));
console.log('rejected', rejected);
for (const r of await FUNDING_FEEDS.DERIBIT!()) console.log('rate', r.contractId, r.rateText, `${r.intervalHours}h`, 'mark', r.markPrice);
})();
