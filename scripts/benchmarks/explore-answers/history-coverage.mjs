// Diagnostic stress set selected by historical support. This is not a relevance benchmark.
// node scripts/benchmarks/explore-answers/history-coverage.mjs /path/to/indexed/checkout
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CodeGraph } from '../../../dist/index.js';
import { ToolHandler } from '../../../dist/mcp/tools.js';
import { parseChanges, replayHistory } from '../../../dist/context/history-ranker.js';
Object.assign(process.env,{CODEGRAPH_TELEMETRY:'0',DO_NOT_TRACK:'1',CODEGRAPH_NO_DAEMON:'1'});
const root = resolve(process.argv[2]);
const dir = mkdtempSync(join(tmpdir(),'history-probe-'));
const trace = process.env.CODEGRAPH_EXPLORE_DEBUG = join(dir,'trace');
const cg = CodeGraph.openSync(root);
const raw = execFileSync('git',['log','--first-parent','--diff-merges=first-parent','--no-renames',
  '--no-ext-diff','--no-textconv','--no-color','--raw','-z','--format=!%H','-n','500','HEAD','--'],
  {cwd:root,encoding:'utf8',maxBuffer:4*1024*1024});
const {history} = replayHistory(parseChanges(raw));
const anchors = [...history.stats].filter(([p,v])=>cg.getFile(p) &&
  [...v.links].some(([f,n])=>n>=2 && cg.getFile(f))).map(([p])=>p).sort();
const observations = [];
const modes = ['off','observe','history','adaptive'];
try {
  for (const [i,path] of anchors.entries()) {
    for (const shape of ['file','related']) {
      const query = shape==='file' ? path : path+' references imports changes';
      const answers = {};
      for (let j=0; j<modes.length; j++) {
        const mode = process.env.CODEGRAPH_EXPLORE_HISTORY = modes[(i+j)%modes.length];
        writeFileSync(trace,'');
        const t = performance.now();
        const result = await new ToolHandler(cg).execute('codegraph_explore',{query});
        const ms = +(performance.now()-t).toFixed(2);
        if (result.isError) throw Error(query+' '+result.content[0].text.slice(0,200));
        const text = result.content[0].text;
        const diag = readFileSync(trace,'utf8').trim();
        const record = diag && JSON.parse(diag).history;
        answers[mode] = {text,ms,reranked:record?.reranked ?? 0,planned:record?.suggestions?.length ?? 0,
          attached:text.includes('Often edited together (Git history)'),tracked:!!record,hasPath:text.includes(path)};
      }
      observations.push({shape,arms:Object.fromEntries(modes.map(mode=>{
        const {text,...rest}=answers[mode];
        return [mode,{...rest,delta:text.length-answers.off.text.length,changed:text!==answers.off.text}];
      }))});
    }
  }
  const arms = {};
  for (const mode of modes) {
    const rows = observations.map(o=>o.arms[mode]);
    const ms = rows.map(r=>r.ms).sort((a,b)=>a-b);
    arms[mode]={p50:ms[Math.floor(ms.length*.5)],p95:ms[Math.floor(ms.length*.95)],
      deltaChars:rows.reduce((a,r)=>a+r.delta,0),
      ...Object.fromEntries(['tracked','changed','hasPath','reranked','planned','attached'].map(k=>[k,rows.filter(r=>r[k]).length]))};
  }
  console.log(JSON.stringify({anchors:anchors.length,queries:observations.length,arms,observations},null,2));
} finally { cg.close(); rmSync(dir,{recursive:true,force:true}); }
