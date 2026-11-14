/** Risks every confirmation acknowledges, whatever the numbers. Dependency-free: the web bundle imports it. */
export const ACKNOWLEDGED: readonly string[] = [
  'maker-expiry-converts-remainder-to-taker',
  'taker-ioc-has-no-price-or-cost-cap',
  'one-leg-exposure-until-hedged',
  'trading-permission-inferred-from-signed-reads',
  'risk-exempts-only-reconciled-floating-quantity',
];
