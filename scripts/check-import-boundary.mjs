#!/usr/bin/env node
// Import-boundary guard: application code under src/ must not import code
// modules from scripts/. scripts/ holds standalone operator tools (CLIs);
// shared domain code belongs in src/core/ (docs/agents/architecture.md).
// The daily-PnL attribution work first landed the server importing
// scripts/attribute_period_* — this guard makes that layering inversion a
// red build instead of a review finding.
//
// JSON assets under scripts/ are exempt: they are shared data files (e.g.
// the risk-monitor rule tables also read by the Python monitor), not code.
//
// Usage:
//   node scripts/check-import-boundary.mjs --all      # every tracked src/ file
//   node scripts/check-import-boundary.mjs --staged   # staged files (hook)
//   node scripts/check-import-boundary.mjs --root <dir>  # scan a fixture tree
//
// Exit codes: 0 pass, 1 violation found, 2 setup/IO error.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const CODE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
// from '…' | import '…' | import('…') | require('…') — line-level scan, same
// grep-level rigor as the rest of the repo's checks. Strings/comments that
// merely mention a path cannot match without the import syntax around them.
const SPECIFIER = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*(?:\(\s*)?['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]/g;

function git(args, options = {}) {
  return execFileSync('git', args, { maxBuffer: 1 << 28, ...options });
}

function repoRoot() {
  return git(['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
}

function isViolation(root, relFile, specifier) {
  if (!specifier.startsWith('.')) return false;
  const clean = specifier.split(/[?#]/)[0];
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), clean));
  if (!resolved.startsWith('scripts/')) return false;
  if (resolved.endsWith('.json')) return false;
  if (CODE_EXT.test(resolved)) return true;
  // Extensionless: a violation unless it resolves to a JSON asset on disk.
  const asJson = path.join(root, `${resolved}.json`);
  return !existsSync(asJson);
}

function scanFile(root, relFile) {
  let text;
  try {
    text = readFileSync(path.join(root, relFile), 'utf8');
  } catch {
    return [];
  }
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    for (const match of lines[i].matchAll(SPECIFIER)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (specifier && isViolation(root, relFile, specifier)) {
        hits.push({ file: relFile, line: i + 1, specifier });
      }
    }
  }
  return hits;
}

function targetFiles(root, mode) {
  const list = mode === 'all'
    ? git(['ls-files', '-z', '--', 'src'], { cwd: root, encoding: 'utf8' }).split('\0')
    : git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--', 'src'], {
        cwd: root,
        encoding: 'utf8',
      }).split('\0');
  return list.filter((f) => f && CODE_EXT.test(f));
}

function main() {
  const argv = process.argv.slice(2);
  const rootAt = argv.indexOf('--root');
  const root = rootAt !== -1 ? path.resolve(argv[rootAt + 1]) : repoRoot();
  const mode = argv.includes('--all') || rootAt !== -1 ? 'all' : 'staged';
  const files = mode === 'all' && rootAt !== -1
    ? git(['ls-files', '-z', '--', 'src'], { cwd: root, encoding: 'utf8' }).split('\0').filter((f) => f && CODE_EXT.test(f))
    : targetFiles(root, mode);

  const violations = files.flatMap((f) => scanFile(root, f));
  if (violations.length === 0) {
    console.log(`import boundary ok: ${files.length} src/ file(s) checked, no scripts/ code imports`);
    return 0;
  }
  console.error(`\nimport boundary violated: ${violations.length} src/ file(s) import code from scripts/:\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}  '${v.specifier}'`);
  }
  console.error(
    `\nShared code belongs in src/core/; scripts/ tools may re-export it (see\n` +
      `docs/agents/architecture.md). JSON assets under scripts/ are exempt.`,
  );
  return 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`import boundary check failed to run: ${error.message}`);
  process.exit(2);
}
