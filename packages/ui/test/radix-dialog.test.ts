import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { test } from 'vitest'
import {
  ConfirmDialog, Dialog, DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogTitle,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, ModalDialog,
} from '../src/index.js'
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

function installCloseWatcherTestEnv(initialMobile: boolean) {
  interface MockWatcher {
    destroyed: boolean
    listeners: Set<(ev: Event) => void>
    fireClose: () => void
  }
  const watchers: MockWatcher[] = []
  const origCloseWatcher = (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
  const origMatchMedia = window.matchMedia
  let mobile = initialMobile
  const mediaListeners = new Set<() => void>()

  class FakeCloseWatcher {
    oncancel: ((event: Event) => void) | null = null
    onclose: ((event: Event) => void) | null = null
    destroyed = false
    listeners = new Set<(ev: Event) => void>()
    constructor() {
      watchers.push(this)
    }
    addEventListener(type: 'cancel' | 'close', listener: (ev: Event) => void) {
      if (type === 'close') this.listeners.add(listener)
    }
    removeEventListener(type: 'cancel' | 'close', listener: (ev: Event) => void) {
      if (type === 'close') this.listeners.delete(listener)
    }
    destroy() {
      this.destroyed = true
      this.listeners.clear()
    }
    close() {
      this.fireClose()
    }
    fireClose() {
      if (this.destroyed) return
      const ev = new Event('close')
      const list = [...this.listeners]
      this.destroy()
      this.onclose?.(ev)
      for (const fn of list) fn(ev)
    }
  }

  Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: FakeCloseWatcher })
  window.matchMedia = ((query: string) => ({
    get matches() { return query.includes('max-width') ? mobile : false },
    media: query,
    onchange: null,
    addEventListener: (_type: string, fn: () => void) => { mediaListeners.add(fn) },
    removeEventListener: (_type: string, fn: () => void) => { mediaListeners.delete(fn) },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia

  return {
    watchers,
    activeWatchers: () => watchers.filter((w) => !w.destroyed),
    setMobile(next: boolean) {
      mobile = next
      for (const fn of [...mediaListeners]) fn()
    },
    restore() {
      if (origCloseWatcher === undefined) delete (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
      else Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: origCloseWatcher })
      window.matchMedia = origMatchMedia
    },
  }
}

test('Dialog/ConfirmDialog CloseWatcher: mobile-only, opt-out, popper-first, pending re-arm, and viewport sync', async () => {
  const env = installCloseWatcherTestEnv(false)
  try {
    // 1. Desktop viewport does not register CloseWatcher
    let open = true
    let menuOpen = false
    const renderDialog = (props: Record<string, unknown> = {}) =>
      e(Dialog, { open, inline: true, onOpenChange: (next: boolean) => { open = next }, ...props },
        e(DialogPortal, null,
          e(DialogContent, { id: 'cw-dialog' },
            e(DialogTitle, null, 'Sheet'),
            e(DropdownMenu, { open: menuOpen, onOpenChange: (next: boolean) => { menuOpen = next } },
              e(DropdownMenuTrigger, { asChild: true }, e('button', { type: 'button', id: 'cw-menu-trigger' }, 'Menu')),
              e(DropdownMenuContent, { portalled: true, id: 'cw-menu-content' },
                e(DropdownMenuItem, null, 'Item'))))))

    await withMountedRoot(renderDialog(), async ({ rerender, unmount }) => {
      assert.equal(env.watchers.length, 0)

      // 2. Resizing into mobile arms a watcher; resizing back to desktop destroys it
      env.setMobile(true)
      assert.equal(env.activeWatchers().length, 1)
      env.setMobile(false)
      assert.equal(env.activeWatchers().length, 0)
      env.setMobile(true)
      assert.equal(env.activeWatchers().length, 1)

      // 3. Nested real Radix DropdownMenu intercepts Escape first, then watcher re-arms to close the dialog
      menuOpen = true
      await rerender(renderDialog())
      assert.ok(document.querySelector('[data-radix-popper-content-wrapper]') !== null)
      await actEvent(document.body, new Event('noop'))
      env.activeWatchers()[0]!.fireClose()
      await rerender(renderDialog())
      await flushMacrotask(0)
      assert.equal(menuOpen, false)
      assert.equal(open, true)
      assert.equal(env.activeWatchers().length, 1)

      // 4. Next back gesture closes the dialog and leaves zero active watchers
      await actEvent(document.body, new Event('noop'))
      env.activeWatchers()[0]!.fireClose()
      await rerender(renderDialog())
      await flushMacrotask(0)
      assert.equal(open, false)
      assert.equal(env.activeWatchers().length, 0)

      // 5. Opt-out (URL-driven overlays) never instantiates a watcher
      open = true
      env.watchers.length = 0
      await rerender(renderDialog({ closeWatcher: false }))
      assert.equal(env.watchers.length, 0)
      await unmount()
    })

    // 6. ModalDialog with closeWatcher={false} (e.g. PreviewShell / SkillPreviewModal) never instantiates a watcher
    env.watchers.length = 0
    await withMountedRoot(e(ModalDialog, { open: true, inline: true, closeWatcher: false, onClose: () => {}, title: 'URL modal', children: 'Body' }), async () => {
      assert.equal(env.watchers.length, 0)
    })

    // 7. Nested dialogs share a single CloseWatcher (LIFO) even across desktop -> mobile resize
    let parentOpen = true
    let childOpen = false
    env.watchers.length = 0
    env.setMobile(false)
    const renderNested = () =>
      e(Dialog, { open: parentOpen, inline: true, onOpenChange: (next: boolean) => { parentOpen = next } },
        e(DialogPortal, null,
          e(DialogContent, { id: 'cw-parent' },
            e(DialogTitle, null, 'Parent'),
            e(Dialog, { open: childOpen, inline: true, onOpenChange: (next: boolean) => { childOpen = next } },
              e(DialogPortal, null,
                e(DialogContent, { id: 'cw-child' },
                  e(DialogTitle, null, 'Child')))))))
    await withMountedRoot(renderNested(), async ({ rerender }) => {
      // Open child after parent (real interaction order so Radix DismissableLayer & CloseWatcher stack match)
      childOpen = true
      await rerender(renderNested())
      assert.equal(env.activeWatchers().length, 0)
      env.setMobile(true)
      assert.equal(env.activeWatchers().length, 1)

      env.activeWatchers()[0]!.fireClose()
      await rerender(renderNested())
      await flushMacrotask(0)
      assert.equal(childOpen, false)
      assert.equal(parentOpen, true)
      assert.equal(env.activeWatchers().length, 1)

      env.activeWatchers()[0]!.fireClose()
      await rerender(renderNested())
      await flushMacrotask(0)
      assert.equal(parentOpen, false)
      assert.equal(env.activeWatchers().length, 0)
    })

    // 8. ConfirmDialog pending blocks dismissal and re-arms CloseWatcher until idle
    let confirmOpen = true
    env.watchers.length = 0
    const renderConfirm = (pending: boolean) =>
      e(ConfirmDialog, {
        open: confirmOpen, inline: true, pending, title: 'Confirm action?',
        onOpenChange: (next: boolean) => { confirmOpen = next },
        onConfirm: () => {},
      })
    await withMountedRoot(renderConfirm(true), async ({ rerender }) => {
      assert.equal(env.activeWatchers().length, 1)
      env.activeWatchers()[0]!.fireClose()
      await flushMacrotask(0)
      assert.equal(confirmOpen, true)
      assert.equal(env.activeWatchers().length, 1)

      await rerender(renderConfirm(false))
      env.activeWatchers()[0]!.fireClose()
      await flushMacrotask(0)
      assert.equal(confirmOpen, false)
    })
  } finally {
    env.restore()
  }
})
