import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  collectDynamicUnits,
  collectSharedAsyncChunks,
  collectStaticImportClosure,
  computeChunkPreloads,
  findEntryOutput,
} from '../src/client-chunk-graph.js'

interface NodeSpec { entryPoint?: string; static?: string[]; dynamic?: string[] }

function buildGraph(spec: Record<string, NodeSpec>) {
  return new Map(
    Object.entries(spec).map(([name, node]) => [
      name,
      {
        ...(node.entryPoint !== undefined ? { entryPoint: node.entryPoint } : {}),
        imports: [
          ...(node.static ?? []).map((path) => ({ path, kind: 'import-statement' })),
          ...(node.dynamic ?? []).map((path) => ({ path, kind: 'dynamic-import' })),
        ],
      },
    ]),
  )
}

test('entry static closure, dynamic unit & shared chunk classification, fast-path, and prerequisite preload order', () => {
  const g1 = buildGraph({ 'entry.js': { entryPoint: 'client.tsx', static: ['./a.js', './b.js'] }, 'a.js': { static: ['./nested/x.js'] }, 'b.js': { static: [] }, 'x.js': {} })
  g1.get('entry.js')!.imports.push({ path: 'react', kind: 'import-statement' })
  assert.equal(findEntryOutput(g1, 'client.tsx'), 'entry.js')
  assert.equal(findEntryOutput(g1, 'missing.tsx'), undefined)
  assert.deepEqual([...collectStaticImportClosure(g1, 'entry.js')], ['entry.js', 'a.js', 'x.js', 'b.js'])

  const g2 = buildGraph({
    'entry.js': { entryPoint: 'client.tsx', static: ['./base.js', 'chunk-RTX.js'], dynamic: ['./dyn1.js'] },
    'base.js': {}, 'chunk-RTX.js': {},
    'dyn1.js': { entryPoint: 'lazy/one.tsx', static: ['./chunk-S.js', 'chunk-RTX.js'], dynamic: ['./dyn2.js'] },
    'dyn2.js': { entryPoint: 'lazy/nested/two.tsx', static: ['./chunk-S.js'] },
    'chunk-S.js': { static: ['./chunk-T.js'] }, 'chunk-T.js': {},
  })
  assert.deepEqual(collectDynamicUnits(g2, 'entry.js'), new Set(['dyn1.js', 'dyn2.js']))
  assert.deepEqual(collectSharedAsyncChunks(g2, collectStaticImportClosure(g2, 'entry.js')), new Set(['chunk-S.js', 'chunk-T.js']))

  const g3 = buildGraph({ 'entry.js': { entryPoint: 'client.tsx', static: ['./a.js'] }, 'a.js': {} })
  assert.equal(collectDynamicUnits(g3, 'entry.js').size, 0)
  assert.equal(collectSharedAsyncChunks(g3, collectStaticImportClosure(g3, 'entry.js')).size, 0)

  const g4 = buildGraph({
    'entry.js': { entryPoint: 'client.tsx', static: ['./base.js'], dynamic: ['./dyn1.js', './dyn2.js'] },
    'base.js': {},
    'dyn1.js': { entryPoint: 'a.tsx', static: ['./sharedA.js', './base.js'] },
    'dyn2.js': { entryPoint: 'b.tsx', static: ['./sharedA.js', './dyn1.js'] },
    'sharedA.js': { static: ['./sharedB.js', './base.js'] }, 'sharedB.js': {},
  })
  const units = collectDynamicUnits(g4, 'entry.js')
  const shared = collectSharedAsyncChunks(g4, collectStaticImportClosure(g4, 'entry.js'))
  assert.deepEqual(shared, new Set(['sharedA.js', 'sharedB.js']))
  assert.deepEqual(computeChunkPreloads(g4, shared, 'dyn1.js'), ['sharedB.js', 'sharedA.js'])
  assert.deepEqual(computeChunkPreloads(g4, shared, 'dyn2.js'), ['sharedB.js', 'sharedA.js'])
  for (const unit of units) assert.ok(!computeChunkPreloads(g4, shared, unit).includes(unit))
})
