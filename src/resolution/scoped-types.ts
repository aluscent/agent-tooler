/** Select a declaration before the matcher discards the receiver's qualifiers.
 * undefined leaves the existing inference/extension/inheritance strategies in
 * charge. null is a definite miss (an external binding or an unresolved tie). */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { dartLibrarySees, dartPrefixSees } from './dart-libraries';
import { stripCommentsForRegex } from './strip-comments';

type Imports = { pkg: string; named: Map<string, string>; stars: Set<string> };
type Usings = { namespaces: string[]; usings: Set<string>; aliases: Map<string, string> };
const imports = new WeakMap<ResolutionContext, Map<string, Imports>>();

export function clearScopedTypes(context: ResolutionContext): void {
  imports.delete(context);
}

// Scala stores Writer::save without the package. Read the package from the
// declaration file, never from its directory. Index selectors by local name.
function importsOf(file: string, context: ResolutionContext): Imports {
  let files = imports.get(context);
  if (!files) imports.set(context, (files = new Map()));
  const hit = files.get(file);
  if (hit) return hit;
  const text = stripCommentsForRegex(context.readFile(file) ?? '', 'java').replace(/`/g, '');
  const pkg = [...text.matchAll(/(?:^|;)[ \t]*package\s+(?!object\b)([\w.]+)/gm)].map(m => m[1]).join('.');
  const named = new Map<string, string>();
  const stars = new Set<string>();
  for (const m of text.matchAll(/(?:^|;)[ \t]*import\s+([\w$.]+)\.(?:\{([^}]*)\}|([\w$*]+(?:\s+as\s+\w+)?))/gm)) {
    const owner = m[1]!.replace(/^_root_\./, '');
    for (const item of (m[2] ?? m[3]!).split(',')) {
      const [name, alias] = item.trim().split(/\s*=>\s*|\s+as\s+/);
      if (name === '_' || name === '*') stars.add(owner);
      else if (name && alias !== '_') named.set(alias ?? name, owner + '.' + name);
    }
  }
  const scope = { pkg, named, stars };
  files.set(file, scope);
  return scope;
}

const kinds = new Set(['class', 'interface', 'struct', 'record', 'enum', 'module', 'object']);
const unique = (ns: Node[]): Node | null => ns.length === 1 ? ns[0]! : null;
type Role = 'instance' | 'object' | 'constructor' | 'super';

export function scopedType(
  written: string, ref: UnresolvedRef, context: ResolutionContext, role: Role,
  options?: { cs?: Usings; dartExtensionDecl?: (n: Node, context: ResolutionContext) => { named: boolean } | null },
): Node | null | undefined {
  const cs = options?.cs;
  const lang = ref.language;
  if (!/^[\w$]+(?:(?:::|\.)[\w$]+)*$/.test(written)) return undefined;
  const raw = written.replace(/::/g, '.').replace(/^_root_\./, '');
  const [head, ...tail] = raw.split('.');
  const scope = lang === 'kotlin' || lang === 'scala' ? importsOf(ref.filePath, context) : undefined;
  const binding = scope?.named.get(head!) ?? cs?.aliases.get(head!);
  const expanded = binding ? [binding, ...tail].join('.') : raw;
  const simple = expanded.slice(expanded.lastIndexOf('.') + 1);
  const types = (name: string) => context.getNodesByName(name).filter(n =>
    (n.language === lang || (lang === 'kotlin' && n.language === 'java')) && kinds.has(n.kind) &&
    !options?.dartExtensionDecl?.(n, context) &&
    (lang !== 'scala' || (role === 'object') === (n.kind === 'module')));
  const candidates = types(simple);
  // One unqualified declaration needs no tie-breaker. Keep framework
  // overload and companion-object matching on their existing paths.
  if (!binding && !tail.length && candidates.length === 1 && role !== 'super' &&
      (!scope || scope.stars.size === 0 || candidates[0]!.filePath === ref.filePath)) return undefined;
  // A local class or a type nested inside the caller wins before imports.
  const caller = context.getNodeById?.(ref.fromNodeId);
  const container = caller?.qualifiedName.split('::') ?? [];
  if (!tail.length && (candidates.length > 1 || binding || role !== 'instance')) {
    const local = (simple === raw ? candidates : types(raw)).filter(n => n.filePath === ref.filePath);
    for (let i = container.length; i >= 0; i--) {
      const qn = [...container.slice(0, i), raw].join('::');
      const match = local.filter(n => n.qualifiedName === qn);
      if (match.length) return unique(match);
    }
  }
  if (!candidates.length) return binding || role === 'super' ? null : undefined;
  const path = (n: Node) => n.qualifiedName.replace(/::/g, '.');
  const fqn = (n: Node) => lang === 'scala'
    ? [importsOf(n.filePath, context).pkg, path(n)].filter(Boolean).join('.') : path(n);
  if (lang === 'dart') {
    const visible = candidates.filter(n => tail.length
      ? dartPrefixSees(ref.filePath, head!, n.filePath, n.name, context)
      : dartLibrarySees(ref.filePath, n.filePath, n.name, context));
    return visible.length || candidates.length > 1 || tail.length ? unique(visible) : undefined;
  }
  if (binding) return unique(candidates.filter(n => fqn(n) === expanded));
  if (tail.length) {
    const exact = candidates.filter(n => fqn(n) === raw || (scope?.pkg && fqn(n) === scope.pkg + '.' + raw));
    if (exact.length) return unique(exact);
    const nested = candidates.filter(n => fqn(n).endsWith('.' + raw));
    // A qualified Python expression may start with a module import. Leave
    // those for the Python module resolver.
    if (!nested.length && lang === 'python' && /^[a-z_]/.test(raw)) return undefined;
    return unique(nested);
  }
  if (scope || cs) {
    const own = candidates.filter(n => scope ? fqn(n) === (scope.pkg ? scope.pkg + '.' : '') + simple
      : cs!.namespaces.some(ns => path(n) === ns + '.' + simple));
    if (own.length) return unique(own);
    const visible = candidates.filter(n => {
      const full = fqn(n);
      const owner = full.slice(0, -(simple.length + 1));
      return scope ? scope.stars.has(owner) : cs!.usings.has(owner);
    });
    if (visible.length) return unique(visible);
  }
  if (candidates.length > 1) return null;
  if (role === 'super') return null;
  if (lang === 'scala' && scope!.stars.size) return null;
  return undefined;
}

export function declaredMethod(
  type: Node, name: string, ref: UnresolvedRef, context: ResolutionContext,
): ResolvedRef | undefined {
  const methods = context.getNodesByQualifiedName(type.qualifiedName + '::' + name)
    .filter(n => n.kind === 'method' && n.filePath === type.filePath &&
      (n.startLine >= type.startLine && n.startLine <= type.endLine));
  const target = methods.find(n => n.isStatic !== true) ?? methods[0];
  return target && { original: ref, targetNodeId: target.id, resolvedBy: 'instance-method', confidence: 0.9 };
}
