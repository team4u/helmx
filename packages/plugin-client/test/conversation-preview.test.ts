import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { useState } from 'react'
import { ConversationPreview, useConversationPreview, type ConversationPreviewProps } from '../src/index.js'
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

test('a nested link to its parent closes the child only and locates the requested entry', async () => {
  function Pane({ conversationId, entryId }: { conversationId: number; entryId?: number }) {
    const preview = useConversationPreview()
    const [child, show] = useState(false)
    return conversationId === 3 ? e('button', { id: 'source', onClick: () => preview(2, 7) }, 'Source')
      : e('div', { id: 'parent', 'data-entry': entryId }, e('button', { id: 'child', onClick: () => show(true) }, 'Child'),
        child && e(ConversationPreview, { conversationId: 3, view: 'chat', title: 'Child', onClose: () => show(false) }))
  }
  const port = makeStubHostPort({ conversationPane: Pane })
  await withMountedRoot(withHost(port, e(ConversationPreview, {
    conversationId: 2, title: 'Parent', view: 'chat', onClose: () => assert.fail('parent was dismissed'),
  })), async () => {
    await actClick(mustQuery(document, '#child'))
    await actClick(mustQuery(document, '#source'))
    assert.equal(mustQuery(document, '#parent').getAttribute('data-entry'), '7')
    assert.equal(document.querySelectorAll('.conversation-preview').length, 1)
  })
})
