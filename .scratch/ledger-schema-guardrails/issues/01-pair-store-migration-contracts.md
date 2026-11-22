# 01: PairRow persistence and migration contracts

**What to build:** A developer changing a persisted PairRow field gets deterministic test failures when the SQLite write/read contract, schema ownership, current migration or installer version declaration falls out of sync. Fresh and historical ledgers both exercise the real migration path.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A real SQLite create/read round trip covers every persisted PairRow field and fails when columns, placeholders or parameters differ.
- [ ] The previous-version fixture is built through the migration steps themselves, without manual column removal or version-metadata edits.
- [ ] Tests cover fresh ledgers, v0 history, previous-to-current upgrades and correct defaults for newly added fields.
- [ ] Installer support declares the current ledger version.
- [ ] Additive migration still accepts an unfinished deal where allowed, while genuinely quiescent migration keeps its refusal behavior.
- [ ] Migrations remain fail-fast; no idempotent column addition, AST parser or parallel migration framework is introduced.
