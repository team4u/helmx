/**
 * Async chunk plan for plugin `client.tsx` code splitting (pure functions, no I/O, no esbuild dependency).
 *
 * Consumes the Pass 1 esbuild metafile (output basename -> output metadata). esbuild's splitter has
 * already classified every output: the entry and every reachable `import()` target carry `entryPoint`,
 * and each remaining output is a chunk shared by >= 2 importers. The only thing derived here is the
 * prerequisite order per dynamic unit: Blob-URL chunks cannot resolve relative imports, so shared
 * chunks must be preloaded through `__helmx_import_chunk` (dependencies first) before a unit's
 * namespace proxies read `globalThis.__helmx_chunk_share`.
 */
import { basename } from 'node:path';

/** Dependency edge between metafile outputs (subset of esbuild `outputs[].imports`). */
export interface ChunkImportEdge {
  path: string;
  kind: string;
  external?: boolean;
}

/** Chunk graph node: esbuild `entryPoint` plus static/dynamic import edges and named exports. */
export interface ChunkGraphNode {
  entryPoint?: string;
  exports?: string[];
  imports?: ReadonlyArray<ChunkImportEdge>;
}

/** Chunk graph: output basename -> node metadata. */
export type ChunkGraph = ReadonlyMap<string, ChunkGraphNode>;

function staticImportTargets(graph: ChunkGraph, file: string): string[] {
  const imports = graph.get(file)?.imports;
  if (!imports) return [];
  const targets: string[] = [];
  for (const imp of imports) {
    if (imp.kind !== 'import-statement') continue;
    const b = basename(imp.path);
    if (graph.has(b)) targets.push(b);
  }
  return targets;
}

function expandStaticDfs(graph: ChunkGraph, seeds: Iterable<string>, options: { allow: (basename: string) => boolean }): Set<string> {
  const visited = new Set<string>();
  const visit = (file: string): void => {
    for (const target of staticImportTargets(graph, file)) {
      if (visited.has(target) || !options.allow(target)) continue;
      visited.add(target);
      visit(target);
    }
  };
  for (const seed of seeds) visit(seed);
  return visited;
}

/**
 * Entry static import closure (includes the entry): depth-first traversal following static
 * `import-statement` edges, keeping only basenames present in the output graph.
 */
export function collectStaticImportClosure(graph: ChunkGraph, entry: string): Set<string> {
  return new Set([entry, ...expandStaticDfs(graph, [entry], { allow: () => true })]);
}

/** Locates the entry output: esbuild records the entry module path (relative to `absWorkingDir`, POSIX) as `entryPoint`. */
export function findEntryOutput(graph: ChunkGraph, moduleRef: string): string | undefined {
  for (const [base, meta] of graph) {
    if (meta.entryPoint === moduleRef) return base;
  }
  return undefined;
}

/** Dynamic units: every output esbuild marked as an entry point except the main entry (`import()` targets). */
export function collectDynamicUnits(graph: ChunkGraph, entry: string): Set<string> {
  const units = new Set<string>();
  for (const [base, meta] of graph) {
    if (base !== entry && meta.entryPoint !== undefined) units.add(base);
  }
  return units;
}

/** Shared async chunks: non-entry outputs outside the entry static closure (esbuild only emits these when shared by >= 2 dynamic units). */
export function collectSharedAsyncChunks(graph: ChunkGraph, baseClosure: ReadonlySet<string>): Set<string> {
  const shared = new Set<string>();
  for (const [base, meta] of graph) {
    if (meta.entryPoint === undefined && !baseClosure.has(base)) shared.add(base);
  }
  return shared;
}

/**
 * Prerequisite preload order for one dynamic unit: the shared async chunks inside its transitive static
 * closure, dependencies before consumers (post-order DFS).
 */
export function computeChunkPreloads(
  graph: ChunkGraph,
  sharedAsyncChunks: ReadonlySet<string>,
  unit: string,
): string[] {
  const reachable = expandStaticDfs(graph, [unit], { allow: () => true });
  const needed = new Set([...reachable].filter((b) => sharedAsyncChunks.has(b)));
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (chunk: string): void => {
    if (visited.has(chunk)) return;
    visited.add(chunk);
    for (const dep of staticImportTargets(graph, chunk)) {
      if (needed.has(dep)) visit(dep);
    }
    order.push(chunk);
  };
  for (const chunk of needed) visit(chunk);
  return order;
}
