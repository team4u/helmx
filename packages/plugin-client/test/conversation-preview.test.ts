import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { ConversationPreview, type ConversationPreviewProps } from '../src/index.js'
import { actClick, actType, e, makeStubHostPort, mustQuery, resetHappyDom, withHost, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('conversation preview keeps the same draft across mobile layout, fullscreen and artifact switches', async () => {
  const port = makeStubHostPort({ conversationPane: ({ staged }) => e('textarea', { disabled: !staged }) })
  const preview = (mobile: boolean, view: ConversationPreviewProps['view']) => withHost(port, e(ConversationPreview, {
    mobile, view, conversationId: 42, title: 'Review', artifacts: 'Report', onViewChange() {}, onClose() {},
  }))
  await withMountedRoot(preview(true, 'artifacts'), async ({ rerender }) => {
    const dialog = mustQuery(document, '.conversation-preview[role="dialog"]')
    assert.ok(!dialog.querySelector('textarea'))
    await rerender(preview(true, 'chat'))
    const draft = mustQuery<HTMLTextAreaElement>(dialog, 'textarea')
    await actType(draft, 'Follow up')
    await actClick(mustQuery(dialog, 'button[aria-label="Fullscreen"]'))
    assert.ok(dialog.classList.contains('helmx-modal-fullscreen'))
    await actClick(mustQuery(dialog, 'button[aria-label="Exit fullscreen"]'))
    assert.ok(!dialog.classList.contains('helmx-modal-fullscreen'))
    await rerender(preview(false, 'artifacts'))
    assert.ok(draft.isConnected && draft.disabled)
    await rerender(preview(false, 'chat'))
    assert.ok(dialog.querySelector('textarea') === draft && !draft.disabled)
    assert.equal(draft.value, 'Follow up')
  })
})
