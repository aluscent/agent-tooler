// Grade reviewed candidate edits against a fixed, untouched checkout.
// Run in a disposable sandbox. This command executes generated code.
import ts from 'typescript';
import { readFileSync as read, writeFileSync as write, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const here = dirname(fileURLToPath(import.meta.url));
const tasks = JSON.parse(read(join(here,'history-tasks.json')));
const [source, results, consent] = process.argv.slice(2);
if (!source || !results || consent !== '--reviewed') throw Error('Review generated edits first, then pass TARGET RESULTS --reviewed');
const check = join(here,'history-checks.cjs');
const options = {module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022, strict:true, skipLibCheck:true,
  esModuleInterop:true, noUncheckedIndexedAccess:true, noUnusedParameters:true, noUnusedLocals:true, noImplicitReturns:true,
  types:['node'], typeRoots:[resolve(here,'../../node_modules/@types')]};
function apply(text, {edits}) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 12) throw Error('edit count');
  for (const {before,after} of edits) {
    if (typeof before !== 'string' || typeof after !== 'string' || !before || before === after ||
        before.length+after.length > 5000 || text.indexOf(before)<0 || text.indexOf(before)!==text.lastIndexOf(before)) {
      throw Error('missing, ambiguous or invalid edit');
    }
    text = text.replace(before,()=>after);
  }
  return text;
}

function verify(file, text, id, dir) {
  const host = ts.createCompilerHost(options);
  const original = host.readFile.bind(host);
  host.readFile = f=>resolve(f)===file ? text : original(f);
  const program = ts.createProgram([file],options,host);
  const src = program.getSourceFile(file);
  if (!src || src.text !== text) throw Error('source mismatch');
  const errors = [...program.getSyntacticDiagnostics(src), ...program.getSemanticDiagnostics(src)];
  if (errors.length) return 'type error TS'+errors[0].code;
  const js = join(dir,'candidate.cjs');
  write(js,ts.transpileModule(text,{compilerOptions:options,fileName:file}).outputText);
  const run = spawnSync(process.execPath,['--permission','--allow-fs-read='+check,'--allow-fs-read='+js,
    '--disallow-code-generation-from-strings',check,js,id],{timeout:4000,env:{},cwd:dir,encoding:'utf8'});
  if (run.status===0 && run.stdout.trim()==='PASS') return 'pass';
  if (/AssertionError/.test(run.stderr ?? '')) return 'failed assertion';
  throw Error('check process failed for '+id+': '+String(run.stderr).slice(0,280));
}

const resultsByTask = [];
const dir = mkdtempSync(join(tmpdir(),'history-check-'));
try {
  for (const [id,path] of tasks) {
    if (!['baseline','adaptive','bounded'].some(arm => existsSync(resolve(results,id+'-'+arm,'metrics.json')))) continue;
    const file = resolve(source,path);
    const original = read(file,'utf8');
    const control = verify(file,original,id,dir);
    if (control !== 'failed assertion') throw Error('Invalid negative control '+id+' '+control);
    for (const arm of ['baseline','adaptive','bounded']) {
      const row = resolve(results,id+'-'+arm);
      const metrics = join(row,'metrics.json');
      if (!existsSync(metrics)) continue;
      const run = JSON.parse(read(metrics));
      if (run.id !== id || run.arm !== arm) throw Error('mismatched results');
      let outcome = 'no patch';
      const answer = join(row,'answer.json');
      if (existsSync(answer) && read(answer,'utf8').trim()) {
        let candidate;
        try { candidate = apply(original,JSON.parse(read(answer))); } catch { outcome = 'invalid edit'; }
        if (candidate) outcome = verify(file,candidate,id,dir);
      }
      console.log(id,arm,run.total,outcome);
      resultsByTask.push({...run,control,outcome,correct:run.success && outcome === 'pass'});
    }
  }
  write(resolve(results,'graded.json'),JSON.stringify(resultsByTask,null,2)+'\n');
} finally { rmSync(dir,{recursive:true,force:true}); }
