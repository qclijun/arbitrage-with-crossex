/** Per-round response reuse. Nothing here survives the round that owns the scope. */
export interface FundingRound {
  /** Shares one complete Gate contracts response; a failed attempt may be retried independently. */
  gateContracts(read: () => Promise<unknown>, validate?: (data: unknown) => void): Promise<unknown>;
  /** Gate USDT contracts scoped from CrossEx rules for this round (reused on feed retry). */
  gateContractList?: readonly string[];
}

export function createFundingRound(): FundingRound {
  let gateContracts: Promise<unknown> | null = null;
  return {
    gateContracts(read, validate) {
      if (!gateContracts) {
        const attempt = Promise.resolve().then(read).then((data) => {
          validate?.(data);
          return data;
        });
        gateContracts = attempt;
        void attempt.catch(() => {
          if (gateContracts === attempt) gateContracts = null;
        });
      }
      return gateContracts;
    },
  };
}
