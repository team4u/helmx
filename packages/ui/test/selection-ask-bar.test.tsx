import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act, useRef } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ModalDialog, ScreenHostContext, SelectionAskBar, useSelectionAsk } from '../src/index.js'
import { actClick, actEvent, actKey, makeRect, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const EMOJI_RE = /\p{Extended_Pictographic}/u
const SEL_BAR = '[data-helmx-selection-bar="true"]'
const noop = () => {}
afterEach(() => resetHappyDom())

async function withViewportSize(width: number, height: number, fn: () => Promise<void>): Promise<void> {
  const [origW, origH] = [window.innerWidth, window.innerHeight]
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true })
  try { await fn() } finally {
    Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true })
  }
}

test('SelectionAskBar: UI_SHARED_EXPORTS, SSR, floating clamping, bottom-dock dismiss, and pointerdown guard', async () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('SelectionAskBar') && shared.includes('useSelectionAsk'))
  const html = renderToString(
    <SelectionAskBar open selectionText="Important excerpt" placement="floating" anchorRect={{ top: 120, bottom: 142, left: 240 }} locale="en" onAskSelection={noop} />,
  )
  assert.ok(html.includes('data-helmx-selection-bar="true"') && html.includes('data-placement="floating"') && html.includes('Ask AI') && !EMOJI_RE.test(html))

  const asked: string[] = []
  let dismissed = 0
  const mk = (props: Partial<React.ComponentProps<typeof SelectionAskBar>>) => (
    <SelectionAskBar open selectionText="  Important insight  " placement="floating" anchorRect={{ top: 120, bottom: 142, left: 240 }} locale="zh-CN"
      onAskSelection={(t) => asked.push(t)} onDismiss={() => { dismissed += 1 }} {...props} />
  )
  await withMountedRoot(mk({ open: false, onDismiss: undefined }), ({ host }) => assert.equal(host.innerHTML, ''))

  await withViewportSize(1024, 768, () => withMountedRoot(mk({ askTitle: '问 AI (A)' }), async ({ host, rerender }) => {
    const bar = mustQuery<HTMLElement>(host, SEL_BAR)
    assert.ok(bar.getAttribute('data-placement') === 'floating' && bar.className.includes('helmx-selection-ask-bar--floating'))
    assert.deepEqual([bar.style.getPropertyValue('--helmx-sel-top'), bar.style.getPropertyValue('--helmx-sel-left'), bar.style.top, bar.style.left], ['76px', '240px', '', ''])

    const buttons = host.querySelectorAll<HTMLButtonElement>('button')
    assert.ok(buttons.length === 1 && buttons[0]!.textContent?.includes('问 AI') && buttons[0]!.title === '问 AI (A)' && !EMOJI_RE.test(host.textContent ?? ''))
    for (const btn of buttons) {
      const [pd, md] = [new Event('pointerdown', { bubbles: true, cancelable: true }), new MouseEvent('mousedown', { bubbles: true, cancelable: true })]
      act(() => { btn.dispatchEvent(pd); btn.dispatchEvent(md) })
      assert.ok(pd.defaultPrevented && md.defaultPrevented)
    }
    await actClick(buttons[0]!); assert.deepEqual(asked, ['Important insight'])
    await actKey(document, 'Escape'); assert.equal(dismissed, 1)

    await rerender(mk({ selectionText: 'Near top-right edge', anchorRect: { top: 20, bottom: 42, left: 980 } }))
    const clamped = mustQuery<HTMLElement>(host, SEL_BAR)
    assert.deepEqual([clamped.style.getPropertyValue('--helmx-sel-top'), clamped.style.getPropertyValue('--helmx-sel-left')], ['50px', '912px'])

    await rerender(mk({ selectionText: 'Mobile touch selection', placement: 'bottom-dock' }))
    const dock = mustQuery<HTMLElement>(host, SEL_BAR)
    assert.ok(dock.getAttribute('data-placement') === 'bottom-dock' && dock.className.includes('helmx-selection-ask-bar--bottom-dock'))
    assert.deepEqual([dock.style.getPropertyValue('--helmx-sel-top'), dock.style.getPropertyValue('--helmx-sel-left')], ['', ''])
    const dockBtns = host.querySelectorAll<HTMLButtonElement>('button')
    assert.equal(dockBtns.length, 2)
    const dismissPd = new Event('pointerdown', { bubbles: true, cancelable: true })
    act(() => { dockBtns[1]!.dispatchEvent(dismissPd); dockBtns[1]!.click() })
    assert.ok(dismissPd.defaultPrevented); assert.equal(dismissed, 2)
  }))
})

test('SelectionAskBar stack-aware Escape: ModalDialog priority, popovers, inactive tabs, foreign panels, IME', async () => {
  let [modalClosed, barDismissed] = [0, 0]
  const mkModal = (barOpen: boolean) => (
    <ModalDialog open inline title="Preview" onClose={() => { modalClosed += 1 }}>
      <div id="inside-modal">Preview body</div>
      <SelectionAskBar open={barOpen} selectionText={barOpen ? 'Selected line' : ''} locale="en" onAskSelection={noop} onDismiss={() => { barDismissed += 1 }} />
    </ModalDialog>
  )
  await withMountedRoot(mkModal(true), async ({ host, rerender }) => {
    await actKey(document, 'Escape', { isComposing: true }); assert.deepEqual([barDismissed, modalClosed], [0, 0])
    await actKey(mustQuery(host, '#inside-modal'), 'Escape'); assert.deepEqual([barDismissed, modalClosed], [1, 0])
    await rerender(mkModal(false))
    await actKey(mustQuery(host, '#inside-modal'), 'Escape'); assert.equal(modalClosed, 1)
  })

  let [yielded, hidden, foreign] = [0, 0, 0]
  await withMountedRoot(<SelectionAskBar open selectionText="Under popover" locale="en" onAskSelection={noop} onDismiss={() => { yielded += 1 }} />, async () => {
    const pop = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'helmx-popover-content' }))
    try { await actKey(document, 'Escape'); assert.equal(yielded, 0) } finally { pop.remove() }
  })
  await withMountedRoot(
    <ScreenHostContext.Provider value={{ hosted: true, multiDocHosted: false, active: false }}>
      <SelectionAskBar open selectionText="Hidden" locale="en" onAskSelection={noop} onDismiss={() => { hidden += 1 }} />
    </ScreenHostContext.Provider>,
    async () => { await actKey(document, 'Escape'); assert.equal(hidden, 0) },
  )
  await withMountedRoot(
    <div>
      <div data-helmx-panel="primary"><SelectionAskBar open selectionText="Primary" locale="en" onAskSelection={noop} onDismiss={() => { foreign += 1 }} /></div>
      <div data-helmx-panel="right"><button id="right-btn" type="button">Right</button></div>
    </div>,
    async ({ host }) => { const btn = mustQuery<HTMLButtonElement>(host, '#right-btn'); btn.focus(); await actKey(btn, 'Escape'); assert.equal(foreign, 0) },
  )
})

test('useSelectionAsk anchors to first visible clientRect, suppresses drag flash, and dismisses only on ancestor scroll', async () => {
  const asked: Array<{ text: string; tag: string }> = []
  function Harness() {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const sa = useSelectionAsk<{ text: string; tag: string }>({
      containerRef, enabled: true,
      extract: (_c, sel) => { const text = sel.toString().trim(); return text !== '' ? { text, data: { text, tag: 'meta' } } : null },
    })
    return (
      <div>
        <div id="unrelated-scroller" />
        <div id="ancestor-scroller">
          <div ref={containerRef} id="prose" {...sa.containerProps}><p id="line-1">First line end</p><p id="line-2">Second line start</p></div>
          <SelectionAskBar open={sa.open} selectionText={sa.text} placement={sa.placement} anchorRect={sa.anchorRect} locale="en"
            onAskSelection={() => { const p = sa.data; sa.clear(true); if (p !== null) asked.push(p) }} onDismiss={() => sa.clear(true)} />
        </div>
      </div>
    )
  }

  await withViewportSize(1024, 768, () => withMountedRoot(<Harness />, async ({ host }) => {
    const prose = mustQuery<HTMLElement>(host, '#prose')
    prose.getBoundingClientRect = () => makeRect({ top: 60, left: 40, width: 620, height: 400 })
    const range = document.createRange()
    range.setStart(mustQuery(host, '#line-1').firstChild!, 0)
    range.setEnd(mustQuery(host, '#line-2').firstChild!, 6)
    const rects = [makeRect({ top: 140, left: 560, width: 80, height: 20 }), makeRect({ top: 164, left: 40, width: 90, height: 20 })]
    range.getClientRects = () => ({ length: rects.length, item: (i: number) => rects[i] ?? null, [Symbol.iterator]: function* () { yield* rects } }) as unknown as DOMRectList
    range.getBoundingClientRect = () => makeRect({ top: 140, left: 40, width: 600, height: 44 })

    const sel = window.getSelection()!
    await act(async () => { sel.removeAllRanges(); sel.addRange(range) })
    await act(async () => {
      const pd = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
      Object.defineProperty(pd, 'pointerType', { value: 'mouse' })
      prose.dispatchEvent(pd); document.dispatchEvent(new Event('selectionchange'))
    })
    assert.ok(host.querySelector(SEL_BAR) === null)

    await actEvent(window, new Event('pointerup'))
    const bar = mustQuery<HTMLElement>(host, SEL_BAR)
    assert.deepEqual([bar.style.getPropertyValue('--helmx-sel-left'), bar.style.getPropertyValue('--helmx-sel-top')], ['560px', '96px'])

    await actEvent(mustQuery(host, '#unrelated-scroller'), new Event('scroll')); assert.ok(host.querySelector(SEL_BAR) !== null)
    await actEvent(mustQuery(host, '#ancestor-scroller'), new Event('scroll')); assert.ok(host.querySelector(SEL_BAR) === null)

    await actEvent(document, new Event('selectionchange'))
    await actClick(mustQuery<HTMLButtonElement>(host, `${SEL_BAR} button`))
    assert.ok(asked.length === 1 && asked[0]!.tag === 'meta' && sel.rangeCount === 0)
  }))
})

test('useSelectionAsk & SelectionAskBar support contenteditable with IME guard, pointercancel recovery, touch bottom-dock, and find-bar Esc priority', async () => {
  const asked: string[] = []
  let dismissed = 0
  function EditableHarness() {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const sa = useSelectionAsk({ containerRef, enabled: true })
    return (
      <div>
        <div ref={containerRef} id="ce-editor" contentEditable suppressContentEditableWarning {...sa.containerProps}>
          <p id="ce-line">Editable prose inside contenteditable surface</p>
        </div>
        <SelectionAskBar
          open={sa.open}
          selectionText={sa.text}
          placement={sa.placement}
          anchorRect={sa.anchorRect}
          locale="en"
          onAskSelection={(text) => { asked.push(text); sa.clear(false) }}
          onDismiss={() => { dismissed += 1; sa.clear(false) }}
        />
      </div>
    )
  }

  await withViewportSize(1024, 768, () => withMountedRoot(<EditableHarness />, async ({ host }) => {
    const editor = mustQuery<HTMLElement>(host, '#ce-editor')
    const pText = mustQuery(host, '#ce-line').firstChild!
    const selectWord = () => {
      const range = document.createRange()
      range.setStart(pText, 0)
      range.setEnd(pText, 14)
      const rects = [makeRect({ top: 140, left: 120, width: 110, height: 20 })]
      range.getClientRects = () => ({ length: rects.length, item: (i: number) => rects[i] ?? null, [Symbol.iterator]: function* () { yield* rects } }) as unknown as DOMRectList
      range.getBoundingClientRect = () => rects[0]!
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
    }

    // 1. Real contenteditable keyboard selection works (not excluded)
    await act(async () => { selectWord(); editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true })) })
    assert.ok(host.querySelector(SEL_BAR) !== null)
    assert.equal(host.querySelector(SEL_BAR)?.getAttribute('data-placement'), 'floating')

    // 2. IME composition clears & suppresses SelectionAskBar until compositionend
    await act(async () => { editor.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
    assert.ok(host.querySelector(SEL_BAR) === null)
    await act(async () => {
      selectWord()
      document.dispatchEvent(new Event('selectionchange'))
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'Process', keyCode: 229, bubbles: true }))
    })
    assert.ok(host.querySelector(SEL_BAR) === null)
    await act(async () => {
      editor.dispatchEvent(new Event('compositionend', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
    })
    assert.ok(host.querySelector(SEL_BAR) !== null)

    // 3. pointercancel resets mouse-drag suppression so subsequent selectionchange works
    await act(async () => {
      const pd = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
      Object.defineProperty(pd, 'pointerType', { value: 'mouse' })
      editor.dispatchEvent(pd)
    })
    assert.ok(host.querySelector(SEL_BAR) === null)
    await actEvent(window, new Event('pointercancel'))
    await actEvent(document, new Event('selectionchange'))
    assert.ok(host.querySelector(SEL_BAR) !== null)

    // 4. Find bar ([data-md-find-bar="true"]) takes Escape priority over SelectionAskBar
    const findBar = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'helmx-md-find-bar' }))
    findBar.setAttribute('data-md-find-bar', 'true')
    try {
      await actKey(editor, 'Escape')
      assert.equal(dismissed, 0)
    } finally {
      findBar.remove()
    }
    await actKey(editor, 'Escape')
    assert.equal(dismissed, 1)

    // 5. Touch pointer uses touch-floating below the selection with handle clearance, debounce, and dismiss button
    await act(async () => {
      const pd = new MouseEvent('pointerdown', { bubbles: true, button: 0 })
      Object.defineProperty(pd, 'pointerType', { value: 'touch' })
      editor.dispatchEvent(pd)
      selectWord()
      document.dispatchEvent(new Event('selectionchange'))
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 210)) })
    const touchBar = mustQuery<HTMLElement>(host, SEL_BAR)
    assert.equal(touchBar.getAttribute('data-placement'), 'touch-floating')
    // Selection is top: 140..160 (>= 100px from top) -> 40px below endBottom = 200px
    assert.equal(touchBar.style.getPropertyValue('--helmx-sel-top'), '200px')
    assert.equal(touchBar.querySelectorAll('button').length, 2)
    await actClick(mustQuery<HTMLButtonElement>(host, `${SEL_BAR} button`))
    assert.deepEqual(asked, ['Editable prose'])
  }))
})

test('Mobile/touch SelectionAskBar: avoids native handles & flipped top menu, tracks multi-line endBottom, and pins above soft keyboard via visualViewport', async () => {
  type Listener = () => void
  function createMockVisualViewport(initial: { width: number; height: number; offsetTop?: number; offsetLeft?: number }) {
    const listeners = new Map<string, Set<Listener>>()
    const vv = {
      width: initial.width,
      height: initial.height,
      offsetTop: initial.offsetTop ?? 0,
      offsetLeft: initial.offsetLeft ?? 0,
      scale: 1,
      addEventListener(type: string, fn: Listener) {
        let set = listeners.get(type)
        if (!set) { set = new Set(); listeners.set(type, set) }
        set.add(fn)
      },
      removeEventListener(type: string, fn: Listener) { listeners.get(type)?.delete(fn) },
      emit(type: string) { for (const fn of [...(listeners.get(type) ?? [])]) fn() },
    }
    return vv
  }

  function MobileHarness() {
    const containerRef = useRef<HTMLDivElement | null>(null)
    const sa = useSelectionAsk({ containerRef, enabled: true })
    return (
      <div>
        <div ref={containerRef} id="mobile-prose" {...sa.containerProps}>
          <p id="m-line-1">First mobile line</p>
          <p id="m-line-2">Second mobile line</p>
        </div>
        <SelectionAskBar
          open={sa.open}
          selectionText={sa.text}
          placement={sa.placement}
          anchorRect={sa.anchorRect}
          locale="zh-CN"
          onAskSelection={() => sa.clear(false)}
          onDismiss={() => sa.clear(false)}
        />
      </div>
    )
  }

  const origVv = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  const mockVv = createMockVisualViewport({ width: 390, height: 844 })
  Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true })

  try {
    await withViewportSize(390, 844, () => withMountedRoot(<MobileHarness />, async ({ host }) => {
      const prose = mustQuery<HTMLElement>(host, '#mobile-prose')
      prose.getBoundingClientRect = () => makeRect({ top: 48, left: 0, width: 390, height: 780 })
      const sel = window.getSelection()!
      const selectRects = async (rects: DOMRect[]) => {
        const range = document.createRange()
        range.setStart(mustQuery(host, '#m-line-1').firstChild!, 0)
        range.setEnd(mustQuery(host, '#m-line-2').firstChild!, 6)
        range.getClientRects = () => ({ length: rects.length, item: (i: number) => rects[i] ?? null, [Symbol.iterator]: function* () { yield* rects } }) as unknown as DOMRectList
        range.getBoundingClientRect = () => rects[0]!
        await act(async () => {
          sel.removeAllRanges()
          sel.addRange(range)
          document.dispatchEvent(new Event('selectionchange'))
        })
        await act(async () => { await new Promise((r) => setTimeout(r, 210)) })
      }

      // 1. Multi-line mid-screen selection: anchors 40px below LAST visible line (264 + 40 = 304px), horizontally centered & clamped
      await selectRects([makeRect({ top: 200, left: 20, width: 340, height: 22 }), makeRect({ top: 242, left: 20, width: 120, height: 22 })])
      const midBar = mustQuery<HTMLElement>(host, SEL_BAR)
      assert.equal(midBar.getAttribute('data-placement'), 'touch-floating')
      assert.equal(midBar.style.getPropertyValue('--helmx-sel-top'), '304px')
      assert.equal(midBar.style.getPropertyValue('--helmx-sel-left'), '12px')

      // 2. Top-edge selection (top: 64 < 100px): native menu flips below selection -> clears flipped menu with 76px gap (86 + 76 = 162px)
      await selectRects([makeRect({ top: 64, left: 160, width: 100, height: 22 })])
      const topBar = mustQuery<HTMLElement>(host, SEL_BAR)
      assert.equal(topBar.getAttribute('data-placement'), 'touch-floating')
      assert.equal(topBar.style.getPropertyValue('--helmx-sel-top'), '162px')
      assert.equal(topBar.style.getPropertyValue('--helmx-sel-left'), '140px')

      // 3. Oversized selection spanning past bottom edge -> falls back to bottom-dock
      await selectRects([makeRect({ top: 120, left: 20, width: 340, height: 22 }), makeRect({ top: 760, left: 20, width: 200, height: 22 })])
      const fallbackBar = mustQuery<HTMLElement>(host, SEL_BAR)
      assert.equal(fallbackBar.getAttribute('data-placement'), 'bottom-dock')
      assert.equal(fallbackBar.className.includes('helmx-selection-ask-bar--bottom-dock-vv'), false)

      // 4. Soft keyboard opens (visualViewport shrinks from 844 -> 460) -> pins above keyboard at 460 - 40 - 10 = 410px
      await selectRects([makeRect({ top: 200, left: 120, width: 120, height: 22 })])
      assert.equal(mustQuery<HTMLElement>(host, SEL_BAR).getAttribute('data-placement'), 'touch-floating')
      await act(async () => {
        mockVv.height = 460
        mockVv.emit('resize')
        await new Promise((r) => setTimeout(r, 30))
      })
      const kbBar = mustQuery<HTMLElement>(host, SEL_BAR)
      assert.equal(kbBar.getAttribute('data-placement'), 'bottom-dock')
      assert.ok(kbBar.className.includes('helmx-selection-ask-bar--bottom-dock-vv'))
      assert.equal(kbBar.style.getPropertyValue('--helmx-sel-top'), '410px')
      assert.equal(kbBar.style.getPropertyValue('--helmx-sel-left'), '125px')
    }))
  } finally {
    if (origVv) Object.defineProperty(window, 'visualViewport', origVv)
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport
  }
})

test('SelectionAskBar actions: inline actions follow "Ask AI", preserve the selection on pointerdown, rove with arrow keys, drop disabled entries, and render without an ask button', async () => {
  const picked: string[] = []
  const actions = [
    { id: 'bold', icon: 'bold' as const, label: 'Bold', title: 'Bold (Ctrl+B)', active: true, onSelect: () => picked.push('bold') },
    { id: 'italic', icon: 'italic' as const, label: 'Italic', onSelect: () => picked.push('italic') },
    { id: 'strike', icon: 'strikethrough' as const, label: 'Strike', disabled: true, onSelect: () => picked.push('strike') },
  ]
  await withMountedRoot(
    <SelectionAskBar open selectionText="Selected words" placement="floating" anchorRect={{ top: 120, bottom: 142, left: 240 }} locale="en" onAskSelection={noop} actions={actions} />,
    async ({ host }) => {
      const bar = mustQuery<HTMLElement>(host, SEL_BAR)
      const buttons = [...bar.querySelectorAll<HTMLButtonElement>('button')]
      assert.deepEqual(
        buttons.map((b) => [b.getAttribute('data-selection-action'), b.textContent, b.title, b.getAttribute('aria-pressed'), b.tabIndex]),
        [[null, 'Ask AI', 'Ask AI', null, -1], ['bold', '', 'Bold (Ctrl+B)', 'true', 0], ['italic', '', 'Italic', 'false', -1]],
      )
      assert.ok(bar.classList.contains('helmx-selection-ask-bar--actions') && buttons.every((b) => b.classList.contains('helmx-selection-ask-action') || b.classList.contains('helmx-selection-ask-button')))
      const pd = new Event('pointerdown', { bubbles: true, cancelable: true }), md = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      act(() => { buttons[1]!.dispatchEvent(pd); buttons[1]!.dispatchEvent(md) })
      assert.ok(pd.defaultPrevented && md.defaultPrevented)
      await actClick(buttons[1]!); assert.deepEqual(picked, ['bold'])
      // Single-stop roving: the active (aria-pressed) action is the initial Tab stop; arrows/Home move across all buttons
      assert.ok(buttons.filter((b) => b.tabIndex === 0).length === 1)
      await actKey(buttons[1]!, 'ArrowRight'); assert.ok(document.activeElement === buttons[2])
      await actKey(buttons[2]!, 'ArrowRight'); assert.ok(document.activeElement === buttons[2])
      await actKey(buttons[2]!, 'ArrowLeft'); assert.ok(document.activeElement === buttons[1])
      await actKey(buttons[1]!, 'Home'); assert.ok(document.activeElement === buttons[0] && buttons[0]!.tabIndex === 0 && buttons[1]!.tabIndex === -1)
    },
  )
  await withMountedRoot(<SelectionAskBar open selectionText="Only actions" placement="floating" locale="en" actions={actions} />, ({ host }) => {
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button')]
    assert.deepEqual(buttons.map((b) => b.getAttribute('data-selection-action')), ['bold', 'italic'])
  })
  await withMountedRoot(<SelectionAskBar open selectionText="Nothing to show" placement="floating" locale="en" />, ({ host }) => assert.equal(host.innerHTML, ''))
})
