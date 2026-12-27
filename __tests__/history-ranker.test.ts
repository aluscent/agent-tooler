import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { calibrate, historyPlan, parseChanges, planHistory, replayHistory } from '../src/context/history-ranker';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

const change = (...files: string[]) => ({ files, modified: files });
const any = () => true;
const tmp: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'history-rank-'));
  tmp.push(dir);
  return dir;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function commit(root: string, files: Record<string, string>) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  git('init', '-q');
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  git('add', '--', ...Object.keys(files));
  git('commit', '-qm', 'change');
}

describe('bounded co-edit index', () => {
  const header = '!' + 'a'.repeat(40) + '\0';
  const record = (f: string, status = 'M', mode = '100644') => ':100644 ' + mode + ' abc def ' + status + '\0' + f + '\0';

  it('parses NUL-delimited paths, newest last, and ignores unsafe records', () => {
    const raw = header + '\n' + record('file one.ts') + record('data.php', 'A') + record('bad.ts', 'D', '000000')
      + record('link.ts', 'T', '120000') + record('line\nfile.py') + record('tab\tfile.ts')
      + record('vendor/s.ts') + record('../escape.ts') + record('file.min.js') + header + record('older.go');
    expect(parseChanges(raw)).toEqual([change('older.go'), { files: ['file one.ts', 'data.php'], modified: ['file one.ts'] }]);
    expect(() => parseChanges(header + ':malformed')).toThrow();
  });

  it('ages bulk edits without creating spurious edges', () => {
    const files = Array.from({length: 11}, (_, i) => record(i + '.ts')).join('');
    expect(parseChanges(header + files + header + record('a.ts') + record('a.md').repeat(20)))
      .toEqual([change(), change()]);
    expect(replayHistory([change('a.ts'), ...Array(500).fill(change())]).history.stats.size).toBe(0);
  });

  it('has no label for unseen files and never uses the current commit as a feature', () => {
    const history = replayHistory([change('a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts'),
      change('a.ts', 'b.ts'), change('a.ts', 'new.ts')]);
    expect(history.rows).toHaveLength(1);
    const row = history.rows[0]!;
    expect(row.x[row.y.indexOf(true)]![9]).toBe(1 / 4);
  });

  it('protects fixed slots, rejects singletons and shows only known, unranked paths', () => {
    const pair = change('a.ts', 'b.ts', 'c.ts', 'd.ts');
    const snap = replayHistory([pair, pair, change('a.ts', 'once.ts')]);
    const options = ['left.ts', 'fixed.ts', 'x.ts', 'b.ts'].map((path, i) => ({path, protected:i === 1}));
    for (const mode of ['observe', 'history', 'adaptive'] as const) {
      const plan = planHistory(snap, mode, ['a.ts'], options, f => f !== 'd.ts');
      expect(plan.order).toEqual([0, 1, 3, 2]);
      expect(plan.report).toMatchObject({reranked: 2, localWeight: 0, suggestions:['c.ts']});
    }
  });

  it('shrinks toward shared weights and rejects a reversed temporal holdout', () => {
    const x = Array.from({length:6}, (_, i) => [+(i === 0), ...Array(10).fill(0)]);
    const signal = {x, y:x.map((_, i) => i === 0), positives:1};
    const opposite = {...signal, y:x.map((_, i) => i === 5)};
    expect(calibrate(Array(79).fill(signal)).localWeight).toBe(0);
    expect(calibrate(Array(80).fill(signal))).toMatchObject({localWeight: 60 / 160, validation:20, gain:1});
    expect(calibrate([...Array(60).fill(signal), ...Array(20).fill(opposite)])).toMatchObject({localWeight:0,gain:-1});
  });

  it('ignores unrelated worktrees, tracks HEAD and falls back when disabled', async () => {
    const root = directory();
    const ask = () => historyPlan(root, ['a.py'], [], any);
    vi.stubEnv('CODEGRAPH_EXPLORE_HISTORY', 'adaptive');
    expect(await ask()).toBeUndefined();
    commit(root, { 'a.py':'a', 'b.py':'b' });
    expect((await ask())?.report.suggestions).toEqual([]);
    commit(root, { 'a.py':'a2', 'b.py':'b2' });
    const nested = join(root, 'nested');
    mkdirSync(nested);
    expect(await historyPlan(nested, ['a.py'], [], any)).toBeUndefined();
    expect((await ask())?.report.suggestions).toEqual(['b.py']);
    vi.stubEnv('CODEGRAPH_EXPLORE_HISTORY', 'off');
    expect(await ask()).toBeUndefined();
  });

  it('preserves actual Explore source in observe mode and emits a path only when opted in', async () => {
    const root = directory();
    for (const n of [1, 2]) commit(root, {
      'rates.ts': 'export function computeRate() { return ' + n + '; }\nexport function showRate() { return computeRate(); }',
      'parallel.ts': 'export const hiddenConstant = ' + n + ';',
    });
    const cg = CodeGraph.initSync(root);
    try {
      await cg.indexAll();
      async function answer(mode: string) {
        vi.stubEnv('CODEGRAPH_EXPLORE_HISTORY',mode);
        const result = await new ToolHandler(cg).execute('codegraph_explore', {query:'rates.ts showRate computeRate'});
        expect(result.isError).toBeFalsy();
        return result.content[0]!.text as string;
      }
      const baseline = await answer('off');
      expect(await answer('observe')).toBe(baseline);
      const adaptive = await answer('adaptive');
      expect(adaptive).toContain('Often edited together (Git history): `parallel.ts`');
      expect(adaptive).not.toContain('hiddenConstant');
      expect(adaptive.startsWith(baseline)).toBe(true);
    } finally { cg.destroy(); }
  }, 30000);
});
