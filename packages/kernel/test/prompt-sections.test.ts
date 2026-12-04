import assert from 'node:assert/strict'
import test from 'node:test'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HelmxError } from '@helmx/protocol'
import { assertSafeMessageSurgery, systemSectionsOf, withSections, withToolDeclarations } from '../src/runtime/hook-projection.js'

test('final sections replacement clears trailing system patches so deactivated action references cannot leak back via fallback', { timeout: 60_000 }, () => {
  const history = { role: 'user', content: 'continue' }
  const messages = [
    { role: 'system', content: 'host', sections: { 'profile.system': 'SYS', 'prompt.actions': 'stale catalog' } },
    history,
    {
      role: 'system',
      content: 'plugin message',
      sections: { 'prompt.actions': 'later stale catalog', 'plugin.context': 'keep context' },
      toolsRemoved: ['old_tool'],
    },
  ]
  const desired = [
    { id: 'profile.system', text: 'SYS' },
    { id: 'plugin.context', text: 'keep context' },
  ]
  const original = JSON.stringify(messages)
  const cleared = withSections(messages, desired)
  assert.deepEqual(systemSectionsOf(cleared), desired)
  assert.equal(cleared[1], history, 'user history preserves object reference')
  assert.equal(cleared[2]!['content'], 'plugin message')
  assert.deepEqual(cleared[2]!['toolsRemoved'], ['old_tool'], 'other system fields remain preserved')
  assert.equal(JSON.stringify(messages), original, 'does not mutate original messages')

  const updated = [...desired, { id: 'prompt.actions', text: 'fresh catalog' }]
  assert.deepEqual(systemSectionsOf(withSections(messages, updated)), updated, 'new catalog is not overwritten by trailing stale patches')
})

test('withToolDeclarations clears trailing system tool deltas so mid-transcript SDK reorders cannot resurrect stripped tools', { timeout: 60_000 }, () => {
  const readTool = { name: 'read', description: 'Read file', parameters: {} as never }
  const writeTool = { name: 'write', description: 'Write file', parameters: {} as never }
  const planSaveTool = { name: 'plan_save', description: 'Save plan', parameters: {} as never }
  const history = { role: 'user', content: 'plan this task' }
  const messages = [
    {
      role: 'system',
      content: 'host',
      sections: { 'profile.system': 'SYS' },
      toolsAdded: [readTool, planSaveTool],
    },
    history,
    {
      role: 'system',
      content: 'reorder delta',
      sections: { 'plan.mode': 'keep section' },
      toolsRemoved: [readTool, planSaveTool],
      toolsAdded: [readTool, writeTool, planSaveTool],
    },
  ]
  const original = JSON.stringify(messages)
  const runtimeTools = getCurrentTools(messages as never)
  assert.deepEqual(runtimeTools.map((t) => t.name).sort(), ['plan_save', 'read', 'write'])

  const rewritten = withToolDeclarations(messages, new Set(['read', 'plan_save']), runtimeTools)
  assert.deepEqual(
    getCurrentTools(rewritten as never).map((t) => t.name).sort(),
    ['plan_save', 'read'],
  )
  assert.equal(rewritten[0]!['toolsRemoved'], undefined)
  assert.equal(rewritten[1], history, 'non-system history preserves object reference')
  assert.equal(rewritten[2]!['content'], 'reorder delta')
  assert.deepEqual(rewritten[2]!['sections'], { 'plan.mode': 'keep section' }, 'trailing system sections remain preserved')
  assert.equal(rewritten[2]!['toolsAdded'], undefined)
  assert.equal(rewritten[2]!['toolsRemoved'], undefined)
  assert.equal(JSON.stringify(messages), original, 'does not mutate original messages')
})

test('assertSafeMessageSurgery: leading system base content is immutable while sections, tool declarations, and appended history stay writable', { timeout: 60_000 }, () => {
  const isRewriteOutOfBounds = (detail: string) => (err: unknown) =>
    err instanceof HelmxError && err.code === 'invalid_hook_result' && err.status === 500 && err.message.includes(detail)
  const history = { role: 'user', content: 'hi' }
  const original = [
    { role: 'system', content: 'host base', sections: { 'profile.system': 'SYS' } },
    history,
  ]

  // Accepted: identical base content with rewritten sections / tool declarations and messages appended after history.
  const accepted = assertSafeMessageSurgery(original, [
    { role: 'system', content: 'host base', sections: { 'plugin.context': 'ctx' }, toolsRemoved: ['read'] },
    history,
    { role: 'system', content: 'plugin note' },
  ])
  assert.equal(accepted[1], history, 'preserved history keeps object identity')

  // Rejected: replacing or dropping the leading system base content, in string and text-block forms alike.
  for (const content of [
    'overwritten base',
    '',
    undefined,
    [{ type: 'text', text: 'overwritten base' }],
    [{ type: 'text', text: 'host base' }, { type: 'text', text: 'smuggled tail' }],
  ]) {
    assert.throws(
      () => assertSafeMessageSurgery(original, [{ role: 'system', content, sections: { 'profile.system': 'SYS' } }, history]),
      isRewriteOutOfBounds('base content was overwritten'),
      `leading system content ${JSON.stringify(content)} must be rejected`,
    )
  }

  // Text-block base content is compared by extracted text (block identity is irrelevant), never by object equality.
  const blockOriginal = [{ role: 'system', content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }] }]
  const blockAccepted = assertSafeMessageSurgery(blockOriginal, [
    { role: 'system', content: [{ type: 'text', text: 'line 1' }, { type: 'text', text: 'line 2' }], sections: { 'x.y': 'z' } },
  ])
  assert.deepEqual(blockAccepted[0]!['sections'], { 'x.y': 'z' })
  assert.throws(
    () => assertSafeMessageSurgery(blockOriginal, [{ role: 'system', content: [{ type: 'text', text: 'line 2' }] }]),
    isRewriteOutOfBounds('base content was overwritten'),
  )

  // Structural rejections: no leading system message, empty replacement, truncated history.
  assert.throws(() => assertSafeMessageSurgery(original, []), isRewriteOutOfBounds('non-empty message array'))
  assert.throws(
    () => assertSafeMessageSurgery(original, [history, original[0]!]),
    isRewriteOutOfBounds('first message must remain system'),
  )
  assert.throws(
    () => assertSafeMessageSurgery(original, [original[0]!, { role: 'user', content: 'fabricated' }]),
    isRewriteOutOfBounds('only be appended after'),
  )
})

