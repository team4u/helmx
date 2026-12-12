import './helpers/register-happy-dom.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actEvent,
  actKey,
  flushMacrotask,
  flushMicrotasks,
  withMountedRoot,
} from './helpers/dom-harness.js'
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

test('Dialog inline parameter: explicit forced inline rendering and custom class inheritance', () => {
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
})

test('Dialog DOM interaction contract: role="dialog", associations, and onOpenChange full chain', async () => {
  let lastOpenState = true
  const openChanges: boolean[] = []

  const mkApp = (open: boolean) =>
    e(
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

  await withMountedRoot(mkApp(true), async ({ rerender, unmount }) => {
    await flushMacrotask(0)
    const content = document.getElementById('test-content')!
    assert.ok(content && document.getElementById('test-title') && document.getElementById('test-description'))
    assert.equal(content.getAttribute('role'), 'dialog')
    assert.equal(content.getAttribute('data-state'), 'open')

    await actEvent(document.getElementById('test-inner-btn')!, new Event('pointerdown', { bubbles: true }))
    assert.equal(lastOpenState, true)

    await actClick(document.getElementById('test-close-btn'))
    assert.equal(lastOpenState, false)
    assert.ok(openChanges.includes(false))

    lastOpenState = true
    await rerender(mkApp(true))
    await actKey(document.getElementById('test-content')!, 'Escape')
    assert.equal(lastOpenState, false)

    lastOpenState = true
    await rerender(mkApp(true))
    await actEvent(document.getElementById('test-overlay')!, new Event('pointerdown', { bubbles: true }))
    assert.equal(lastOpenState, false)

    await unmount()
    assert.ok(document.getElementById('test-content') === null)
  })
})

test('Dialog nesting stack: newly opened overlay and content sit above parent Dialog', async () => {
  const mkDrawer = (prefix: string, title: string, onOpenChange?: () => void) =>
    e(
      Dialog,
      { open: true, onOpenChange },
      e(
        DialogPortal,
        { inline: true },
        e(
          DialogOverlay,
          { id: `${prefix}-overlay`, className: 'helmx-modal-backdrop' },
          e(DialogContent, { id: `${prefix}-content`, className: 'conversation-drawer' }, e(DialogTitle, null, title)),
        ),
      ),
    )

  await withMountedRoot(
    e(
      React.Fragment,
      null,
      mkDrawer('stack-parent', 'Parent drawer'),
      mkDrawer('stack-child', 'Child drawer', () => {}),
    ),
    async () => {
      const parentContent = document.getElementById('stack-parent-content')!
      assert.ok(document.getElementById('stack-parent-overlay') && parentContent)
      await flushMicrotasks(1)
      const childOverlay = document.getElementById('stack-child-overlay')!
      const childContent = document.getElementById('stack-child-content')!
      assert.ok(Number(childOverlay.style.zIndex) > Number(parentContent.style.zIndex))
      assert.ok(Number(childContent.style.zIndex) > Number(childOverlay.style.zIndex))
    },
  )
})

test('Dialog with open=false renders no content initially', async () => {
  await withMountedRoot(
    e(
      Dialog,
      { open: false, inline: true },
      e(DialogPortal, null, e(DialogContent, { id: 'should-not-exist' }, e(DialogTitle, null, 'Must not render'))),
    ),
    () => {
      assert.ok(document.getElementById('should-not-exist') === null)
    },
  )
})

test('ConfirmDialog blocks Escape dismissal while pending and resumes when idle', async () => {
  const { ConfirmDialog } = await import('../src/primitives/AlertDialog.js')
  let openState = true
  let cancelCount = 0
  let confirmCount = 0
  const openChanges: boolean[] = []

  const mkDialog = (pending: boolean) =>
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
      onConfirm: () => (confirmCount += 1),
      onCancel: () => (cancelCount += 1),
    })

  await withMountedRoot(mkDialog(true), async ({ host, rerender }) => {
    const alertContent = host.querySelector('[role="alertdialog"]')!
    assert.ok(alertContent !== null)

    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await actEvent(alertContent, escEvent)
    assert.equal(escEvent.defaultPrevented, true)
    assert.equal(openState, true)
    assert.deepEqual(openChanges, [])
    assert.equal(cancelCount, 0)
    assert.equal(confirmCount, 0)

    await rerender(mkDialog(false))
    await actKey(alertContent, 'Escape')
    assert.equal(openState, false)
    assert.deepEqual(openChanges, [false])
    assert.equal(cancelCount, 1)
  })
})

test('DialogContent DOM: focuses container by default and honors explicit onOpenAutoFocus', async () => {
  const inputRef = React.createRef<HTMLInputElement>()
  await withMountedRoot(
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
          e(DialogClose, { asChild: true }, e('button', { type: 'button', id: 'default-focus-close' }, 'Close')),
          e('button', { type: 'button', id: 'default-focus-inner' }, 'Inner action'),
        ),
      ),
    ),
    async ({ rerender }) => {
      const content = document.getElementById('default-focus-dialog')!
      const closeBtn = document.getElementById('default-focus-close')!
      assert.ok(document.activeElement === content)
      assert.ok(document.activeElement !== closeBtn)

      await rerender(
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
              e(DialogClose, { asChild: true }, e('button', { type: 'button', id: 'custom-focus-close' }, 'Close')),
              e('input', { ref: inputRef, id: 'custom-focus-input', type: 'text' }),
            ),
          ),
        ),
      )
      assert.ok(document.activeElement === document.getElementById('custom-focus-input'))
    },
  )
})
