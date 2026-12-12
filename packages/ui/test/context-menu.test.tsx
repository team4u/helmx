/**
 * Coordinate context-menu primitives (`@helmx/ui`):
 * UI_SHARED_EXPORTS contract, pure guardrails, SSR PointDropdownMenu,
 * and DOM useContextMenuTrigger + PointDropdownMenu lifecycle.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  actClick,
  actEvent,
  actKey,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'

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

async function fireContextMenu(el: Element, x: number, y: number): Promise<MouseEvent> {
  const ev = new MouseEvent('contextmenu', { clientX: x, clientY: y, button: 2, bubbles: true, cancelable: true })
  await actEvent(el, ev)
  return ev
}

test('context-menu primitives are in UI_SHARED_EXPORTS and disjoint from PLUGIN_CLIENT_SHARED_EXPORTS', () => {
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
    assert.equal(sharedPluginClient.has(symbol), false)
  }
})

test('context-menu guardrails: editable, selection, Shift+Right-click, keyboard, stopPropagation', () => {
  const container = document.createElement('div')
  const triggerBtn = document.createElement('button')
  triggerBtn.className = 'nav-open'
  triggerBtn.textContent = 'Item title'
  triggerBtn.getBoundingClientRect = () =>
    ({
      left: 44,
      top: 80,
      right: 200,
      bottom: 112,
      width: 156,
      height: 32,
      x: 44,
      y: 80,
      toJSON: () => ({}),
    }) as DOMRect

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
    for (const [node, expected] of [
      [input, true],
      [textarea, true],
      [editable, true],
      [editableChild, true],
      [editableChild.firstChild, true],
      [nonEditableChip, false],
      [triggerBtn, false],
    ] as const) {
      assert.equal(isEditableContextMenuTarget(node), expected)
    }

    for (const target of [input, textarea, editableChild]) {
      const { ev, isPrevented, isStopped } = makeEvent({ target })
      assert.equal(resolveContextMenuPoint(ev), null)
      assert.equal(isPrevented(), false)
      assert.equal(isStopped(), false)
    }

    const sel = window.getSelection()!
    const selectNode = (node: Node) => {
      const r = document.createRange()
      r.selectNodeContents(node)
      sel.removeAllRanges()
      sel.addRange(r)
    }

    selectNode(triggerBtn)
    const insideSel = makeEvent()
    assert.equal(shouldBypassContextMenu(insideSel.ev), true)
    assert.equal(resolveContextMenuPoint(insideSel.ev), null)
    assert.equal(insideSel.isPrevented(), false)

    selectNode(outsideText)
    const outsideSel = makeEvent()
    assert.deepEqual(resolveContextMenuPoint(outsideSel.ev), { x: 140, y: 96 })
    assert.equal(outsideSel.isPrevented(), true)
    assert.equal(outsideSel.isStopped(), true)
    sel.removeAllRanges()

    for (const coords of [
      { clientX: 140, clientY: 96 },
      { clientX: 0, clientY: 0 },
    ]) {
      const m = makeEvent({ shiftKey: true, button: 2, ...coords })
      assert.equal(isKeyboardContextMenuEvent(m.ev), false)
      assert.equal(resolveContextMenuPoint(m.ev), null)
      assert.equal(m.isPrevented(), false)
      assert.equal(m.isStopped(), false)
    }

    assert.deepEqual(resolveKeyboardContextMenuPoint(triggerBtn), { x: 44, y: 112 })
    const kbContainer = makeEvent({ clientX: 0, clientY: 0, button: 0, shiftKey: false, target: container })
    assert.equal(isKeyboardContextMenuEvent(kbContainer.ev), true)
    assert.deepEqual(
      resolveContextMenuPoint(kbContainer.ev, { keyboardAnchorSelector: '.nav-open' }),
      { x: 44, y: 112 },
    )
    assert.equal(kbContainer.isPrevented(), true)
    assert.equal(kbContainer.isStopped(), true)

    const kbShiftF10 = makeEvent({ clientX: 0, clientY: 0, button: 0, shiftKey: true, target: triggerBtn })
    assert.equal(isKeyboardContextMenuEvent(kbShiftF10.ev), true)
    assert.deepEqual(resolveContextMenuPoint(kbShiftF10.ev), { x: 44, y: 112 })
    assert.equal(kbShiftF10.isPrevented(), true)
    assert.equal(kbShiftF10.isStopped(), true)

    const outsideTgt = makeEvent({ target: outsideText })
    assert.equal(shouldBypassContextMenu(outsideTgt.ev), true)
    assert.equal(resolveContextMenuPoint(outsideTgt.ev), null)
    assert.equal(outsideTgt.isPrevented(), false)
    assert.equal(outsideTgt.isStopped(), false)

    const dis = makeEvent()
    assert.equal(resolveContextMenuPoint(dis.ev, { disabled: true }), null)
    assert.equal(dis.isPrevented(), false)
    assert.equal(resolveContextMenuPoint(makeEvent({ defaultPrevented: true }).ev), null)
    const ignored = makeEvent()
    assert.equal(resolveContextMenuPoint(ignored.ev, { shouldIgnoreTarget: () => true }), null)
    assert.equal(ignored.isPrevented(), false)
  } finally {
    window.getSelection()?.removeAllRanges()
    container.remove()
    outsideText.remove()
  }
})

test('PointDropdownMenu SSR renderToString renders zero DOM when closed and full menu when open', () => {
  assert.equal(
    renderToString(e(PointDropdownMenu, { point: null, onClose: () => {} }, e(DropdownMenuItem, null, 'Rename'))),
    '',
  )
  const openHtml = renderToString(
    e(
      PointDropdownMenu,
      { point: { x: 120, y: 48 }, onClose: () => {}, inline: true, 'aria-label': 'Item actions' },
      e(DropdownMenuItem, null, 'Rename'),
    ),
  )
  for (const re of [
    /helmx-context-menu-anchor/,
    /--helmx-context-x:120px/,
    /--helmx-context-y:48px/,
    /role="menu"/,
    /Rename/,
  ]) {
    assert.match(openHtml, re)
  }
})

test('useContextMenuTrigger + PointDropdownMenu: shared menu, focus return, ConfirmDialog, nesting', async () => {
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
      { className: 'parent-surface', onContextMenu: () => events.push('parent-contextmenu') },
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
        { ...ctx.menuProps, 'aria-label': 'Row actions' },
        ctx.target !== null ? renderRowMenuItems(ctx.target, ctx.close) : null,
      ),
    )
  }

  await withMountedRoot(e(DemoTree), async ({ host }) => {
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const row1 = host.querySelector<HTMLDivElement>('.demo-row[data-row-id="r1"]')!
    const row1Open = row1.querySelector<HTMLButtonElement>('.nav-open')!

    const ctxEv = await fireContextMenu(row1, 188, 64)
    assert.equal(ctxEv.defaultPrevented, true)
    assert.equal(row1.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(events, [])

    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.ok(anchor !== null)
    assert.equal(anchor.style.getPropertyValue('--helmx-context-x'), '188px')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-y'), '64px')

    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    assert.deepEqual(menuItems.map((el) => el.textContent?.trim()), ['Pin', 'Remove', 'Delete…'])

    await actClick(menuItems[0])
    await flushMacrotask(0)
    assert.deepEqual(events, ['pin:r1'])
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    assert.equal(row1.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === row1Open)

    // Right-click inside portalled `...` dropdown must not bubble to parent row
    await actEvent(
      row1.querySelector('.row-more')!,
      new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
    )
    const btnDropdownMenu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    assert.ok(btnDropdownMenu !== null)
    const portalDropdownCtx = await fireContextMenu(btnDropdownMenu, 190, 72)
    assert.equal(portalDropdownCtx.defaultPrevented, false)
    assert.equal(row1.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    await actKey(btnDropdownMenu, 'Escape')
    await flushMacrotask(0)

    // Selecting "Delete…" opens ConfirmDialog & yields focus; portalled right-click isolated
    await fireContextMenu(row1, 150, 70)
    await actClick(Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))[2])
    await flushMacrotask(0)
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(alertDialog !== null && alertDialog.contains(document.activeElement))
    const portalDialogCtx = await fireContextMenu(alertDialog, 200, 120)
    assert.equal(portalDialogCtx.defaultPrevented, false)
    assert.equal(row1.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    const cancelBtn = Array.from(alertDialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    )!
    await actClick(cancelBtn)
    await flushMacrotask(0)

    // Removing row1 falls back focus to surviving sibling row2 .nav-open
    await fireContextMenu(row1, 150, 70)
    await actClick(Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))[1])
    await flushMacrotask(0)
    assert.ok(document.activeElement === host.querySelector('.demo-row[data-row-id="r2"] .nav-open'))

    // popstate and hashchange dismiss open PointDropdownMenu
    const row2 = host.querySelector<HTMLDivElement>('.demo-row[data-row-id="r2"]')!
    for (const evName of ['popstate', 'hashchange'] as const) {
      await fireContextMenu(row2, 120, 90)
      assert.ok(document.body.querySelector('[role="menu"]') !== null)
      await actEvent(window, new Event(evName))
      assert.ok(document.body.querySelector('[role="menu"]') === null)
      await flushMacrotask(0)
    }
  })
})
