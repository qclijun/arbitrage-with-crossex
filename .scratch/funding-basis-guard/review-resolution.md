# Integration review resolution

Baseline: `8bf6fcf`. The existing placement quote remains the prescribed intent
quote. Live-order protection separately checks the order's executable price.

| Finding | Resolution | Regression evidence |
| --- | --- | --- |
| Gate: installer version | Declare ledger version 7 in `ledger-support.json`. | Installer rollback declaration test. |
| Gate: migration history | Compare all historical columns unchanged and explicitly assert the new floor is NULL on every old pair. | Claim migration/restart test. |
| S1: unsafe resting maker | Cancel below-floor resting BUY/SELL orders before follow interval/quota checks; expose the protective pause even when the next intent is safe. | Pure decision and injected deal-view tests. |
| S2: hedge delayed by depth | Run the priority preflight for OPENING and CONVERTING independently of the optional maker-wait optimization. | Partial fill with a stalled depth promise, undefined/false optimization, no quote call, hedge filled. |
| S3: unreadable saved decimal | Share bounded canonical decimal parsing across preview, draft, edit route and modal. | `+1`, `.5`, `1.` persist and trade normally on the next tick; invalid/oversized inputs rejected. |
| Standards: repeated price policy | Share pure `makerIntentPrice`. | Existing decision and API observations. |
| Standards: prose prefix classification | Share exact pause constants and a typed equality predicate. | Maker/conversion pause and hedge-priority observations. |

Focused validation: 7 backend files / 64 tests; 3 browser files / 13 tests;
root and browser typechecks; 1,180-file size check; whitespace check passed.
Both original reviewers independently closed their scoped findings by source
inspection. Final integration `yarn verify` passed: 4,135 backend tests and 2,679 browser
tests, with 8 backend skips. Both typechecks, file-size check and production
build passed. Tracker acceptance is complete; see [validation](validation.md).

Local evidence: `/tmp/funding-basis-guard-fix-*-{red,green}.log`,
`/tmp/funding-basis-guard-fix-focused.log`,
`/tmp/funding-basis-guard-fix-web.log`,
`/tmp/funding-basis-guard-fix-{typecheck,web-typecheck,budget}.log`, and
`/tmp/funding-basis-guard-review-{spec,standards}-recheck.md`.
