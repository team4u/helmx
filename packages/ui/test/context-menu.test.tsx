/**
 * Coordinate context-menu primitives (`@helmx/ui`):
 * - `UI_SHARED_EXPORTS` registration & disjointness from `PLUGIN_CLIENT_SHARED_EXPORTS`;
 * - Pure guardrails (`isEditableContextMenuTarget`, `isKeyboardContextMenuEvent`,
 *   `shouldBypassContextMenu`, `resolveKeyboardContextMenuPoint`, `resolveContextMenuPoint`):
 *   editable targets, active text selection, pointer `Shift+Right-click`, keyboard
 *   `ContextMenu`/`Shift+F10` `(0, 0)` rect fallback, `preventDefault` + `stopPropagation`;
 * - SSR safety + DOM behavior for `<PointDropdownMenu>` + `useContextMenuTrigger`:
 *   zero DOM when closed, single menu JSX shared with `...` button, CSS variable coordinates,
 *   `data-context-menu-open="true"`, nested propagation isolation, focus return to trigger
 *   (or surviving sibling on unmount), yielding focus to follow-up `<ConfirmDialog>`, and
 *   dismissal on `popstate` / `hashchange`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { useState } from 'react'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const {
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  PointDropdownMenu,
  isEditableContextMenuTarget,
  isKeyboardContextMenuEvent,
  resolveContextMenuPoint,
  resolveKeyboardContextMenuPoint,
  shouldBypassContextMenu,
  useContextMenuTrigger,
} = await import('../src/index.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function settleMenuClose(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0))
  })
}

test('context-menu primitives are registered in UI_SHARED_EXPORTS and disjoint from PLUGIN_CLIENT_SHARED_EXPORTS', () => {
  const sharedUi = UI_SHARED_EXPORTS as readonly string[]
  const sharedPluginClient = new Set<string>(PLUGIN_CLIENT_SHARED_EXPORTS)
  for (const symbol of [
    'PointDropdownMenu',
    'useContextMenuTrigger',
    'resolveContextMenuPoint',
    'shouldBypassContextMenu',
    'isEditableContextMenuTarget',
    'isKeyboardContextMenuEvent',
    'resolveKeyboardContextMenuPoint',
  ]) {
    assert.ok(sharedUi.includes(symbol), `UI_SHARED_EXPORTS must include ${symbol}`)
    assert.equal(
      sharedPluginClient.has(symbol),
      false,
      `PLUGIN_CLIENT_SHARED_EXPORTS must stay disjoint from @helmx/ui (${symbol})`,
    )
  }
})

test('context-menu guardrails: editable controls, selection, pointer Shift+Right-click, keyboard (0,0) fallback, and stopPropagation', () => {
  const container = document.createElement('div')
  const triggerBtn = document.createElement('button')
  triggerBtn.className = 'nav-open'
  triggerBtn.textContent = 'Item title'
  triggerBtn.getBoundingClientRect = () =>
    ({ left: 44, top: 80, right: 200, bottom: 112, width: 156, height: 32, x: 44, y: 80, toJSON: () => ({}) }) as DOMRect

  const input = document.createElement('input')
  const textarea = document.createElement('textarea')
  const editable = document.createElement('div')
  editable.setAttribute('contenteditable', 'true')
  const editableChild = document.createElement('span')
  editableChild.textContent = 'rich'
  editable.appendChild(editableChild)
  const nonEditableChip = document.createElement('span')
  nonEditableChip.setAttribute('contenteditable', 'false')
  editable.appendChild(nonEditableChip)

  const outsideText = document.createElement('p')
  outsideText.textContent = 'Outside selection'

  container.append(triggerBtn, input, textarea, editable)
  document.body.append(container, outsideText)

  const makeEvent = (overrides: Partial<Parameters<typeof resolveContextMenuPoint>[0]> = {}) => {
    let prevented = false
    let stopped = false
    const ev = {
      defaultPrevented: false,
      shiftKey: false,
      button: 2,
      clientX: 140,
      clientY: 96,
      target: triggerBtn as EventTarget | null,
      currentTarget: container as HTMLElement | null,
      preventDefault: () => {
        prevented = true
        ev.defaultPrevented = true
      },
      stopPropagation: () => {
        stopped = true
      },
      ...overrides,
    }
    return { ev, isPrevented: () => prevented, isStopped: () => stopped }
  }

  try {
    // 1. Editable targets bypass native context menu
    assert.equal(isEditableContextMenuTarget(input), true)
    assert.equal(isEditableContextMenuTarget(textarea), true)
    assert.equal(isEditableContextMenuTarget(editable), true)
    assert.equal(isEditableContextMenuTarget(editableChild), true)
    assert.equal(isEditableContextMenuTarget(editableChild.firstChild), true, 'text node inside contenteditable is editable')
    assert.equal(isEditableContextMenuTarget(nonEditableChip), false, 'explicit contenteditable="false" opts out')
    assert.equal(isEditableContextMenuTarget(triggerBtn), false)

    for (const target of [input, textarea, editableChild]) {
      const { ev, isPrevented, isStopped } = makeEvent({ target })
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
      assert.equal(isStopped(), false)
    }

    // 2. Active non-empty text selection inside container bypasses; outside selection does not
    const sel = window.getSelection()!
    const insideRange = document.createRange()
    insideRange.selectNodeContents(triggerBtn)
    sel.removeAllRanges()
    sel.addRange(insideRange)
    {
      const { ev, isPrevented } = makeEvent()
      assert.equal(shouldBypassContextMenu(ev), true)
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
    }

    const outsideRange = document.createRange()
    outsideRange.selectNodeContents(outsideText)
    sel.removeAllRanges()
    sel.addRange(outsideRange)
    {
      const { ev, isPrevented, isStopped } = makeEvent()
      assert.deepEqual(resolveContextMenuPoint(ev), { x: 140, y: 96 })
      assert.equal(isPrevented(), true)
      assert.equal(isStopped(), true)
    }
    sel.removeAllRanges()

    // 3. Pointer Shift + Right-click bypasses (developer/browser escape hatch)
    {
      const { ev, isPrevented, isStopped } = makeEvent({ shiftKey: true, clientX: 140, clientY: 96, button: 2 })
      assert.equal(isKeyboardContextMenuEvent(ev), false)
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
      assert.equal(isStopped(), false)
    }
    {
      const { ev, isPrevented } = makeEvent({ shiftKey: true, clientX: 0, clientY: 0, button: 2 })
      assert.equal(isKeyboardContextMenuEvent(ev), false)
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
    }

    // 4. Keyboard ContextMenu & Shift+F10 (clientX === 0 && clientY === 0, button !== 2)
    //    fall back to anchor getBoundingClientRect() bottom-left instead of (0, 0)
    assert.deepEqual(resolveKeyboardContextMenuPoint(triggerBtn), { x: 44, y: 112 })
    {
      const { ev, isPrevented, isStopped } = makeEvent({
        clientX: 0,
        clientY: 0,
        button: 0,
        shiftKey: false,
        target: container,
      })
      assert.equal(isKeyboardContextMenuEvent(ev), true)
      assert.deepEqual(
        resolveContextMenuPoint(ev, { keyboardAnchorSelector: '.nav-open' }),
        { x: 44, y: 112 },
      )
      assert.equal(isPrevented(), true)
      assert.equal(isStopped(), true)
    }
    {
      const { ev, isPrevented, isStopped } = makeEvent({
        clientX: 0,
        clientY: 0,
        button: 0,
        shiftKey: true,
        target: triggerBtn,
      })
      assert.equal(isKeyboardContextMenuEvent(ev), true)
      assert.deepEqual(resolveContextMenuPoint(ev), { x: 44, y: 112 })
      assert.equal(isPrevented(), true)
      assert.equal(isStopped(), true)
    }

    // 5. Disabled / already prevented / portalled target outside currentTarget / custom shouldIgnoreTarget bypass cleanly
    {
      const { ev, isPrevented, isStopped } = makeEvent({ target: outsideText })
      assert.equal(shouldBypassContextMenu(ev), true)
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
      assert.equal(isStopped(), false)
    }
    {
      const { ev, isPrevented } = makeEvent()
      assert.equal(resolveContextMenuPoint(ev, { disabled: true }), null)
      assert.equal(isPrevented(), false)
    }
    {
      const { ev } = makeEvent({ defaultPrevented: true })
      assert.equal(resolveContextMenuPoint(ev), null)
    }
    {
      const { ev, isPrevented } = makeEvent()
      assert.equal(resolveContextMenuPoint(ev, { shouldIgnoreTarget: () => true }), null)
      assert.equal(isPrevented(), false)
    }
  } finally {
    window.getSelection()?.removeAllRanges()
    container.remove()
    outsideText.remove()
  }
})

test('PointDropdownMenu SSR renderToString renders zero DOM when closed and full menu when open', () => {
  const closedHtml = renderToString(
    e(
      PointDropdownMenu,
      { point: null, onClose: () => {} },
      e(DropdownMenuItem, null, 'Rename'),
    ),
  )
  assert.equal(closedHtml, '')

  const openHtml = renderToString(
    e(
      PointDropdownMenu,
      { point: { x: 120, y: 48 }, onClose: () => {}, inline: true, 'aria-label': 'Item actions' },
      e(DropdownMenuItem, null, 'Rename'),
    ),
  )
  assert.match(openHtml, /helmx-context-menu-anchor/)
  assert.match(openHtml, /--helmx-context-x:120px/)
  assert.match(openHtml, /--helmx-context-y:48px/)
  assert.match(openHtml, /role="menu"/)
  assert.match(openHtml, /Rename/)
})

test('useContextMenuTrigger + PointDropdownMenu: single JSX shares button & right-click, restores focus, yields to ConfirmDialog, isolates nesting, and dismisses on navigation', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  const events: string[] = []

  function DemoTree() {
    const [rows, setRows] = useState(['r1', 'r2'])
    const [btnMenuRow, setBtnMenuRow] = useState<string | null>(null)
    const [confirmRow, setConfirmRow] = useState<string | null>(null)

    const ctx = useContextMenuTrigger<string>({
      returnFocusSelector: '.nav-open',
      onOpen: () => setBtnMenuRow(null),
    })

    const renderRowMenuItems = (rowId: string, closeMenu: () => void) =>
      e(
        React.Fragment,
        null,
        e(
          DropdownMenuItem,
          {
            onSelect: () => {
              closeMenu()
              events.push(`pin:${rowId}`)
            },
          },
          'Pin',
        ),
        e(
          DropdownMenuItem,
          {
            onSelect: () => {
              closeMenu()
              setRows((prev) => prev.filter((id) => id !== rowId))
              events.push(`remove:${rowId}`)
            },
          },
          'Remove',
        ),
        e(
          DropdownMenuItem,
          {
            danger: true,
            onSelect: () => {
              closeMenu()
              setConfirmRow(rowId)
              events.push(`askDelete:${rowId}`)
            },
          },
          'Delete…',
        ),
      )

    return e(
      'div',
      {
        className: 'parent-surface',
        onContextMenu: () => {
          events.push('parent-contextmenu')
        },
      },
      e(
        'div',
        { role: 'list', className: 'demo-list' },
        rows.map((rowId) =>
          e(
            'div',
            {
              key: rowId,
              role: 'listitem',
              className: 'demo-row',
              'data-row-id': rowId,
              ...ctx.getTriggerProps(rowId),
            },
            e('button', { type: 'button', className: 'nav-open' }, `Row ${rowId}`),
            e(
              DropdownMenu,
              {
                open: btnMenuRow === rowId,
                onOpenChange: (open: boolean) => setBtnMenuRow(open ? rowId : null),
              },
              e(
                DropdownMenuTrigger,
                { asChild: true },
                e('button', { type: 'button', className: 'row-more', 'aria-label': `More ${rowId}` }, '...'),
              ),
              e(DropdownMenuContent, { portalled: true }, renderRowMenuItems(rowId, () => setBtnMenuRow(null))),
            ),
            confirmRow === rowId
              ? e(ConfirmDialog, {
                  open: true,
                  onOpenChange: (open: boolean) => {
                    if (!open) setConfirmRow(null)
                  },
                  title: 'Confirm delete',
                  description: `Delete ${rowId}?`,
                  confirmText: 'Delete',
                  cancelText: 'Cancel',
                  danger: true,
                  onConfirm: () => {
                    events.push(`confirmed:${rowId}`)
                    setConfirmRow(null)
                  },
                })
              : null,
          ),
        ),
      ),
      e(
        PointDropdownMenu,
        {
          ...ctx.menuProps,
          'aria-label': 'Row actions',
        },
        ctx.target !== null ? renderRowMenuItems(ctx.target, ctx.close) : null,
      ),
    )
  }

  try {
    await act(async () => {
      root.render(e(DemoTree))
    })

    // Zero extra DOM while closed
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const row1 = host.querySelector<HTMLDivElement>('.demo-row[data-row-id="r1"]')!
    const row1Open = row1.querySelector<HTMLButtonElement>('.nav-open')!

    // 1. Right-click opens modal coordinate menu at (188, 64), sets data-context-menu-open="true", stops propagation to parent
    const ctxEv = new MouseEvent('contextmenu', {
      clientX: 188,
      clientY: 64,
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      row1.dispatchEvent(ctxEv)
    })
    assert.equal(ctxEv.defaultPrevented, true)
    assert.equal(row1.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(events, [], 'stopPropagation prevents parent onContextMenu from firing')

    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.ok(anchor !== null, 'anchor mounts on demand')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-x'), '188px')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-y'), '64px')

    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(
      menuItems.map((el) => el.textContent?.trim()),
      ['Pin', 'Remove', 'Delete…'],
    )

    // 2. Selecting "Pin" closes menu, unmounts anchor, clears attribute, and returns focus to .nav-open (never body or anchor)
    await act(async () => {
      menuItems[0]!.click()
    })
    await settleMenuClose()
    assert.deepEqual(events, ['pin:r1'])
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    assert.equal(row1.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === row1Open, 'focus returns precisely to .nav-open')

    // 2b. Right-clicking inside portalled `...` DropdownMenuContent (a React child of row1)
    //     must NOT synthetically bubble up to re-open row1's PointDropdownMenu.
    const row1More = row1.querySelector<HTMLButtonElement>('.row-more')!
    await act(async () => {
      row1More.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const btnDropdownMenu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    assert.ok(btnDropdownMenu !== null, 'button dropdown opens')
    const portalDropdownCtx = new MouseEvent('contextmenu', {
      clientX: 190,
      clientY: 72,
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      btnDropdownMenu.dispatchEvent(portalDropdownCtx)
    })
    assert.equal(portalDropdownCtx.defaultPrevented, false, 'portalled dropdown right-click must not be intercepted by parent row')
    assert.equal(row1.getAttribute('data-context-menu-open'), null, 'parent row must not open coordinate menu from portalled dropdown')
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    await act(async () => {
      btnDropdownMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await settleMenuClose()

    // 3. Selecting "Delete…" opens <ConfirmDialog> — PointDropdownMenu yields focus to the alertdialog!
    await act(async () => {
      row1.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 150, clientY: 70, button: 2, bubbles: true, cancelable: true }),
      )
    })
    const deleteItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))[2]!
    await act(async () => {
      deleteItem.click()
    })
    await settleMenuClose()
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(alertDialog !== null, 'ConfirmDialog opens from context menu item')
    assert.ok(
      alertDialog.contains(document.activeElement),
      'PointDropdownMenu must yield focus to follow-up ConfirmDialog instead of pulling focus back to .nav-open',
    )
    // Right-clicking inside portalled ConfirmDialog (rendered as React child of row1) must NOT re-open row1's context menu
    const portalDialogCtx = new MouseEvent('contextmenu', {
      clientX: 200,
      clientY: 120,
      button: 2,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      alertDialog.dispatchEvent(portalDialogCtx)
    })
    assert.equal(portalDialogCtx.defaultPrevented, false, 'portalled ConfirmDialog right-click must not bubble to parent row')
    assert.equal(row1.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    // Dismiss ConfirmDialog via Cancel button
    const cancelBtn = Array.from(alertDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    )!
    await act(async () => {
      cancelBtn.click()
    })
    await settleMenuClose()

    // 4. Selecting "Remove" unmounts row1 — fallback focus lands on surviving sibling row2's .nav-open (never body)
    await act(async () => {
      row1.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 150, clientY: 70, button: 2, bubbles: true, cancelable: true }),
      )
    })
    const removeItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))[1]!
    await act(async () => {
      removeItem.click()
    })
    await settleMenuClose()
    const row2Open = host.querySelector<HTMLButtonElement>('.demo-row[data-row-id="r2"] .nav-open')!
    assert.ok(document.activeElement === row2Open, 'focus falls back to surviving sibling instead of document.body')

    // 5. popstate and hashchange dismiss open PointDropdownMenu
    const row2 = host.querySelector<HTMLDivElement>('.demo-row[data-row-id="r2"]')!
    await act(async () => {
      row2.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 120, clientY: 90, button: 2, bubbles: true, cancelable: true }),
      )
    })
    assert.ok(document.body.querySelector('[role="menu"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'closes on popstate')
    await settleMenuClose()

    await act(async () => {
      row2.dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 120, clientY: 90, button: 2, bubbles: true, cancelable: true }),
      )
    })
    assert.ok(document.body.querySelector('[role="menu"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.ok(document.body.querySelector('[role="menu"]') === null, 'closes on hashchange')
    await settleMenuClose()
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
