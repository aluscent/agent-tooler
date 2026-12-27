// Usage: node scripts/benchmarks/explore-answers/history-replay.mjs CHECKOUT [REVISION]
// Predict up to two companion paths using metadata available before each commit.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseChanges, planHistory, replayHistory } from '../../../dist/context/history-ranker.js';
const [cwd, revision = 'HEAD'] = process.argv.slice(2);
if (!cwd || revision.startsWith('-')) throw Error('Expected checkout and revision');
const git = args => execFileSync('git', args, {cwd, encoding:'utf8', maxBuffer:64*1024*1024,
  env:{...process.env,GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1'}});
const head = git(['rev-parse','--verify',revision+'^{commit}']).trim();
const data = git(['log','--first-parent','--diff-merges=first-parent','--no-renames',
  '--no-ext-diff','--no-textconv','--no-color','--raw','-z','--format=!%H','-n','800',head,'--']);
const log = parseChanges(data);
const rows = [];
for (let i = Math.max(1,log.length-300); i < log.length; i++) {
  const files = log[i].modified;
  if (files.length < 2 || files.length > 8) continue;
  const seed = files[createHash('sha256').update(String(i)).digest().readUInt32LE() % files.length];
  const relevant = new Set(files.filter(f=>f!==seed));
  const history = replayHistory(log.slice(Math.max(0,i-500),i));
  const predict = (snap,mode) => planHistory(snap,mode,[seed],[],()=>true).report;
  const counts = predict(history,'history');
  const global = predict({...history,rows:[]},'adaptive');
  const adaptive = predict(history,'adaptive');
  const score = report => report.suggestions.filter(p=>relevant.has(p)).length / relevant.size;
  rows.push({k:i,targets:relevant.size,offered:counts.suggestions.length,learned:adaptive.localWeight>0,
    counts:score(counts),global:score(global),adaptive:score(adaptive)});
}
if (!rows.length) throw Error('No eligible changes');
const mean = f => rows.reduce((a,r)=>a+f(r),0) / rows.length;
const arms = ['counts','global','adaptive'];
const better = rows.filter(r=>r.adaptive > r.counts).length;
const worse = rows.filter(r=>r.adaptive < r.counts).length;
console.log(JSON.stringify({head,window:log.length,eligible:rows.length,
  offered:rows.filter(r=>r.offered).length,usedLocal:rows.filter(r=>r.learned).length,
  recallAt2:Object.fromEntries(arms.map(a=>[a,mean(r=>r[a])])),better,worse,rows},null,2));
