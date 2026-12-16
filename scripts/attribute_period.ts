/**
 * Read-only period / calendar-month carry attribution (`--month` / `--from --to` / `--from-dump`).
 * Collection lives in `attribute_period_collect.ts` (shared with the server);
 * this CLI wires the loopback slice-timeline read and cwd-relative Boros files.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeClients } from '../src/core/clients';
import { PERIOD_FLAGS, PERIOD_USAGE, hasHelpFlag } from './attribute_cli';
import { assertKnownArgs, flagValue, resolveWindows } from './attribute_windows';
import {
  buildPeriodReport,
  type PeriodDump,
} from './attribute_period_core';
import {
  collectPeriodDump,
  createLoopbackSliceTimelineProvider,
  loadBorosLedger,
  readBorosRoot,
} from './attribute_period_collect';
import { formatPeriodReport } from './attribute_period_format';

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log(PERIOD_USAGE);
    return;
  }
  assertKnownArgs(argv, PERIOD_FLAGS);
  const asJson = argv.includes('--json');
  const dumpPath = flagValue(argv, '--dump');
  const fromDumpPath = flagValue(argv, '--from-dump');
  const month = flagValue(argv, '--month');
  const from = flagValue(argv, '--from');
  const to = flagValue(argv, '--to');
  const equityRaw = flagValue(argv, '--equity');
  const equityOverride = equityRaw !== undefined ? Number(equityRaw) : undefined;

  let dump: PeriodDump;
  if (fromDumpPath !== undefined) {
    if (dumpPath !== undefined || month !== undefined || from !== undefined || to !== undefined) {
      throw new Error('--from-dump 不能与 --dump/--month/--from/--to 同时使用');
    }
    dump = JSON.parse(readFileSync(fromDumpPath, 'utf8')) as PeriodDump;
    if (!dump || dump.version !== 1) throw new Error(`无效的 dump 版本：${fromDumpPath}`);
  } else {
    if (month === undefined && from === undefined && to === undefined) {
      throw new Error('请指定 --month YYYY-MM、--from/--to 或 --from-dump <path>');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const [win] = resolveWindows({ month, from, to, nowSec });
    const borosRoot = readBorosRoot('data/risk-monitor/config.json');
    dump = await collectPeriodDump(win.fromSec, win.toSec, nowSec, {
      clients: makeClients(),
      borosRoot,
      ledger: loadBorosLedger(borosRoot),
      sliceTimeline: createLoopbackSliceTimelineProvider(),
    });
    if (dumpPath !== undefined) {
      mkdirSync(dirname(dumpPath), { recursive: true });
      writeFileSync(dumpPath, JSON.stringify(dump, null, 2), { mode: 0o600 });
    }
  }

  const report = buildPeriodReport(dump, equityOverride);
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else console.log(formatPeriodReport(report));
  process.exitCode = report.partial ? 2 : 0;
}

main().catch((err) => {
  console.error(`期间归因失败：${(err as Error).message}`);
  process.exit(1);
});
