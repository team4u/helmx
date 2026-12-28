import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { useState } from 'react'
import { ConfirmDialog } from '@helmx/ui'
import { ConversationPreview, useConversationPreview, type ConversationPreviewProps } from '../src/index.js'
import { actClick, actKey, actType, e, makeStubHostPort, mustQuery, resetHappyDom, withHost, withMountedRoot } from './helpers/dom-harness.js'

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

test('one preview keeps its draft and restores each page after layered back, including a cycle', async () => {
  function Pane({ conversationId, entryId, staged }: { conversationId: number; entryId?: number; staged: boolean }) {
    const preview = useConversationPreview()
    const [confirm, setConfirm] = useState(false)
    return e('section', { 'data-conversation': conversationId, 'data-entry': entryId },
      e('textarea', { disabled: !staged }),
      e('button', { onClick: (event: React.MouseEvent<HTMLButtonElement>) => preview(conversationId === 3 ? 1 : conversationId + 1, 7, event.currentTarget) }, 'Follow link'),
      e('button', { onClick: () => setConfirm(true) }, 'Confirm action'),
      e(ConfirmDialog, { open: confirm, title: 'Confirm', onOpenChange: setConfirm, onConfirm() {} }))
  }
  const port = makeStubHostPort({ conversationPane: Pane })
  let closed = 0
  await withMountedRoot(withHost(port, e(ConversationPreview, {
    mobile: true, conversationId: 1, title: 'Root', view: 'chat', onClose: () => { closed++ },
  })), async () => {
    const dialog = mustQuery<HTMLElement>(document, '.conversation-preview[role="dialog"]')
    const page = (id: number) => mustQuery(dialog, `[data-conversation="${id}"]`)
    const link = (id: number) => mustQuery<HTMLButtonElement>(page(id), 'button')
    const back = () => actClick(mustQuery(dialog, 'button[aria-label="Go back"]'))
    const draft = mustQuery<HTMLTextAreaElement>(page(1), 'textarea')
    await actType(draft, 'Unsaved draft')
    await actClick(link(1))
    await actClick(link(2))
    assert.equal(document.querySelectorAll('.conversation-preview').length, 1, 'all pages share the dialog')
    assert.equal(Array.from(dialog.querySelectorAll('textarea')).filter(input => !input.disabled).length, 1, 'only the current composer is enabled')
    assert.ok(draft.isConnected && draft.disabled)

    await actClick(page(3).querySelectorAll('button')[1])
    const confirmation = mustQuery(document, '[role="alertdialog"]')
    await actKey(confirmation, 'Escape')
    assert.ok(!confirmation.isConnected && page(3).isConnected)
    assert.equal(closed, 0, 'confirmation consumes the close request')
    await actKey(dialog, 'Escape')
    assert.ok(!dialog.querySelector('[data-conversation="3"]'))
    assert.ok(document.activeElement === link(2))
    assert.equal(closed, 0, 'Escape only removes the top page')
    await back()
    assert.ok(document.activeElement === link(1) && !draft.disabled)
    assert.equal(draft.value, 'Unsaved draft')
    assert.equal(closed, 0, 'the arrow does not close the preview')

    await actClick(link(1))
    await actClick(link(2))
    await actClick(link(3))
    assert.equal(page(1).getAttribute('data-entry'), '7')
    assert.equal(dialog.querySelectorAll('[data-conversation]').length, 1, 'returning to an existing page removes later pages')

    await actClick(link(1))
    await actClick(mustQuery(dialog, 'button[aria-label="Close"]'))
    assert.equal(closed, 1, 'the close button exits the entire preview')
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
