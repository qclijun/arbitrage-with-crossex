# Development and validation

## Build, Test, and Development Commands

Use Node.js 22.13 or newer and Yarn 1.22.22. The root and `web/` are separate packages; install both with `yarn install --frozen-lockfile` and `yarn --cwd web install --frozen-lockfile`.

- `yarn dev` runs the server and Vite development server together; `yarn start` builds the web app and starts the server; `yarn stop` stops the server (and, under `yarn dev`, the Vite dev server too); `yarn restart` runs `yarn stop && yarn start` in the foreground.
- `yarn verify:fast` runs server/shared typechecking, the whole-tree token-budget check, and the import-boundary check (`src/` must not import code from `scripts/`; JSON assets exempt) in a couple of seconds. `yarn typecheck` checks server and shared TypeScript; `yarn test` runs all unit and server tests; `yarn test:web` runs all UI tests.
- `yarn verify` runs full typechecking, token-budget checks, and all backend + UI offline tests. Run `yarn --cwd web build` to validate the production web bundle, as CI does.
- `yarn sim:funding` runs the offline funding-history capacity simulation (ticket 08): 20 coins × 7 fake venues through one simulated day, writes `.scratch/funding-history-records/capacity-<day>.md`, and fails on any request-cap, deadline or read-priority violation. About a minute; not part of `yarn verify`.

### Restarting the running terminal

It is not a systemd unit, and a change under `src/` or `web/src/` only takes
effect after a restart. `yarn start` re-runs `tsc --noEmit && vite build` first,
so expect about two minutes before the port answers:

```bash
yarn restart   # yarn stop && yarn start, foreground
```

To leave it running after the shell exits, use the detached form instead:

```bash
yarn stop
setsid nohup yarn start >> data/server.log 2>&1 < /dev/null &
until [ "$(curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:6688/api/health)" = 200 ]; do sleep 3; done
```

The listener is `tsx src/server/index.ts` under a `yarn start` shell, so `ss -ltnp`
shows a misleading process name (`MainThread`) — do not hunt for a node process by
name. Output appends to `data/server.log`. `yarn stop` is the portable way down;
it also tears down a `yarn dev` tree.

### On-demand verification tiers

Tests are Vitest projects defined in `vitest.config.ts` (`unit`, `server`, `sim`; the web
package is separate). Match verification scope to the change rather than running the full
suite on every edit:

1. **Tier 1 — Inner loop (single module, ~3–5 s):** run `yarn verify:fast` plus the target test files (or `vitest related`):
   ```bash
   yarn verify:fast && yarn vitest run --project unit --project server tests/unit/engine-decide.test.ts
   yarn vitest related src/core/funding/market.ts --run
   yarn vitest run --project unit -t "never over-hedges"
   ```
   Run `yarn --cwd web typecheck && yarn test:web -- <file>` (or `-t "<pattern>"`) only when `web/` or shared API types consumed by `web/` change.

   **Budget first for large edits:** if you touched a file near 5,000 tokens, run `node scripts/check-file-size.mjs --all` right after the edit, before the test suite — splitting a file is cheap while the edit is in hand, and a rework loop after green tests is not.
2. **Tier 2 — Subsystem pre-commit (~10 s):** run `yarn verify:fast` plus the subsystem's test glob (e.g. `yarn vitest run tests/unit/funding* tests/server/funding*`). For Python tools under `scripts/` and `.agents/skills/*/`, run the relevant unittest suite:
   ```bash
   python3 -m unittest discover -s tests/monitor -v      # risk monitor
   python3 -m unittest discover -s tests/screening -v    # opportunity screening
   python3 -m unittest discover -s tests/latency -v      # engine latency/exposure report
   python3 -m unittest discover -s tests/skills -v       # read-only skill-side tools
   ```
   `yarn verify:skills` is the non-verbose `tests/skills` shortcut; CI runs it beside `yarn verify`.
3. **Tier 3 — Full verification (cross-cutting / release):** run `yarn verify` and `yarn --cwd web build` when changing shared infrastructure/contracts across backend and UI, or before a release/PR merge.

There is no formatter or linter script. Match the surrounding style.

## File size budget

No committed text file may exceed 5,000 tokens (`tokens ~= asciiChars / 4 +
nonAsciiChars * 1.2`). A file past that size cannot be read in one pass, so an
agent either skips it or burns context reconstructing it. The budget is about
how much a reader has to hold, not about layout: do not reflow code onto long
lines or minify it to dodge the check.

The `pre-commit` hook in `.githooks/` checks staged files only; `yarn verify`
re-checks the whole tree. `.token-budget-baseline.json` records files that were
already oversized when the guard landed — those may shrink but not grow beyond
2% (minimum 500 tokens). When the hook fails:

- **Split by responsibility** — pull cohesive symbols into sibling modules and
  re-export from the existing entry point; for docs, keep a short index and move
  sections into their own files. The error message names the file type and the
  command to list its top-level symbols.
- **Ignore derived files and data** — if a tool generates the file, or it is
  recorded data rather than something a reader works through (evidence dumps,
  validation snapshots), add a glob to `ignore` in `.token-budget.json` rather
  than splitting it.
- **Record the debt** — `node scripts/check-file-size.mjs --update-baseline`
  only lowers or drops entries; run it after a baseline file shrinks. Adding a
  file or raising an entry needs `--allow-growth`: use it only when the growth
  is intentional, and say why in the commit message. It covers only the paths
  this working tree changed, or the paths named after the flag
  (`--allow-growth <path>`); drift in files you never touched keeps its recorded
  size, so it cannot ride along. Always read `git diff` on
  `.token-budget-baseline.json` before committing it.

`git commit --no-verify` skips the hook, but `yarn verify` will still fail.

## Coding Style & Naming Conventions

Use strict TypeScript, two-space indentation, single-quoted strings, and semicolons, matching nearby code. Keep modules focused; use kebab-case for most source and test filenames, and PascalCase for React component files. No formatter or linter script is configured, so follow the surrounding style.
## Testing Guidelines

Use Vitest and name tests `*.test.ts` or, for web tests, `*.test.tsx`. Add or update unit/server tests alongside behavior changes; prefer fixtures and stubs for offline coverage. An API mock or fixture must carry what the real route always sends (`/account/interest` always returns `account` beside `buckets`, `/account` always returns `assets`): a payload the producer cannot emit silently tests the wrong contract, and it breaks later when someone starts reading the field the mock omitted. Tests under `tests/live/` require explicit opt-in and can place real exchange orders; do not use them as routine verification.

`tests/server/` is offline: nock blocks real HTTP, and routes are driven through
`app.inject()` — never `listen()`. `tests/live/` needs `LIVE_TRADE_ACK` (exact sentence in
`tests/live/guards.ts`), self-skips otherwise, and must never be part of routine
verification. `yarn live:cleanup` sweeps orphaned `lt<runId>_…` test orders after a crashed
run.

A new test must fail with the fix removed, and a panel test asserts only states the App can reach: check its mount gating (e.g. `setupNeeded` in `App.tsx`) before testing a path the panel alone allows.

## Commits, Pull Requests, and Sensitive Data

Recent commits use concise `chore: ...` subjects, descriptive feature subjects, and release titles such as `Release 1.7.2: ...`; follow these patterns. Commit each fix round on its branch before `/code-review`, and review the next round against the last reviewed commit. PRs should explain the change, list verification commands, include screenshots for visible UI changes, and call out trading or credential implications. Never commit `.env` files, `api-token`, `data/`, SQLite files, or recorded live-account fixtures.
