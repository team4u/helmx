import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import { useTempDir } from '@helmx/test-kit/node'
import { EDIT_TOOL_RESULT_SCHEMA, type EditToolResult, type JsonSchema, validateOrThrow } from '@helmx/protocol'
import { createEditTool, createReadTool } from '../src/runtime/tools.js'
import { guardToolExecutionResult } from '../src/runtime/tools/tool-result-contract.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { makeMockToolApi, makeRecordingFileEnv, makeTestToolDeps } from './helpers/tool-fixture.js'

const textOf = (r: ToolExecutionResult) => r.output?.map((b) => b.type === 'text' ? b.text : '').join('\n') ?? ''
function version(r: ToolExecutionResult): string {
  assert.ok(!r.isError, textOf(r))
  const revision = (r.structuredOutput as { revision?: string }).revision
  assert.ok(revision && /^[0-9a-f]{64}$/.test(revision) && textOf(r).includes(revision), textOf(r))
  return revision
}
function tools(deps: HelmxToolDeps, dir: string) {
  const api = makeMockToolApi(dir)
  const read = createReadTool(deps)
  const edit = createEditTool(deps)
  return {
    view: async (path: string) => {
      const result = await read.execute({ path, editable: true }, api, BACKGROUND_CONTEXT)
      assert.ok(result.kind === undefined)
      return result
    },
    change: async (args: Parameters<typeof edit.execute>[0]) => {
      const result = await edit.execute(args, api, BACKGROUND_CONTEXT)
      assert.ok(result.kind === undefined)
      return guardToolExecutionResult(result, deps.redact, {
        toolName: 'edit', structuredOutputSchema: edit.structuredOutputSchema as JsonSchema, presentationMetaSchema: EDIT_TOOL_RESULT_SCHEMA, enforceSchemas: true,
      })
    },
  }
}
function failure(r: ToolExecutionResult, code: string) {
  assert.equal(r.isError, true, textOf(r))
  const data = r.structuredOutput as { error: { code: string; editIndex?: number; line?: number; matchLines?: number[] }; revision?: string }
  assert.equal(data?.error?.code, code, textOf(r))
  return data
}

test('versioned edit: same-snapshot mixed operations, fresh coordinates and stale versions across aliases and concurrent edits', async (t) => {
  const dir = useTempDir(t, 'helmx-mixed-edits-')
  const { view, change } = tools(await makeTestToolDeps(dir), dir)
  const path = 'example.ts'
  const original = '\uFEFFfirst\r\nsecond\r\ntarget target\r\ntarget\r\nlast\r\n'
  writeFileSync(join(dir, path), original)
  writeFileSync(join(dir, 'other.ts'), original)
  const revision = version(await view(path))
  const other = await change({ path: 'other.ts', revision, start: 3, end: 3, newText: 'wrong' })
  assert.equal(failure(other, 'revision_conflict').revision, version(await view('other.ts')))
  assert.equal(readFileSync(join(dir, 'other.ts'), 'utf8'), original)
  const first = await change({ path: `./${path}`, revision, edits: [
    { start: 3, end: 3, oldText: 'target', newText: 'changed', replaceAll: true },
    { after: 1, text: 'added' }, { start: 5, end: 5, newText: '' },
    { oldText: 'second', newText: 'second!' },
  ] })
  const fresh = version(first)
  assert.notEqual(fresh, revision)
  assert.equal(fresh, version(await view(path)))
  validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, first.details, 'edit details')
  assert.equal((first.details as EditToolResult).replaced, true)
  assert.match(textOf(first), /\+4 \| changed changed/)
  const after = '\uFEFFfirst\r\nadded\r\nsecond!\r\nchanged changed\r\ntarget\r\n'
  assert.equal(readFileSync(join(dir, path), 'utf8'), after)
  const stale = await change({ path, revision, start: 4, end: 4, newText: 'never' })
  assert.equal(failure(stale, 'revision_conflict').revision, fresh)
  assert.match(textOf(stale), /4 \| changed changed/)
  assert.equal(readFileSync(join(dir, path), 'utf8'), after)
  const both = await Promise.all(['A', 'B'].map((newText) => change({ path, revision: fresh, start: 4, end: 4, newText })))
  assert.equal(both.filter((r) => r.isError).length, 1)
  assert.equal(failure(both.find((r) => r.isError)!, 'revision_conflict').revision, version(both.find((r) => !r.isError)!))
  const latest = version(await view(path))
  writeFileSync(join(dir, path), after.replace(/\r\n/g, '\n'))
  failure(await change({ path, revision: latest, oldText: 'first', newText: 'blocked' }), 'revision_conflict')
})

test('versioned edit: remote target, identifiers, no-op, invalid or conflicting batch, and redacted conflict never write', async () => {
  const path = 'demo.ts', dir = '/repo', abs = `${dir}/${path}`
  const original = 'first\nsecond\nthird\n'
  const files = new Map([[abs, original]])
  const { env, calls } = makeRecordingFileEnv({ files })
  let node = 'remote-a'
  const deps = {
    assertNodeAccess() {},
    nodeIdOf: () => node, envFabric: { envFor: () => env, isOnline: () => true, nodePlatformOf: () => 'linux' },
    redact: (text: string) => text.replaceAll('protected\nvalue', '[REDACTED]'),
  } as unknown as HelmxToolDeps
  const { view, change } = tools(deps, dir)
  const revision = version(await view(path))
  node = 'remote-b'
  failure(await change({ path, revision, before: 1, text: 'oops' }), 'revision_conflict')
  node = 'remote-a'
  assert.equal(version(await change({ path, revision, start: 1, end: 1, newText: 'first' })), revision)
  for (const args of [
    { start: 1, end: 1, newText: 'no version' }, { revision, before: 1, after: 2, text: 'invalid' },
    { revision, start: 2, end: 1, newText: 'reversed' }, { revision, start: 1.5, end: 2, newText: 'invalid' },
    { revision, after: 1, text: 'oops', edits: [{ oldText: 'first', newText: '1' }] },
  ]) failure(await change({ path, ...args }), 'invalid_args')
  const pair = { start: 2, end: 3, newText: 'changed' }
  failure(await change({ path, revision, edits: [pair, { oldText: 'third', newText: 'other' }] }), 'overlap')
  const miss = await change({ path, revision, edits: [pair, { start: 1, end: 1, oldText: 'third', newText: '3' }] })
  assert.equal(failure(miss, 'not_found').error.editIndex, 1)
  for (const replaceAll of [true, false]) {
    files.set(abs, 'const userName = getName()\n')
    failure(await change({ path, oldText: 'user ', newText: 'account ', replaceAll }), 'not_found')
  }
  files.set(abs, `first\n${'x'.repeat(60_000)}`)
  const paged = version(await view(path))
  failure(await change({ path, revision: paged, start: 1, end: 2, newText: '' }), 'unsafe_snapshot')
  files.set(abs, 'first\nprotected\nvalue\nlast\n')
  const hidden = await change({ path, revision, start: 2, end: 3, newText: 'x' })
  failure(hidden, 'unsafe_snapshot')
  assert.ok(!JSON.stringify(hidden).includes('protected'))
  assert.equal(calls.filter((c) => c.method === 'writeFile').length, 0)
  files.set(abs, original)
  const applied = await change({ path, revision, before: 2, text: 'inserted' })
  assert.equal(version(applied), version(await view(path)))
  assert.equal(files.get(abs), 'first\ninserted\nsecond\nthird\n')
  assert.equal(calls.filter((c) => c.method === 'writeFile').length, 1)
})
