/**
 * `ZoomPanStage` & `zoom-pan-model` tests (pure math, SSR renderToString, single-pointer pan,
 * two-pointer pinch-to-zoom, 2->1 seamless pan handover, wheel, double-click, controls, UI_SHARED_EXPORTS).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { ZoomPanStage } = await import('../src/index.js')
const {
  clampZoomScale,
  computeContainSize,
  computeDoubleTapZoom,
  computePinchTransform,
  computeZoomStep,
} = await import('../src/primitives/zoom-pan-model.js')

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function makePointerEvent(
  type: string,
  init: { pointerId: number; clientX: number; clientY: number; pointerType?: string; button?: number },
): Event {
  const Ctor = typeof PointerEvent === 'function' ? PointerEvent : Event
  const ev = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
    pointerId: init.pointerId,
    pointerType: init.pointerType ?? 'touch',
    button: init.button ?? 0,
  } as PointerEventInit)
  // Ensure Happy-DOM propagates custom pointer fields faithfully.
  Object.defineProperties(ev, {
    pointerId: { configurable: true, value: init.pointerId },
    clientX: { configurable: true, value: init.clientX },
    clientY: { configurable: true, value: init.clientY },
    pointerType: { configurable: true, value: init.pointerType ?? 'touch' },
    button: { configurable: true, value: init.button ?? 0 },
  })
  return ev
}

test('ZoomPanStage registered in UI_SHARED_EXPORTS', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ZoomPanStage'))
})

test('zoom-pan-model pure geometry helpers', () => {
  assert.equal(clampZoomScale(0.1, 0.25, 5), 0.25)
  assert.equal(clampZoomScale(10, 0.25, 5), 5)
  assert.equal(clampZoomScale(Number.NaN, 0.25, 5), 1)
  assert.equal(clampZoomScale(1.3333, 0.25, 5), 1.33)

  // Symmetric 2x pinch around stage center keeps offset {0, 0}.
  const centeredPinch = computePinchTransform({
    startDist: 100,
    currentDist: 200,
    startScale: 1,
    startOffset: { x: 0, y: 0 },
    startMidpoint: { x: 200, y: 200 },
    currentMidpoint: { x: 200, y: 200 },
    stageCenter: { x: 200, y: 200 },
    minScale: 0.25,
    maxScale: 5,
  })
  assert.equal(centeredPinch.scale, 2)
  assert.deepEqual(centeredPinch.offset, { x: 0, y: 0 })

  // Off-center 2x pinch shifts offset so the point under startMidpoint tracks currentMidpoint.
  const offCenter = computePinchTransform({
    startDist: 100,
    currentDist: 200,
    startScale: 1,
    startOffset: { x: 0, y: 0 },
    startMidpoint: { x: 250, y: 200 },
    currentMidpoint: { x: 250, y: 200 },
    stageCenter: { x: 200, y: 200 },
    minScale: 0.25,
    maxScale: 5,
  })
  assert.equal(offCenter.scale, 2)
  assert.deepEqual(offCenter.offset, { x: -50, y: 0 })

  // Double-tap toggle switches 1x -> 2x and 2x -> 1x.
  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, true), { scale: 2, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(2, 0.25, 5, true), { scale: 1, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, false), { scale: 1, offset: { x: 0, y: 0 } })
})

test('ZoomPanStage SSR renderToString outputs clean markup with controls', () => {
  const html = renderToString(
    e(ZoomPanStage, {
      showControls: true,
      children: e('img', { src: 'https://example.com/a.png', alt: 'diagram' }),
    }),
  )
  assert.match(html, /helmx-zoom-stage/)
  assert.match(html, /helmx-zoom-plane/)
  assert.match(html, /helmx-zoom-controls/)
  assert.match(html, /100(?:<!-- -->)?%/)
})

test('ZoomPanStage DOM: drag pan, two-finger pinch, 2->1 handover, wheel, double-click, and controls', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    await act(async () => {
      root.render(
        e(ZoomPanStage, {
          showControls: true,
          doubleTapToggleZoom: true,
          children: e('img', { src: 'blob:demo', alt: 'preview' }),
        }),
      )
    })

    const stage = host.querySelector<HTMLDivElement>('.helmx-zoom-stage')!
    const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
    assert.ok(stage && plane)

    stage.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => {} }) as DOMRect

    // 1. Single-pointer pan (uses pure 2D translate without translate3d GPU texture lock)
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 120 }))
      stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 145, clientY: 90 }))
    })
    assert.ok(stage.classList.contains('is-dragging'))
    assert.equal(plane.style.transform, 'translate(45px, -30px) scale(1)')

    // 2. Lift finger then pinch with two pointers
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 145, clientY: 90 }))
    })
    assert.equal(stage.classList.contains('is-dragging'), false)

    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 150, clientY: 200 }))
      stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 2, clientX: 250, clientY: 200 }))
      stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 100, clientY: 200 }))
      stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 2, clientX: 300, clientY: 200 }))
    })
    assert.ok(host.textContent?.includes('200%'), 'pinching 100px -> 200px scales 100% -> 200%')

    // 3. Lift pointer 2 while pointer 1 remains down -> smooth pan handover from remaining pointer position (100, 200)
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerup', { pointerId: 2, clientX: 300, clientY: 200 }))
    })
    assert.ok(stage.classList.contains('is-dragging'), 'keeps dragging while remaining pointer is down')
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 125, clientY: 215 }))
      stage.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 125, clientY: 215 }))
    })
    assert.match(plane.style.transform, /scale\(2\)$/)

    // 4. Reset via HUD control button & double-click toggle
    const resetBtn = host.querySelector<HTMLButtonElement>('button[title*="Reset"]')!
    assert.ok(resetBtn)
    await act(async () => {
      resetBtn.click()
    })
    assert.ok(host.textContent?.includes('100%'))
    assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

    await act(async () => {
      stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    assert.ok(host.textContent?.includes('200%'), 'double-click toggles 1x -> 2x when doubleTapToggleZoom is enabled')

    // 5. Wheel zoom
    await act(async () => {
      stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }))
    })
    assert.ok(host.textContent?.includes('220%'))
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})

test('ZoomPanStage crisp layout-sizing mode: scales width/height with pure 2D translate and zero scale() bitmap stretch', async () => {
  // Pure contain-size & anchored zoom step math
  assert.deepEqual(
    computeContainSize({ width: 2400, height: 1200 }, { width: 1048, height: 648 }, { padding: 24 }),
    { width: 1000, height: 500 },
    'downscales large raster image to contain within padded stage',
  )
  assert.deepEqual(
    computeContainSize({ width: 200, height: 100 }, { width: 1048, height: 648 }, { padding: 24 }),
    { width: 200, height: 100 },
    'keeps small raster image at 1:1 by default without upscaling',
  )
  assert.deepEqual(
    computeContainSize({ width: 400, height: 250 }, { width: 1048, height: 648 }, { padding: 24, allowUpscale: true }),
    { width: 960, height: 600 },
    'upscales small vector diagram to fill available stage cleanly when allowUpscale=true',
  )
  assert.deepEqual(
    computeZoomStep(1, { x: -120, y: 80 }, 1, 0.25, 8),
    { scale: 2, offset: { x: -240, y: 160 } },
    'scales offset proportionally when zooming in after panning so viewport center stays anchored',
  )

  const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 1048 },
    clientHeight: { configurable: true, get: () => 648 },
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    await act(async () => {
      root.render(
        e(ZoomPanStage, {
          intrinsicSize: { width: 400, height: 250 },
          allowUpscale: true,
          fitPadding: 24,
          showControls: true,
          wheelStep: 0.5,
          children: e('div', { className: 'vector-child' }),
        }),
      )
    })

    const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
    assert.ok(plane.classList.contains('helmx-zoom-plane-sized'), 'plane switches to layout-sized mode')
    assert.equal(plane.style.width, '960px', 'fills stage at 100% (400 * 2.4 = 960)')
    assert.equal(plane.style.height, '600px', 'fills stage height at 100% (250 * 2.4 = 600)')
    assert.equal(plane.style.left, '44px', 'horizontally centered at integer pixel')
    assert.equal(plane.style.top, '24px', 'vertically centered at integer pixel')
    assert.equal(plane.style.transform, 'translate(0px, 0px)', 'no scale() or translate3d() in transform')

    // Click Zoom In (+) twice (100% -> 150% -> 200%): layout dimensions double while transform stays pure translate!
    const zoomInBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!
    assert.ok(zoomInBtn)
    await act(async () => {
      zoomInBtn.click()
      zoomInBtn.click()
    })
    assert.ok(host.textContent?.includes('200%'))
    assert.equal(plane.style.width, '1920px', 'zoomed layout width = 960 * 2 = 1920px')
    assert.equal(plane.style.height, '1200px', 'zoomed layout height = 600 * 2 = 1200px')
    assert.equal(plane.style.left, '-436px', 'centered overflow left = (1048 - 1920) / 2 = -436px')
    assert.equal(plane.style.top, '-276px', 'centered overflow top = (648 - 1200) / 2 = -276px')
    assert.equal(plane.style.transform, 'translate(0px, 0px)', 'zoomed plane still has zero CSS scale() blur')
  } finally {
    act(() => root.unmount())
    host.remove()
    if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
  }
})

test('ZoomPanStage container-scoped keyboard zoom & arrow pan: zero global window listener, focusable region, IME & modifier guards', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    await act(async () => {
      root.render(
        e(ZoomPanStage, {
          enableKeyboardShortcuts: true,
          showControls: true,
          wheelStep: 0.5,
          'aria-label': 'Mermaid diagram stage',
          children: e('div', { className: 'kbd-child' }, 'content'),
        }),
      )
    })

    const stage = host.querySelector<HTMLDivElement>('.helmx-zoom-stage')!
    const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
    const readScale = (): string =>
      host.querySelector('.helmx-zoom-controls .tabular-nums')?.textContent ?? ''

    assert.equal(stage.tabIndex, 0, 'stage is keyboard focusable')
    assert.equal(stage.getAttribute('role'), 'region', 'stage carries region landmark role')
    assert.equal(stage.getAttribute('aria-label'), 'Mermaid diagram stage')
    assert.ok(readScale() === '100%')

    // Global window keydown must NEVER hijack keys when stage is not targeted
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', cancelable: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }))
    })
    assert.ok(readScale() === '100%', 'window keydown does not affect ZoomPanStage')
    assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

    // Focus stage; modifier keys (+ Ctrl/Cmd/Alt), IME composing, and defaultPrevented are ignored
    stage.focus()
    const ctrlEq = new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true })
    const metaPlus = new KeyboardEvent('keydown', { key: '+', metaKey: true, bubbles: true, cancelable: true })
    const altPlus = new KeyboardEvent('keydown', { key: '+', altKey: true, bubbles: true, cancelable: true })
    const imePlus = new KeyboardEvent('keydown', { key: '+', isComposing: true, bubbles: true, cancelable: true })
    const shiftArrow = new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true })
    const prevented = new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true })
    prevented.preventDefault()
    await act(async () => {
      stage.dispatchEvent(ctrlEq)
      stage.dispatchEvent(metaPlus)
      stage.dispatchEvent(altPlus)
      stage.dispatchEvent(imePlus)
      stage.dispatchEvent(shiftArrow)
      stage.dispatchEvent(prevented)
    })
    assert.ok(readScale() === '100%')
    assert.equal(ctrlEq.defaultPrevented, false)
    assert.equal(imePlus.defaultPrevented, false)
    assert.equal(shiftArrow.defaultPrevented, false)

    // Plain '+' / '=' zooms in, '-' / '_' zooms out, with preventDefault
    const plusEv = new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true })
    await act(async () => {
      stage.dispatchEvent(plusEv)
    })
    assert.equal(plusEv.defaultPrevented, true)
    assert.ok(readScale() === '150%')

    const minusEv = new KeyboardEvent('keydown', { key: '-', bubbles: true, cancelable: true })
    await act(async () => {
      stage.dispatchEvent(minusEv)
    })
    assert.equal(minusEv.defaultPrevented, true)
    assert.ok(readScale() === '100%')

    // Arrow keys pan the stage with preventDefault
    const rightEv = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
    const downEv = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    await act(async () => {
      stage.dispatchEvent(rightEv)
      stage.dispatchEvent(downEv)
    })
    assert.equal(rightEv.defaultPrevented, true)
    assert.equal(downEv.defaultPrevented, true)
    assert.equal(plane.style.transform, 'translate(-40px, -40px) scale(1)')

    await act(async () => {
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

    // '0' / '1' resets scale & offset
    await act(async () => {
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: '=', bubbles: true, cancelable: true }))
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(readScale() === '150%')
    const resetEv = new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true })
    await act(async () => {
      stage.dispatchEvent(resetEv)
    })
    assert.equal(resetEv.defaultPrevented, true)
    assert.ok(readScale() === '100%')
    assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
