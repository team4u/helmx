import assert from 'node:assert/strict'
import { DISCLOSURE_SCROLLING_ATTR } from '../../src/index.js'
import { makeRect } from './dom-harness.js'

export function place(el: HTMLElement, top: number, height: number) {
  el.getBoundingClientRect = () => makeRect(320, height, { top })
}

export function scroller(el: HTMLElement, top: number, height: number, scrollHeight: number, scrollTop = 0) {
  const calls: ScrollToOptions[] = []
  el.style.overflowY = 'auto'
  place(el, top, height)
  Object.defineProperties(el, {
    clientTop: { value: 0 },
    clientHeight: { value: height },
    scrollHeight: { value: scrollHeight },
    scrollTop: { writable: true, value: scrollTop },
  })
  el.scrollBy = (arg?: ScrollToOptions | number) => {
    calls.push(typeof arg === 'number' ? { top: arg } : arg ?? {})
  }
  return (delta?: number, end: Event = new Event('scrollend')) => {
    assert.deepEqual(calls, delta === undefined ? [] : [{ top: delta, behavior: 'smooth' }])
    assert.equal(el.hasAttribute(DISCLOSURE_SCROLLING_ATTR), delta !== undefined || el.scrollTop !== scrollTop)
    if (el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) {
      el.dispatchEvent(end)
      assert.ok(!el.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
    }
  }
}
