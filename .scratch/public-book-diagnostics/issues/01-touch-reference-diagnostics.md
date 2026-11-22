# 01: Preserve touch and reference-price book diagnostics

**What to build:** When an engine touch or reference-price read is unavailable, the observation evidence names the safe underlying reason—such as HTTP 429, timeout, network failure or invalid book—while successful quoting and every trading decision remain unchanged.

**Blocked by:** None (can start immediately; lower priority than current trading-safety acceptance).

**Status:** ready-for-agent

- [ ] Touch and reference-price reads preserve safe public-book failure category, stage, HTTP status and allowlisted error code in observation evidence.
- [ ] Successful reads return identical prices with identical request counts, cache and single-flight behavior.
- [ ] Retry, cooldown, UNKNOWN, cancel and pause semantics are unchanged.
- [ ] No API, UI or persisted shape changes and no upstream response bodies, credentials or proxy details are recorded.
- [ ] Targeted tests cover success, HTTP 429, timeout and invalid books, and the relevant engine test suite passes.
