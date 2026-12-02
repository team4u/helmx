import './helpers/register-happy-dom.js'

import { test } from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import * as ReactDOMClient from 'react-dom/client'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from '../src/primitives/Dialog.js'

const e = React.createElement

test('Dialog inline parameter: explicit forced inline rendering and custom class inheritance', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(
      Dialog,
      { open: true, inline: true },
      e(
        DialogPortal,
        null,
        e(
          DialogOverlay,
          { className: 'helmx-modal-backdrop helmx-modal-backdrop-fullscreen' },
          e(
            DialogContent,
            { className: 'helmx-modal helmx-modal-fullscreen' },
            e(
              DialogTitle,
              { asChild: true },
              e('h1', { className: 'helmx-modal-title custom-title' }, 'Fullscreen title'),
            ),
          ),
        ),
      ),
    ),
  )

  assert.ok(html.includes('class="helmx-modal-backdrop helmx-modal-backdrop-fullscreen"'))
  assert.ok(html.includes('class="helmx-modal helmx-modal-fullscreen"'))
  assert.ok(html.includes('Fullscreen title'))
  assert.ok(!/class="modal/.test(html), 'must not emit the retired .modal-* vocabulary')
})

test('Dialog DOM interaction contract: role="dialog", accessibility associations and the onOpenChange full chain', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let lastOpenState = true
  const openChanges: boolean[] = []

  function TestApp({ open }: { open: boolean }) {
    return e(
      Dialog,
      {
        open,
        inline: true,
        onOpenChange: (v: boolean) => {
          lastOpenState = v
          openChanges.push(v)
        },
      },
      e(
        DialogPortal,
        null,
        e(
          DialogOverlay,
          { className: 'helmx-modal-backdrop', id: 'test-overlay' },
          e(
            DialogContent,
            { className: 'helmx-modal helmx-modal-md', id: 'test-content' },
            e(
              'div',
              { className: 'helmx-modal-header' },
              e(DialogTitle, { id: 'test-title' }, 'Compute node management'),
              e(
                DialogClose,
                { asChild: true },
                e('button', { type: 'button', id: 'test-close-btn', 'aria-label': 'Close' }, 'Close'),
              ),
            ),
            e(DialogDescription, { id: 'test-description' }, 'Manage connected compute nodes and their configuration'),
            e(
              'div',
              { className: 'helmx-modal-body' },
              e('button', { type: 'button', id: 'test-inner-btn' }, 'Inner action button'),
            ),
          ),
        ),
      ),
    )
  }

  let unmounted = false
  try {
    await act(async () => {
      root.render(e(TestApp, { open: true }))
    })
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })

    const content = document.getElementById('test-content')
    assert.ok(content, 'DialogContent must be mounted into the DOM')
    assert.equal(content.getAttribute('role'), 'dialog', 'must carry role="dialog"')
    assert.equal(content.getAttribute('data-state'), 'open', 'must show the open state')

    const title = document.getElementById('test-title')
    assert.ok(title, 'DialogTitle must exist')

    const desc = document.getElementById('test-description')
    assert.ok(desc, 'DialogDescription must exist')

    const innerBtn = document.getElementById('test-inner-btn')
    assert.ok(innerBtn, 'the inner button must exist')
    await act(async () => {
      innerBtn.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    assert.equal(lastOpenState, true, 'interacting with the inner button must not trigger onOpenChange(false)')

    const closeBtn = document.getElementById('test-close-btn')
    assert.ok(closeBtn, 'the close button must exist')
    await act(async () => {
      closeBtn.click()
    })
    assert.equal(lastOpenState, false, 'clicking DialogClose must trigger onOpenChange(false)')
    assert.ok(openChanges.includes(false), 'the event stream must include a false record')

    lastOpenState = true
    await act(async () => {
      root.render(e(TestApp, { open: true }))
    })

    const reopenedContent = document.getElementById('test-content')
    assert.ok(reopenedContent, 'DialogContent exists after reopening')
    await act(async () => {
      reopenedContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(lastOpenState, false, 'pressing Escape must trigger onOpenChange(false)')

    lastOpenState = true
    await act(async () => {
      root.render(e(TestApp, { open: true }))
    })

    const overlay = document.getElementById('test-overlay')
    assert.ok(overlay, 'the overlay must exist')
    await act(async () => {
      overlay.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    assert.equal(lastOpenState, false, 'clicking outside on the overlay must trigger onOpenChange(false)')

    await act(async () => {
      root.unmount()
    })
    unmounted = true
    assert.ok(document.getElementById('test-content') === null, 'DialogContent is destroyed from the DOM after unmount')
  } finally {
    if (!unmounted) {
      await act(async () => {
        root.unmount()
      }).catch(() => undefined)
    }
    container.remove()
  }
})

test('Dialog maintains unbounded nesting levels automatically: a newly opened overlay and content always sit above the parent Dialog', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  function StackApp() {
    return e(React.Fragment, null,
      e(Dialog, { open: true },
        e(DialogPortal, { inline: true },
          e(DialogOverlay, { id: 'stack-parent-overlay', className: 'helmx-modal-backdrop' },
            e(DialogContent, { id: 'stack-parent-content', className: 'conversation-drawer' },
              e(DialogTitle, null, 'Parent drawer'),
            ),
          ),
        ),
      ),
      e(Dialog, { open: true, onOpenChange: () => {} },
        e(DialogPortal, { inline: true },
          e(DialogOverlay, { id: 'stack-child-overlay', className: 'helmx-modal-backdrop' },
            e(DialogContent, { id: 'stack-child-content', className: 'conversation-drawer' },
              e(DialogTitle, null, 'Child drawer'),
            ),
          ),
        ),
      ),
    )
  }

  try {
    await act(async () => { root.render(e(StackApp)) })
    const parentOverlay = document.getElementById('stack-parent-overlay')!
    const parentContent = document.getElementById('stack-parent-content')!
    assert.ok(parentOverlay && parentContent)

    await act(async () => { await Promise.resolve() })
    const childOverlay = document.getElementById('stack-child-overlay')!
    const childContent = document.getElementById('stack-child-content')!
    assert.ok(childOverlay && childContent)
    assert.ok(
      Number(childOverlay.style.zIndex) > Number(parentContent.style.zIndex),
      'the new Dialog overlay must cover the parent Dialog content',
    )
    assert.ok(
      Number(childContent.style.zIndex) > Number(childOverlay.style.zIndex),
      'the new Dialog content must cover its own overlay',
    )

    await act(async () => { root.unmount() })
  } finally {
    container.remove()
  }
})

test('Dialog with open=false renders no content initially', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  await act(async () => {
    root.render(
      e(
        Dialog,
        { open: false, inline: true },
        e(
          DialogPortal,
          null,
          e(
            DialogContent,
            { id: 'should-not-exist' },
            e(DialogTitle, null, 'Must not render'),
          ),
        ),
      ),
    )
  })

  assert.ok(document.getElementById('should-not-exist') === null, 'DialogContent must not exist in the DOM when initially open=false')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

test('ConfirmDialog blocks Escape dismissal while pending and resumes Escape dismissal when idle', { timeout: 60_000 }, async () => {
  const { ConfirmDialog } = await import('../src/primitives/AlertDialog.js')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let openState = true
  let cancelCount = 0
  let confirmCount = 0
  const openChanges: boolean[] = []

  const renderDialog = (pending: boolean) =>
    e(ConfirmDialog, {
      open: openState,
      inline: true,
      pending,
      onOpenChange: (next: boolean) => {
        openChanges.push(next)
        openState = next
      },
      title: 'Delete resource?',
      description: 'In-flight operation cannot be interrupted via Escape.',
      confirmText: 'Delete',
      cancelText: 'Cancel',
      danger: true,
      onConfirm: () => {
        confirmCount += 1
      },
      onCancel: () => {
        cancelCount += 1
      },
    })

  try {
    await act(async () => {
      root.render(renderDialog(true))
    })

    const alertContent = container.querySelector('[role="alertdialog"]')
    assert.ok(alertContent !== null)

    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      alertContent.dispatchEvent(escEvent)
    })

    assert.equal(escEvent.defaultPrevented, true, 'Escape keydown must be defaultPrevented while pending')
    assert.equal(openState, true, 'pending ConfirmDialog must stay open on Escape')
    assert.deepEqual(openChanges, [], 'pending ConfirmDialog must not invoke onOpenChange(false) on Escape')
    assert.equal(cancelCount, 0, 'pending ConfirmDialog must not invoke onCancel on Escape')
    assert.equal(confirmCount, 0)

    await act(async () => {
      root.render(renderDialog(false))
    })

    await act(async () => {
      alertContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(openState, false, 'non-pending ConfirmDialog closes on Escape')
    assert.deepEqual(openChanges, [false])
    assert.equal(cancelCount, 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('DialogContent DOM: focuses dialog container by default instead of inner close button, and honors explicit onOpenAutoFocus', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const inputRef = React.createRef<HTMLInputElement>()

  try {
    await act(async () => {
      root.render(
        e(
          Dialog,
          { key: 'default-dialog', open: true, inline: true },
          e(
            DialogPortal,
            null,
            e(
              DialogContent,
              { id: 'default-focus-dialog', className: 'helmx-modal helmx-modal-md' },
              e(DialogTitle, null, 'Default focus test'),
              e(
                DialogClose,
                { asChild: true },
                e('button', { type: 'button', id: 'default-focus-close' }, 'Close'),
              ),
              e('button', { type: 'button', id: 'default-focus-inner' }, 'Inner action'),
            ),
          ),
        ),
      )
    })

    const content = document.getElementById('default-focus-dialog')
    const closeBtn = document.getElementById('default-focus-close')
    assert.ok(content !== null && closeBtn !== null)
    assert.ok(document.activeElement === content, 'DialogContent must focus container by default on open')
    assert.ok(document.activeElement !== closeBtn, 'DialogContent must not auto-focus top-right close button')

    await act(async () => {
      root.render(
        e(
          Dialog,
          { key: 'custom-dialog', open: true, inline: true },
          e(
            DialogPortal,
            null,
            e(
              DialogContent,
              {
                id: 'custom-focus-dialog',
                className: 'helmx-modal helmx-modal-md',
                onOpenAutoFocus: (event: Event) => {
                  event.preventDefault()
                  inputRef.current?.focus({ preventScroll: true })
                },
              },
              e(DialogTitle, null, 'Custom focus test'),
              e(
                DialogClose,
                { asChild: true },
                e('button', { type: 'button', id: 'custom-focus-close' }, 'Close'),
              ),
              e('input', { ref: inputRef, id: 'custom-focus-input', type: 'text' }),
            ),
          ),
        ),
      )
    })

    const customInput = document.getElementById('custom-focus-input')
    assert.ok(customInput !== null && document.activeElement === customInput, 'explicit onOpenAutoFocus must still override container focus')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
