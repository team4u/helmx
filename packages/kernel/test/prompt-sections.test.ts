import assert from 'node:assert/strict'
import { test } from 'vitest'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HelmxError } from '@helmx/protocol'
import { assertSafeMessageSurgery, systemSectionsOf, withSections, withToolDeclarations } from '../src/runtime/hook-projection.js'

test('withSections & withToolDeclarations clear trailing system patches/deltas without mutating originals', () => {
  const history = { role: 'user', content: 'continue' }
  const secMsgs = [
    { role: 'system', content: 'host', sections: { 'profile.system': 'SYS', 'prompt.actions': 'stale catalog' } },
    history,
    { role: 'system', content: 'plugin message', sections: { 'prompt.actions': 'later stale', 'plugin.context': 'keep context' }, toolsRemoved: ['old_tool'] },
  ]
  const origSec = JSON.stringify(secMsgs)
  const desired = [{ id: 'profile.system', text: 'SYS' }, { id: 'plugin.context', text: 'keep context' }]
  const cleared = withSections(secMsgs, desired)
  assert.deepEqual(systemSectionsOf(cleared), desired)
  assert.equal(cleared[1], history)
  assert.equal(cleared[2]!['content'], 'plugin message')
  assert.deepEqual(cleared[2]!['toolsRemoved'], ['old_tool'])
  assert.equal(JSON.stringify(secMsgs), origSec)
  const updated = [...desired, { id: 'prompt.actions', text: 'fresh catalog' }]
  assert.deepEqual(systemSectionsOf(withSections(secMsgs, updated)), updated)

  const readTool = { name: 'read', description: 'Read', parameters: {} as never }
  const writeTool = { name: 'write', description: 'Write', parameters: {} as never }
  const planSaveTool = { name: 'plan_save', description: 'Save', parameters: {} as never }
  const toolMsgs = [
    { role: 'system', content: 'host', sections: { 'profile.system': 'SYS' }, toolsAdded: [readTool, planSaveTool] },
    history,
    { role: 'system', content: 'reorder delta', sections: { 'plan.mode': 'keep section' }, toolsRemoved: [readTool, planSaveTool], toolsAdded: [readTool, writeTool, planSaveTool] },
  ]
  const origTool = JSON.stringify(toolMsgs)
  const runtimeTools = getCurrentTools(toolMsgs as never)
  assert.deepEqual(runtimeTools.map((t) => t.name).sort(), ['plan_save', 'read', 'write'])

  const rewritten = withToolDeclarations(toolMsgs, new Set(['read', 'plan_save']), runtimeTools)
  assert.deepEqual(getCurrentTools(rewritten as never).map((t) => t.name).sort(), ['plan_save', 'read'])
  assert.equal(rewritten[0]!['toolsRemoved'], undefined)
  assert.equal(rewritten[1], history)
  assert.equal(rewritten[2]!['content'], 'reorder delta')
  assert.deepEqual(rewritten[2]!['sections'], { 'plan.mode': 'keep section' })
  assert.equal(rewritten[2]!['toolsAdded'], undefined)
  assert.equal(rewritten[2]!['toolsRemoved'], undefined)
  assert.equal(JSON.stringify(toolMsgs), origTool)
})

test('assertSafeMessageSurgery enforces immutable leading system base while allowing sections/tools/appends', () => {
  const isOutOfBounds = (detail: string) => (err: unknown) =>
    err instanceof HelmxError && err.code === 'invalid_hook_result' && err.status === 500 && err.message.includes(detail)
  const history = { role: 'user', content: 'hi' }
  const original = [{ role: 'system', content: 'host base', sections: { 'profile.system': 'SYS' } }, history]

  const accepted = assertSafeMessageSurgery(original, [
    { role: 'system', content: 'host base', sections: { 'plugin.context': 'ctx' }, toolsRemoved: ['read'] },
    history,
    { role: 'system', content: 'plugin note' },
  ])
  assert.equal(accepted[1], history)

  for (const content of ['overwritten base', '', undefined, [{ type: 'text', text: 'overwritten base' }], [{ type: 'text', text: 'host base' }, { type: 'text', text: 'smuggled' }]]) {
    assert.throws(() => assertSafeMessageSurgery(original, [{ role: 'system', content, sections: { 'profile.system': 'SYS' } }, history]), isOutOfBounds('base content was overwritten'))
  }

  const blockOrig = [{ role: 'system', content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }] }]
  assert.deepEqual(assertSafeMessageSurgery(blockOrig, [{ role: 'system', content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }], sections: { 'x.y': 'z' } }])[0]!['sections'], { 'x.y': 'z' })
  assert.throws(() => assertSafeMessageSurgery(blockOrig, [{ role: 'system', content: [{ type: 'text', text: 'line 2' }] }]), isOutOfBounds('base content was overwritten'))

  assert.throws(() => assertSafeMessageSurgery(original, []), isOutOfBounds('non-empty message array'))
  assert.throws(() => assertSafeMessageSurgery(original, [history, original[0]!]), isOutOfBounds('first message must remain system'))
  assert.throws(() => assertSafeMessageSurgery(original, [original[0]!, { role: 'user', content: 'fabricated' }]), isOutOfBounds('only be appended after'))
})
