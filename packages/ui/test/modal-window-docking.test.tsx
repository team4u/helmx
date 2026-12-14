/**
 * Universal `<ModalDialog dockable>` workbench windowing tests (happy-dom + SSR):
 * zero-unmount transitions across modal/docked/minimized/fullscreen, overlayStack decoupling,
 * single-docked contention, headerActions vs windowControls, mobile touch restore, focus lifecycle.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { useState } from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'
import {
  DEFAULT_MODAL_DOCK_RATIO,
  KeepAliveBoundary,
  MAX_MODAL_DOCK_RATIO,
  MIN_MODAL_DOCK_RATIO,
  ModalDialog,
  ModalDockStageSlot,
  ModalMinimizedBar,
  ModalWindowProvider,
  ModalWindowRegistry,
  getOpenOverlayCount,
  type ModalWindowMode,
} from '../src/index.js'

const e = React.createElement

function StatefulScrollableChild({ id }: { id: string }) {
  const [count, setCount] = useState(0)
  return e(
    'div',
    { id: `${id}-scroll`, style: { height: '120px', overflowY: 'auto' } },
    e('button', { type: 'button', id: `${id}-inc`, onClick: () => setCount((c) => c + 1) }, `count:${count}`),
  )
}

test('ModalDialog dockable SSR: renders cleanly without DOM or provider', () => {
  const html = renderToString(
    e(ModalDialog, {
      open: true,
      dockable: true,
      inline: true,
      onClose: () => {},
      title: 'Architecture Spec',
      size: 'lg',
      children: e('p', null, 'Long document content'),
    }),
  )
  assert.ok(html.includes('Architecture Spec'))
  assert.ok(html.includes('helmx-modal-window-controls'))
  assert.ok(html.includes('helmx-modal-backdrop'))
})

test('ModalDialog dockable DOM: modal/docked/minimized/fullscreen zero-unmount, scrollTop & overlayStack', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })
  const observedModes: ModalWindowMode[] = []
  let closeCalls = 0
  let dockActivateCalls = 0

  const renderHarness = (canDock = true) => (
    <ModalWindowProvider registry={registry} canDock={canDock} onDockActivate={() => (dockActivateCalls += 1)}>
      <div className="test-stage">
        <ModalMinimizedBar />
      </div>
      <ModalDockStageSlot />
      <ModalDialog
        open
        dockable
        windowId="win-a"
        size="lg"
        title={<span className="inline-title">design-doc.md</span>}
        icon="file-text"
        onWindowModeChange={(mode) => observedModes.push(mode)}
        onClose={() => (closeCalls += 1)}
      >
        <StatefulScrollableChild id="doc-a" />
      </ModalDialog>
    </ModalWindowProvider>
  )

  await withMountedRoot(renderHarness(true), async ({ rerender }) => {
    assert.equal(getOpenOverlayCount(), 1)
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null)
    assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null)

    const incBtnBefore = document.getElementById('doc-a-inc') as HTMLButtonElement
    const scrollBoxBefore = document.getElementById('doc-a-scroll') as HTMLDivElement
    assert.ok(incBtnBefore !== null && scrollBoxBefore !== null)

    await actClick(incBtnBefore)
    assert.equal(incBtnBefore.textContent, 'count:1')
    await actRender(() => {
      scrollBoxBefore.scrollTop = 280
      scrollBoxBefore.dispatchEvent(new Event('scroll', { bubbles: false }))
    })

    // Switch to docked mode
    await actClick(document.querySelector('button[aria-label="Dock to side"], button[aria-label="侧边停靠"]'))
    assert.equal(dockActivateCalls, 1)
    assert.equal(getOpenOverlayCount(), 0)
    assert.ok(document.querySelector('.helmx-modal-dock-stage') !== null)
    const dockedSurface = document.querySelector<HTMLElement>('.helmx-modal-docked')!
    assert.ok(dockedSurface !== null)
    assert.equal(dockedSurface.getAttribute('role'), 'complementary')

    await actKey(dockedSurface, 'Escape')
    await actEvent(document.body, new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    assert.equal(closeCalls, 0)
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore)
    assert.equal(incBtnBefore.textContent, 'count:1')
    assert.equal(scrollBoxBefore.scrollTop, 280)

    // Minimize -> restore preserves DOM identity & scrollTop
    await actClick(document.querySelector('button[aria-label="Minimize"], button[aria-label="最小化"]'))
    assert.equal(getOpenOverlayCount(), 0)
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null)
    const minBar = document.querySelector('.helmx-modal-minimized-bar')!
    assert.ok(minBar !== null)
    assert.equal(minBar.querySelectorAll('button button').length, 0)
    const restoreBtn = minBar.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')!
    assert.match(restoreBtn.textContent ?? '', /design-doc\.md/)

    await actClick(restoreBtn)
    assert.ok(document.querySelector('.helmx-modal-docked') !== null)
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore)
    assert.equal(incBtnBefore.textContent, 'count:1')
    assert.equal(scrollBoxBefore.scrollTop, 280)

    // Responsive fallback canDock=false -> modal, then canDock=true -> docked
    await rerender(renderHarness(false))
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null)
    assert.equal(getOpenOverlayCount(), 1)
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore)

    await rerender(renderHarness(true))
    assert.ok(document.querySelector('.helmx-modal-docked') !== null)

    // Keyboard & double-click resizing
    const resizer = document.querySelector<HTMLElement>('.helmx-modal-dock-resizer')!
    assert.ok(resizer !== null)
    await actKey(resizer, 'End')
    assert.equal(registry.getSnapshot().dockRatio, MAX_MODAL_DOCK_RATIO)
    await actKey(resizer, 'Home')
    assert.equal(registry.getSnapshot().dockRatio, MIN_MODAL_DOCK_RATIO)
    await actEvent(resizer, new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    assert.equal(registry.getSnapshot().dockRatio, DEFAULT_MODAL_DOCK_RATIO)

    // Fullscreen -> lg modal -> Escape dismisses
    await actClick(document.querySelector('button[aria-label="Fullscreen"], button[aria-label="全屏"]'))
    assert.ok(document.querySelector('.helmx-modal-fullscreen') !== null)
    assert.equal(getOpenOverlayCount(), 1)

    await actClick(document.querySelector('button[aria-label="Exit fullscreen"], button[aria-label="退出全屏"]'))
    assert.ok(document.querySelector('.helmx-modal-lg') !== null)
    assert.ok(
      observedModes.includes('docked') &&
        observedModes.includes('minimized') &&
        observedModes.includes('fullscreen'),
    )
    await actKey(document.querySelector<HTMLElement>('.helmx-modal-lg')!, 'Escape')
    assert.equal(closeCalls, 1)
  })
})

test('ModalWindowRegistry single-docked contention: docking B parks A and restoring A swaps back', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })
  let closedB = 0

  await withMountedRoot(
    <ModalWindowProvider registry={registry} canDock>
      <ModalMinimizedBar />
      <ModalDockStageSlot />
      <ModalDialog open dockable windowId="win-1" defaultWindowMode="docked" title="overview.md" onClose={() => {}}>
        <StatefulScrollableChild id="w1" />
      </ModalDialog>
      <ModalDialog
        open
        dockable
        windowId="win-2"
        title="mermaid-graph"
        size="fullscreen"
        onClose={() => (closedB += 1)}
      >
        <StatefulScrollableChild id="w2" />
      </ModalDialog>
    </ModalWindowProvider>,
    async () => {
      const w1Btn = document.getElementById('w1-inc')!
      const w2Btn = document.getElementById('w2-inc')!
      assert.equal(registry.getEntry('win-1')?.mode, 'docked')
      assert.equal(registry.getEntry('win-2')?.mode, 'modal')

      await actRender(() => registry.setMode('win-2', 'docked'))
      assert.equal(registry.getEntry('win-2')?.mode, 'docked')
      assert.equal(registry.getEntry('win-1')?.mode, 'minimized')
      assert.equal(registry.getEntry('win-1')?.restoreMode, 'docked')

      const restoreW1 = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')!
      assert.match(restoreW1.textContent ?? '', /overview\.md/)
      await actClick(restoreW1)
      assert.equal(registry.getEntry('win-1')?.mode, 'docked')
      assert.equal(registry.getEntry('win-2')?.mode, 'minimized')
      assert.ok(document.getElementById('w1-inc') === w1Btn)
      assert.ok(document.getElementById('w2-inc') === w2Btn)

      await actClick(document.querySelector('.helmx-modal-minimized-close'))
      assert.equal(closedB, 1)
    },
  )
})

test('ModalDialog dockable separates headerActions from windowControls and renders toolbar slot', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })
  await withMountedRoot(
    <ModalWindowProvider registry={registry} canDock>
      <ModalDockStageSlot />
      <ModalDialog
        open
        dockable
        windowId="win-split"
        defaultWindowMode="docked"
        title="very-long-spec-name.md"
        headerActions={
          <button type="button" id="custom-header-tool">
            Action
          </button>
        }
        toolbar={<div id="custom-modal-toolbar">Toolbar</div>}
        onClose={() => {}}
      >
        <div>Body</div>
      </ModalDialog>
    </ModalWindowProvider>,
    () => {
      const header = document.querySelector<HTMLElement>('.helmx-modal-header')!
      const tools = document.querySelector<HTMLElement>('.helmx-modal-header-tools')!
      const actions = document.querySelector<HTMLElement>('.helmx-modal-header-actions')!
      const windowControls = document.querySelector<HTMLElement>('.helmx-modal-window-controls')!
      const toolbar = document.querySelector<HTMLElement>('.helmx-modal-toolbar')!
      const body = document.querySelector<HTMLElement>('.helmx-modal-body')!
      const customTool = document.getElementById('custom-header-tool')
      const closeBtn = document.querySelector<HTMLButtonElement>(
        '.helmx-modal-header-actions > button[aria-label="Close"], ' +
          '.helmx-modal-header-actions > button[aria-label="关闭"]',
      )

      assert.ok(header && tools && actions && windowControls && toolbar && body)
      assert.ok(header.classList.contains('helmx-modal-header-has-tools'))
      assert.ok(header.classList.contains('helmx-modal-header-has-actions'))
      assert.ok(customTool !== null && tools.contains(customTool) && !actions.contains(customTool))
      assert.ok(actions.contains(windowControls))
      assert.ok(closeBtn !== null && actions.contains(closeBtn))
      assert.ok(toolbar.contains(document.getElementById('custom-modal-toolbar')))
      assert.ok((header.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      assert.ok((toolbar.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    },
  )
})

test('ModalDialog dockable (mobile, canDock=false): shelf restore never closes as outside tap', async () => {
  const registry = new ModalWindowRegistry({ canDock: false })
  let closeCalls = 0

  await withMountedRoot(
    <ModalWindowProvider registry={registry} canDock={false}>
      <ModalMinimizedBar />
      <ModalDialog
        open
        dockable
        windowId="win-a"
        size="fullscreen"
        title="mermaid-preview"
        onClose={() => (closeCalls += 1)}
      >
        <div id="preview-body">graph</div>
      </ModalDialog>
    </ModalWindowProvider>,
    async ({ host }) => {
      await flushMacrotask(0)
      assert.ok(document.querySelector('button[aria-label="Dock to side"], button[aria-label="侧边停靠"]') === null)
      await actClick(document.querySelector('.helmx-modal-window-controls button'))
      const frame = document.querySelector<HTMLElement>('[data-window-mode="minimized"]')!
      assert.ok(frame !== null && frame.hasAttribute('hidden'))
      assert.ok(document.querySelector('.helmx-modal-minimized-bar') !== null)

      const restoreBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')!
      // Replay browser touch order: pointerdown on pill -> restore() unmounts shelf -> deferred document click.
      await actEvent(
        restoreBtn,
        new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'touch' }),
      )
      await actRender(() => registry.restore('win-a'))
      assert.ok(restoreBtn.isConnected === false)
      assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null)

      const standIn = document.createElement('span')
      host.appendChild(standIn)
      await actClick(standIn)
      await flushMacrotask(0)

      assert.equal(closeCalls, 0)
      const restoredFrame = document.querySelector<HTMLElement>('[data-window-mode="modal"]')!
      assert.ok(restoredFrame !== null && !restoredFrame.hasAttribute('hidden'))
      assert.ok(document.getElementById('preview-body') !== null)
      assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null)
    },
  )
})

test('ModalDialog dockable focus lifecycle: minimize/restore, Tab trap, IME Escape, closeFocus', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })
  let closeCalls = 0
  let closeAutoFocusCalls = 0

  const renderHarness = (open: boolean) => (
    <ModalWindowProvider registry={registry} canDock>
      <main id="helmx-main" tabIndex={-1}>
        <ModalMinimizedBar />
        <ModalDialog
          open={open}
          dockable
          windowId="win-focus"
          title="Focus test"
          onClose={() => (closeCalls += 1)}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            closeAutoFocusCalls += 1
          }}
        >
          <div hidden>
            <button type="button" id="hidden-btn">
              Hidden
            </button>
          </div>
          <details open>
            <summary id="modal-summary">Summary toggle</summary>
            <div id="modal-editable" contentEditable="true" suppressContentEditableWarning>
              Editable
            </div>
          </details>
        </ModalDialog>
      </main>
    </ModalWindowProvider>
  )

  await withMountedRoot(renderHarness(true), async ({ rerender }) => {
    const modalEl = document.querySelector<HTMLElement>('.helmx-modal[role="dialog"]')!
    assert.ok(modalEl !== null && document.activeElement === modalEl)

    await actKey(modalEl, 'Escape', { isComposing: true })
    assert.equal(closeCalls, 0)

    const editableEl = document.getElementById('modal-editable')!
    const summaryEl = document.getElementById('modal-summary')!
    const hiddenBtn = document.getElementById('hidden-btn')!
    await actRender(() => modalEl.focus())
    await actKey(modalEl, 'Tab', { shiftKey: true })
    assert.ok(document.activeElement === editableEl)
    assert.ok(document.activeElement !== hiddenBtn && summaryEl !== null)

    const minBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Minimize"], button[aria-label="最小化"]',
    )!
    await actRender(() => minBtn.focus())
    await actClick(minBtn)
    const restoreBtn = document.querySelector<HTMLButtonElement>('[data-modal-restore-id="win-focus"]')!
    assert.ok(restoreBtn !== null && document.activeElement === restoreBtn)

    await actClick(restoreBtn)
    assert.ok(document.activeElement === modalEl)

    await rerender(renderHarness(false))
    await flushMacrotask(10)
    assert.ok(closeAutoFocusCalls >= 1)
  })
})

test('ModalDialog dockable preserves docked/fullscreen/minimized across KeepAliveBoundary hide/show and resets on true close', async () => {
  const registry = new ModalWindowRegistry({ canDock: true })

  const renderTree = (active: boolean, open: boolean) => (
    <ModalWindowProvider registry={registry} canDock>
      <div className="helmx-shell">
        <KeepAliveBoundary active={active}>
          <ModalDialog
            open={open}
            dockable
            windowId="win-keepalive"
            title="Keep-alive diff"
            onClose={() => {}}
          >
            <div id="keepalive-body">Diff content</div>
          </ModalDialog>
        </KeepAliveBoundary>
        <ModalDockStageSlot />
        <ModalMinimizedBar />
      </div>
    </ModalWindowProvider>
  )

  await withMountedRoot(renderTree(true, true), async ({ rerender }) => {
    // 1. Switch to docked
    await actRender(() => registry.setMode('win-keepalive', 'docked'))
    assert.equal(registry.getSnapshot().dockedEntry?.id, 'win-keepalive')
    assert.ok(document.querySelector('.helmx-modal-dock-stage') !== null)

    // 2. Simulate switching away to another workspace tab (<Activity mode="hidden">)
    await rerender(renderTree(false, true))
    assert.equal(registry.getSnapshot().dockedEntry, null)
    assert.equal(registry.getSnapshot().entries.length, 0)
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null)

    // 3. Switch back (<Activity mode="visible">): must restore docked without resetting to modal
    await rerender(renderTree(true, true))
    assert.equal(registry.getSnapshot().dockedEntry?.id, 'win-keepalive')
    assert.equal(registry.getEntry('win-keepalive')?.mode, 'docked')
    assert.ok(document.querySelector('.helmx-modal-dock-stage') !== null)
    assert.ok(document.querySelector('[data-window-mode="docked"]') !== null)

    // 4. Minimize from docked, hide tab, wake tab: stays minimized and restores back to docked
    await actRender(() => registry.setMode('win-keepalive', 'minimized'))
    assert.equal(registry.getEntry('win-keepalive')?.mode, 'minimized')
    assert.equal(registry.getEntry('win-keepalive')?.restoreMode, 'docked')
    await rerender(renderTree(false, true))
    assert.equal(registry.getSnapshot().entries.length, 0)
    await rerender(renderTree(true, true))
    assert.equal(registry.getEntry('win-keepalive')?.mode, 'minimized')
    assert.equal(registry.getEntry('win-keepalive')?.restoreMode, 'docked')
    await actRender(() => registry.restore('win-keepalive'))
    assert.equal(registry.getEntry('win-keepalive')?.mode, 'docked')

    // 5. True close (open=false -> open=true) resets back to defaultWindowMode ('modal')
    await rerender(renderTree(true, false))
    assert.equal(registry.getSnapshot().entries.length, 0)
    await rerender(renderTree(true, true))
    assert.equal(registry.getEntry('win-keepalive')?.mode, 'modal')
    assert.equal(registry.getSnapshot().dockedEntry, null)
  })
})

test('ModalDialog dockable inside .helmx-right-pane disables docking and never triggers onDockActivate', async () => {
  let dockActivateCalls = 0
  const registry = new ModalWindowRegistry({
    canDock: true,
    onDockActivate: () => {
      dockActivateCalls += 1
    },
  })

  await withMountedRoot(
    <ModalWindowProvider registry={registry} canDock onDockActivate={() => { dockActivateCalls += 1 }}>
      <div className="helmx-right-pane" data-helmx-panel="split">
        <ModalDialog
          open
          dockable
          defaultWindowMode="docked"
          windowId="win-in-split"
          title="Split note history"
          onClose={() => {}}
        >
          <div>Diff inside split pane</div>
        </ModalDialog>
      </div>
      <ModalDockStageSlot />
    </ModalWindowProvider>,
    async () => {
      assert.equal(dockActivateCalls, 0)
      assert.equal(registry.getSnapshot().dockedEntry, null)
      assert.equal(registry.getEntry('win-in-split')?.mode, 'modal')
      assert.ok(document.querySelector('.helmx-modal-dock-stage') === null)
      assert.ok(document.querySelector('[data-window-mode="modal"]') !== null)
      assert.ok(
        document.querySelector('button[aria-label="Dock to side"], button[aria-label="侧边停靠"]') === null,
      )
    },
  )
})
