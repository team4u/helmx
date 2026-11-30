/**
 * `ZoomPanStage` & `zoom-pan-model` tests (pure math, SSR renderToString, single-pointer pan,
 * two-pointer pinch-to-zoom, 2->1 seamless pan handover, wheel, double-click, controls, UI_SHARED_EXPORTS).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { ZoomPanStage } = await import('../src/index.js')
const {
  clampZoomScale,
  computeDoubleTapZoom,
  computePinchTransform,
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

test('ZoomPanStage registered in UI_SHARED_EXPORTS', { timeout: 60_000 }, () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ZoomPanStage'))
})

test('zoom-pan-model pure geometry helpers', { timeout: 60_000 }, () => {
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

test('ZoomPanStage SSR renderToString outputs clean markup with controls', { timeout: 60_000 }, () => {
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

test('ZoomPanStage DOM: drag pan, two-finger pinch, 2->1 handover, wheel, double-click, and controls', { timeout: 60_000 }, async () => {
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

    // 1. Single-pointer pan
    await act(async () => {
      stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 120 }))
      stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 145, clientY: 90 }))
    })
    assert.ok(stage.classList.contains('is-dragging'))
    assert.equal(plane.style.transform, 'translate3d(45px, -30px, 0) scale(1)')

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
    assert.equal(plane.style.transform, 'translate3d(0px, 0px, 0) scale(1)')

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
