import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { typePluginSearch } from './helpers/plugin-query-clock.js'

ensureHappyDom()
let History: ComponentType<{ targetConversationId: number }>
beforeAll(async () => { History = (await loadCollaborationClient('history.tsx')).MessageHistory as typeof History })
afterEach(() => resetHappyDom())

const message = { messageId: 'a'.repeat(32), sourceConversationId: 1, targetConversationId: 2, sourceEntryId: 12,
  title: 'Release notes', text: 'Check the mobile layout', createdAt: 100, delivery: 'delivered', waiting: true, replyConversationId: 1 }
function fixture() {
  const state = { message, unavailable: [] as string[] }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, conversations: [makeConversation(1), makeConversation(2)],
    docs: { revision: { generation: 'start', revision: 1 } },
    onAction: (_, action, input) => {
      if (action !== 'messages') return {}
      const items = Array.from({ length: 11 }, (_, i) => i === 10 ? state.message : { ...message, messageId: String(i).repeat(32), title: `Earlier ${i}` })
        .filter(row => (!input.messageId || input.messageId === row.messageId) && (!input.q || row.title.includes(String(input.q))))
      const offset = Number(input.offset ?? 0)
      return { items: items.slice(offset, offset + Number(input.limit ?? 1)), total: items.length, unavailable: state.unavailable }
    },
  })
  const refresh = () => act(async () => h.publishDoc('revision', { generation: 'start', revision: 2 }))
  return { ...h, state, refresh }
}

test('message history pages related conversations, searches from page one and scopes details to the selected range', async () => {
  const h = fixture()
  await h.withMount(<History targetConversationId={1} />, async ({ container }) => {
    const last = () => h.logs.actions.at(-1)?.input
    assert.equal(last()?.range, 'related')
    assert.equal(last()?.conversationId, 1)
    await actClick(mustQuery(container, '[aria-label="Next page"]'))
    assert.equal(last()?.offset, 10)
    assert.match(container.textContent!, /Release notes/)
    await actClick(buttonByText(container, 'Global'))
    assert.equal(last()?.range, 'global')
    assert.equal(last()?.offset, 0)
    await typePluginSearch(mustQuery<HTMLInputElement>(container, 'input[aria-label="Message history"]'), ' Release ')
    assert.equal(last()?.q, 'Release')
    assert.doesNotMatch(container.textContent!, /Earlier/)
    await actClick(buttonByText(container, /Release notes/))
    assert.equal(last()?.messageId, message.messageId)
    assert.equal(last()?.range, 'global')
    assert.match(container.textContent!, /Check the mobile layout/)
    await actClick(buttonByText(container, 'Source #1'))
    assert.deepEqual(h.logs.previews, [[1, 12]])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('message details recheck the reply recipient after a refresh and distinguish it from the sender', async () => {
  const h = fixture()
  h.state.message = { ...message, replyConversationId: 2 }
  await h.withMount(<History targetConversationId={1} />, async ({ container }) => {
    await actClick(buttonByText(container, /Earlier 0/))
    await actClick(buttonByText(container, 'Back to history'))
    await actClick(mustQuery(container, '[aria-label="Next page"]'))
    await actClick(buttonByText(container, /Release notes/))
    assert.doesNotMatch(container.textContent!, /Stop waiting/)
    h.state.message = message
    await h.refresh()
    await actClick(buttonByText(container, 'Stop waiting'))
    assert.ok(h.logs.actions.every(a => a.actionId === 'messages'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Stop waiting for a reply'))
    assert.deepEqual(h.logs.actions.filter(a => a.actionId !== 'messages'), [
      { pluginId, actionId: 'stop_waiting', input: { messageId: message.messageId, conversationId: 1 } },
    ])
  })
})
