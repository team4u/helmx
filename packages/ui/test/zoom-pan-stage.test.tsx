/**
 * `ZoomPanStage` & `zoom-pan-model` tests (pure math, SSR, single-pointer pan,
 * two-pointer pinch, 2->1 handover, wheel, double-click, crisp layout-sizing, keyboard shortcuts).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { actClick, actEvent, actKey, actRender, makeRect, mustQuery, withMountedRoot } from './helpers/dom-harness.js'

const { ZoomPanStage } = await import('../src/index.js')
const { clampZoomScale, computeContainSize, computeDoubleTapZoom, computePinchTransform, computeZoomStep } =
  await import('../src/primitives/zoom-pan-model.js')

const e = React.createElement

function makePointerEvent(type: string, init: { pointerId: number; clientX: number; clientY: number; pointerType?: string; button?: number }): Event {
  const pointerType = init.pointerType ?? 'touch', button = init.button ?? 0
  const ev = new (typeof PointerEvent === 'function' ? PointerEvent : Event)(type, {
    bubbles: true, cancelable: true, ...init, pointerType, button,
  } as PointerEventInit)
  Object.defineProperties(ev, {
    pointerId: { configurable: true, value: init.pointerId },
    clientX: { configurable: true, value: init.clientX },
    clientY: { configurable: true, value: init.clientY },
    pointerType: { configurable: true, value: pointerType },
    button: { configurable: true, value: button },
  })
  return ev
}

test('ZoomPanStage registered in UI_SHARED_EXPORTS and zoom-pan-model pure geometry helpers', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ZoomPanStage'))
  for (const [v, exp] of [[0.1, 0.25], [10, 5], [Number.NaN, 1], [1.3333, 1.33]] as const) {
    assert.equal(clampZoomScale(v, 0.25, 5), exp)
  }
  const base = { startDist: 100, currentDist: 200, startScale: 1, startOffset: { x: 0, y: 0 }, stageCenter: { x: 200, y: 200 }, minScale: 0.25, maxScale: 5 }
  assert.deepEqual(computePinchTransform({ ...base, startMidpoint: { x: 200, y: 200 }, currentMidpoint: { x: 200, y: 200 } }), { scale: 2, offset: { x: 0, y: 0 } })
  assert.deepEqual(computePinchTransform({ ...base, startMidpoint: { x: 250, y: 200 }, currentMidpoint: { x: 250, y: 200 } }), { scale: 2, offset: { x: -50, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, true), { scale: 2, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(2, 0.25, 5, true), { scale: 1, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, false), { scale: 1, offset: { x: 0, y: 0 } })
})

test('ZoomPanStage SSR renderToString outputs clean markup with controls', () => {
  const html = renderToString(e(ZoomPanStage, { showControls: true, children: e('img', { src: 'https://example.com/a.png', alt: 'diagram' }) }))
  for (const re of [/helmx-zoom-stage/, /helmx-zoom-plane/, /helmx-zoom-controls/, /100(?:<!-- -->)?%/]) assert.match(html, re)
})

test('ZoomPanStage DOM: drag pan, two-finger pinch, 2->1 handover, wheel, double-click, and controls', async () => {
  await withMountedRoot(e(ZoomPanStage, { showControls: true, doubleTapToggleZoom: true, children: e('img', { src: 'blob:demo', alt: 'preview' }) }),
    async ({ host }) => {
      const stage = mustQuery<HTMLDivElement>(host, '.helmx-zoom-stage')
      const plane = mustQuery<HTMLDivElement>(host, '.helmx-zoom-plane')
      stage.getBoundingClientRect = () => makeRect(400, 400)
      const fire = (type: string, pointerId: number, clientX: number, clientY: number) =>
        stage.dispatchEvent(makePointerEvent(type, { pointerId, clientX, clientY }))

      await actRender(() => { fire('pointerdown', 1, 100, 120); fire('pointermove', 1, 145, 90) })
      assert.ok(stage.classList.contains('is-dragging'))
      assert.equal(plane.style.transform, 'translate(45px, -30px) scale(1)')

      await actEvent(stage, makePointerEvent('pointerup', { pointerId: 1, clientX: 145, clientY: 90 }))
      assert.equal(stage.classList.contains('is-dragging'), false)

      await actRender(() => {
        fire('pointerdown', 1, 150, 200); fire('pointerdown', 2, 250, 200)
        fire('pointermove', 1, 100, 200); fire('pointermove', 2, 300, 200)
      })
      assert.ok(host.textContent?.includes('200%'))

      await actEvent(stage, makePointerEvent('pointerup', { pointerId: 2, clientX: 300, clientY: 200 }))
      assert.ok(stage.classList.contains('is-dragging'))
      await actRender(() => { fire('pointermove', 1, 125, 215); fire('pointerup', 1, 125, 215) })
      assert.match(plane.style.transform, /scale\(2\)$/)

      await actClick(host.querySelector('button[title*="Reset"]'))
      assert.ok(host.textContent?.includes('100%'))
      assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

      await actEvent(stage, new MouseEvent('dblclick', { bubbles: true }))
      assert.ok(host.textContent?.includes('200%'))
      await actEvent(stage, new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }))
      assert.ok(host.textContent?.includes('220%'))
    })
})

test('ZoomPanStage crisp layout-sizing mode: scales width/height with pure 2D translate', async () => {
  const box = { width: 1048, height: 648 }
  assert.deepEqual(computeContainSize({ width: 2400, height: 1200 }, box, { padding: 24 }), { width: 1000, height: 500 })
  assert.deepEqual(computeContainSize({ width: 200, height: 100 }, box, { padding: 24 }), { width: 200, height: 100 })
  assert.deepEqual(computeContainSize({ width: 400, height: 250 }, box, { padding: 24, allowUpscale: true }), { width: 960, height: 600 })
  assert.deepEqual(computeZoomStep(1, { x: -120, y: 80 }, 1, 0.25, 8), { scale: 2, offset: { x: -240, y: 160 } })

  const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 1048 },
    clientHeight: { configurable: true, get: () => 648 },
  })
  try {
    await withMountedRoot(e(ZoomPanStage, {
      intrinsicSize: { width: 400, height: 250 }, allowUpscale: true, fitPadding: 24, showControls: true, wheelStep: 0.5,
      children: e('div', { className: 'vector-child' }),
    }), async ({ host }) => {
      const plane = mustQuery<HTMLDivElement>(host, '.helmx-zoom-plane')
      assert.ok(plane.classList.contains('helmx-zoom-plane-sized'))
      assert.deepEqual([plane.style.width, plane.style.height, plane.style.left, plane.style.top, plane.style.transform],
        ['960px', '600px', '44px', '24px', 'translate(0px, 0px)'])
      const zoomIn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Zoom in"]')
      await actClick(zoomIn); await actClick(zoomIn)
      assert.ok(host.textContent?.includes('200%'))
      assert.deepEqual([plane.style.width, plane.style.height, plane.style.left, plane.style.top, plane.style.transform],
        ['1920px', '1200px', '-436px', '-276px', 'translate(0px, 0px)'])
    })
  } finally {
    if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
  }
})

test('ZoomPanStage container-scoped keyboard zoom & arrow pan: zero global listener, IME guards', async () => {
  await withMountedRoot(e(ZoomPanStage, {
    enableKeyboardShortcuts: true, showControls: true, wheelStep: 0.5, 'aria-label': 'Mermaid diagram stage',
    children: e('div', { className: 'kbd-child' }, 'content'),
  }), async ({ host }) => {
    const stage = mustQuery<HTMLDivElement>(host, '.helmx-zoom-stage')
    const plane = mustQuery<HTMLDivElement>(host, '.helmx-zoom-plane')
    const scale = () => host.querySelector('.helmx-zoom-controls .tabular-nums')?.textContent ?? ''
    assert.deepEqual([stage.tabIndex, stage.getAttribute('role'), stage.getAttribute('aria-label'), scale()],
      [0, 'region', 'Mermaid diagram stage', '100%'])

    await actKey(window, '+'); await actKey(window, 'ArrowRight')
    assert.deepEqual([scale(), plane.style.transform], ['100%', 'translate(0px, 0px) scale(1)'])

    await actRender(() => stage.focus())
    const fire = (key: string, init?: KeyboardEventInit) => actKey(stage, key, init)
    assert.equal((await fire('=', { ctrlKey: true })).defaultPrevented, false)
    await fire('+', { metaKey: true }); await fire('+', { altKey: true })
    assert.equal((await fire('+', { isComposing: true })).defaultPrevented, false)
    assert.equal((await fire('ArrowRight', { shiftKey: true })).defaultPrevented, false)
    const prevented = new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true })
    prevented.preventDefault()
    await actEvent(stage, prevented)
    assert.equal(scale(), '100%')

    assert.equal((await fire('+')).defaultPrevented, true); assert.equal(scale(), '150%')
    assert.equal((await fire('-')).defaultPrevented, true); assert.equal(scale(), '100%')
    assert.equal((await fire('ArrowRight')).defaultPrevented, true)
    assert.equal((await fire('ArrowDown')).defaultPrevented, true)
    assert.equal(plane.style.transform, 'translate(-40px, -40px) scale(1)')
    await fire('ArrowLeft'); await fire('ArrowUp')
    assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')
    await fire('='); await fire('ArrowRight'); assert.equal(scale(), '150%')
    assert.equal((await fire('0')).defaultPrevented, true)
    assert.deepEqual([scale(), plane.style.transform], ['100%', 'translate(0px, 0px) scale(1)'])
  })
})
