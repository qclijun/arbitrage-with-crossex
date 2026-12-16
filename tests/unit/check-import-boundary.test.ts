import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The import-boundary guard (scripts/check-import-boundary.mjs) keeps src/
// from importing code modules out of scripts/. These tests run the real
// script against a throwaway fixture tree.

const script = path.resolve(__dirname, '../../scripts/check-import-boundary.mjs');

let root: string;

function write(rel: string, text: string) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function runGuard() {
  return spawnSync('node', [script, '--root', root], { encoding: 'utf8' });
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'import-boundary-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  write('scripts/tool.ts', 'export const x = 1;\n');
  write('scripts/rules.json', '{}\n');
  write('src/clean.ts', "import { x } from '../core/lib';\nexport const y = x;\n");
  write('src/core/lib.ts', 'export const x = 1;\n');
  // Shared JSON assets live with their consumers under src/core/.
  write('src/core/rules.json', '{}\n');
  write('src/usesJson.ts', "import rules from './core/rules.json';\nexport default rules;\n");
  execFileSync('git', ['add', '-A'], { cwd: root });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('check-import-boundary', () => {
  it('passes when src/ imports no scripts/ code (src/core JSON fine)', () => {
    const run = runGuard();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('import boundary ok');
  });

  it('fails with file:line when src/ imports a scripts/ module', () => {
    write('src/server/bad.ts', "import { x } from '../../scripts/tool';\nexport const z = x;\n");
    execFileSync('git', ['add', '-A'], { cwd: root });
    const run = runGuard();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('src/server/bad.ts:1');
    expect(run.stderr).toContain("../../scripts/tool");
  });

  it('fails on explicit code extensions and dynamic import()', () => {
    write('src/server/bad.ts', "import { x } from '../../scripts/tool';\nexport const z = x;\n");
    write('src/dyn.ts', "export const load = () => import('../scripts/tool.ts');\n");
    execFileSync('git', ['add', '-A'], { cwd: root });
    const run = runGuard();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('src/dyn.ts:1');
  });

  it('fails on JSON imports from scripts/ too (zero exceptions)', () => {
    write('src/server/badJson.ts', "import rules from '../../scripts/rules.json';\nexport default rules;\n");
    execFileSync('git', ['add', '-A'], { cwd: root });
    const run = runGuard();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('src/server/badJson.ts:1');
  });
});
