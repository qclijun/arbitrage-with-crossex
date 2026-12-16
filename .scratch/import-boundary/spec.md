# Import boundary: zero exceptions

Status: ready-for-agent
Label: ready-for-agent

## Problem Statement

The import-boundary guard (`scripts/check-import-boundary.mjs`, wired into
`yarn verify:fast` and the pre-commit hook) forbids `src/` from importing
code modules out of `scripts/`, but exempts JSON assets. The exemption
exists for exactly two files — `scripts/risk-monitor-rules.json` and
`scripts/risk-monitor-metrics.json`, imported by `src/core/risk.ts` and
read by the Python risk monitor. An exemption carved for two files is a
standing invitation for a third, and the guard's message ("shared code
belongs in src/core") is undercut by its own exception.

## Solution

Move both JSON assets from `scripts/` to `src/core/` alongside their
consumer (`risk.ts`), update every reader (TypeScript, Python monitor,
tests, contract docs), and delete the JSON exemption from the guard so
the rule is zero-exception: `src/` never references `scripts/` at all.
