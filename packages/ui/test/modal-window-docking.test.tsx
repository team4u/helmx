import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import React, { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actKey, actMouse, actPointer, actRender, assertIncludesAll, flushMacrotask, makeRect, mockViewport, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import {
  DEFAULT_MODAL_DOCK_RATIO, KeepAliveBoundary, MAX_MODAL_DOCK_RATIO, MIN_MODAL_DOCK_RATIO,
  ModalDialog, ModalDockStageSlot, ModalMinimizedBar, ModalWindowProvider, ModalWindowRegistry,
  getOpenOverlayCount, type ModalWindowMode,
} from '../src/index.js'

const DOCK_BTN = 'button[aria-label="Dock to side"], button[aria-label="侧边停靠"]'
const MIN_BTN = 'button[aria-label="Minimize"], button[aria-label="最小化"]'
const FS_BTN = 'button[aria-label="Fullscreen"], button[aria-label="全屏"]'
const EXIT_FS_BTN = 'button[aria-label="Exit fullscreen"], button[aria-label="退出全屏"]'
const CLOSE_BTN = '.helmx-modal-header-actions > button[aria-label="Close"], .helmx-modal-header-actions > button[aria-label="关闭"]'
const noop = () => {}

function StatefulChild({ id }: { id: string }) {
  const [count, setCount] = useState(0)
  return (
    <div id={`${id}-scroll`} style={{ height: '120px', overflowY: 'auto' }}>
      <button type="button" id={`${id}-inc`} onClick={() => setCount((c) => c + 1)}>{`count:${count}`}</button>
    </div>
  )
}

test('ModalDialog dockable SSR & DOM: modal/docked/minimized/fullscreen zero-unmount, scrollTop & overlayStack', async () => {
  assertIncludesAll(
    renderToString(<ModalDialog open dockable inline onClose={noop} title="Architecture Spec" size="lg"><p>Doc</p></ModalDialog>),
    ['Architecture Spec', 'helmx-modal-window-controls', 'helmx-modal-backdrop'],
  )

  const reg = new ModalWindowRegistry({ canDock: true })
  const modes: ModalWindowMode[] = []
  let [closeCalls, dockActivates] = [0, 0]
  const mk = (canDock = true) => (
    <ModalWindowProvider registry={reg} canDock={canDock} onDockActivate={() => { dockActivates += 1 }}>
      <div className="test-stage"><ModalMinimizedBar /></div><ModalDockStageSlot />
      <ModalDialog open dockable windowId="win-a" size="lg" title={<span className="inline-title">design-doc.md</span>} icon="file-text"
        onWindowModeChange={(m) => modes.push(m)} onClose={() => { closeCalls += 1 }}><StatefulChild id="doc-a" /></ModalDialog>
    </ModalWindowProvider>
  )

  await withMountedRoot(mk(true), async ({ rerender }) => {
    assert.ok(getOpenOverlayCount() === 1 && !document.querySelector('.helmx-modal-dock-stage') && !document.querySelector('.helmx-modal-minimized-bar'))
    const [incBtn, scrollBox] = [mustQuery<HTMLButtonElement>(document, '#doc-a-inc'), mustQuery<HTMLDivElement>(document, '#doc-a-scroll')]
    await actClick(incBtn); assert.equal(incBtn.textContent, 'count:1')
    await actRender(() => { scrollBox.scrollTop = 280; scrollBox.dispatchEvent(new Event('scroll', { bubbles: false })) })

    await actClick(document.querySelector(DOCK_BTN))
    const docked = mustQuery<HTMLElement>(document, '.helmx-modal-docked')
    assert.ok(dockActivates === 1 && getOpenOverlayCount() === 0 && document.querySelector('.helmx-modal-dock-stage') !== null && docked.getAttribute('role') === 'complementary')
    await actKey(docked, 'Escape'); await actPointer(document.body, 'pointerdown')
    assert.ok(closeCalls === 0 && document.getElementById('doc-a-inc') === incBtn && incBtn.textContent === 'count:1' && scrollBox.scrollTop === 280)

    await actClick(document.querySelector(MIN_BTN))
    const minBar = mustQuery(document, '.helmx-modal-minimized-bar')
    const restoreBtn = mustQuery<HTMLButtonElement>(minBar, '.helmx-modal-minimized-restore')
    assert.ok(getOpenOverlayCount() === 0 && !document.querySelector('.helmx-modal-dock-stage') && minBar.querySelectorAll('button button').length === 0)
    assert.match(restoreBtn.textContent ?? '', /design-doc\.md/)

    await actClick(restoreBtn)
    assert.ok(document.querySelector('.helmx-modal-docked') !== null && document.getElementById('doc-a-inc') === incBtn && incBtn.textContent === 'count:1' && scrollBox.scrollTop === 280)

    await rerender(mk(false))
    assert.ok(!document.querySelector('.helmx-modal-dock-stage') && getOpenOverlayCount() === 1 && document.getElementById('doc-a-inc') === incBtn)
    await rerender(mk(true)); assert.ok(document.querySelector('.helmx-modal-docked') !== null)

    const resizer = mustQuery<HTMLElement>(document, '.helmx-modal-dock-resizer')
    await actKey(resizer, 'End'); assert.equal(reg.getSnapshot().dockRatio, MAX_MODAL_DOCK_RATIO)
    await actKey(resizer, 'Home'); assert.equal(reg.getSnapshot().dockRatio, MIN_MODAL_DOCK_RATIO)
    await actMouse(resizer, 'dblclick'); assert.equal(reg.getSnapshot().dockRatio, DEFAULT_MODAL_DOCK_RATIO)

    await actClick(document.querySelector(FS_BTN))
    assert.ok(document.querySelector('.helmx-modal-fullscreen') !== null && getOpenOverlayCount() === 1)
    await actClick(document.querySelector(EXIT_FS_BTN))
    const lgModal = mustQuery<HTMLElement>(document, '.helmx-modal-lg')
    assert.ok(['docked', 'minimized', 'fullscreen'].every((m) => modes.includes(m as ModalWindowMode)))
    await actKey(lgModal, 'Escape'); assert.equal(closeCalls, 1)
  })
})

test('ModalDialog allowDock=false keeps fullscreen and minimize, even with a docked default', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })
  let dockActivations = 0
  let closeCalls = 0
  const renderWindow = (allowDock: boolean, allowMinimize = true) => (
    <ModalWindowProvider registry={registry} canDock onDockActivate={() => { dockActivations += 1 }}>
      <ModalMinimizedBar /><ModalDockStageSlot />
      <ModalDialog open dockable allowDock={allowDock} allowMinimize={allowMinimize} windowId="file" defaultWindowMode="docked" title="Document" onClose={() => { closeCalls += 1 }}>
        <StatefulChild id="file" />
      </ModalDialog>
    </ModalWindowProvider>
  )
  await withMountedRoot(renderWindow(false), async ({ rerender }) => {
    const content = mustQuery(document, '#file-inc')
    assert.equal(registry.getEntry('file')?.mode, 'modal')
    assert.ok(document.querySelector(DOCK_BTN) === null)
    assert.equal(dockActivations, 0)
    await actRender(() => registry.setMode('file', 'docked'))
    assert.equal(registry.getEntry('file')?.mode, 'modal')

    await flushMacrotask(0)
    const fullscreenIcon = mustQuery(mustQuery(document, FS_BTN), 'svg')
    await actPointer(fullscreenIcon, 'pointerdown', { button: 0, pointerType: 'mouse' })
    await actClick(fullscreenIcon)
    await flushMacrotask(0)
    assert.equal(registry.getEntry('file')?.mode, 'fullscreen')
    assert.equal(closeCalls, 0)
    await actClick(mustQuery(document, MIN_BTN))
    assert.equal(registry.getEntry('file')?.mode, 'minimized')
    await actClick(mustQuery(document, '.helmx-modal-minimized-restore'))
    assert.equal(registry.getEntry('file')?.mode, 'fullscreen')
    assert.ok(document.querySelector('#file-inc') === content)
    await actClick(mustQuery(document, EXIT_FS_BTN))

    await rerender(renderWindow(true))
    await actClick(mustQuery(document, DOCK_BTN))
    await actClick(mustQuery(document, MIN_BTN))
    assert.equal(registry.getEntry('file')?.restoreMode, 'docked')
    await rerender(renderWindow(false))
    await actClick(mustQuery(document, '.helmx-modal-minimized-restore'))
    assert.equal(registry.getEntry('file')?.mode, 'modal')
    assert.ok(document.querySelector('#file-inc') === content && document.querySelector(DOCK_BTN) === null)
    assert.equal(dockActivations, 1)
    await rerender(renderWindow(false, false))
    assert.ok(!document.querySelector(FLOAT) && !document.querySelector(MIN_BTN) && document.querySelector(FS_BTN))
  })
})

test('ModalWindowRegistry contention + headerActions/toolbar separation + split-pane docking opt-out', async () => {
  const reg = new ModalWindowRegistry({ canDock: true })
  let closedB = 0
  await withMountedRoot(
    <ModalWindowProvider registry={reg} canDock><ModalMinimizedBar /><ModalDockStageSlot />
      <ModalDialog open dockable windowId="win-1" defaultWindowMode="docked" title="overview.md" onClose={noop}><StatefulChild id="w1" /></ModalDialog>
      <ModalDialog open dockable windowId="win-2" title="mermaid-graph" size="fullscreen" onClose={() => { closedB += 1 }}><StatefulChild id="w2" /></ModalDialog>
    </ModalWindowProvider>,
    async () => {
      const [w1Btn, w2Btn] = [mustQuery(document, '#w1-inc'), mustQuery(document, '#w2-inc')]
      assert.deepEqual([reg.getEntry('win-1')?.mode, reg.getEntry('win-2')?.mode], ['docked', 'modal'])
      await actRender(() => reg.setMode('win-2', 'docked'))
      assert.deepEqual([reg.getEntry('win-2')?.mode, reg.getEntry('win-1')?.mode, reg.getEntry('win-1')?.restoreMode], ['docked', 'minimized', 'docked'])
      const restoreW1 = mustQuery<HTMLButtonElement>(document, '.helmx-modal-minimized-restore')
      assert.match(restoreW1.textContent ?? '', /overview\.md/)
      await actClick(restoreW1)
      assert.deepEqual([reg.getEntry('win-1')?.mode, reg.getEntry('win-2')?.mode], ['docked', 'minimized'])
      assert.ok(document.getElementById('w1-inc') === w1Btn && document.getElementById('w2-inc') === w2Btn)
      await actClick(document.querySelector('.helmx-modal-minimized-close')); assert.equal(closedB, 1)
    },
  )

  await withMountedRoot(
    <ModalWindowProvider registry={new ModalWindowRegistry({ canDock: true })} canDock><ModalDockStageSlot />
      <ModalDialog open dockable windowId="win-split" defaultWindowMode="docked" title="very-long-spec-name.md"
        headerActions={<button type="button" id="custom-header-tool">Action</button>}
        toolbar={<div id="custom-modal-toolbar">Toolbar</div>} onClose={noop}><div>Body</div></ModalDialog>
    </ModalWindowProvider>,
    () => {
      const [header, tools, actions, toolbar, body] = ['.helmx-modal-header', '.helmx-modal-header-tools', '.helmx-modal-header-actions', '.helmx-modal-toolbar', '.helmx-modal-body'].map((s) => mustQuery(document, s)) as [Element, Element, Element, Element, Element]
      const [customTool, closeBtn] = [document.getElementById('custom-header-tool'), document.querySelector<HTMLButtonElement>(CLOSE_BTN)]
      assert.ok(header.classList.contains('helmx-modal-header-has-tools') && header.classList.contains('helmx-modal-header-has-actions'))
      assert.ok(customTool !== null && tools.contains(customTool) && !actions.contains(customTool) && actions.contains(mustQuery(document, '.helmx-modal-window-controls')) && closeBtn !== null && actions.contains(closeBtn))
      assert.ok(toolbar.contains(document.getElementById('custom-modal-toolbar')) && (header.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && (toolbar.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    },
  )

  let dockActivates = 0
  const splitReg = new ModalWindowRegistry({ canDock: true, onDockActivate: () => { dockActivates += 1 } })
  await withMountedRoot(
    <ModalWindowProvider registry={splitReg} canDock onDockActivate={() => { dockActivates += 1 }}>
      <div className="helmx-right-pane" data-helmx-panel="split">
        <ModalDialog open dockable defaultWindowMode="docked" windowId="win-in-split" title="Split note" onClose={noop}><div>Diff</div></ModalDialog>
      </div><ModalDockStageSlot />
    </ModalWindowProvider>,
    () => {
      assert.ok(dockActivates === 0 && splitReg.getSnapshot().dockedEntry === null && splitReg.getEntry('win-in-split')?.mode === 'modal')
      assert.ok(!document.querySelector('.helmx-modal-dock-stage') && document.querySelector('[data-window-mode="modal"]') !== null && !document.querySelector(DOCK_BTN))
    },
  )
})

test('ModalDialog dockable: mobile shelf restore, focus lifecycle, and KeepAliveBoundary state preservation', async () => {
  const mobReg = new ModalWindowRegistry({ canDock: false })
  let mobClose = 0
  await withMountedRoot(
    <ModalWindowProvider registry={mobReg} canDock={false}><ModalMinimizedBar />
      <ModalDialog open dockable windowId="win-a" size="fullscreen" title="mermaid-preview" onClose={() => { mobClose += 1 }}><div id="preview-body">graph</div></ModalDialog>
    </ModalWindowProvider>,
    async ({ host }) => {
      await flushMacrotask(0); assert.ok(!document.querySelector(DOCK_BTN) && !document.querySelector(FLOAT))
      await actClick(document.querySelector('.helmx-modal-window-controls button'))
      assert.ok(mustQuery(document, '[data-window-mode="minimized"]').hasAttribute('hidden') && document.querySelector('.helmx-modal-minimized-bar') !== null)
      const restoreBtn = mustQuery<HTMLButtonElement>(document, '.helmx-modal-minimized-restore')
      await actPointer(restoreBtn, 'pointerdown', { button: 0, pointerType: 'touch' })
      await actRender(() => mobReg.restore('win-a'))
      assert.ok(!restoreBtn.isConnected && !document.querySelector('.helmx-modal-minimized-bar'))
      await actClick(host.appendChild(document.createElement('span'))); await flushMacrotask(0)
      assert.ok(mobClose === 0 && !mustQuery(document, '[data-window-mode="modal"]').hasAttribute('hidden') && document.getElementById('preview-body') !== null && !document.querySelector('.helmx-modal-minimized-bar'))
    },
  )

  const focusReg = new ModalWindowRegistry({ canDock: true })
  let [fClose, closeAutoFocus] = [0, 0]
  const mkFocus = (open: boolean) => (
    <ModalWindowProvider registry={focusReg} canDock>
      <main id="helmx-main" tabIndex={-1}><ModalMinimizedBar />
        <ModalDialog open={open} dockable windowId="win-focus" title="Focus test" onClose={() => { fClose += 1 }} onCloseAutoFocus={(ev) => { ev.preventDefault(); closeAutoFocus += 1 }}>
          <div hidden><button type="button" id="hidden-btn">Hidden</button></div>
          <details open><summary id="modal-summary">Summary</summary><div id="modal-editable" contentEditable="true" suppressContentEditableWarning>Editable</div></details>
        </ModalDialog>
      </main>
    </ModalWindowProvider>
  )
  await withMountedRoot(mkFocus(true), async ({ rerender }) => {
    const modalEl = mustQuery<HTMLElement>(document, '.helmx-modal[role="dialog"]')
    assert.ok(document.activeElement === modalEl)
    await actKey(modalEl, 'Escape', { isComposing: true }); assert.equal(fClose, 0)
    await actRender(() => modalEl.focus()); await actKey(modalEl, 'Tab', { shiftKey: true })
    assert.ok(document.activeElement === document.getElementById('modal-editable') && document.activeElement !== document.getElementById('hidden-btn') && document.getElementById('modal-summary') !== null)
    const minBtn = mustQuery<HTMLButtonElement>(document, MIN_BTN)
    await actRender(() => minBtn.focus()); await actClick(minBtn)
    const restoreBtn = mustQuery<HTMLButtonElement>(document, '[data-modal-restore-id="win-focus"]')
    assert.ok(document.activeElement === restoreBtn)
    await actClick(restoreBtn)
    assert.ok(document.activeElement === document.querySelector('.helmx-modal[role="dialog"]'))
    await rerender(mkFocus(false)); await flushMacrotask(10); assert.ok(closeAutoFocus >= 1)
  })

  const kaReg = new ModalWindowRegistry({ canDock: true })
  const mkKa = (active: boolean, open: boolean) => (
    <ModalWindowProvider registry={kaReg} canDock>
      <div className="helmx-shell">
        <KeepAliveBoundary active={active}><ModalDialog open={open} dockable windowId="win-ka" title="Keep-alive diff" onClose={noop}><div id="ka-body">Diff</div></ModalDialog></KeepAliveBoundary>
        <ModalDockStageSlot /><ModalMinimizedBar />
      </div>
    </ModalWindowProvider>
  )
  await withMountedRoot(mkKa(true, true), async ({ rerender }) => {
    await actRender(() => kaReg.setMode('win-ka', 'docked'))
    assert.ok(kaReg.getSnapshot().dockedEntry?.id === 'win-ka' && document.querySelector('.helmx-modal-dock-stage') !== null)
    await rerender(mkKa(false, true)); assert.ok(kaReg.getSnapshot().dockedEntry === null && kaReg.getSnapshot().entries.length === 0 && !document.querySelector('.helmx-modal-dock-stage'))
    await rerender(mkKa(true, true)); assert.ok(kaReg.getSnapshot().dockedEntry?.id === 'win-ka' && kaReg.getEntry('win-ka')?.mode === 'docked' && document.querySelector('[data-window-mode="docked"]') !== null)
    await actRender(() => kaReg.setMode('win-ka', 'minimized'))
    assert.deepEqual([kaReg.getEntry('win-ka')?.mode, kaReg.getEntry('win-ka')?.restoreMode], ['minimized', 'docked'])
    await rerender(mkKa(false, true)); assert.equal(kaReg.getSnapshot().entries.length, 0)
    await rerender(mkKa(true, true)); assert.deepEqual([kaReg.getEntry('win-ka')?.mode, kaReg.getEntry('win-ka')?.restoreMode], ['minimized', 'docked'])
    await actRender(() => kaReg.restore('win-ka')); assert.equal(kaReg.getEntry('win-ka')?.mode, 'docked')
    await rerender(mkKa(true, false)); assert.equal(kaReg.getSnapshot().entries.length, 0)
    await rerender(mkKa(true, true)); assert.ok(kaReg.getEntry('win-ka')?.mode === 'modal' && kaReg.getSnapshot().dockedEntry === null)
  })
})

const FLOAT = 'button[aria-label="Open floating window"]'
const MINI = 'button[aria-label="Switch to compact mode"]'
const FLOAT_FRAME = '.helmx-modal-floating-frame'
const MINI_FRAME = '.helmx-modal-mini-frame'
const PEEK_FRAME = '.helmx-modal-peek-frame'

async function dragWindow(target: Element, start: [number, number], end: [number, number]) {
  await actPointer(target, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: start[0], clientY: start[1] })
  await actPointer(target, 'pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: end[0], clientY: end[1] })
  await actPointer(target, 'pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: end[0], clientY: end[1] })
}

test('floating windows preserve input focus, drag and resize, maximize in place, and restore from the shelf', async () => {
  const reg = new ModalWindowRegistry()
  const modes: ModalWindowMode[] = []
  let dockActivations = 0
  let closed = 0
  const render = (open: boolean) => (
    <ModalWindowProvider registry={reg} onDockActivate={() => { dockActivations += 1 }}>
      <div data-helmx-panel="split"><textarea id="split-input" /></div>
      <ModalMinimizedBar />
      <ModalDialog open={open} dockable allowDock={false} defaultWindowMode="floating" windowId="doc" title="Document"
        onWindowModeChange={(mode) => modes.push(mode)} onClose={() => { closed += 1 }}>
        <StatefulChild id="floating" />
      </ModalDialog>
    </ModalWindowProvider>
  )
  await withMountedRoot(render(false), async ({ rerender }) => {
    const input = mustQuery<HTMLTextAreaElement>(document, '#split-input')
    await actRender(() => input.focus())
    await rerender(render(true))
    assert.ok(document.activeElement === input)
    assert.equal(getOpenOverlayCount(), 0)
    assert.equal(dockActivations, 0)
    const frame = mustQuery<HTMLElement>(document, FLOAT_FRAME)
    const content = mustQuery(document, '#floating-inc')
    const title = mustQuery(frame, '.helmx-modal-title')
    const initialWidth = Number.parseFloat(frame.style.width)
    const initialHeight = Number.parseFloat(frame.style.height)
    const initialX = Number.parseFloat(frame.style.left)
    const initialY = Number.parseFloat(frame.style.top)
    await actKey(input, 'Escape')
    assert.equal(closed, 0)
    await dragWindow(title, [initialX + 40, initialY + 14], [initialX + 75, initialY + 34])
    const moved = reg.getEntry('doc')?.floatingRect
    assert.deepEqual(moved, { x: initialX + 35, y: initialY + 20, width: initialWidth, height: initialHeight })
    await dragWindow(mustQuery(frame, '[data-window-resize="se"]'), [400, 300], [450, 330])
    const resized = reg.getEntry('doc')?.floatingRect
    assert.deepEqual(resized, { ...moved, width: initialWidth + 50, height: initialHeight + 30 })
    await actClick(mustQuery(frame, 'button[aria-label="Maximize window"]'))
    assert.ok(reg.getEntry('doc')?.floatingMaximized && !frame.querySelector('[data-window-resize]'))
    assert.equal(getOpenOverlayCount(), 0)
    await actClick(mustQuery(frame, 'button[aria-label="Restore window"]'))
    assert.equal(frame.style.width, `${resized!.width}px`)
    assert.equal(frame.style.left, `${resized!.x}px`)

    const restoreViewport = mockViewport({ width: 450 })
    try {
      await actRender(() => { window.dispatchEvent(new Event('resize')) })
      assert.ok(Number.parseFloat(frame.style.left) + Number.parseFloat(frame.style.width) <= 450)
    } finally {
      restoreViewport()
      await actRender(() => { window.dispatchEvent(new Event('resize')) })
    }
    await dragWindow(title, [resized!.x + 40, resized!.y + 14], [resized!.x + 40, window.innerHeight - 2])
    const shelf = mustQuery<HTMLElement>(document, '.helmx-modal-minimized-bar')
    const restore = mustQuery(shelf, '[data-modal-restore-id="doc"]')
    assert.ok(document.activeElement === input)
    await actClick(restore)
    assert.deepEqual(reg.getEntry('doc')?.floatingRect, resized)
    assert.ok(document.getElementById('floating-inc') === content)

    await actClick(mustQuery(document, `${FLOAT_FRAME} ${MIN_BTN.split(',')[0]}`))
    const nextRestore = mustQuery(document, '[data-modal-restore-id="doc"]')
    await dragWindow(nextRestore, [20, window.innerHeight - 15], [window.innerWidth / 2, 120])
    assert.deepEqual(reg.getEntry('doc')?.floatingRect, { ...resized, x: (window.innerWidth - resized!.width) / 2, y: 102 })
    assert.ok(document.activeElement === input)
    await actClick(mustQuery(document, `${FLOAT_FRAME} ${CLOSE_BTN.split(',')[0]}`))
    assert.ok(document.activeElement === input)
    assert.equal(closed, 1)
    assert.deepEqual(modes, ['minimized', 'floating', 'minimized', 'floating'])
  })
})

test('a minimized compact view restores to its floating editor if the preview capability disappears', () => {
  const registry = new ModalWindowRegistry()
  const meta = { title: 'Task', titleText: 'Task', onClose: noop, allowDock: false }
  registry.register('task', { ...meta, hasMiniContent: true }, 'floating')
  registry.setMode('task', 'mini')
  registry.setMode('task', 'minimized')
  registry.updateMeta('task', meta)
  assert.equal(registry.getEntry('task')?.mode, 'minimized')
  registry.restore('task')
  assert.equal(registry.getEntry('task')?.mode, 'floating')
})

test('shelf hover reuses the reading surface and compact windows snap, coexist and retain the full view', async () => {
  const reg = new ModalWindowRegistry()
  const render = (hidden = false) => (
    <ModalWindowProvider registry={reg} hideFloatingWindows={hidden}>
      <textarea id="compose" /><ModalMinimizedBar />
      <ModalDialog open dockable allowDock={false} defaultWindowMode="floating" windowId="reader" title="Reader" onClose={noop}>
        <StatefulChild id="reader" />
      </ModalDialog>
      <ModalDialog open dockable allowDock={false} defaultWindowMode="mini" windowId="live" title="Live" onClose={noop}
        miniContent={<div id="live-compact">Live output</div>}>
        <StatefulChild id="live-full" />
      </ModalDialog>
      <ModalDialog open dockable allowDock={false} defaultWindowMode="mini" windowId="other-mini" title="Other" onClose={noop}
        miniContent={<div>Other compact</div>}>
        <div>Other full view</div>
      </ModalDialog>
    </ModalWindowProvider>
  )
  await withMountedRoot(render(), async ({ rerender }) => {
    const composer = mustQuery<HTMLTextAreaElement>(document, '#compose')
    const reader = mustQuery(document, '#reader-inc')
    const full = mustQuery(document, '#live-full-inc')
    assert.equal(reg.getEntry('reader')?.mode, 'floating')
    assert.equal(reg.getEntry('other-mini')?.mode, 'mini')
    assert.equal(reg.getEntry('live')?.mode, 'minimized')
    await actRender(() => reg.setMode('live', 'floating'))
    await actClick(full)
    await actRender(() => reg.setMode('live', 'minimized'))
    await actRender(() => composer.focus())
    await actRender(() => reg.setMode('reader', 'minimized'))
    const hover = async (id: string) => {
      const label = mustQuery<HTMLElement>(document, `[data-modal-restore-id="${id}"]`)
      const item = label.parentElement!
      item.getBoundingClientRect = () => makeRect({ left: 24, top: window.innerHeight - 34, width: 100, height: 24 })
      await actPointer(item, 'pointerover', { pointerType: 'mouse' })
      await actRender(() => { vi.advanceTimersByTime(299) })
      assert.ok(!document.querySelector(PEEK_FRAME))
      await actRender(() => { vi.advanceTimersByTime(1) })
      const frame = mustQuery(document, PEEK_FRAME)
      await actPointer(item, 'pointerout', { pointerType: 'mouse', relatedTarget: frame.querySelector('.helmx-modal') })
      await actPointer(frame.querySelector('.helmx-modal'), 'pointerover', { pointerType: 'mouse', relatedTarget: item })
      await actRender(() => { vi.advanceTimersByTime(200) })
      assert.ok(frame.isConnected)
      assert.ok(document.activeElement === composer)
      assert.equal(getOpenOverlayCount(), 0)
      return frame
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const readerPeek = await hover('reader')
      assert.ok(readerPeek.querySelector('#reader-inc') === reader)
      await actClick(mustQuery(readerPeek, '.helmx-modal-preview-open'))
      const livePeek = await hover('live')
      assert.equal(livePeek.querySelector('#live-compact')?.textContent, 'Live output')
      assert.equal(livePeek.querySelector<HTMLElement>('.helmx-modal-main-content')?.style.display, 'none')
      assert.ok(!livePeek.querySelector(MINI))
      await actClick(mustQuery(livePeek, '.helmx-modal-preview-open'))
      assert.equal(reg.getEntry('live')?.mode, 'floating')
      assert.equal(reg.getEntry('reader')?.mode, 'minimized')
      await actClick(mustQuery(document, `${FLOAT_FRAME} ${MINI}`))
    } finally {
      vi.useRealTimers()
    }
    assert.equal(reg.getEntry('other-mini')?.mode, 'minimized')
    await dragWindow(mustQuery(document, `${MINI_FRAME} .helmx-modal-compact-header`), [300, 80], [300, window.innerHeight - 1])
    assert.equal(reg.getEntry('live')?.mode, 'minimized')
    await actClick(mustQuery(document, '[data-modal-restore-id="live"]'))
    assert.equal(reg.getEntry('live')?.mode, 'mini')
    await actClick(mustQuery(document, '[data-modal-restore-id="reader"]'))
    assert.equal(reg.getEntry('reader')?.mode, 'floating')
    const mini = mustQuery<HTMLElement>(document, MINI_FRAME)
    const miniBody = mustQuery(mini, '.helmx-modal-preview-open')
    await dragWindow(miniBody, [window.innerWidth - 80, window.innerHeight - 100], [80, 50])
    assert.equal(reg.getEntry('live')?.miniCorner, 'top-left')
    await actClick(miniBody, { detail: 1 })
    assert.equal(reg.getEntry('live')?.mode, 'mini')
    await actClick(miniBody)
    assert.equal(reg.getEntry('live')?.mode, 'floating')
    assert.equal(reg.getEntry('reader')?.mode, 'minimized')
    assert.ok(document.getElementById('live-full-inc') === full && full.textContent === 'count:1')
    assert.ok(document.activeElement === composer)
    await rerender(render(true))
    assert.ok(mustQuery(document, FLOAT_FRAME).hasAttribute('hidden') && !document.querySelector('.helmx-modal-minimized-bar'))
    await rerender(render())
    assert.ok(!mustQuery(document, FLOAT_FRAME).hasAttribute('hidden') && document.querySelector('.helmx-modal-minimized-bar'))
  })
})
