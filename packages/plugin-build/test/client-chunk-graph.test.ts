/**
 * Pure-function unit tests for client-chunk-graph over synthetic esbuild metafile output graphs
 * (as emitted by Pass 1 with `splitting: true`): entry static closure, entry/dynamic-unit/shared-chunk
 * classification from esbuild's own `entryPoint` markers, and the prerequisite preload order.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  collectDynamicUnits,
  collectSharedAsyncChunks,
  collectStaticImportClosure,
  computeChunkPreloads,
  findEntryOutput,
} from '../src/client-chunk-graph.js'

interface NodeSpec {
  /** esbuild `entryPoint` (set for the main entry and every `import()` target output). */
  entryPoint?: string
  /** Static import target paths (fed verbatim into imports[].path, normalized by basename inside the function). */
  static?: string[]
  /** Dynamic import edges (recorded by the metafile but irrelevant to classification). */
  dynamic?: string[]
}

type MutableChunkGraph = Map<string, { entryPoint?: string; imports: Array<{ path: string; kind: string; external?: boolean }> }>

function buildGraph(spec: Record<string, NodeSpec>): MutableChunkGraph {
  const graph: MutableChunkGraph = new Map()
  for (const [name, node] of Object.entries(spec)) {
    graph.set(name, {
      ...(node.entryPoint !== undefined ? { entryPoint: node.entryPoint } : {}),
      imports: [
        ...(node.static ?? []).map((path) => ({ path, kind: 'import-statement' })),
        ...(node.dynamic ?? []).map((path) => ({ path, kind: 'dynamic-import' })),
      ],
    })
  }
  return graph
}

test('entry static closure and entry output: depth-first static expansion; the output whose entryPoint equals the module ref is the entry', () => {
  const graph = buildGraph({
    'entry.js': { entryPoint: 'client.tsx', static: ['./a.js', './b.js'] },
    'a.js': { static: ['./nested/x.js'] },
    'b.js': { static: [] },
    'x.js': {},
  })
  graph.get('entry.js')!.imports.push({ path: 'react', kind: 'import-statement' })
  assert.equal(findEntryOutput(graph, 'client.tsx'), 'entry.js')
  assert.equal(findEntryOutput(graph, 'missing.tsx'), undefined)
  const closure = collectStaticImportClosure(graph, 'entry.js')
  assert.deepEqual([...closure], ['entry.js', 'a.js', 'x.js', 'b.js'])
})

test('classification mirrors esbuild: every other entryPoint output is a dynamic unit; outputs without entryPoint outside the entry closure are shared chunks', () => {
  const graph = buildGraph({
    'entry.js': { entryPoint: 'client.tsx', static: ['./base.js', 'chunk-RTX.js'], dynamic: ['./dyn1.js'] },
    'base.js': {},
    'chunk-RTX.js': {},
    'dyn1.js': { entryPoint: 'lazy/one.tsx', static: ['./chunk-S.js', 'chunk-RTX.js'], dynamic: ['./dyn2.js'] },
    'dyn2.js': { entryPoint: 'lazy/nested/two.tsx', static: ['./chunk-S.js'] },
    'chunk-S.js': { static: ['./chunk-T.js'] },
    'chunk-T.js': {},
  })
  const baseClosure = collectStaticImportClosure(graph, 'entry.js')
  assert.deepEqual(collectDynamicUnits(graph, 'entry.js'), new Set(['dyn1.js', 'dyn2.js']))
  assert.deepEqual(collectSharedAsyncChunks(graph, baseClosure), new Set(['chunk-S.js', 'chunk-T.js']))
})

test('no dynamic imports: no units and no shared chunks (the fast-path decision input)', () => {
  const graph = buildGraph({ 'entry.js': { entryPoint: 'client.tsx', static: ['./a.js'] }, 'a.js': {} })
  const baseClosure = collectStaticImportClosure(graph, 'entry.js')
  assert.equal(collectDynamicUnits(graph, 'entry.js').size, 0)
  assert.equal(collectSharedAsyncChunks(graph, baseClosure).size, 0)
})

test('prerequisite preload order: shared chunks of a unit come dependencies-first; entry-carried and dynamic unit chunks are never preloaded', () => {
  const graph = buildGraph({
    'entry.js': { entryPoint: 'client.tsx', static: ['./base.js'], dynamic: ['./dyn1.js', './dyn2.js'] },
    'base.js': {},
    'dyn1.js': { entryPoint: 'a.tsx', static: ['./sharedA.js', './base.js'] },
    'dyn2.js': { entryPoint: 'b.tsx', static: ['./sharedA.js', './dyn1.js'] },
    'sharedA.js': { static: ['./sharedB.js', './base.js'] },
    'sharedB.js': {},
  })
  const baseClosure = collectStaticImportClosure(graph, 'entry.js')
  const units = collectDynamicUnits(graph, 'entry.js')
  const shared = collectSharedAsyncChunks(graph, baseClosure)
  assert.deepEqual(shared, new Set(['sharedA.js', 'sharedB.js']))
  assert.deepEqual(computeChunkPreloads(graph, shared, 'dyn1.js'), ['sharedB.js', 'sharedA.js'])
  assert.deepEqual(computeChunkPreloads(graph, shared, 'dyn2.js'), ['sharedB.js', 'sharedA.js'])
  for (const unit of units) assert.ok(!computeChunkPreloads(graph, shared, unit).includes(unit))
})
