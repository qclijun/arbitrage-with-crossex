// Read-only: real Kraken public instruments + saved public CrossEx rules -> mapping for the five assets.
import { readFileSync } from 'node:fs';
const root = process.argv[2]!;
const { readOfficialInstruments } = await import(`${root}/src/core/funding/official-instruments.ts`);
const { createOfficialPublicReader } = await import(`${root}/src/core/funding/official-public.ts`);
const { mapFundingContracts } = await import(`${root}/src/core/funding/contract-identity.ts`);
const { parseKraken } = await import(`${root}/src/core/funding/feeds.ts`);
const rules = (JSON.parse(readFileSync(process.argv[3]!, 'utf8')) as any[])
  .filter((r) => r.exchange_type === 'KRAKEN')
  .map((r) => ({ symbol: r.symbol, exchangeType: r.exchange_type, businessType: r.business_type, state: r.state, delistTime: r.delist_time }));
const native = await readOfficialInstruments('KRAKEN', createOfficialPublicReader());
const { listings, rejected } = mapFundingContracts(rules, native);
console.log('native', native.length, 'live', native.filter((n: any) => n.live).length, 'rules', rules.length);
console.log('listings', listings.map((l: any) => `${l.symbol}->${l.contractId} ${l.underlying?.id} ${l.rateBasis?.id}`));
console.log('rejected', rejected.length, [...new Set(rejected.map((r: any) => r.reason))]);
const rates = parseKraken(JSON.parse(readFileSync(process.argv[4]!, 'utf8')));
console.log('rates', rates.filter((r: any) => listings.some((l: any) => l.contractId === r.contractId)).map((r: any) => `${r.contractId} ${r.rateText}/${r.intervalHours}h`));
