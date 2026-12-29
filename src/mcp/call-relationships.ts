import type { CallSiteRow } from '../graph/traversal';
import type { Edge, EdgeKind } from '../types';

const titles: Partial<Record<EdgeKind, [outgoing: string, incoming: string]>> = {
  calls: ['Calls', 'Called by'],
  references: ['References', 'Referenced by'],
  instantiates: ['Instantiates', 'Instantiated by'],
  imports: ['Imports', 'Imported by'],
  navigates: ['Navigates to', 'Navigated from'],
};

/** A plain call is implicit in a callers/callees row, but must be explicit alongside a reference. */
export function relationshipLabel(edges: readonly Edge[]): string {
  const labels = new Set<string>();
  for (const edge of edges) {
    switch (edge.kind) {
      case 'calls': labels.add('call'); break;
      case 'references': labels.add(edge.metadata?.fnRef === true ? 'callback registration' : 'reference'); break;
      case 'instantiates': labels.add('instantiation'); break;
      case 'imports': labels.add('import'); break;
      default: labels.add(edge.kind);
    }
  }
  return labels.size === 1 && labels.has('call') ? '' : [...labels].sort().join(', ');
}

/**
 * Explore and the node trail budget distinct neighbours, not edges. Split the
 * visible rows by kind afterwards, so the same neighbour can be both called
 * and referenced without taking a second slot. Keep site lines and dynamic
 * dispatch notes attached to the relationship that supplied them.
 */
export function formatCallGroups(
  rows: readonly CallSiteRow[],
  limit: number,
  view: 'explore' | 'callees' | 'callers',
  describe: (row: CallSiteRow) => string,
  synthNote: (edge: Edge) => string | null,
): string[] {
  const groups = new Map<EdgeKind, string[]>();
  for (const row of rows.slice(0, limit)) {
    const byKind = new Map<EdgeKind, Edge[]>();
    for (const edge of row.edges) {
      const bucket = byKind.get(edge.kind);
      if (bucket) bucket.push(edge);
      else byKind.set(edge.kind, [edge]);
    }
    for (const [kind, edges] of byKind) {
      const text = describe({ node: row.node, edges, recursive: row.recursive && kind === 'calls' });
      const notes = new Set<string>();
      for (const edge of edges) {
        const note = synthNote(edge);
        if (note) notes.add(note);
        if (kind === 'references' && edge.metadata?.fnRef === true) notes.add('callback registration');
      }
      const items = groups.get(kind) ?? [];
      items.push(notes.size ? `${text} [${[...notes].sort().join(', ')}]` : text);
      groups.set(kind, items);
    }
  }
  const arrow = view === 'explore' ? '' : view === 'callers' ? ' ←' : ' →';
  const lines = [...groups.keys()].sort().map((kind) => {
    const title = titles[kind]?.[view === 'callers' ? 1 : 0] ?? kind;
    return `**${title}${arrow}** ${groups.get(kind)!.join(', ')}`;
  });
  if (rows.length > limit) lines.push(`+${rows.length - limit} more related symbols${arrow}`);
  return lines;
}
