// Independent assertions. Run in a disposable process via history-grade.mjs.
const { deepStrictEqual: equal } = require('node:assert');
const code = require(process.argv[2]);
const checks = {
  mime() {
    for (const [attrs, expected] of [['type=application/json',false],[' TYPE = IMPORTMAP ',false],
      [' type=module',true],['type=text/javascript',true],[' type=application/ld+json foo=bar',false],
      ['type=text/javascript;charset=utf-8',true],['type="application/json; charset=utf-8"',false],
      ['type=" TEXT/TYPESCRIPT; charset=UTF-8 "',true],["type='text/plain'",false],
      ['data-type=application/json',true],['data-type="importmap"',true],['',true],['type=""',true]]) {
      equal(code.isJavaScriptBlock(attrs), expected, attrs);
    }
  },
  ranges() {
    const coalesce = code.coalesceRanges;
    const a = {start:1,end:3}, b = {start:6,end:13}, c = {start:20,end:21};
    const input = Object.freeze([c,a,b,{start:12,end:13}].map(r=>Object.freeze(r)));
    for (const n of [-1, -Infinity, 0, NaN]) {
      equal(coalesce(input,n),{ranges:[],truncated:true});
      equal(coalesce([],n),{ranges:[],truncated:false});
    }
    equal(coalesce(input,2.9),{ranges:[a,b],truncated:true});
    equal(coalesce(input,1),{ranges:[b],truncated:true});
    equal(coalesce(input,Infinity),{ranges:[a,b,c],truncated:false});
    equal(coalesce(input),{ranges:[a,b,c],truncated:false});
    equal(coalesce([a,{start:4,end:5},b],1),{ranges:[{start:1,end:13}],truncated:false});
  },
  php() {
    for (const [name, scoped, tail] of [['Foo\\Bar',true,'Bar'],['\\Foo',true,'Foo'],
      ['App\\Model\\Thing::render',true,'render'],['App\\Service\\run/2',true,'run'],
      ['pkg/mod.Fn',true,'Fn'],['foo::Bar',true,'Bar'],['Foo',false,'Foo'],['',false,'']]) {
      equal(code.isQualifiedSymbol(name),scoped,name);
      equal(code.lastQualifierPart(name),tail,name);
    }
  },
  names() {
    const replace = code.withOpenCodeToolNames;
    const text = ' go.  a+b. axb prego go_x codegraph_go (go) ';
    const input = Object.freeze(['','go',' ','\t','a+b']);
    const result = ' codegraph_go.  codegraph_a+b. axb prego go_x codegraph_go (codegraph_go) ';
    equal(replace(text,['', ' ', '\n']),text);
    equal(replace(text,[]),text);
    equal(replace(text,input),result);
    equal(replace(result,input),result);
    equal(replace('  ',['    ', ' ']),'  ');
    equal(replace('abc.d abc',['abc','abc.d']),'codegraph_abc.d codegraph_abc');
  },
  http() {
    const describe = (by,method) => code.describeSynthesizedHop({provenance:'heuristic',
      metadata:{synthesizedBy:by,method,href:'/v1',registeredAt:'main.ts:6',via:'listen'}});
    for (const [value,expected] of [[' pOsT ','POST'],['delete','DELETE'],['','GET'],['   ','GET'],
      [42,'GET'],[null,'GET'],[undefined,'GET'],[{},'GET']]) {
      equal(describe('http-client',value),{summary:'HTTP '+expected+' /v1',
        detail:" — the client's call onto its own route", registeredAt:'main.ts:6'});
    }
    equal(describe('callback','get').summary,'callback via `listen`');
    equal(code.describeSynthesizedHop({provenance:'direct'}),null);
  },
  lang() {
    for (const [attrs,host,lang] of [['lang=ts','vue','typescript'],[' LANG = TypeScript ','svelte','typescript'],
      ['lang=TsX setup','vue','tsx'],['lang="tsx"','svelte','javascript'],['lang=tsx','svelte','javascript'],
      ['lang="ts"','vue','typescript'],[" lang='typescript'",'svelte','typescript'],
      [' data-lang="ts"','vue','javascript'],['data-lang=ts','vue','javascript'],['lang=tsx-more','vue','javascript'],
      ['lang=ts123','vue','javascript'],['lang=js','vue','javascript'],['','vue','javascript']]) {
      equal(code.sfcScriptLanguage(attrs,host),lang,attrs);
    }
  }
};
checks[process.argv[3]]();
console.log('PASS');
