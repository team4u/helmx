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
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  withMountedRoot,
} from './helpers/dom-harness.js'

const { ZoomPanStage } = await import('../src/index.js')
const {
  clampZoomScale,
  computeContainSize,
  computeDoubleTapZoom,
  computePinchTransform,
  computeZoomStep,
} = await import('../src/primitives/zoom-pan-model.js')

const e = React.createElement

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
  Object.defineProperties(ev, {
    pointerId: { configurable: true, value: init.pointerId },
    clientX: { configurable: true, value: init.clientX },
    clientY: { configurable: true, value: init.clientY },
    pointerType: { configurable: true, value: init.pointerType ?? 'touch' },
    button: { configurable: true, value: init.button ?? 0 },
  })
  return ev
}

test('ZoomPanStage registered in UI_SHARED_EXPORTS and zoom-pan-model pure geometry helpers', () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('ZoomPanStage'))
  assert.equal(clampZoomScale(0.1, 0.25, 5), 0.25)
  assert.equal(clampZoomScale(10, 0.25, 5), 5)
  assert.equal(clampZoomScale(Number.NaN, 0.25, 5), 1)
  assert.equal(clampZoomScale(1.3333, 0.25, 5), 1.33)

  const basePinch = {
    startDist: 100,
    currentDist: 200,
    startScale: 1,
    startOffset: { x: 0, y: 0 },
    stageCenter: { x: 200, y: 200 },
    minScale: 0.25,
    maxScale: 5,
  }
  assert.deepEqual(
    computePinchTransform({ ...basePinch, startMidpoint: { x: 200, y: 200 }, currentMidpoint: { x: 200, y: 200 } }),
    { scale: 2, offset: { x: 0, y: 0 } },
  )
  assert.deepEqual(
    computePinchTransform({ ...basePinch, startMidpoint: { x: 250, y: 200 }, currentMidpoint: { x: 250, y: 200 } }),
    { scale: 2, offset: { x: -50, y: 0 } },
  )

  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, true), { scale: 2, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(2, 0.25, 5, true), { scale: 1, offset: { x: 0, y: 0 } })
  assert.deepEqual(computeDoubleTapZoom(1, 0.25, 5, false), { scale: 1, offset: { x: 0, y: 0 } })
})

test('ZoomPanStage SSR renderToString outputs clean markup with controls', () => {
  const html = renderToString(
    e(ZoomPanStage, { showControls: true, children: e('img', { src: 'https://example.com/a.png', alt: 'diagram' }) }),
  )
  for (const re of [/helmx-zoom-stage/, /helmx-zoom-plane/, /helmx-zoom-controls/, /100(?:<!-- -->)?%/]) {
    assert.match(html, re)
  }
})

test('ZoomPanStage DOM: drag pan, two-finger pinch, 2->1 handover, wheel, double-click, and controls', async () => {
  await withMountedRoot(
    e(ZoomPanStage, {
      showControls: true,
      doubleTapToggleZoom: true,
      children: e('img', { src: 'blob:demo', alt: 'preview' }),
    }),
    async ({ host }) => {
      const stage = host.querySelector<HTMLDivElement>('.helmx-zoom-stage')!
      const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
      stage.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => {} }) as DOMRect

      await actRender(() => {
        stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 120 }))
        stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 145, clientY: 90 }))
      })
      assert.ok(stage.classList.contains('is-dragging'))
      assert.equal(plane.style.transform, 'translate(45px, -30px) scale(1)')

      await actEvent(stage, makePointerEvent('pointerup', { pointerId: 1, clientX: 145, clientY: 90 }))
      assert.equal(stage.classList.contains('is-dragging'), false)

      await actRender(() => {
        stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 150, clientY: 200 }))
        stage.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 2, clientX: 250, clientY: 200 }))
        stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 100, clientY: 200 }))
        stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 2, clientX: 300, clientY: 200 }))
      })
      assert.ok(host.textContent?.includes('200%'))

      await actEvent(stage, makePointerEvent('pointerup', { pointerId: 2, clientX: 300, clientY: 200 }))
      assert.ok(stage.classList.contains('is-dragging'))
      await actRender(() => {
        stage.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 125, clientY: 215 }))
        stage.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 125, clientY: 215 }))
      })
      assert.match(plane.style.transform, /scale\(2\)$/)

      await actClick(host.querySelector('button[title*="Reset"]'))
      assert.ok(host.textContent?.includes('100%'))
      assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

      await actEvent(stage, new MouseEvent('dblclick', { bubbles: true }))
      assert.ok(host.textContent?.includes('200%'))

      await actEvent(stage, new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 }))
      assert.ok(host.textContent?.includes('220%'))
    },
  )
})

test('ZoomPanStage crisp layout-sizing mode: scales width/height with pure 2D translate', async () => {
  assert.deepEqual(
    computeContainSize({ width: 2400, height: 1200 }, { width: 1048, height: 648 }, { padding: 24 }),
    { width: 1000, height: 500 },
  )
  assert.deepEqual(
    computeContainSize({ width: 200, height: 100 }, { width: 1048, height: 648 }, { padding: 24 }),
    { width: 200, height: 100 },
  )
  assert.deepEqual(
    computeContainSize({ width: 400, height: 250 }, { width: 1048, height: 648 }, { padding: 24, allowUpscale: true }),
    { width: 960, height: 600 },
  )
  assert.deepEqual(computeZoomStep(1, { x: -120, y: 80 }, 1, 0.25, 8), { scale: 2, offset: { x: -240, y: 160 } })

  const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 1048 },
    clientHeight: { configurable: true, get: () => 648 },
  })

  try {
    await withMountedRoot(
      e(ZoomPanStage, {
        intrinsicSize: { width: 400, height: 250 },
        allowUpscale: true,
        fitPadding: 24,
        showControls: true,
        wheelStep: 0.5,
        children: e('div', { className: 'vector-child' }),
      }),
      async ({ host }) => {
        const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
        assert.ok(plane.classList.contains('helmx-zoom-plane-sized'))
        assert.equal(plane.style.width, '960px')
        assert.equal(plane.style.height, '600px')
        assert.equal(plane.style.left, '44px')
        assert.equal(plane.style.top, '24px')
        assert.equal(plane.style.transform, 'translate(0px, 0px)')

        const zoomInBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!
        await actClick(zoomInBtn)
        await actClick(zoomInBtn)
        assert.ok(host.textContent?.includes('200%'))
        assert.equal(plane.style.width, '1920px')
        assert.equal(plane.style.height, '1200px')
        assert.equal(plane.style.left, '-436px')
        assert.equal(plane.style.top, '-276px')
        assert.equal(plane.style.transform, 'translate(0px, 0px)')
      },
    )
  } finally {
    if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
  }
})

test('ZoomPanStage container-scoped keyboard zoom & arrow pan: zero global listener, IME guards', async () => {
  await withMountedRoot(
    e(ZoomPanStage, {
      enableKeyboardShortcuts: true,
      showControls: true,
      wheelStep: 0.5,
      'aria-label': 'Mermaid diagram stage',
      children: e('div', { className: 'kbd-child' }, 'content'),
    }),
    async ({ host }) => {
      const stage = host.querySelector<HTMLDivElement>('.helmx-zoom-stage')!
      const plane = host.querySelector<HTMLDivElement>('.helmx-zoom-plane')!
      const readScale = () => host.querySelector('.helmx-zoom-controls .tabular-nums')?.textContent ?? ''

      assert.equal(stage.tabIndex, 0)
      assert.equal(stage.getAttribute('role'), 'region')
      assert.equal(stage.getAttribute('aria-label'), 'Mermaid diagram stage')
      assert.ok(readScale() === '100%')

      await actKey(window, '+')
      await actKey(window, 'ArrowRight')
      assert.ok(readScale() === '100%')
      assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

      await actRender(() => stage.focus())
      const fire = async (key: string, init: KeyboardEventInit = {}) => {
        const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
        await actEvent(stage, ev)
        return ev
      }

      const ctrlEq = await fire('=', { ctrlKey: true })
      await fire('+', { metaKey: true })
      await fire('+', { altKey: true })
      const imePlus = await fire('+', { isComposing: true })
      const shiftArrow = await fire('ArrowRight', { shiftKey: true })
      const prevented = new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true })
      prevented.preventDefault()
      await actEvent(stage, prevented)
      assert.ok(readScale() === '100%')
      assert.equal(ctrlEq.defaultPrevented, false)
      assert.equal(imePlus.defaultPrevented, false)
      assert.equal(shiftArrow.defaultPrevented, false)

      assert.equal((await fire('+')).defaultPrevented, true)
      assert.ok(readScale() === '150%')
      assert.equal((await fire('-')).defaultPrevented, true)
      assert.ok(readScale() === '100%')

      assert.equal((await fire('ArrowRight')).defaultPrevented, true)
      assert.equal((await fire('ArrowDown')).defaultPrevented, true)
      assert.equal(plane.style.transform, 'translate(-40px, -40px) scale(1)')

      await fire('ArrowLeft')
      await fire('ArrowUp')
      assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')

      await fire('=')
      await fire('ArrowRight')
      assert.ok(readScale() === '150%')
      assert.equal((await fire('0')).defaultPrevented, true)
      assert.ok(readScale() === '100%')
      assert.equal(plane.style.transform, 'translate(0px, 0px) scale(1)')
    },
  )
})
