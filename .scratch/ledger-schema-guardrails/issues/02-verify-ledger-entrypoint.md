# 02: Fast verify:ledger entrypoint and discovery

**What to build:** A developer can run one named command after a PairRow or ledger migration change and get the complete specialist verification, normally within ten seconds. Existing architecture and development guidance makes the command and the required synchronization points discoverable.

**Blocked by:** 01: PairRow persistence and migration contracts.

**Status:** ready-for-agent

- [ ] `verify:ledger` aggregates the new contracts and the existing migration, persistence and installer-version tests.
- [ ] The specialist run normally completes within ten seconds, without adding a wall-clock test assertion.
- [ ] Architecture guidance lists the synchronization points for a persisted PairRow field.
- [ ] Development guidance explains when and why to run `verify:ledger`.
- [ ] Existing full verification and the web production build pass; the new tests remain covered by full verification without a duplicate specialist CI step.
- [ ] No parallel coding-standard document or new mandatory pre-commit workload is added.
