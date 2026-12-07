/** Half-open on the left, closed on the right: (fromSec, toSec]. */
export interface Window {
  fromSec: number;
  toSec: number;
}

const TAIPEI = '+08:00';

/** `2026-11-01`, `2026-11-01T13:05` or `2026-11-01 13:05:30`, always Taipei.
 * Parsed by hand on purpose: `Date.parse('2026-11-01')` reads as UTC and would
 * shift the window 8 hours, and a hand-typed date like 2026-02-31 must fail
 * rather than roll over into March. */
export function parseTaipeiTime(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (!m) return null;
  const [, y, mo, d, hh = '00', mi = '00', ss = '00'] = m;
  const wall = `${y}-${mo}-${d}T${hh}:${mi}:${ss}`;
  const ms = Date.parse(wall + TAIPEI);
  if (!Number.isFinite(ms)) return null;
  if (new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19) !== wall) return null;
  return ms / 1000;
}

/** Parse one Taipei calendar month `YYYY-MM` into its exact `[start, nextMonthStart]` window. */
export function parseTaipeiMonth(text: string): Window | null {
  const m = /^(\d{4})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const ny = mo === 12 ? y + 1 : y;
  const nmo = String(mo === 12 ? 1 : mo + 1).padStart(2, '0');
  const fromSec = parseTaipeiTime(`${m[1]}-${m[2]}-01`);
  const toSec = parseTaipeiTime(`${ny}-${nmo}-01`);
  return fromSec !== null && toSec !== null ? { fromSec, toSec } : null;
}

const CARRY_FLAGS = new Set(['--hours', '--from', '--to', '--month', '--equity', '--json', '--help']);

/** Reject unknown `--flag` arguments instead of silently ignoring typos. */
export function assertKnownArgs(args: string[], allowed: ReadonlySet<string> = CARRY_FLAGS): void {
  const unknown = args.filter((a) => a.startsWith('--') && !allowed.has(a));
  if (unknown.length > 0) {
    throw new Error(`未知参数：${unknown.join(', ')}（可用 ${[...allowed].join('/')}）`);
  }
}

/** Value of a `--name value` flag; a flag with no value is an error, never the
 * next flag swallowed as one. */
export function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} 缺少取值`);
  return value;
}

/** One explicit range (`--from`/`--to`, `--month`) or lookbacks (`--hours`).
 * Refused together so an explicit window never competes with a lookback. */
export function resolveWindows(input: {
  hours?: string;
  from?: string;
  to?: string;
  month?: string;
  nowSec: number;
}): Window[] {
  const { hours, from, to, month, nowSec } = input;
  if (month !== undefined) {
    if (hours !== undefined || from !== undefined || to !== undefined) {
      throw new Error('--month 与 --hours/--from/--to 不能同时使用');
    }
    const win = parseTaipeiMonth(month);
    if (!win) throw new Error(`--month 无法解析（用台北自然月 YYYY-MM）：${month}`);
    if (win.toSec > nowSec) throw new Error('--month 对应的月份尚未结束（请改用 --from/--to）');
    return [win];
  }
  if (from !== undefined || to !== undefined) {
    if (hours !== undefined) throw new Error('--from/--to 与 --hours 不能同时使用（显式区间只有一个窗口）');
    if (from === undefined || to === undefined) throw new Error('--from 与 --to 必须同时给出');
    const fromSec = parseTaipeiTime(from);
    const toSec = parseTaipeiTime(to);
    const hint = '用台北时间 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM[:SS]';
    if (fromSec === null) throw new Error(`--from 无法解析（${hint}）：${from}`);
    if (toSec === null) throw new Error(`--to 无法解析（${hint}）：${to}`);
    if (!(fromSec < toSec)) throw new Error('--from 必须早于 --to');
    if (toSec > nowSec) throw new Error('--to 不能晚于现在');
    return [{ fromSec, toSec }];
  }
  const list = [...new Set((hours ?? '24,168')
    .split(',')
    .map((h) => Number(h.trim()))
    .filter((h) => Number.isFinite(h) && h > 0))].sort((a, b) => a - b);
  if (list.length === 0) throw new Error('--hours needs at least one positive number');
  return list.map((h) => ({ fromSec: nowSec - h * 3600, toSec: nowSec }));
}
