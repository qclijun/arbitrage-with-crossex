# Public book diagnostics

## Goal

Preserve safe failure evidence for the remaining engine public-book reads so a future UNKNOWN quote can be diagnosed from observation logs without probing the live venue again.

## Scope

Only the engine's touch and reference-price reads. Reuse the existing diagnostics result and observation fields. Other public-book consumers, API shape, UI and persistence are out of scope.

## Invariants

- Successful reads return the same prices and use the same cache and single-flight behavior.
- Request counts, retries, cooldowns, UNKNOWN handling, cancels and pauses do not change.
- Failures retain only safe category, stage, HTTP status and allowlisted error codes; upstream bodies, credentials and proxy details never reach the log.
- This is a low-priority observability ticket and does not block ledger guardrails or background entry-quote acceptance.
