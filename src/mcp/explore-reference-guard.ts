import type { Edge, Node } from '../types';
import { mergeRanges } from './explore-dedup';
import type { ExploreLineRange } from './explore-session-state';

/**
 * A named function sometimes fits in a short answer while the constants it
 * reads do not. Offer only earlier, same-file, single-line definitions. They
 * are inserted after the whole answer is built, so they cannot evict evidence.
 */
export function referencePrefix(
  nodes: readonly Node[], named: ReadonlySet<string>, sent: readonly ExploreLineRange[],
  held: readonly ExploreLineRange[], body: string, outgoing: (id: string) => readonly Edge[],
  render: (range: ExploreLineRange) => string, gap: string,
): { text: string; ranges: ExploreLineRange[] } | undefined {
  if (!sent.length) return;
  const first = Math.min(...sent.map(r => r.start));
  const sources = nodes.filter(n => named.has(n.id) &&
    sent.some(r => r.start <= n.startLine && r.end >= n.endLine)).slice(0, 4);
  if (!sources.length) return;
  const targets = new Set<string>();
  for (const n of sources) {
    for (const e of outgoing(n.id).slice(0, 128)) {
      if (e.kind === 'references') targets.add(e.target);
    }
  }
  const lines = nodes.filter(n => targets.has(n.id) && n.kind === 'constant'
    && n.startLine > 0 && n.startLine === n.endLine && n.endLine < first
    && !held.some(r => r.start <= n.startLine && r.end >= n.startLine)
    && n.name.length > 1 && body.includes(n.name));
  if (!lines.length || lines.length > 3) return;
  const ranges = mergeRanges(lines.map(n => ({ start: n.startLine, end: n.endLine })));
  const text = ranges.map(render).join(gap) + gap;
  return text.length <= 320 ? { text, ranges } : undefined;
}
