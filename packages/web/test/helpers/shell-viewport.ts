import { mockMatchMedia } from './dom-harness.js'

/** Queries only match dimensions supplied by the test. */
export function createViewport() {
  let restore: (() => void) | undefined
  function set(width: number, coarse = width <= 860, height?: number) {
    restore?.()
    const originalHeight = window.innerHeight
    if (height !== undefined) Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true })
    const media = mockMatchMedia(query => {
      const max = /\(max-width:\s*(\d+)px\)/.exec(query)
      if (max) return width <= Number(max[1])
      const maxHeight = /\(max-height:\s*(\d+)px\)/.exec(query)
      if (maxHeight && height !== undefined) return height <= Number(maxHeight[1])
      const min = /\(min-width:\s*(\d+)px\)/.exec(query)
      if (min) return width >= Number(min[1])
      return coarse && query.includes('pointer: coarse')
    }, { innerWidth: width })
    restore = () => {
      media.restore()
      if (height !== undefined) Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true, writable: true })
      restore = undefined
    }
  }
  return { set, restore: () => restore?.() }
}
