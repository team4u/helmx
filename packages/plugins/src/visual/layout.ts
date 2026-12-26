import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import type { Format } from './policy.js'

export interface LayoutWarning {
  code: 'small_text' | 'bar_ratio' | 'fixed_width'
  severity: 'warning'
  message: string
  suggestion: string
  line?: number
  column?: number
}
export interface DrawingLayout { warnings: LayoutWarning[]; minWidth?: number }
export const NARROW_WIDTH = 280
const labelFloor = 12

const attr = (node: Tree.Element, name: string) => node.attrs.find(a => a.name === name)?.value
const scalar = (value: string | undefined) => value && /^-?(?:\d+\.?\d*|\.\d+)(?:px)?$/.test(value) ? parseFloat(value) : undefined
const inline = (node: Tree.Element, prop: string) => attr(node, 'style')?.split(';')
  .map(pair => pair.split(':')).find(([key]) => key?.trim() === prop)?.[1]?.trim()

function warning(node: Tree.Element, code: LayoutWarning['code'], message: string, suggestion: string): LayoutWarning {
  const loc = node.sourceCodeLocation
  return { code, message, suggestion, severity: 'warning', ...(loc && { line: loc.startLine, column: loc.startCol }) }
}

type Rect = { x: number; y: number; width: number; height: number; node: Tree.Element }
type Label = { x: number; y: number; value: number; tolerance: number }

// Only compare untransformed, superimposed track/fill pairs with one percentage on their row.
function checkBars(rows: Map<string, Rect[]>, labels: Label[], warnings: LayoutWarning[]) {
  for (const row of rows.values()) {
    if (row.length !== 2 || warnings.length >= 8) continue
    const [track, fill] = row as [Rect, Rect]
    if (track.width < 30 || track.width < 3 * track.height || fill.width > track.width) continue
    const matching = labels.filter(label => Math.abs(label.y - track.y - track.height / 2) <= Math.max(6, track.height / 2) &&
      label.x >= track.x && label.x <= track.x + track.width + 56)
    if (matching.length !== 1) continue
    const label = matching[0]!
    const drawn = fill.width / track.width * 100
    if (Math.abs(drawn - label.value) <= label.tolerance + 50 / track.width) continue
    warnings.push(warning(fill.node, 'bar_ratio', `Bar spans ${drawn.toFixed(2)}% but the nearby label says ${label.value}%.`,
      `Check the denominator. For a track of ${track.width}, use width ${(track.width * label.value / 100).toFixed(2)} or derive both from one value.`))
  }
}

/** Static estimates only. CSS, transforms and font metrics need a browser to measure correctly. */
export function inspectDrawing(fragment: Tree.DocumentFragment, language: Format): DrawingLayout {
  const warnings: LayoutWarning[] = []
  let minWidth: number | undefined
  function inspectSvg(root: Tree.Element) {
    const view = attr(root, 'viewBox')?.trim().split(/[\s,]+/).map(Number)
    const width = view?.[2] ?? scalar(attr(root, 'width'))
    if (!width || width <= 0) return
    const rows = new Map<string, Rect[]>()
    const labels: Label[] = []
    let smallest: { node: Tree.Element; size: number } | undefined
    function visit(node: Tree.Element, inherited: number | undefined, transformed: boolean) {
      if (!['svg', 'g', 'text', 'rect', 'tspan'].includes(node.tagName) || (node !== root && node.tagName === 'svg')) return
      const raw = inline(node, 'font-size') ?? attr(node, 'font-size')
      const size = raw === undefined ? inherited : scalar(raw)
      const moved = transformed || !!attr(node, 'transform') || !!inline(node, 'transform')
      const x = scalar(attr(node, 'x') ?? '0'), y = scalar(attr(node, 'y') ?? '0')
      if (node.tagName === 'text' || node.tagName === 'tspan') {
        const text = node.childNodes.map(c => 'value' in c ? c.value : '').join('').trim()
        if (text && size && size > 0 && (!smallest || size < smallest.size)) smallest = { size, node }
        const percent = /^(\d{1,3})(?:\.(\d{1,6}))?\s*%$/.exec(text)
        if (!moved && percent && x !== undefined && y !== undefined) {
          labels.push({ x, y, value: parseFloat(text), tolerance: 0.5 / 10 ** (percent[2]?.length ?? 0) })
        }
      } else if (node.tagName === 'rect' && !moved && x !== undefined && y !== undefined) {
        const w = scalar(attr(node, 'width')), h = scalar(attr(node, 'height'))
        if (w !== undefined && w >= 0 && h && h > 0) {
          const key = `${x}/${y}/${h}`
          const row = rows.get(key) ?? []
          row.push({ node, x, y, width: w, height: h })
          rows.set(key, row)
        }
      }
      for (const child of node.childNodes) if ('tagName' in child) visit(child, size, moved)
    }
    visit(root, 15, false)
    if (smallest && warnings.length < 8) {
      const scaled = smallest.size * NARROW_WIDTH / width
      if (scaled < labelFloor) {
        if (language === 'svg') minWidth = Math.min(1200, Math.ceil(width * labelFloor / smallest.size))
        warnings.push(warning(smallest.node, 'small_text', `At ${NARROW_WIDTH}px, SVG text may shrink to ${scaled.toFixed(1)}px.`,
          'Stack the diagram vertically, shorten labels or move explanations into responsive HTML.'))
      }
    }
    checkBars(rows, labels, warnings)
  }
  function visitHtml(node: Tree.ChildNode) {
    if (!('tagName' in node)) return
    if (node.tagName === 'svg') { inspectSvg(node); return }
    const fixed = scalar(inline(node, 'min-width') ?? inline(node, 'width'))
    if (warnings.length < 8 && fixed && fixed > NARROW_WIDTH && inline(node, 'max-width') !== '100%') {
      warnings.push(warning(node, 'fixed_width', `Fixed width ${fixed}px exceeds ${NARROW_WIDTH}px.`, 'Prefer max-width:100% and responsive tracks.'))
    }
    for (const child of node.childNodes) visitHtml(child)
  }
  for (const child of fragment.childNodes) visitHtml(child)
  return { warnings, ...(minWidth !== undefined && { minWidth }) }
}
