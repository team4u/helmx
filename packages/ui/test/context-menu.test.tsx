import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { actClick, actEvent, actKey, actMouse, actPointer, buttonByText, flushMacrotask, makeRect, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import {
  ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, PointDropdownMenu,
  isEditableContextMenuTarget, isKeyboardContextMenuEvent, resolveContextMenuPoint, resolveKeyboardContextMenuPoint,
  shouldBypassContextMenu, useContextMenuTrigger,
} from '../src/index.js'

const fireCtx = (el: Element, x: number, y: number) => actMouse(el, 'contextmenu', { clientX: x, clientY: y, button: 2 })

test('context-menu exports, SSR PointDropdownMenu, and guardrails (editable/selection/Shift/keyboard/options)', () => {
  const sharedUi = UI_SHARED_EXPORTS as readonly string[]
  const sharedPlugin = new Set<string>(PLUGIN_CLIENT_SHARED_EXPORTS)
  for (const sym of [
    'PointDropdownMenu', 'useContextMenuTrigger', 'resolveContextMenuPoint', 'shouldBypassContextMenu',
    'isEditableContextMenuTarget', 'isKeyboardContextMenuEvent', 'resolveKeyboardContextMenuPoint',
  ]) assert.ok(sharedUi.includes(sym) && !sharedPlugin.has(sym))

  assert.equal(renderToString(<PointDropdownMenu point={null} onClose={() => {}}><DropdownMenuItem>Rename</DropdownMenuItem></PointDropdownMenu>), '')
  const openHtml = renderToString(<PointDropdownMenu point={{ x: 120, y: 48 }} onClose={() => {}} inline aria-label="Item actions"><DropdownMenuItem>Rename</DropdownMenuItem></PointDropdownMenu>)
  for (const re of [/helmx-context-menu-anchor/, /--helmx-context-x:120px/, /--helmx-context-y:48px/, /role="menu"/, /Rename/]) assert.match(openHtml, re)

  const container = document.createElement('div')
  const triggerBtn = Object.assign(document.createElement('button'), { className: 'nav-open', textContent: 'Item title' })
  triggerBtn.getBoundingClientRect = () => makeRect({ left: 44, top: 80, width: 156, height: 32 })
  const [input, textarea, editable, editableChild, nonEditableChip, outsideText] = [
    document.createElement('input'), document.createElement('textarea'), document.createElement('div'),
    Object.assign(document.createElement('span'), { textContent: 'rich' }), document.createElement('span'),
    Object.assign(document.createElement('p'), { textContent: 'Outside selection' }),
  ]
  editable.setAttribute('contenteditable', 'true'); nonEditableChip.setAttribute('contenteditable', 'false')
  editable.append(editableChild, nonEditableChip); container.append(triggerBtn, input, textarea, editable); document.body.append(container, outsideText)

  const makeEv = (overrides: Partial<Parameters<typeof resolveContextMenuPoint>[0]> = {}) => {
    let [prevented, stopped] = [false, false]
    const ev = {
      defaultPrevented: false, shiftKey: false, button: 2, clientX: 140, clientY: 96,
      target: triggerBtn as EventTarget | null, currentTarget: container as HTMLElement | null,
      preventDefault: () => { prevented = true; ev.defaultPrevented = true }, stopPropagation: () => { stopped = true }, ...overrides,
    }
    return { ev, state: () => [prevented, stopped] as const }
  }
  const sel = window.getSelection()!
  const selectNode = (n: Node) => { const r = document.createRange(); r.selectNodeContents(n); sel.removeAllRanges(); sel.addRange(r) }

  try {
    for (const [node, exp] of [[input, true], [textarea, true], [editable, true], [editableChild, true], [editableChild.firstChild, true], [nonEditableChip, false], [triggerBtn, false]] as const) {
      assert.equal(isEditableContextMenuTarget(node), exp)
    }
    for (const target of [input, textarea, editableChild]) {
      const m = makeEv({ target }); assert.ok(resolveContextMenuPoint(m.ev) === null); assert.deepEqual(m.state(), [false, false])
    }
    selectNode(triggerBtn)
    const inSel = makeEv(); assert.ok(shouldBypassContextMenu(inSel.ev) && resolveContextMenuPoint(inSel.ev) === null && !inSel.state()[0])
    selectNode(outsideText)
    const outSel = makeEv(); assert.deepEqual(resolveContextMenuPoint(outSel.ev), { x: 140, y: 96 }); assert.deepEqual(outSel.state(), [true, true])
    sel.removeAllRanges()

    for (const coords of [{ clientX: 140, clientY: 96 }, { clientX: 0, clientY: 0 }]) {
      const m = makeEv({ shiftKey: true, button: 2, ...coords })
      assert.ok(!isKeyboardContextMenuEvent(m.ev) && resolveContextMenuPoint(m.ev) === null); assert.deepEqual(m.state(), [false, false])
    }
    assert.deepEqual(resolveKeyboardContextMenuPoint(triggerBtn), { x: 44, y: 112 })
    const kbCont = makeEv({ clientX: 0, clientY: 0, button: 0, shiftKey: false, target: container })
    assert.ok(isKeyboardContextMenuEvent(kbCont.ev))
    assert.deepEqual(resolveContextMenuPoint(kbCont.ev, { keyboardAnchorSelector: '.nav-open' }), { x: 44, y: 112 }); assert.deepEqual(kbCont.state(), [true, true])
    const kbShiftF10 = makeEv({ clientX: 0, clientY: 0, button: 0, shiftKey: true, target: triggerBtn })
    assert.ok(isKeyboardContextMenuEvent(kbShiftF10.ev)); assert.deepEqual(resolveContextMenuPoint(kbShiftF10.ev), { x: 44, y: 112 }); assert.deepEqual(kbShiftF10.state(), [true, true])
    const outTgt = makeEv({ target: outsideText })
    assert.ok(shouldBypassContextMenu(outTgt.ev) && resolveContextMenuPoint(outTgt.ev) === null); assert.deepEqual(outTgt.state(), [false, false])
    const dis = makeEv(); assert.ok(resolveContextMenuPoint(dis.ev, { disabled: true }) === null && !dis.state()[0])
    assert.equal(resolveContextMenuPoint(makeEv({ defaultPrevented: true }).ev), null)
    const ign = makeEv(); assert.ok(resolveContextMenuPoint(ign.ev, { shouldIgnoreTarget: () => true }) === null && !ign.state()[0])
  } finally { sel.removeAllRanges(); container.remove(); outsideText.remove() }
})

test('useContextMenuTrigger + PointDropdownMenu: shared menu, focus return, ConfirmDialog, nesting', async () => {
  const events: string[] = []
  function DemoTree() {
    const [rows, setRows] = useState(['r1', 'r2'])
    const [btnMenuRow, setBtnMenuRow] = useState<string | null>(null)
    const [confirmRow, setConfirmRow] = useState<string | null>(null)
    const ctx = useContextMenuTrigger<string>({ returnFocusSelector: '.nav-open', onOpen: () => setBtnMenuRow(null) })
    const items = (id: string, close: () => void) => (<>
      <DropdownMenuItem onSelect={() => { close(); events.push(`pin:${id}`) }}>Pin</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => { close(); setRows((p) => p.filter((x) => x !== id)); events.push(`remove:${id}`) }}>Remove</DropdownMenuItem>
      <DropdownMenuItem danger onSelect={() => { close(); setConfirmRow(id); events.push(`askDelete:${id}`) }}>Delete…</DropdownMenuItem>
    </>)
    return (
      <div className="parent-surface" onContextMenu={() => events.push('parent-contextmenu')}>
        <div role="list" className="demo-list">
          {rows.map((id) => (
            <div key={id} role="listitem" className="demo-row" data-row-id={id} {...ctx.getTriggerProps(id)}>
              <button type="button" className="nav-open">{`Row ${id}`}</button>
              <DropdownMenu open={btnMenuRow === id} onOpenChange={(o) => setBtnMenuRow(o ? id : null)}>
                <DropdownMenuTrigger asChild><button type="button" className="row-more" aria-label={`More ${id}`}>...</button></DropdownMenuTrigger>
                <DropdownMenuContent portalled>{items(id, () => setBtnMenuRow(null))}</DropdownMenuContent>
              </DropdownMenu>
              {confirmRow === id && (
                <ConfirmDialog open onOpenChange={(o) => { if (!o) setConfirmRow(null) }} title="Confirm delete" description={`Delete ${id}?`}
                  confirmText="Delete" cancelText="Cancel" danger onConfirm={() => { events.push(`confirmed:${id}`); setConfirmRow(null) }} />
              )}
            </div>
          ))}
        </div>
        <PointDropdownMenu {...ctx.menuProps} aria-label="Row actions">{ctx.target !== null ? items(ctx.target, ctx.close) : null}</PointDropdownMenu>
      </div>
    )
  }

  await withMountedRoot(<DemoTree />, async ({ host }) => {
    assert.deepEqual([document.body.querySelectorAll('.helmx-context-menu-anchor').length, document.body.querySelectorAll('[role="menu"]').length], [0, 0])
    const row1 = mustQuery<HTMLDivElement>(host, '.demo-row[data-row-id="r1"]')
    const row1Open = mustQuery<HTMLButtonElement>(row1, '.nav-open')

    assert.ok((await fireCtx(row1, 188, 64)).defaultPrevented && row1.getAttribute('data-context-menu-open') === 'true' && events.length === 0)
    const anchor = mustQuery<HTMLElement>(document.body, '.helmx-context-menu-anchor')
    assert.deepEqual([anchor.style.getPropertyValue('--helmx-context-x'), anchor.style.getPropertyValue('--helmx-context-y')], ['188px', '64px'])
    const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.deepEqual(menuItems.map((el) => el.textContent?.trim()), ['Pin', 'Remove', 'Delete…'])

    await actClick(menuItems[0]); await flushMacrotask(0)
    assert.deepEqual(events, ['pin:r1'])
    assert.ok(document.body.querySelectorAll('.helmx-context-menu-anchor').length === 0 && row1.getAttribute('data-context-menu-open') === null && document.activeElement === row1Open)

    await actPointer(mustQuery(row1, '.row-more'), 'pointerdown', { button: 0 })
    const btnMenu = mustQuery<HTMLElement>(document.body, '[role="menu"]')
    assert.ok(!(await fireCtx(btnMenu, 190, 72)).defaultPrevented && row1.getAttribute('data-context-menu-open') === null && document.body.querySelectorAll('.helmx-context-menu-anchor').length === 0)
    await actKey(btnMenu, 'Escape'); await flushMacrotask(0)

    await fireCtx(row1, 150, 70)
    await actClick(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')[2]); await flushMacrotask(0)
    const alertDialog = mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')
    assert.ok(alertDialog.contains(document.activeElement) && !(await fireCtx(alertDialog, 200, 120)).defaultPrevented)
    assert.ok(row1.getAttribute('data-context-menu-open') === null && document.body.querySelectorAll('[role="menu"]').length === 0)
    await actClick(buttonByText(alertDialog, 'Cancel')); await flushMacrotask(0)

    await fireCtx(row1, 150, 70)
    await actClick(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')[1]); await flushMacrotask(0)
    assert.ok(document.activeElement === host.querySelector('.demo-row[data-row-id="r2"] .nav-open'))

    const row2 = mustQuery<HTMLDivElement>(host, '.demo-row[data-row-id="r2"]')
    for (const evName of ['popstate', 'hashchange'] as const) {
      await fireCtx(row2, 120, 90); assert.ok(document.body.querySelector('[role="menu"]') !== null)
      await actEvent(window, new Event(evName)); assert.ok(document.body.querySelector('[role="menu"]') === null); await flushMacrotask(0)
    }
  })
})
