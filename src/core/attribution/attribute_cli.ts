/** Shared CLI flag sets, `--help`/`-h` detection, and usage text for attribution scripts. */
const COMMON_FLAGS = ['--from', '--to', '--month', '--equity', '--json', '--help'] as const;

export const CARRY_FLAGS = new Set([...COMMON_FLAGS, '--hours']);
export const PERIOD_FLAGS = new Set([...COMMON_FLAGS, '--dump', '--from-dump']);

/** Return true when CLI help is requested via `--help` or `-h`. */
export function hasHelpFlag(args: string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

const COMMON_RANGE_LINES = [
  '  --from <时间>          窗口起点，按台北时间（+08:00）解析（YYYY-MM-DD 或 YYYY-MM-DDTHH:MM[:SS]）',
  '  --to <时间>            窗口终点，按台北时间（+08:00）解析；窗口为左开右闭 (from, to]',
];

const COMMON_TAIL_LINES = [
  '  --json                 输出 JSON 报告',
  '  -h, --help             显示此帮助并退出',
];

const EXIT_CODE_LINE = '退出码: 0 正常 · 2 存在覆盖缺口或告警（见 ⚠）· 1 查询或参数失败';

export const PERIOD_USAGE = [
  '用法: yarn -s attribute:period (--month YYYY-MM | --from <起> --to <止> | --from-dump <文件>) [选项]',
  '',
  '完整历史账期三层收益归因（核心息差 → 策略经济净收益 → 含 Boros 抵押品 MTM 全口径）。',
  '',
  '时间与区间约定:',
  '  --month YYYY-MM        已结束的台北自然月（如 2026-11，等价于 --from 2026-11-01 --to 2026-12-01）',
  ...COMMON_RANGE_LINES,
  '                         例：查自然周（周一至周日）传上周一与本周一，如 --from 2026-11-30 --to 2026-12-07',
  '  互斥规则               --month、--from/--to、--from-dump 只能三选一；--from 与 --to 必须成对给出',
  '',
  '其他选项:',
  '  --equity <USD>         附加指定权益年化（与期均/期末权益年化并列展示）',
  '  --dump <路径>          保存采集快照 JSON（建议放当前会话临时目录，供二次分析）',
  '  --from-dump <路径>     从已有快照离线计算（不可与 --dump/--month/--from/--to 同用）',
  ...COMMON_TAIL_LINES,
  '',
  EXIT_CODE_LINE,
].join('\n');

export const CARRY_USAGE = [
  '用法: yarn -s attribute:carry [选项]',
  '',
  '只读归因 CrossEx 资金费、Boros 结算、手续费与借款利息（默认 24h 与 7d 两个回看窗口）。',
  '',
  '窗口选项（--hours、--month、--from/--to 三者互斥）:',
  '  --hours <列表>         逗号分隔的回看小时数（默认 24,168）',
  '  --month YYYY-MM        已结束的台北自然月（如 2026-11）',
  ...COMMON_RANGE_LINES,
  '  提示                   --from/--to 与 --month 过去窗口仍取当前保证金与权益快照，完整历史账期请用 attribute:period',
  '',
  '其他选项:',
  '  --equity <USD>         指定总权益，用于计算折权益年化',
  ...COMMON_TAIL_LINES,
  '',
  EXIT_CODE_LINE,
].join('\n');
