export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

export type WindowCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
export type WindowResizeEdge = 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw'

export const WINDOW_DIMENSIONS = {
  sm: { width: 440, height: 380 },
  md: { width: 600, height: 520 },
  lg: { width: 960, height: 660 },
  fullscreen: { width: 960, height: 660 },
} as const

const WINDOW_MARGIN = 12
export const WINDOW_SHELF_HEIGHT = 34
const MIN_WIDTH = 340
const MIN_HEIGHT = 220

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)

export function readWindowBounds(top: number, hasShelf = false): WindowRect {
  const doc = document.documentElement
  const width = doc.clientWidth || window.innerWidth
  const height = doc.clientHeight || window.innerHeight
  return { x: WINDOW_MARGIN, y: top + WINDOW_MARGIN, width: Math.max(1, width - WINDOW_MARGIN * 2), height: Math.max(1, height - top - WINDOW_MARGIN * 2 - (hasShelf ? WINDOW_SHELF_HEIGHT : 0)) }
}

export function clampWindowRect(rect: WindowRect, bounds: WindowRect): WindowRect {
  const width = clamp(rect.width, Math.min(MIN_WIDTH, bounds.width), bounds.width)
  const height = clamp(rect.height, Math.min(MIN_HEIGHT, bounds.height), bounds.height)
  return {
    x: clamp(rect.x, bounds.x, bounds.x + bounds.width - width),
    y: clamp(rect.y, bounds.y, bounds.y + bounds.height - height),
    width,
    height,
  }
}

export function centeredWindowRect(width: number, height: number, bounds: WindowRect): WindowRect {
  return clampWindowRect({ x: bounds.x + (bounds.width - width) / 2, y: bounds.y + (bounds.height - height) / 2, width, height }, bounds)
}

export function resizeWindowRect(rect: WindowRect, edge: WindowResizeEdge, dx: number, dy: number, bounds: WindowRect): WindowRect {
  const right = rect.x + rect.width
  const bottom = rect.y + rect.height
  const minWidth = Math.min(MIN_WIDTH, bounds.width)
  const minHeight = Math.min(MIN_HEIGHT, bounds.height)
  const x = edge.includes('w') ? clamp(rect.x + dx, bounds.x, right - minWidth) : rect.x
  const y = edge.includes('n') ? clamp(rect.y + dy, bounds.y, bottom - minHeight) : rect.y
  const maxRight = bounds.x + bounds.width
  const maxBottom = bounds.y + bounds.height
  const nextRight = edge.includes('e') ? clamp(right + dx, x + minWidth, maxRight) : right
  const nextBottom = edge.includes('s') ? clamp(bottom + dy, y + minHeight, maxBottom) : bottom
  return { x, y, width: nextRight - x, height: nextBottom - y }
}

export function cornerWindowRect(corner: WindowCorner, bounds: WindowRect): WindowRect {
  const width = Math.min(320, bounds.width)
  const height = Math.min(190, bounds.height)
  return {
    x: corner.endsWith('left') ? bounds.x : bounds.x + bounds.width - width,
    y: corner.startsWith('top') ? bounds.y : bounds.y + bounds.height - height,
    width,
    height,
  }
}

export function nearestWindowCorner(rect: WindowRect, bounds: WindowRect): WindowCorner {
  const vertical = rect.y + rect.height / 2 < bounds.y + bounds.height / 2 ? 'top' : 'bottom'
  const horizontal = rect.x + rect.width / 2 < bounds.x + bounds.width / 2 ? 'left' : 'right'
  return `${vertical}-${horizontal}`
}
