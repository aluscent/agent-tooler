import { describe, expect, it } from 'vitest';
import type { Edge, Node } from '../src/types';
import { referencePrefix } from '../src/mcp/explore-reference-guard';

const node = (id: string, start: number, end = start, kind = 'constant') =>
  ({ id, name: id, startLine: start, endLine: end, kind } as Node);
const use = node('processInput', 20, 25, 'function');
const a = node('FIRST', 1);
const b = node('SECOND', 2);
const nodes = [use, a, b];
const query = new Set([use.id]);
const sent = [{ start: 17, end: 27 }];
const body = 'function processInput() { return FIRST + SECOND }';
const outgoing = () => [a, b].map(n => ({ target: n.id, kind: 'references' } as Edge));
const render = (r: {start: number; end: number}) => r.start + '-' + r.end;

describe('spare room for referenced constants', () => {
  it('coalesces definitions and excludes lines already held by this session', () => {
    const collect = (held: typeof sent) => referencePrefix(nodes, query, sent, held, body, outgoing, render, '|');
    expect(collect([])).toEqual({ text:'1-2|', ranges:[{start:1, end:2}] });
    expect(collect([{start:1,end:1}])?.text).toBe('2-2|');
    expect(collect([{start:1,end:2}])).toBeUndefined();
  });

  it('requires a named, delivered body and a same-file reference in the text', () => {
    const collect = (available: Node[], text = body) =>
      referencePrefix(available,query,sent,[],text,outgoing,render,'|');
    expect(collect([a,b])).toBeUndefined();
    expect(collect([use])).toBeUndefined();
    expect(collect([use, node('FIRST',1,3), node('SECOND',30)])).toBeUndefined();
    expect(collect([use, node('FIRST',20)])).toBeUndefined();
    expect(collect(nodes,'return 42')).toBeUndefined();
    expect(referencePrefix(nodes, new Set(),sent,[],body,outgoing,render,'|')).toBeUndefined();
    expect(referencePrefix(nodes,query,[{start:20,end:21}],[],body,outgoing,render,'|')).toBeUndefined();
    expect(referencePrefix(nodes,query,sent,[],body,()=>[],render,'|')).toBeUndefined();
  });

  it('counts source and the gap against the 320-character bound', () => {
    const collect = (n: number) => referencePrefix(nodes,query,sent,[],body,outgoing,()=>'x'.repeat(n),'|');
    expect(collect(319)?.text).toHaveLength(320);
    expect(collect(320)).toBeUndefined();
  });
});
