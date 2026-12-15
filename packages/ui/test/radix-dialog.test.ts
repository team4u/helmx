import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { test } from 'vitest'
import { ConfirmDialog, Dialog, DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from '../src/index.js'
import { actClick, actEvent, actKey, assertIncludesAll, flushMacrotask, flushMicrotasks, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement

test('Dialog inline parameter: explicit forced inline rendering and custom class inheritance', () => {
  const html = renderToString(e(Dialog, { open: true, inline: true },
    e(DialogPortal, null,
      e(DialogOverlay, { className: 'helmx-modal-backdrop helmx-modal-backdrop-fullscreen' },
        e(DialogContent, { className: 'helmx-modal helmx-modal-fullscreen' },
          e(DialogTitle, { asChild: true }, e('h1', { className: 'helmx-modal-title custom-title' }, 'Fullscreen title')))))))
  assertIncludesAll(html, ['class="helmx-modal-backdrop helmx-modal-backdrop-fullscreen"', 'class="helmx-modal helmx-modal-fullscreen"', 'Fullscreen title'])
})

test('Dialog DOM interaction contract: role="dialog", associations, and onOpenChange full chain', async () => {
  let lastOpenState = true
  const openChanges: boolean[] = []
  const mkApp = (open: boolean) =>
    e(Dialog, { open, inline: true, onOpenChange: (v: boolean) => { lastOpenState = v; openChanges.push(v) } },
      e(DialogPortal, null,
        e(DialogOverlay, { className: 'helmx-modal-backdrop', id: 'test-overlay' },
          e(DialogContent, { className: 'helmx-modal helmx-modal-md', id: 'test-content' },
            e('div', { className: 'helmx-modal-header' },
              e(DialogTitle, { id: 'test-title' }, 'Compute node management'),
              e(DialogClose, { asChild: true }, e('button', { type: 'button', id: 'test-close-btn', 'aria-label': 'Close' }, 'Close'))),
            e(DialogDescription, { id: 'test-description' }, 'Manage connected compute nodes and their configuration'),
            e('div', { className: 'helmx-modal-body' }, e('button', { type: 'button', id: 'test-inner-btn' }, 'Inner action button'))))))

  await withMountedRoot(mkApp(true), async ({ rerender, unmount }) => {
    await flushMacrotask(0)
    const content = document.getElementById('test-content')!
    assert.ok(content && document.getElementById('test-title') && document.getElementById('test-description'))
    assert.deepEqual([content.getAttribute('role'), content.getAttribute('data-state')], ['dialog', 'open'])

    await actEvent(document.getElementById('test-inner-btn')!, new Event('pointerdown', { bubbles: true }))
    assert.equal(lastOpenState, true)

    await actClick(document.getElementById('test-close-btn'))
    assert.ok(!lastOpenState && openChanges.includes(false))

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

test('Dialog nesting stack and open=false initial render', async () => {
  const mkDrawer = (prefix: string, title: string, onOpenChange?: () => void) =>
    e(Dialog, { open: true, onOpenChange },
      e(DialogPortal, { inline: true },
        e(DialogOverlay, { id: `${prefix}-overlay`, className: 'helmx-modal-backdrop' },
          e(DialogContent, { id: `${prefix}-content`, className: 'conversation-drawer' }, e(DialogTitle, null, title)))))

  await withMountedRoot(e(React.Fragment, null, mkDrawer('stack-parent', 'Parent drawer'), mkDrawer('stack-child', 'Child drawer', () => {})), async () => {
    const parentContent = document.getElementById('stack-parent-content')!
    assert.ok(document.getElementById('stack-parent-overlay') && parentContent)
    await flushMicrotasks(1)
    const childOverlay = document.getElementById('stack-child-overlay')!
    const childContent = document.getElementById('stack-child-content')!
    assert.ok(Number(childOverlay.style.zIndex) > Number(parentContent.style.zIndex) && Number(childContent.style.zIndex) > Number(childOverlay.style.zIndex))
  })

  await withMountedRoot(e(Dialog, { open: false, inline: true }, e(DialogPortal, null, e(DialogContent, { id: 'should-not-exist' }, e(DialogTitle, null, 'Must not render')))), () => {
    assert.ok(document.getElementById('should-not-exist') === null)
  })
})

test('ConfirmDialog blocks Escape dismissal while pending and resumes when idle', async () => {
  let openState = true, cancelCount = 0, confirmCount = 0
  const openChanges: boolean[] = []
  const mkDialog = (pending: boolean) =>
    e(ConfirmDialog, {
      open: openState, inline: true, pending, danger: true, title: 'Delete resource?',
      description: 'In-flight operation cannot be interrupted via Escape.', confirmText: 'Delete', cancelText: 'Cancel',
      onOpenChange: (next: boolean) => { openChanges.push(next); openState = next },
      onConfirm: () => (confirmCount += 1), onCancel: () => (cancelCount += 1),
    })

  await withMountedRoot(mkDialog(true), async ({ host, rerender }) => {
    const alertContent = host.querySelector('[role="alertdialog"]')!
    assert.ok(alertContent !== null)
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await actEvent(alertContent, escEvent)
    assert.deepEqual([escEvent.defaultPrevented, openState, openChanges, cancelCount, confirmCount], [true, true, [], 0, 0])

    await rerender(mkDialog(false))
    await actKey(alertContent, 'Escape')
    assert.deepEqual([openState, openChanges, cancelCount], [false, [false], 1])
  })
})

test('DialogContent DOM: focuses container by default and honors explicit onOpenAutoFocus', async () => {
  const inputRef = React.createRef<HTMLInputElement>()
  const mkFocusDialog = (key: string, id: string, title: string, extraProps: Record<string, unknown>, child: React.ReactElement) =>
    e(Dialog, { key, open: true, inline: true },
      e(DialogPortal, null,
        e(DialogContent, { id, className: 'helmx-modal helmx-modal-md', ...extraProps },
          e(DialogTitle, null, title),
          e(DialogClose, { asChild: true }, e('button', { type: 'button', id: `${id}-close` }, 'Close')),
          child)))

  await withMountedRoot(mkFocusDialog('default-dialog', 'default-focus-dialog', 'Default focus test', {}, e('button', { type: 'button', id: 'default-focus-inner' }, 'Inner action')), async ({ rerender }) => {
    assert.ok(document.activeElement === document.getElementById('default-focus-dialog') && document.activeElement !== document.getElementById('default-focus-dialog-close'))
    await rerender(mkFocusDialog('custom-dialog', 'custom-focus-dialog', 'Custom focus test', {
      onOpenAutoFocus: (ev: Event) => { ev.preventDefault(); inputRef.current?.focus({ preventScroll: true }) },
    }, e('input', { ref: inputRef, id: 'custom-focus-input', type: 'text' })))
    assert.ok(document.activeElement === document.getElementById('custom-focus-input'))
  })
})
