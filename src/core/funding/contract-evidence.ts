/** Exact reviewed products. Schema/ticker matches alone are never asset proof. */
interface EconomicProof { id: string; name: string; asset: string; product: string; }
const BINANCE_SPEC = 'https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Exchange-Information';
const OKX_SPEC = 'https://www.okx.com/docs-v5/en/#public-data-rest-api-get-instruments';
const HL_SPEC = 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/contract-specifications';
const BYBIT_SPEC = 'https://www.bybit.com/en/learn/trading/trade-usdt-perpetual-futures';
const GATE_SPEC = 'https://www.gate.com/help/futures/perpetual/22147/calculation-of-position-value';
const LIGHTER_SPEC = 'https://docs.lighter.xyz/trading/contract-specifications';
const KRAKEN_SPEC = 'https://support.kraken.com/articles/4844359082772-linear-multi-collateral-derivatives-contract-specifications';
const ASTER_ASSET = 'https://fapi.asterdex.com/fapi/v3/exchangeInfo';
const ASTER_SPEC = 'https://docs.asterdex.com/trading/perpetuals/fees-and-specs/mark-price-1';
// Deribit's currency list names each asset (currency_long) under the same UUID as the instrument's base_currency_uuid.
const DERIBIT_ASSET = 'https://www.deribit.com/api/v2/public/get_currencies';
const DERIBIT_SPEC = 'https://support.deribit.com/hc/en-us/articles/31424969384605-Linear-Perpetual';
// Reviewed 2026-10-30. Each exact product needs BOTH a venue economic-asset
// reference (named underlying, linked to its project) and product/unit
// evidence corroborated with today's native instrument description.
const ECONOMIC_PROOFS: Record<string, EconomicProof> = {
  // Native HyperCore only: one unit of the underlying spot asset, USDC settlement.
  'HYPERLIQUID:BTC': { id: 'BTC', name: 'Bitcoin', asset: 'https://app.hyperliquid.xyz/trade/BTC', product: HL_SPEC },
  'HYPERLIQUID:ETH': { id: 'ETH', name: 'Ethereum', asset: 'https://app.hyperliquid.xyz/trade/ETH', product: HL_SPEC },
  'BINANCE:BTCUSDT': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.binance.com/en/price/bitcoin', product: BINANCE_SPEC },
  'BINANCE:ETHUSDT': { id: 'ETH', name: 'Ethereum', asset: 'https://www.binance.com/en/price/ethereum', product: BINANCE_SPEC },
  'OKX:BTC-USDT-SWAP': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.okx.com/price/bitcoin-btc', product: 'https://www.okx.com/en-au/help/i-perpetual-swaps' },
  'OKX:ETH-USDT-SWAP': { id: 'ETH', name: 'Ethereum', asset: 'https://www.okx.com/price/ethereum-eth', product: OKX_SPEC },
  'BYBIT:BTCUSDT': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.bybit.com/en/coin-price/bitcoin/', product: BYBIT_SPEC },
  'BYBIT:ETHUSDT': { id: 'ETH', name: 'Ethereum', asset: 'https://www.bybit.com/en/coin-price/ethereum/', product: BYBIT_SPEC },
  // Reviewed 2026-11-01. Lighter names the asset on the trade page's Details tab.
  'GATE:BTC_USDT': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.gate.com/price/bitcoin-btc', product: GATE_SPEC },
  'GATE:ETH_USDT': { id: 'ETH', name: 'Ethereum', asset: 'https://www.gate.com/price/ethereum-eth', product: GATE_SPEC },
  'LIGHTER:BTC': { id: 'BTC', name: 'Bitcoin', asset: 'https://app.lighter.xyz/trade/BTC', product: LIGHTER_SPEC },
  'LIGHTER:ETH': { id: 'ETH', name: 'Ethereum', asset: 'https://app.lighter.xyz/trade/ETH', product: LIGHTER_SPEC },
  // Reviewed 2026-11-06: exact native products; no wrapped, multiplier or HIP-3 aliases.
  'BINANCE:SOLUSDT': { id: 'SOL', name: 'Solana', asset: 'https://www.binance.com/en/price/solana', product: BINANCE_SPEC },
  'BYBIT:SOLUSDT': { id: 'SOL', name: 'Solana', asset: 'https://www.bybit.com/en/coin-price/solana/', product: BYBIT_SPEC },
  'OKX:SOL-USDT-SWAP': { id: 'SOL', name: 'Solana', asset: 'https://www.okx.com/price/solana-sol', product: OKX_SPEC },
  'GATE:SOL_USDT': { id: 'SOL', name: 'Solana', asset: 'https://www.gate.com/price/solana-sol', product: GATE_SPEC },
  'HYPERLIQUID:SOL': { id: 'SOL', name: 'Solana', asset: 'https://app.hyperliquid.xyz/trade/SOL', product: HL_SPEC },
  'LIGHTER:SOL': { id: 'SOL', name: 'Solana', asset: 'https://app.lighter.xyz/trade/SOL', product: LIGHTER_SPEC },
  'BINANCE:XRPUSDT': { id: 'XRP', name: 'XRP', asset: 'https://www.binance.com/en/price/xrp', product: BINANCE_SPEC },
  'BYBIT:XRPUSDT': { id: 'XRP', name: 'XRP', asset: 'https://www.bybit.com/en/coin-price/ripple/', product: BYBIT_SPEC },
  'OKX:XRP-USDT-SWAP': { id: 'XRP', name: 'XRP', asset: 'https://www.okx.com/price/xrp-xrp', product: OKX_SPEC },
  'GATE:XRP_USDT': { id: 'XRP', name: 'XRP', asset: 'https://www.gate.com/price/xrp-xrp', product: GATE_SPEC },
  'HYPERLIQUID:XRP': { id: 'XRP', name: 'XRP', asset: 'https://app.hyperliquid.xyz/trade/XRP', product: HL_SPEC },
  'LIGHTER:XRP': { id: 'XRP', name: 'XRP', asset: 'https://app.lighter.xyz/trade/XRP', product: LIGHTER_SPEC },
  'BINANCE:DOGEUSDT': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.binance.com/en/price/dogecoin', product: BINANCE_SPEC },
  'BYBIT:DOGEUSDT': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.bybit.com/en/coin-price/dogecoin/', product: BYBIT_SPEC },
  'OKX:DOGE-USDT-SWAP': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.okx.com/price/dogecoin-doge', product: OKX_SPEC },
  'GATE:DOGE_USDT': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.gate.com/price/dogecoin-doge', product: GATE_SPEC },
  'HYPERLIQUID:DOGE': { id: 'DOGE', name: 'Dogecoin', asset: 'https://app.hyperliquid.xyz/trade/DOGE', product: HL_SPEC },
  'LIGHTER:DOGE': { id: 'DOGE', name: 'Dogecoin', asset: 'https://app.lighter.xyz/trade/DOGE', product: LIGHTER_SPEC },
  // Reviewed 2026-11-24: native HYPE perps, no HIP-3 or multiplier aliases (OKX ctVal 0.1, Gate 0.1 and
  // Deribit 0.01 HYPE are contract sizes, as for other coins). HL's oracle sits ~14 bp above Binance's
  // spot index, accepted (.scratch/funding-hype/evidence/2026-11-24-hype-basis-review.md).
  // Gate's price page denies this host (Akamai); its identity comes from GET api.gateio.ws/api/v4/spot/currencies/HYPE
  // (name Hyperliquid, the chain address Binance's page shows). Not a template for other entries.
  'BINANCE:HYPEUSDT': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.binance.com/en/price/hyperliquid', product: BINANCE_SPEC },
  'BYBIT:HYPEUSDT': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.bybit.com/en/price/hyperliquid/', product: BYBIT_SPEC },
  'OKX:HYPE-USDT-SWAP': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.okx.com/price/hyperliquid-hype', product: OKX_SPEC },
  'GATE:HYPE_USDT': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.gate.com/price/hyperliquid-hype', product: GATE_SPEC },
  'HYPERLIQUID:HYPE': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://app.hyperliquid.xyz/trade/HYPE', product: HL_SPEC },
  'LIGHTER:HYPE': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://app.lighter.xyz/trade/HYPE', product: LIGHTER_SPEC },
  // Reviewed 2026-11-19: linear multi-collateral PF_ perps, one unit of the coin, USD-settled. Kraken's spec
  // lists PF_XBTUSD as "Bitcoin (BTC)" ("XBT is used on the API") and its instrument record writes base BTC.
  'KRAKEN:PF_XBTUSD': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.kraken.com/prices/bitcoin', product: KRAKEN_SPEC },
  'KRAKEN:PF_ETHUSD': { id: 'ETH', name: 'Ethereum', asset: 'https://www.kraken.com/prices/ethereum', product: KRAKEN_SPEC },
  'KRAKEN:PF_SOLUSD': { id: 'SOL', name: 'Solana', asset: 'https://www.kraken.com/prices/solana', product: KRAKEN_SPEC },
  'KRAKEN:PF_XRPUSD': { id: 'XRP', name: 'XRP', asset: 'https://www.kraken.com/prices/xrp', product: KRAKEN_SPEC },
  'KRAKEN:PF_DOGEUSD': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.kraken.com/prices/dogecoin', product: KRAKEN_SPEC },
  'KRAKEN:PF_HYPEUSD': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.kraken.com/prices/hyperliquid', product: KRAKEN_SPEC },
  // Exception approved 2026-11-15: Aster publishes no page naming the asset. Proof is the official
  // instrument record (baseAsset, PERPETUAL, USDT margin, underlyingType=COIN) plus the documented
  // spot-market index (Binance, Huobi, Kraken). Not a template for other venues.
  'ASTER:BTCUSDT': { id: 'BTC', name: 'Bitcoin', asset: ASTER_ASSET, product: ASTER_SPEC },
  'ASTER:ETHUSDT': { id: 'ETH', name: 'Ethereum', asset: ASTER_ASSET, product: ASTER_SPEC },
  'ASTER:SOLUSDT': { id: 'SOL', name: 'Solana', asset: ASTER_ASSET, product: ASTER_SPEC },
  'ASTER:XRPUSDT': { id: 'XRP', name: 'XRP', asset: ASTER_ASSET, product: ASTER_SPEC },
  'ASTER:DOGEUSDT': { id: 'DOGE', name: 'Dogecoin', asset: ASTER_ASSET, product: ASTER_SPEC },
  'ASTER:HYPEUSDT': { id: 'HYPE', name: 'Hyperliquid', asset: ASTER_ASSET, product: ASTER_SPEC },
  // Reviewed 2026-11-19: USDC-settled linear perpetuals, one unit of the coin, mark-notional basis
  // (.scratch/funding-usdc-kraken-deribit/evidence/binance-usdc-perps.md).
  'BINANCE:BTCUSDC': { id: 'BTC', name: 'Bitcoin', asset: 'https://www.binance.com/en/price/bitcoin', product: BINANCE_SPEC },
  'BINANCE:ETHUSDC': { id: 'ETH', name: 'Ethereum', asset: 'https://www.binance.com/en/price/ethereum', product: BINANCE_SPEC },
  'BINANCE:SOLUSDC': { id: 'SOL', name: 'Solana', asset: 'https://www.binance.com/en/price/solana', product: BINANCE_SPEC },
  'BINANCE:XRPUSDC': { id: 'XRP', name: 'XRP', asset: 'https://www.binance.com/en/price/xrp', product: BINANCE_SPEC },
  'BINANCE:DOGEUSDC': { id: 'DOGE', name: 'Dogecoin', asset: 'https://www.binance.com/en/price/dogecoin', product: BINANCE_SPEC },
  'BINANCE:HYPEUSDC': { id: 'HYPE', name: 'Hyperliquid', asset: 'https://www.binance.com/en/price/hyperliquid', product: BINANCE_SPEC },
  // Reviewed 2026-11-19: USDC-settled linear perpetuals, contract size in the coin, USDC-quoted index
  // (.scratch/funding-usdc-kraken-deribit/evidence/deribit-mapping-current.md).
  'DERIBIT:BTC_USDC-PERPETUAL': { id: 'BTC', name: 'Bitcoin', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
  'DERIBIT:ETH_USDC-PERPETUAL': { id: 'ETH', name: 'Ethereum', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
  'DERIBIT:SOL_USDC-PERPETUAL': { id: 'SOL', name: 'Solana', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
  'DERIBIT:XRP_USDC-PERPETUAL': { id: 'XRP', name: 'XRP', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
  'DERIBIT:DOGE_USDC-PERPETUAL': { id: 'DOGE', name: 'Dogecoin', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
  'DERIBIT:HYPE_USDC-PERPETUAL': { id: 'HYPE', name: 'Hyperliquid', asset: DERIBIT_ASSET, product: DERIBIT_SPEC },
};
const FUNDING_SPECS: Record<string, string> = {
  BINANCE: 'https://www.binance.com/en/support/faq/detail/360033525031',
  ASTER: 'https://docs.asterdex.com/astherusex-orderbook-perp-guide/funding-rate',
  OKX: 'https://www.okx.com/en-gb/help/perps-funding-fee-mechanism',
  BYBIT: 'https://www.bybit.com/en/help-center/article/Funding-fee-calculation',
  HYPERLIQUID: 'https://hyperliquid.gitbook.io/hyperliquid-docs/trading/funding',
  GATE: 'https://www.gate.com/help/futures/futures-logic/27569/funding-rate-and-funding-fee',
  // Paid on position × index price, not mark or another venue's oracle.
  LIGHTER: 'https://docs.lighter.xyz/trading/funding',
  // Hourly; paid on contracts × relative rate × spot price, the index the rate was set against.
  KRAKEN: KRAKEN_SPEC,
  // Accrued continuously on the USDC position valued at the index, quoted as an 8 h rate.
  DERIBIT: 'https://support.deribit.com/hc/en-us/articles/31424939178397-Funding-Specifications',
};
const RATE_BASIS: Record<string, string> = {
  HYPERLIQUID: 'linear-oracle-notional-fraction', LIGHTER: 'linear-index-notional-fraction',
  KRAKEN: 'linear-index-notional-fraction', DERIBIT: 'linear-index-notional-fraction',
};
/** Kraken's own reviewed product codes, one per coin: no XBT/XDG rewriting rule, no case folding (PF_TSLAXUSD is base TSLAx). */
export const KRAKEN_PERPS: Record<string, string> = {
  BTC: 'PF_XBTUSD', ETH: 'PF_ETHUSD', SOL: 'PF_SOLUSD', XRP: 'PF_XRPUSD', DOGE: 'PF_DOGEUSD', HYPE: 'PF_HYPEUSD',
};

/** Exact product encoding, corroborated with the official instrument record.
 * No case folding, alias replacement or multiplier normalization is permitted.
 */
export function nativeFundingId(venue: string, base: string, quote: string): string | null {
  if (venue === 'BINANCE' && (quote === 'USDT' || quote === 'USDC')) return `${base}${quote}`;
  if (['ASTER', 'BYBIT'].includes(venue) && quote === 'USDT') return `${base}USDT`;
  if (venue === 'OKX' && quote === 'USDT') return `${base}-USDT-SWAP`;
  if (venue === 'GATE' && quote === 'USDT') return `${base}_USDT`;
  if (venue === 'KRAKEN' && quote === 'USD') return Object.hasOwn(KRAKEN_PERPS, base) ? KRAKEN_PERPS[base]! : null;
  if (venue === 'DERIBIT' && quote === 'USDC') return `${base}_USDC-PERPETUAL`;
  if ((venue === 'HYPERLIQUID' || venue === 'LIGHTER') && quote === 'USDC' && !base.includes(':') && !base.includes('/')) return base;
  return null;
}

export function reviewedContractEvidence(venue: string, contractId: string, base: string, nativeEvidence: string) {
  const proof = ECONOMIC_PROOFS[`${venue}:${contractId}`];
  return {
    underlying: proof && proof.id === base ? { id: proof.id,
      evidence: `${proof.name}; ${proof.asset}; ${proof.product}; ${nativeEvidence}` } : null,
    // Formula proof is independent of economic-asset identity. HL's oracle
    // basis and Lighter's index basis stay distinct from CEX mark-price; cross-basis ranking is an estimate.
    rateBasis: FUNDING_SPECS[venue] ? {
      id: RATE_BASIS[venue] ?? 'linear-mark-notional-fraction',
      evidence: FUNDING_SPECS[venue]!,
    } : null,
  };
}
