/**
 * Async chunk plan for plugin `client.tsx` code splitting (pure functions over Pass 1 esbuild metafile).
 */
import { basename } from 'node:path';

export interface ChunkImportEdge {
  path: string;
  kind: string;
  external?: boolean;
}

export interface ChunkGraphNode {
  entryPoint?: string;
  exports?: string[];
  imports?: ReadonlyArray<ChunkImportEdge>;
}

export type ChunkGraph = ReadonlyMap<string, ChunkGraphNode>;

function staticImportTargets(graph: ChunkGraph, file: string): string[] {
  const out: string[] = [];
  for (const imp of graph.get(file)?.imports ?? []) {
    if (imp.kind !== 'import-statement') continue;
    const b = basename(imp.path);
    if (graph.has(b)) out.push(b);
  }
  return out;
}

function expandStaticDfs(graph: ChunkGraph, seeds: Iterable<string>): Set<string> {
  const visited = new Set<string>();
  const visit = (file: string): void => {
    for (const target of staticImportTargets(graph, file)) {
      if (visited.has(target)) continue;
      visited.add(target);
      visit(target);
    }
  };
  for (const seed of seeds) visit(seed);
  return visited;
}

export const collectStaticImportClosure = (graph: ChunkGraph, entry: string): Set<string> =>
  new Set([entry, ...expandStaticDfs(graph, [entry])]);

export function findEntryOutput(graph: ChunkGraph, moduleRef: string): string | undefined {
  for (const [base, meta] of graph) if (meta.entryPoint === moduleRef) return base;
  return undefined;
}

export function collectDynamicUnits(graph: ChunkGraph, entry: string): Set<string> {
  const units = new Set<string>();
  for (const [base, meta] of graph) if (base !== entry && meta.entryPoint !== undefined) units.add(base);
  return units;
}

export function collectSharedAsyncChunks(graph: ChunkGraph, baseClosure: ReadonlySet<string>): Set<string> {
  const shared = new Set<string>();
  for (const [base, meta] of graph) if (meta.entryPoint === undefined && !baseClosure.has(base)) shared.add(base);
  return shared;
}

/** Prerequisite preload order (dependencies first) for one dynamic unit's shared async chunks. */
export function computeChunkPreloads(
  graph: ChunkGraph,
  sharedAsyncChunks: ReadonlySet<string>,
  unit: string,
): string[] {
  const needed = new Set([...expandStaticDfs(graph, [unit])].filter((b) => sharedAsyncChunks.has(b)));
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (chunk: string): void => {
    if (visited.has(chunk)) return;
    visited.add(chunk);
    for (const dep of staticImportTargets(graph, chunk)) if (needed.has(dep)) visit(dep);
    order.push(chunk);
  };
  for (const chunk of needed) visit(chunk);
  return order;
}
