/** Calls must identify the declaration, including when a namesake was indexed first. */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';

let root: string;
let graph: CodeGraph;
type Files = Record<string, string>;

function write(files: Files) {
  for (const [file, text] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

async function index(files: Files) {
  root = mkdtempSync(join(tmpdir(), 'scoped-calls-'));
  write(files);
  graph = await CodeGraph.init(root, { index: true });
}

afterEach(() => {
  graph?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

// Assert *all* call targets so a second spurious edge can't pass. Expected
// file, qualified name and source line come from the fixtures, not a search.
function targets(file: string, caller: string, kind = 'calls', isStatic?: boolean): string[] {
  const sources = graph.getNodesInFile(file).filter(n =>
    n.qualifiedName === caller && (isStatic === undefined || !!n.isStatic === isStatic));
  expect(sources.map(n => n.qualifiedName)).toEqual([caller]);
  return graph.getOutgoingEdges(sources[0]!.id).filter(e => e.kind === kind).map(e => {
    const n = graph.getNode(e.target)!;
    return `${n.filePath}:${n.startLine} ${n.qualifiedName}`;
  }).sort();
}

async function rendered(symbol: string, where: string) {
  for (const [tool, args] of [['codegraph_explore', { query: symbol }], ['codegraph_callees', { symbol }]] as const) {
    const res = await new ToolHandler(graph).execute(tool, args);
    expect(res.content[0]?.text).toContain(where);
  }
  const text = execFileSync(process.execPath, [resolve(__dirname, '../dist/bin/codegraph.js'), 'callees', symbol, '-p', root], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
  });
  expect(text.replace(/\\/g, '/')).toContain(where);
}

describe('imported and nested receivers (#6)', () => {
  for (const lang of ['cs', 'kt', 'dart'] as const) {
    it(`${lang} follows the selected package across sync`, async () => {
      const file = 'main.' + lang;
      const path = (p: string) => lang === 'dart' ? `lib/${p}/writer.dart` : `${p}/Writer.${lang}`;
      const writer = (p: string) => ({
        cs: `namespace App.${p};\npublic class Writer {\n public string save() { return "${p}"; }\n}`,
        kt: `package app.${p}\nclass Writer {\n fun save(): String = "${p}"\n}`,
        dart: `class Writer {\n String save() => '${p}';\n}`,
      })[lang];
      const main = (p: string) => ({
        cs: `using App.${p};
class Main {
 string param(Writer w) { return w.save(); }
 string local() {
   var w = new Writer();
   return w.save();
 }
}`,
        kt: `import app.${p}.*
fun param(w: Writer): String = w.save()
fun local(): String {
 val w = Writer()
 return w.save()
}`,
        dart: `import 'package:app/${p}/writer.dart';
String param(Writer w) { return w.save(); }
String local() {
 final w = Writer();
 return w.save();
}`,
      })[lang];
      await index({
        ...(lang === 'dart' ? { 'pubspec.yaml': 'name: app\n' } : {}),
        [path('Csv')]: writer('Csv'), [path('Json')]: writer('Json'), [file]: main('Json'),
        ...(lang === 'kt' ? { 'Use.kt': 'package app.Json\nfun own(w: Writer) = w.save()' } : {}),
      });
      for (const p of ['Json', 'Csv']) {
        if (p === 'Csv') {
          write({ [file]: main(p) });
          await graph.sync();
        }
        const pkg = lang === 'kt' ? 'app.' + p + '::' : lang === 'cs' ? 'App.' + p + '::' : '';
        for (const caller of ['param', 'local']) {
          const edges = targets(file, (lang === 'cs' ? 'Main::' : '') + caller);
          expect(edges.filter(e => e.endsWith('::save'))).toEqual([path(p) + (lang === 'dart' ? ':2 ' : ':3 ') + pkg + 'Writer::save']);
        }
        if (lang === 'kt') expect(targets('Use.kt', 'app.Json::own')).toEqual(['Json/Writer.kt:3 app.Json::Writer::save']);
      }
    });
  }

  for (const lang of ['kt', 'cs', 'swift', 'py', 'rb'] as const) {
    it(`${lang} retains explicit and lexical outer names`, async () => {
      const file = 'main.' + lang;
      const type = (outer: string) => ({
        kt: `class ${outer} {\n class Builder {\n  fun build() = "${outer}"\n }\n fun copy(): String {\n  val b = Builder()\n  return b.build()\n }\n}\n`,
        cs: `class ${outer} {\n public class Builder {\n  public string build() { return "${outer}"; }\n }\n string copy() {\n  var b = new Builder();\n  return b.build();\n }\n}\n`,
        swift: `class ${outer} {\n class Builder {\n  func build() -> String { return "${outer}" }\n }\n func copy() -> String {\n  let b = Builder()\n  return b.build()\n }\n}\n`,
        py: `class ${outer}:\n    class Builder:\n        def build(self):\n            return "${outer}"\n`,
        rb: `module ${outer}\n  class Builder\n    def build\n      "${outer}"\n    end\n  end\nend\n`,
      })[lang];
      const caller = {
        kt: 'fun param(b: Response.Builder) = b.build()\nfun local(): String {\n val b = Response.Builder()\n return b.build()\n}',
        cs: 'class Use {\n string param(Response.Builder b) { return b.build(); }\n string local() {\n  var b = new Response.Builder();\n  return b.build();\n }\n}',
        swift: 'func param(b: Response.Builder) -> String { return b.build() }\nfunc local() -> String {\n let b = Response.Builder()\n return b.build()\n}',
        py: 'def param(b: Response.Builder):\n    return b.build()\ndef local():\n    b = Response.Builder()\n    return b.build()',
        rb: 'def local\n  b = Response::Builder.new\n  b.build\nend',
      }[lang];
      await index({ [file]: type('Request') + type('Response') + caller + '\n' });
      const line = lang === 'py' ? 7 : lang === 'rb' ? 10 : 12;
      const want = [file + ':' + line + ' Response::Builder::build'];
      const prefix = lang === 'cs' ? 'Use::' : '';
      expect(targets(file, prefix + 'local').filter(e => e.endsWith('::build'))).toEqual(want);
      if (lang !== 'rb') expect(targets(file, prefix + 'param')).toEqual(want);
      if (lang !== 'rb' && lang !== 'py') {
        expect(targets(file, 'Response::copy').filter(e => e.endsWith('::build'))).toEqual(want);
        expect(targets(file, 'Request::copy').filter(e => e.endsWith('::build'))).toEqual([file + ':3 Request::Builder::build']);
      }
    });
  }
});

describe('Scala names in scope (#6, #8)', () => {
  const writer = (p: string) => `package example.${p}
class Writer(val x: String) {
  def save(): String = "${p}"
}
object Tools {
  def load(): String = "${p}"
}`;
  for (const swap of [false, true]) {
    it(`constructors, objects, locals and chains survive an import edit (swap = ${swap})`, async () => {
      const json = swap ? 'a.scala' : 'z.scala';
      const csv = swap ? 'z.scala' : 'a.scala';
      const main = (pkg: string) => `import example.${pkg}.{Writer, Tools}
object Use {
  def make() = new Writer("x")
  def chained() = new Writer("y").save()
  def loadIt() = Tools.load()
  def param(w: Writer) = w.save()
  def local() = {
    val w = new Writer("a")
    w.save()
  }
}`;
      await index({ [csv]: writer('csv'), [json]: writer('json'), 'Main.scala': main('json') });
      for (const [pkg, file] of [['json', json], ['csv', csv], ['external', '']] as const) {
        if (pkg !== 'json') {
          write({ 'Main.scala': main(pkg) });
          await graph.sync();
        }
        for (const name of ['make', 'chained', 'local']) {
          expect(targets('Main.scala', 'Use::' + name, 'instantiates')).toEqual(file ? [file + ':2 Writer'] : []);
        }
        for (const name of ['chained', 'param', 'local']) {
          expect(targets('Main.scala', 'Use::' + name)).toEqual(file ? [file + ':3 Writer::save'] : []);
        }
        expect(targets('Main.scala', 'Use::loadIt')).toEqual(file ? [file + ':6 Tools::load'] : []);
        if (!swap && pkg === 'json') await rendered('chained', file + ':3');
      }
    });
  }
  it('distinguishes renamed imports, package aliases, lexical shadowing and ambiguity', async () => {
    await index({
      'a.scala': writer('csv'), 'b.scala': writer('json'),
      'Alias.scala': `import example.json.{Writer => JsonWriter, Tools => JsonTools}
import example.{json => data}
object Via {
 def direct() = new JsonWriter("x").save()
 def tool() = JsonTools.load()
 def qualified() = data.Tools.load()
 def typed(w: data.Writer) = w.save()
}`,
      'Local.scala': `import example.json.Writer
object Owner {
 def inside() = {
   class Writer { def save() = "local" }
   new Writer().save()
 }
 def outside() = new Writer("out").save()
}`,
      'Amb.scala': 'object Ambiguous { def run(w: Writer) = w.save() }',
    });
    for (const name of ['direct', 'typed']) expect(targets('Alias.scala', 'Via::' + name)).toEqual(['b.scala:3 Writer::save']);
    for (const name of ['qualified', 'tool']) expect(targets('Alias.scala', 'Via::' + name)).toEqual(['b.scala:6 Tools::load']);
    expect(targets('Local.scala', 'Owner::inside')).toEqual(['Local.scala:4 Owner::inside::Writer::save']);
    expect(targets('Local.scala', 'Owner::outside')).toEqual(['b.scala:3 Writer::save']);
    expect(targets('Amb.scala', 'Ambiguous::run')).toEqual([]);
  });
});

it('Kotlin dispatches super to ancestors and this to the override (#7)', async () => {
  await index({
    'Base.kt': 'open class Parent {\n open fun label() = "parent"\n}\nclass Other {\n fun label() = "other"\n}',
    'Main.kt': `class Child : Parent() {
  override fun label() = super.label()
  fun stop() = super.label()
  fun own() = this.label()
  fun plain() = label()
}
interface Named {
  fun name() = "named"
}
interface Another {
  fun name() = "other"
}
class Both : Named, Another {
  override fun name() = super<Named>.name()
  fun second() = super<Another>.name()
}
class External : Unknown() {
  fun missing() = super.label()
}
class Leaf : Parent() {
  fun inherited() = super.label()
}`,
  });
  for (const name of ['Child::label', 'Child::stop', 'Leaf::inherited']) {
    expect(targets('Main.kt', name)).toEqual(['Base.kt:2 Parent::label']);
  }
  for (const name of ['Child::own', 'Child::plain']) expect(targets('Main.kt', name)).toEqual(['Main.kt:2 Child::label']);
  expect(targets('Main.kt', 'Both::name')).toEqual(['Main.kt:8 Named::name']);
  expect(targets('Main.kt', 'Both::second')).toEqual(['Main.kt:11 Another::name']);
  expect(targets('Main.kt', 'External::missing')).toEqual([]);
  await rendered('stop', 'Base.kt:2');
});

it('Ruby super forwards to the next owner of the same kind after a mixin edit (#10)', async () => {
  const sub = `class Child < Middle
  include Mix
  def initialize(x)
    super
  end
  def run(x)
    super(x)
  end
  def self.run(x)
    super
  end
  def plain()
    run(1)
  end
  def alone()
    super()
  end
end
class External < Unknown
  def run(x)
    super(x)
  end
end`;
  await index({
    'base.rb': `class Base
  def initialize(x)
  end
  def run(x)
  end
  def self.run(x)
  end
  def alone()
  end
end
class Middle < Base
end
module Mix
  def run(x)
  end
end`, 'child.rb': sub,
  });
  expect(targets('child.rb', 'Child::initialize')).toEqual(['base.rb:2 Base::initialize']);
  expect(targets('child.rb', 'Child::run', 'calls', false)).toEqual(['base.rb:14 Mix::run']);
  expect(targets('child.rb', 'Child::run', 'calls', true)).toEqual(['base.rb:6 Base::run']);
  expect(targets('child.rb', 'Child::alone')).toEqual(['base.rb:8 Base::alone']);
  expect(targets('child.rb', 'Child::plain')).toEqual(['child.rb:6 Child::run']);
  expect(targets('child.rb', 'External::run')).toEqual([]);
  await rendered('Child::alone', 'base.rb:8');
  write({ 'child.rb': sub.replace('  include Mix', '') });
  await graph.sync();
  expect(targets('child.rb', 'Child::run', 'calls', false)).toEqual(['base.rb:4 Base::run']);
});

for (const swap of [false, true]) {
  it(`PHP resolves functions separately from class aliases and constants (#9, swap = ${swap})`, async () => {
    const json = swap ? 'a.php' : 'z.php';
    const csv = swap ? 'z.php' : 'a.php';
    const main = String.raw`<?php
namespace Page;
use App\Json as J;
use Some\Type as encode;
use const Some\VALUE as encode;
use function App\Json\encode;
use function App\Json\pretty as nice;
use function External\pretty as remote;
function imported() { return encode(); }
function aliased() { return nice(); }
function full() { return \App\Json\pretty(); }
function viaNamespace() { return J\pretty(); }
function missing() { return remote(); }
function same() { return imported(); }
function back() { return globalName(); }
`;
    await index({
      [csv]: '<?php namespace App\\Csv;\nfunction encode() {return "csv";}',
      [json]: '<?php namespace App\\Json;\nfunction encode() {return "json";}\nfunction pretty() {}',
      'global.php': '<?php function globalName() {}', 'main.php': main,
    });
    expect(targets('main.php', 'Page::imported')).toEqual([json + ':2 App\\Json::encode']);
    for (const name of ['aliased', 'full', 'viaNamespace']) {
      expect(targets('main.php', 'Page::' + name)).toEqual([json + ':3 App\\Json::pretty']);
    }
    if (!swap) await rendered('aliased', json + ':3');
    expect(targets('main.php', 'Page::missing')).toEqual([]);
    expect(targets('main.php', 'Page::same')).toEqual(['main.php:9 Page::imported']);
    expect(targets('main.php', 'Page::back')).toEqual(['global.php:1 globalName']);
    write({ 'main.php': main.replace('Json\\encode', 'Csv\\encode') });
    await graph.sync();
    expect(targets('main.php', 'Page::imported')).toEqual([csv + ':2 App\\Csv::encode']);
  });
}

for (const java of [true, false]) {
  it(`${java ? 'Java' : 'C++'} explicit fields bypass shadowing locals (#13)`, async () => {
    const file = java ? 'Report.java' : 'report.cpp';
    const type = java ? 'class' : 'struct';
    const field = java ? 'this.writer' : 'this->writer';
    const code = `${type} AccountWriter { void flush(){} };
${type} DebugWriter { void flush(){} };
${type} Base {
 AccountWriter writer;
};
${type} Outer ${java ? 'extends' : ':'} Base {
 void byField(DebugWriter writer) { ${field}.flush(); }
 void byLocal(DebugWriter writer) { writer.flush(); }
 void shadow() { DebugWriter writer${java ? ' = new DebugWriter()' : ''}; ${field}.flush(); }
 void unshadowed() { ${field}.flush(); }
 ${java ? 'class Inner { void nested(DebugWriter writer) { Outer.this.writer.flush(); } }' : ''}
};
${type} Unknown {
 External writer;
 void see(DebugWriter writer) { ${field}.flush(); }
};`;
    await index({ [file]: code });
    for (const name of ['byField', 'shadow', 'unshadowed', ...(java ? ['Inner::nested'] : [])]) {
      expect(targets(file, 'Outer::' + name)).toEqual([file + ':1 AccountWriter::flush']);
    }
    expect(targets(file, 'Outer::byLocal')).toEqual([file + ':2 DebugWriter::flush']);
    expect(targets(file, 'Unknown::see')).toEqual([]);
    await rendered('byField', file + ':1');
    write({ [file]: code.replace('byField(DebugWriter writer)', 'byField(DebugWriter debug)') });
    await graph.sync();
    expect(targets(file, 'Outer::byField')).toEqual([file + ':1 AccountWriter::flush']);
    expect(targets(file, 'Outer::byLocal')).toEqual([file + ':2 DebugWriter::flush']);
  });
}
