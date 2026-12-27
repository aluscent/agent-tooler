// Aggregate an entire matched run. Refuse missing observations or controls.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const tasks = JSON.parse(readFileSync(new URL('./history-tasks.json', import.meta.url)));
const rows = JSON.parse(readFileSync(join(process.argv[2], 'graded.json')));
const arms = ['baseline', 'adaptive', 'bounded'];
const summary = {};
const byTask = {};
if (rows.length !== tasks.length * arms.length) throw Error('Expected the complete three-arm run');
for (const arm of arms) {
  const values = tasks.map(([id,file,names]) => {
    const matches = rows.filter(r=>r.id===id && r.arm===arm);
    const r = matches[0];
    if (matches.length !== 1 || r.control !== 'failed assertion' || !Number.isFinite(r.total)
      || !Number.isFinite(r.uncached) || r.guard || r.tools[0]?.query !== file+' '+names
      || r.total !== r.usage.input_tokens+r.usage.output_tokens
      || r.uncached !== r.usage.input_tokens-r.usage.cached_input_tokens) {
      throw Error('Unmatched or unmetered observation '+id+' '+arm);
    }
    const task = byTask[id] ??= {};
    task[arm] = { total:r.total, uncached:r.uncached, calls:r.calls.attempted, correct:r.correct,
      firstResponse:r.tools[0].digest };
    return r;
  });
  const sum = f => values.reduce((n,r)=>n+f(r),0);
  summary[arm] = {
    runs:values.length, correct:sum(r=>Number(r.correct)), calls:sum(r=>r.calls.attempted),
    total:sum(r=>r.total), input:sum(r=>r.usage.input_tokens), cached:sum(r=>r.usage.cached_input_tokens),
    uncached:sum(r=>r.uncached), output:sum(r=>r.usage.output_tokens), ms:sum(r=>r.ms),
    toolChars:sum(r=>r.tools.reduce((n,t)=>n+t.chars,0))
  };
}
const same = Object.values(byTask).filter(t=>t.baseline.firstResponse===t.adaptive.firstResponse).length;
console.log(JSON.stringify({summary,same,byTask},null,2));
