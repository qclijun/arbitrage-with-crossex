# Ledger schema guardrails

## Goal

Give PairRow and ledger-version changes a fast, deterministic feedback loop that catches schema ownership, SQL arity, migration and installer-version drift before the full verification run.

## Scope

Cover the existing PairRow persistence chain and ledger migration protocol. Do not build a general schema framework, SQL/TypeScript AST linter, wall-clock performance assertion, or idempotent column addition. Do not rewrite existing fixtures or change fail-fast and quiescent semantics.

## Required behavior

- A real SQLite create/read round trip catches PairRow columns, placeholders and parameters falling out of sync.
- Migration fixtures construct the previous version through the migration steps themselves, not by manually removing columns or rewriting version metadata.
- Cover fresh ledgers, v0 history, previous-to-current upgrades, installer version declaration, additive migration with unfinished deals, and genuinely quiescent migration refusals.
- Provide one named `verify:ledger` command that normally finishes within ten seconds, without a wall-clock test assertion.
- CI continues to cover the same tests through full verification; do not add a duplicate specialist CI step.
- Add short navigation pointers to the existing architecture and development guides, not a parallel coding-standard document.

## Slices

1. `01-pair-store-migration-contracts`: add the missing persistence and migration contracts.
2. `02-verify-ledger-entrypoint`: package the fast command and its discovery documentation, blocked by 01.
