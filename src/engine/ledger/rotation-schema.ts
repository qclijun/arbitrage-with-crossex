/** Ledger step 11: single-leg rotation deals and accepted rotation intents
 * (ADR-0004, engine/slices.ts, engine/rotate-intents.ts). */
export const ROTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS deal_rotation (
  deal_id TEXT PRIMARY KEY REFERENCES pair(id),
  from_slice_id TEXT NOT NULL REFERENCES strategy_slice(id),
  to_slice_id TEXT NOT NULL REFERENCES strategy_slice(id),
  to_action TEXT NOT NULL CHECK (to_action IN ('open', 'add')),
  changed_side TEXT NOT NULL CHECK (changed_side IN ('short', 'long')),
  retained_side TEXT NOT NULL CHECK (retained_side IN ('short', 'long')),
  retained_contract TEXT NOT NULL,
  old_deal_leg TEXT NOT NULL CHECK (old_deal_leg IN ('A', 'B')),
  new_deal_leg TEXT NOT NULL CHECK (new_deal_leg IN ('A', 'B')),
  old_slice_leg TEXT NOT NULL,
  new_slice_leg TEXT NOT NULL,
  retained_from_leg TEXT NOT NULL,
  retained_to_leg TEXT NOT NULL,
  migrated_qty TEXT NOT NULL DEFAULT '0'
);
CREATE INDEX IF NOT EXISTS deal_rotation_from ON deal_rotation(from_slice_id);
CREATE INDEX IF NOT EXISTS deal_rotation_to ON deal_rotation(to_slice_id);
CREATE INDEX IF NOT EXISTS deal_rotation_retained ON deal_rotation(retained_contract);

CREATE TABLE IF NOT EXISTS rotate_intent (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  preview_id TEXT NOT NULL UNIQUE,
  from_slice_id TEXT NOT NULL,
  to_slice_id TEXT NOT NULL,
  to_action TEXT NOT NULL CHECK (to_action IN ('open', 'add')),
  deal_id TEXT NOT NULL UNIQUE REFERENCES pair(id),
  content_json TEXT NOT NULL,
  accepted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rotate_intent_from ON rotate_intent(from_slice_id, accepted_at DESC);
`;
