import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import type { ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:collaboration'
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const task = { dispatchId: 'a'.repeat(32), sourceConversationId: 1, targetConversationId: 2, status: 'pending', text: 'Review design', reports: [] }
const confirm = () => mustQuery(document.body, '[role="alertdialog"]')
let History: ComponentType<{
  scope: typeof scope; directoryDoc: string; targetConversationId: number; revision: string; saved: () => void; jump: (target: string) => void
}>
let Dialog: ComponentType<{ conversationId: number; close: () => void }>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))
  const client = await importCompiledPluginClient(pluginId, root, 'history.tsx')
  History = client.DispatchHistory as typeof History
  Dialog = client.DispatchDialog as typeof Dialog
})
beforeEach(() => resetHappyDom())

test('scoped history distinguishes the original sender from the actual recipient, and confirms closing by ID alone', async () => {
  const jumps: string[] = []
  let saves = 0
  const reports = [{ delivery: 'delivered', recipientConversationId: 3, summary: 'Waiting for input' }]
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2), makeConversation(3)],
    onAction: (_, action) => action === 'dispatches' ? { total: 1, dispatches: [{ ...task, scope, reports, status: 'blocked' }] } : { closed: true },
  })
  let directory = { byConversation: { 1: scope.id, 2: scope.id } }
  h.port.getPluginDocValue = key => key === `${scope.pluginId}/directory` ? directory : undefined
  const props = { scope, directoryDoc: 'directory', targetConversationId: 2, saved: () => { saves++ }, jump: (target: string) => jumps.push(target) }
  await h.withMount(<History {...props} revision="1" />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /Blocked.*Delivered to #3.*Waiting for input/)
    await actClick(buttonByText(container, /Review design/))
    assert.deepEqual(jumps, ['conversation:1'])
    await actClick(buttonByText(container, 'Close request'))
    await actClick(buttonByText(confirm(), 'Cancel'))
    assert.equal(h.logs.actions.length, 1)
    await actClick(buttonByText(container, 'Close request'))
    assert.match(confirm().textContent!, /Running work will continue/)
    await actClick(buttonByText(confirm(), 'Close request'))
    assert.deepEqual(h.logs.actions, [
      { pluginId, actionId: 'dispatches', input: { scope, targetConversationId: 2, limit: 10, offset: 0 } },
      { pluginId, actionId: 'close_dispatch', input: { dispatchId: task.dispatchId } },
    ])
    assert.equal(saves, 1)
    directory = { byConversation: { 1: 'other', 2: scope.id } }
    await rerender(<History {...props} revision="2" />)
    assert.match(container.textContent!, /#1.*Conversation unavailable/)
    assert.ok(!container.querySelector('.helmx-list-row-trigger'))
  })
})

test('a missing sender is not replaced with the recipient, and stored or pending reports do not claim delivery', async () => {
  let delivery = 'stored'
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(2), makeConversation(3)], onAction: () => ({
    total: 1, dispatches: [{ ...task, scope, status: 'result', reports: [{ delivery, summary: 'Reviewed' }] }],
  }) })
  const directory = { byConversation: { 1: scope.id, 2: scope.id } }
  h.port.getPluginDocValue = () => directory
  const props = { scope, directoryDoc: 'directory', targetConversationId: 2, saved() {}, jump: () => assert.fail('Cannot redirect to another conversation') }
  await h.withMount(<History {...props} revision="1" />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /Report saved.*Conversation unavailable/)
    assert.ok(!container.querySelector('button'))
    delivery = 'pending'
    await rerender(<History {...props} revision="2" />)
    assert.match(container.textContent!, /Report delivery pending/)
    assert.doesNotMatch(container.textContent!, /Delivered to/)
    assert.ok(!container.querySelector('button'))
  })
})

test('ordinary conversations page sent requests independently, refresh after closing and navigate to their target', async () => {
  let closed = false
  let dismissed = false
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2)], onAction: (_, action, input) => {
    if (action === 'close_dispatch') { closed = true; return { closed } }
    if (input.targetConversationId) return { total: 0, dispatches: [] }
    return { total: 11, dispatches: input.offset ? [{ ...task, status: closed ? 'closed' : 'pending' }]
      : Array.from({ length: 10 }, (_, i) => ({ ...task, text: `Newer ${i}`, dispatchId: String(i).repeat(32), status: 'result' })) }
  } })
  const revision = { revision: 1 }
  h.port.getPluginDocValue = () => revision
  await h.withMount(<Dialog conversationId={1} close={() => { dismissed = true }} />, async () => {
    const dialog = mustQuery(document.body, '[role="dialog"]')
    await actClick(mustQuery(dialog, '[aria-label="Next page"]'))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { sourceConversationId: 1, offset: 10, limit: 10 })
    await actClick(buttonByText(dialog, 'Close request'))
    await actClick(buttonByText(confirm(), 'Close request'))
    assert.match(dialog.textContent!, /Closed/)
    assert.doesNotMatch(dialog.textContent!, /Close request/)
    assert.ok(!dismissed)
    await actClick(buttonByText(dialog, /Review design/))
    assert.ok(dismissed)
    assert.deepEqual(h.logs.screens, ['conversation:2'])
  })
})
