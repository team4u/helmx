/**
 * Universal `<ModalDialog dockable>` workbench windowing tests (happy-dom + SSR):
 * - Zero-unmount transitions across `modal` <-> `docked` <-> `minimized` <-> `fullscreen`
 *   preserving child DOM identity, React state, and inner scroll offsets;
 * - Non-modal semantics & `overlayStack` decoupling in `docked` and `minimized` modes
 *   (outside pointerdown / Escape never dismiss when docked);
 * - Single-docked-slot contention: docking window B automatically parks window A
 *   into `ModalMinimizedBar` with `restoreMode: 'docked'`, and restoring A swaps back;
 * - Responsive `canDock={false}` fallback and keyboard/double-click dock width resizing.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act, useState } from 'react'
import { renderToString } from 'react-dom/server'
import { createRoot } from 'react-dom/client'
import {
  DEFAULT_MODAL_DOCK_RATIO,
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
    e(
      'button',
      {
        type: 'button',
        id: `${id}-inc`,
        onClick: () => setCount((c) => c + 1),
      },
      `count:${count}`,
    ),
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

test('ModalDialog dockable DOM: switches modal <-> docked <-> minimized <-> fullscreen with zero unmount, preserving state and scrollTop, and exits overlayStack when non-modal', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const registry = new ModalWindowRegistry({ canDock: true })
  const observedModes: ModalWindowMode[] = []
  let closeCalls = 0
  let dockActivateCalls = 0

  function Harness({ canDock = true }: { canDock?: boolean }) {
    return (
      <ModalWindowProvider
        registry={registry}
        canDock={canDock}
        onDockActivate={() => {
          dockActivateCalls += 1
        }}
      >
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
          onClose={() => {
            closeCalls += 1
          }}
        >
          <StatefulScrollableChild id="doc-a" />
        </ModalDialog>
      </ModalWindowProvider>
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness, { canDock: true }))
    })

    // 1. Starts in centered modal mode and occupies overlayStack
    assert.equal(getOpenOverlayCount(), 1, 'modal mode registers in overlayStack')
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null, 'no dock stage in modal mode')
    assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null, 'no minimized bar initially')

    const incBtnBefore = document.getElementById('doc-a-inc') as HTMLButtonElement | null
    const scrollBoxBefore = document.getElementById('doc-a-scroll') as HTMLDivElement | null
    assert.ok(incBtnBefore !== null && scrollBoxBefore !== null)

    await act(async () => {
      incBtnBefore.click()
    })
    assert.equal(incBtnBefore.textContent, 'count:1')

    await act(async () => {
      scrollBoxBefore.scrollTop = 280
      scrollBoxBefore.dispatchEvent(new Event('scroll', { bubbles: false }))
    })

    // 2. Switch to docked side-by-side mode
    const dockBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Dock to side"], button[aria-label="侧边停靠"]')
    assert.ok(dockBtn !== null, 'dock button rendered')
    await act(async () => {
      dockBtn.click()
    })

    assert.equal(dockActivateCalls, 1, 'onDockActivate fired on entering docked mode')
    assert.equal(getOpenOverlayCount(), 0, 'docked mode exits modal overlayStack')
    assert.ok(document.querySelector('.helmx-modal-dock-stage') !== null, 'dock stage slot mounted')
    const dockedSurface = document.querySelector<HTMLElement>('.helmx-modal-docked')
    assert.ok(dockedSurface !== null, 'content carries .helmx-modal-docked')
    assert.equal(dockedSurface.getAttribute('role'), 'complementary', 'docked panel uses non-modal complementary role')

    // Escape and outside pointerdown must NOT dismiss while docked
    await act(async () => {
      dockedSurface.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
    })
    assert.equal(closeCalls, 0, 'docked window ignores Escape and outside pointerdown')

    // Same live DOM node, state, and scrollTop preserved
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore, 'child button was NOT unmounted on dock')
    assert.equal(incBtnBefore.textContent, 'count:1')
    assert.equal(scrollBoxBefore.scrollTop, 280)

    // 3. Minimize to bottom shelf bar -> parked live without unmounting
    const minBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Minimize"], button[aria-label="最小化"]')
    assert.ok(minBtn !== null, 'minimize button rendered')
    await act(async () => {
      minBtn.click()
    })

    assert.equal(getOpenOverlayCount(), 0, 'minimized mode stays out of overlayStack')
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null, 'dock stage collapses while minimized')
    const minBar = document.querySelector('.helmx-modal-minimized-bar')
    assert.ok(minBar !== null, 'minimized bar appears')
    assert.equal(minBar.querySelectorAll('button button').length, 0, 'no nested buttons inside minimized item')

    const restoreBtn = minBar.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')
    assert.ok(restoreBtn !== null)
    assert.match(restoreBtn.textContent ?? '', /design-doc\.md/)

    // 4. Restore from minimized -> returns to docked mode with exact DOM identity & scrollTop
    await act(async () => {
      restoreBtn.click()
    })
    assert.ok(document.querySelector('.helmx-modal-docked') !== null, 'restored back to prior docked mode')
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore, 'child button preserved across minimize/restore')
    assert.equal(incBtnBefore.textContent, 'count:1')
    assert.equal(scrollBoxBefore.scrollTop, 280, 'scrollTop restored after unminimizing')

    // 5. Responsive narrow viewport (`canDock=false`) falls back gracefully to modal, then snaps back
    await act(async () => {
      root.render(e(Harness, { canDock: false }))
    })
    assert.ok(document.querySelector('.helmx-modal-dock-stage') === null, 'narrow viewport hides dock stage')
    assert.equal(getOpenOverlayCount(), 1, 'fallback modal re-enters overlayStack')
    assert.ok(document.getElementById('doc-a-inc') === incBtnBefore, 'child preserved across responsive fallback')

    await act(async () => {
      root.render(e(Harness, { canDock: true }))
    })
    assert.ok(document.querySelector('.helmx-modal-docked') !== null, 'widening viewport restores docked mode')

    // 6. Keyboard & double-click resizing on `.helmx-modal-dock-resizer`
    const resizer = document.querySelector<HTMLElement>('.helmx-modal-dock-resizer')
    assert.ok(resizer !== null)
    await act(async () => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(registry.getSnapshot().dockRatio, MAX_MODAL_DOCK_RATIO)

    await act(async () => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(registry.getSnapshot().dockRatio, MIN_MODAL_DOCK_RATIO)

    await act(async () => {
      resizer.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    assert.equal(registry.getSnapshot().dockRatio, DEFAULT_MODAL_DOCK_RATIO)

    // 7. Fullscreen toggle -> modal toggle -> Escape dismisses in modal mode
    const fsBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"], button[aria-label="全屏"]')
    assert.ok(fsBtn !== null)
    await act(async () => {
      fsBtn.click()
    })
    assert.ok(document.querySelector('.helmx-modal-fullscreen') !== null, 'entered fullscreen mode')
    assert.equal(getOpenOverlayCount(), 1)

    const exitFsBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Exit fullscreen"], button[aria-label="退出全屏"]')
    assert.ok(exitFsBtn !== null)
    await act(async () => {
      exitFsBtn.click()
    })
    assert.ok(document.querySelector('.helmx-modal-lg') !== null, 'returned to lg modal mode')
    assert.ok(observedModes.includes('docked') && observedModes.includes('minimized') && observedModes.includes('fullscreen'))

    const modalEl = document.querySelector<HTMLElement>('.helmx-modal-lg')!
    await act(async () => {
      modalEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closeCalls, 1, 'Escape closes once back in modal mode')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ModalWindowRegistry single-docked contention: docking B parks A into minimized shelf and restoring A swaps back without unmount', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const registry = new ModalWindowRegistry({ canDock: true })
  let closedB = 0

  try {
    await act(async () => {
      root.render(
        <ModalWindowProvider registry={registry} canDock>
          <ModalMinimizedBar />
          <ModalDockStageSlot />
          <ModalDialog
            open
            dockable
            windowId="win-1"
            defaultWindowMode="docked"
            title="overview.md"
            onClose={() => {}}
          >
            <StatefulScrollableChild id="w1" />
          </ModalDialog>
          <ModalDialog
            open
            dockable
            windowId="win-2"
            title="mermaid-graph"
            size="fullscreen"
            onClose={() => {
              closedB += 1
            }}
          >
            <StatefulScrollableChild id="w2" />
          </ModalDialog>
        </ModalWindowProvider>,
      )
    })

    const w1Btn = document.getElementById('w1-inc')!
    const w2Btn = document.getElementById('w2-inc')!
    assert.equal(registry.getEntry('win-1')?.mode, 'docked')
    assert.equal(registry.getEntry('win-2')?.mode, 'modal')

    // Dock win-2 -> win-1 automatically parks into minimized bar with restoreMode='docked'
    await act(async () => {
      registry.setMode('win-2', 'docked')
    })
    assert.equal(registry.getEntry('win-2')?.mode, 'docked')
    assert.equal(registry.getEntry('win-1')?.mode, 'minimized')
    assert.equal(registry.getEntry('win-1')?.restoreMode, 'docked')

    // Click win-1 in minimized bar -> win-1 returns to dock, win-2 parks into minimized bar!
    const restoreW1 = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')
    assert.ok(restoreW1 !== null)
    assert.match(restoreW1.textContent ?? '', /overview\.md/)
    await act(async () => {
      restoreW1.click()
    })
    assert.equal(registry.getEntry('win-1')?.mode, 'docked')
    assert.equal(registry.getEntry('win-2')?.mode, 'minimized')
    assert.ok(document.getElementById('w1-inc') === w1Btn, 'win-1 never unmounted')
    assert.ok(document.getElementById('w2-inc') === w2Btn, 'win-2 never unmounted')

    // Close parked win-2 directly from minimized bar close button
    const closeParkedBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-close')
    assert.ok(closeParkedBtn !== null)
    await act(async () => {
      closeParkedBtn.click()
    })
    assert.equal(closedB, 1, 'closing minimized pill triggers its onClose')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ModalDialog dockable separates headerActions (.helmx-modal-header-tools) from windowControls (.helmx-modal-header-actions) and renders optional toolbar slot', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const registry = new ModalWindowRegistry({ canDock: true })

  try {
    await act(async () => {
      root.render(
        <ModalWindowProvider registry={registry} canDock>
          <ModalDockStageSlot />
          <ModalDialog
            open
            dockable
            windowId="win-split"
            defaultWindowMode="docked"
            title="very-long-spec-name.md"
            headerActions={<button type="button" id="custom-header-tool">Action</button>}
            toolbar={<div id="custom-modal-toolbar">Toolbar</div>}
            onClose={() => {}}
          >
            <div>Body</div>
          </ModalDialog>
        </ModalWindowProvider>,
      )
    })

    const header = document.querySelector<HTMLElement>('.helmx-modal-header')
    const tools = document.querySelector<HTMLElement>('.helmx-modal-header-tools')
    const actions = document.querySelector<HTMLElement>('.helmx-modal-header-actions')
    const windowControls = document.querySelector<HTMLElement>('.helmx-modal-window-controls')
    const toolbar = document.querySelector<HTMLElement>('.helmx-modal-toolbar')
    const body = document.querySelector<HTMLElement>('.helmx-modal-body')
    const customTool = document.getElementById('custom-header-tool')
    const closeBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-header-actions > button[aria-label="Close"], .helmx-modal-header-actions > button[aria-label="关闭"]')

    assert.ok(header !== null && tools !== null && actions !== null && windowControls !== null && toolbar !== null && body !== null)
    assert.ok(header.classList.contains('helmx-modal-header-has-tools'))
    assert.ok(header.classList.contains('helmx-modal-header-has-actions'))
    assert.ok(customTool !== null && tools.contains(customTool))
    assert.ok(!actions.contains(customTool))
    assert.ok(actions.contains(windowControls))
    assert.ok(closeBtn !== null && actions.contains(closeBtn))
    assert.ok(toolbar.contains(document.getElementById('custom-modal-toolbar')))
    assert.ok((header.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    assert.ok((toolbar.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ModalDialog dockable (mobile, canDock=false): restoring from the minimized shelf is never judged as an outside tap and never closes the window', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const registry = new ModalWindowRegistry({ canDock: false })
  let closeCalls = 0

  try {
    await act(async () => {
      root.render(
        <ModalWindowProvider registry={registry} canDock={false}>
          <ModalMinimizedBar />
          <ModalDialog
            open
            dockable
            windowId="win-a"
            size="fullscreen"
            title="mermaid-preview"
            onClose={() => {
              closeCalls += 1
            }}
          >
            <div id="preview-body">graph</div>
          </ModalDialog>
        </ModalWindowProvider>,
      )
    })
    // Radix registers its document-level `pointerdown` listener in a `setTimeout(0)` effect.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // 1. Phone layout: no dock button, only minimize -> the window parks into the bottom shelf.
    assert.ok(document.querySelector('button[aria-label="Dock to side"], button[aria-label="侧边停靠"]') === null, 'no dock button without canDock')
    const minBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-window-controls button')
    assert.ok(minBtn !== null, 'minimize button rendered')
    await act(async () => {
      minBtn.click()
    })
    const frame = document.querySelector<HTMLElement>('[data-window-mode="minimized"]')
    assert.ok(frame !== null, 'frame parked in minimized mode')
    assert.ok(frame.hasAttribute('hidden'), 'minimized frame is hidden')
    assert.ok(document.querySelector('.helmx-modal-minimized-bar') !== null, 'minimized shelf appears')

    const restoreBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')
    assert.ok(restoreBtn !== null, 'restore pill rendered')

    // 2. Replay the browser event order for a touch restore tap. Radix (`deferPointerDownOutside`)
    //    does NOT dispatch `pointerDownOutside` on a `button === 0` pointerdown; it keeps the native
    //    event as `originalEvent` and waits for the ensuing `click` on `document`. In a real browser the
    //    bubbling `pointerdown` first reaches the React root listener (the shelf records the native
    //    event in the registry) and then Radix's `document` listener; the ensuing `click` again hits the
    //    React root first, so the pill's `onClick` -> `registry.restore()` commits a modal re-render
    //    (unmounting the whole shelf) BEFORE the event bubbles on to `document` and Radix dispatches
    //    `pointerDownOutside` against the already-detached original target.
    //    happy-dom runs every listener of one `dispatchEvent` synchronously (no microtask between them),
    //    so the sequence is split by hand along that same boundary: real `pointerdown` on the real pill,
    //    then `restore()` (what the pill's onClick does), then a `click` on a stand-in element still
    //    attached to the React root (a detached node cannot reach `document` in happy-dom) so Radix's
    //    deferred listener fires exactly like it does in the browser: after the modal re-render.
    await act(async () => {
      restoreBtn.dispatchEvent(
        new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'touch' }),
      )
    })
    await act(async () => {
      registry.restore('win-a')
    })
    assert.ok(restoreBtn.isConnected === false, 'the real pointerdown target is already detached from the document when the deferred outside check runs')
    assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null, 'the shelf unmounted with the restore re-render')

    const standIn = document.createElement('span')
    host.appendChild(standIn)
    await act(async () => {
      standIn.click()
    })
    // Radix's interaction-capture hook trails the click with its own `setTimeout(0)`; let it drain.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // 3. The window is back as a modal surface and was never closed.
    assert.equal(closeCalls, 0, 'restoring from the shelf never triggers onClose')
    const restoredFrame = document.querySelector<HTMLElement>('[data-window-mode="modal"]')
    assert.ok(restoredFrame !== null, 'frame restored to modal mode')
    assert.ok(!restoredFrame.hasAttribute('hidden'), 'restored frame is visible')
    assert.ok(document.getElementById('preview-body') !== null, 'preview body still mounted')
    assert.ok(document.querySelector('.helmx-modal-minimized-bar') === null, 'shelf stays gone after restore')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ModalDialog dockable focus lifecycle: minimize focuses shelf restore button, restore refocuses dialog, Tab trap honors contenteditable/summary & skips hidden/inert, IME Escape guarded, onCloseAutoFocus exposed', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const registry = new ModalWindowRegistry({ canDock: true })
  let closeCalls = 0
  let closeAutoFocusCalls = 0

  function Harness({ open }: { open: boolean }) {
    return (
      <ModalWindowProvider registry={registry} canDock>
        <main id="helmx-main" tabIndex={-1}>
          <ModalMinimizedBar />
          <ModalDialog
            open={open}
            dockable
            windowId="win-focus"
            title="Focus test"
            onClose={() => {
              closeCalls += 1
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              closeAutoFocusCalls += 1
            }}
          >
            <div hidden>
              <button type="button" id="hidden-btn">Hidden</button>
            </div>
            <details open>
              <summary id="modal-summary">Summary toggle</summary>
              <div id="modal-editable" contentEditable="true" suppressContentEditableWarning>Editable</div>
            </details>
          </ModalDialog>
        </main>
      </ModalWindowProvider>
    )
  }

  try {
    await act(async () => {
      root.render(e(Harness, { open: true }))
    })
    const modalEl = document.querySelector<HTMLElement>('.helmx-modal[role="dialog"]')!
    assert.ok(modalEl !== null)
    assert.ok(document.activeElement === modalEl)

    // IME Escape does not close ModalDialog
    await act(async () => {
      modalEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    })
    assert.equal(closeCalls, 0)

    // Tab trap wraps from last focusable ([contenteditable="true"]) to first and Shift+Tab lands on contenteditable, skipping [hidden] button
    const editableEl = document.getElementById('modal-editable')!
    const summaryEl = document.getElementById('modal-summary')!
    const hiddenBtn = document.getElementById('hidden-btn')!
    act(() => {
      modalEl.focus()
    })
    await act(async () => {
      modalEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === editableEl, 'Shift+Tab from container wraps to last focusable ([contenteditable="true"])')
    assert.ok(document.activeElement !== hiddenBtn && summaryEl !== null)

    // Minimize transfers focus cleanly to ModalMinimizedBar restore button (never drops to document.body)
    const minBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Minimize"], button[aria-label="最小化"]')!
    act(() => {
      minBtn.focus()
    })
    await act(async () => {
      minBtn.click()
    })
    const restoreBtn = document.querySelector<HTMLButtonElement>('[data-modal-restore-id="win-focus"]')!
    assert.ok(restoreBtn !== null)
    assert.ok(document.activeElement === restoreBtn, 'minimizing focuses matching restore button in ModalMinimizedBar')

    // Restoring from ModalMinimizedBar returns focus into the modal container
    await act(async () => {
      restoreBtn.click()
    })
    assert.ok(document.activeElement === modalEl, 'restoring from ModalMinimizedBar restores focus into modal container')

    // Closing invokes exposed onCloseAutoFocus
    await act(async () => {
      root.render(e(Harness, { open: false }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    assert.ok(closeAutoFocusCalls >= 1, 'DockableModalDialog exposes and invokes onCloseAutoFocus')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})
