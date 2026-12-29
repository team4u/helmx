import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import type { ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import type { TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

ensureHappyDom()
let Detail: ComponentType<ToolDetailProps>
let Message: ComponentType<TimelineRendererProps>
beforeAll(async () => {
  const timeline = await loadCollaborationClient('timeline.tsx')
  Detail = timeline.CollaborationToolDetail as typeof Detail
  Message = timeline.CollaborationMessage as typeof Message
})
afterEach(() => resetHappyDom())

const messageId = 'a'.repeat(32)
const message = { messageId, sourceConversationId: 1, sourceEntryId: 14, targetConversationId: 2, text: 'Verified content', inputId: 'incoming', delivery: 'delivered' }
const props = { conversationId: 1, toolName: 'collaboration_send', callId: 't1', status: 'done' as const, onClose() {} }
function fixture(item = message) {
  return createBuiltinHostHarness({ pluginId, conversationId: 1, conversations: [makeConversation(1), makeConversation(2)],
    docs: { revision: { generation: 'one', revision: 1 } },
    onAction: (_, action, input) => {
      assert.equal(action, 'messages')
      return { items: input.messageId === messageId ? [item] : [], total: 1, unavailable: [] }
    },
  })
}

test('successful send details verify the message and sender before offering a source preview', async () => {
  const h = fixture()
  const result = JSON.stringify({ messageId, text: 'Unverified content', sourceConversationId: 3 })
  await h.withMount(<Detail {...props} result={result} isError />, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 0)
    await rerender(<Detail {...props} result={result} />)
    assert.deepEqual(h.logs.actions.at(-1)?.input, { messageId, conversationId: 1 })
    assert.match(container.textContent!, /Verified content/)
    assert.doesNotMatch(container.textContent!, /Unverified content/)
    await actClick(buttonByText(container, 'Source #1'))
    assert.deepEqual(h.logs.previews, [[1, 14]])
    await rerender(<Detail {...props} result={result} conversationId={3} />)
    assert.match(container.textContent!, /Message unavailable/)
    assert.doesNotMatch(container.textContent!, /Verified content/)
  })
})

test.each([1, 2])('published report resolves only the referenced results on demand (%i)', async count => {
  const ids = [messageId, 'b'.repeat(32)].slice(0, count)
  const h = createBuiltinHostHarness({ pluginId, conversationId: 2, conversations: [makeConversation(1), makeConversation(2)],
    docs: { revision: { generation: 'one', revision: 1 } },
    onAction: (_, action, input) => {
      assert.equal(action, 'messages')
      return { items: [{ ...message, messageId: input.messageId, intent: 'result' }], total: 1, unavailable: [] }
    },
  })
  const entry = { id: 4, kind: 'pi.assistant', replySource: { label: 'Reply', detail: { renderer: 'collaboration:reply', ids } } }
  await h.withMount(<Message entry={entry} conversationId={2} />, async ({ container }) => {
    assert.equal(h.logs.actions.length, 0)
    await actClick(mustQuery(container, 'button[aria-haspopup="dialog"]'))
    assert.deepEqual(h.logs.actions.map(a => a.input), ids.map(messageId => ({ conversationId: 2, messageId })))
    const detail = mustQuery(document, '.helmx-timeline-detail[role="dialog"]')
    assert.equal(detail.textContent?.match(/Verified content/g)?.length, count)
    assert.doesNotMatch(detail.textContent!, /Recipient #2/)
    await actClick(buttonByText(detail, 'Source #1'))
    assert.deepEqual(h.logs.previews, [[1, 14]])
  })
})

test.each(['incoming', 'other'])('incoming details match the delivered input ID %s and recipient', async id => {
  const h = fixture()
  const entry = { id: 4, kind: 'helmx.input', data: { id, origin: 'agent', text: '[request from #1, message abc]',
    meta: { renderer: 'collaboration:message', messageId, requireReply: true, sourceConversationId: 1, summary: 'Review build' } } }
  await h.withMount(<Message entry={entry} conversationId={2} />, async ({ container }) => {
    assert.match(container.textContent!, /Assignment.*Review build.*#1/)
    assert.doesNotMatch(container.textContent!, /request from/)
    assert.equal(h.logs.actions.length, 0)
    await actClick(mustQuery(container, 'button[aria-haspopup="dialog"]'))
    const detail = mustQuery(document, '.helmx-timeline-detail[role="dialog"]')
    assert.deepEqual(h.logs.actions.at(-1)?.input, { messageId, conversationId: 2 })
    if (id === 'incoming') {
      await actClick(buttonByText(detail, 'Source #1'))
      assert.deepEqual(h.logs.previews, [[1, 14]])
      assert.ok(!detail.isConnected)
    } else {
      assert.match(detail.textContent!, /Message unavailable/)
      assert.doesNotMatch(detail.textContent!, /Verified content/)
    }
  })
})
