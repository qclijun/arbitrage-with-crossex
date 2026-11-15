# Development and validation

## Build, Test, and Development Commands

Use Node.js 22.13 or newer and Yarn 1.22.22. The root and `web/` are separate packages; install both with `yarn install --frozen-lockfile` and `yarn --cwd web install --frozen-lockfile`.

- `yarn dev` runs the server and Vite development server together; `yarn start` builds the web app and starts the server; `yarn stop` stops the server (and, under `yarn dev`, the Vite dev server too).
- `yarn typecheck` checks server and shared TypeScript. `yarn test` runs unit and server tests; `yarn test:web` runs UI tests.
- `yarn verify` runs typechecking and offline tests. Run `yarn --cwd web build` to validate the production web bundle, as CI does.
- `yarn sim:funding` runs the offline funding-history capacity simulation (ticket 08): 20 coins × 7 fake venues through one simulated day, writes `.scratch/funding-history-records/capacity-<day>.md`, and fails on any request-cap, deadline or read-priority violation. About a minute; not part of `yarn verify`.

### Restarting the running terminal

It is not a systemd unit, and a change under `src/` or `web/src/` only takes
effect after a restart. `yarn start` re-runs `tsc --noEmit && vite build` first,
so expect about two minutes before the port answers:

```bash
yarn stop
setsid nohup yarn start >> data/server.log 2>&1 < /dev/null &
until [ "$(curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:6688/api/health)" = 200 ]; do sleep 3; done
```

The listener is `tsx src/server/index.ts` under a `yarn start` shell, so `ss -ltnp`
shows a misleading process name (`MainThread`) — do not hunt for a node process by
name. Output appends to `data/server.log`. `yarn stop` is the portable way down;
it also tears down a `yarn dev` tree.

Tests are Vitest projects defined in `vitest.config.ts` (`unit`, `server`, `sim`; the web
package is separate). Target one file or one test:

```bash
yarn vitest run --project unit tests/unit/engine-decide.test.ts
yarn vitest run --project unit -t "never over-hedges"
yarn test:web -- -t "unhedged banner"
python3 -m unittest discover -s tests/monitor -v      # risk monitor
python3 -m unittest discover -s tests/screening -v    # opportunity screening
python3 -m unittest discover -s tests/latency -v      # engine latency/exposure report
```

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
