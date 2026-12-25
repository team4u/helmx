import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { presentation, safeCss } from './css.ts'
import { check, VisualError, words } from './policy.ts'

export type Format = 'visual' | 'svg'
export interface CardSource { language: Format; code: string }
export interface CleanCard {
  language: Format
  markup: string
  title: string
  size?: { width: number; height: number }
}
export const MAX_SOURCE = 48 * 1024
const svgNS = 'http://www.w3.org/2000/svg'
const htmlTags = words(`div span article section aside header footer main figure figcaption p h1 h2 h3 h4 h5 h6 strong b em
  i small s del ins u sub sup mark code pre kbd samp var blockquote cite q time abbr br hr wbr bdi bdo
  details summary ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td progress meter style`)
const voidTags = words('br hr wbr col')
const svgTags = words(`svg title desc g defs style path rect circle ellipse line polyline polygon text tspan
  linearGradient radialGradient stop`)
const common = words('class role aria-label aria-hidden aria-labelledby aria-describedby lang dir')
const geometry = words('x y cx cy r rx ry x1 x2 y1 y2 fx fy fr dx dy width height offset textLength pathLength')
const svgAttrs = words(`preserveAspectRatio gradientUnits spreadMethod lengthAdjust`)
const htmlAttrs = words('title datetime scope')
const numberPattern = /[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?/g

function escape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function svgSize(attrs: Map<string, string>) {
  const box = attrs.get('viewBox')
  if (box === undefined) {
    const w = attrs.get('width') ?? '', h = attrs.get('height') ?? ''
    check([w, h].every((v) => /^\d+(?:\.\d+)?(?:px)?$/.test(v)), 'svg')
    attrs.set('viewBox', `0 0 ${parseFloat(w)} ${parseFloat(h)}`)
  }
  const values = attrs.get('viewBox')!.trim().split(/[\s,]+/).map(Number)
  const [, , width, height] = values
  check(values.length === 4 && values.every((v) => Math.abs(v) <= 16_384) && width && height && width >= 1 && height >= 1, 'svg')
  return { width, height }
}

/** No browser parser ever sees the source. Emit only literal allowlisted names, quoted attributes and escaped text. */
function sanitize({ language, code }: CardSource): CleanCard {
  check(code.length <= MAX_SOURCE && new TextEncoder().encode(code).length <= MAX_SOURCE, 'size')
  check((code.match(/</g)?.length ?? 0) <= 1800 && (code.match(/=/g)?.length ?? 0) <= 3500, 'complexity')
  check(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(code), 'syntax')
  // The HTML fragment algorithm silently discards document wrappers and their attributes.
  check(!/<(?:html|head|body)(?=[\s/>])/i.test(code), 'syntax')
  const fragment = parseFragment(code, { sourceCodeLocationInfo: true, onParseError: () => { throw new VisualError('syntax') } })
  const roots = fragment.childNodes.filter((n) => 'tagName' in n || ('value' in n && n.value.trim()))
  check(roots.some((n) => 'tagName' in n && n.tagName !== 'style'), 'syntax')
  if (language === 'svg') check(roots.length === 1 && roots[0]?.nodeName === 'svg', 'svg')
  let title = ''
  let size: CleanCard['size']
  let nodes = 0, coordinates = 0, styles = 0
  function count(depth: number) {
    check(++nodes <= 1200 && depth <= 24, 'complexity')
  }
  function render(node: Tree.ChildNode, depth: number, inSvg: boolean): string {
    count(depth)
    if ('value' in node) {
      title ||= node.value.trim()
      return escape(node.value)
    }
    if ('data' in node) return ''
    check('tagName' in node, 'syntax')
    const tag = node.tagName
    const svg = node.namespaceURI === svgNS
    check((svg ? svgTags : htmlTags).has(tag) && (!inSvg || svg), 'element', tag)
    const loc = node.sourceCodeLocation
    const selfClosed = svg && loc?.startTag && code.endsWith('/>', loc.startTag.endOffset)
    check(voidTags.has(tag) || selfClosed || loc?.endTag || (tag === 'tbody' && !loc), 'syntax', tag)
    check(node.attrs.length <= 36, 'complexity')
    const attrs = new Map<string, string>()
    for (const { name, value, prefix } of node.attrs) {
      check(!prefix && !attrs.has(name), 'attribute', name)
      check(value.length <= (name === 'd' || name === 'points' ? 12_288 : 2048), 'complexity')
      let out = value
      if (name === 'style') out = safeCss(value, 'declarationList')
      else if (name === 'id') check(/^[A-Za-z_][\w-]{0,63}$/.test(value), 'attribute', name)
      else if (tag === 'details' && name === 'open') out = ''
      else if (tag === 'details' && name === 'name') check(/^[\w-]{1,64}$/.test(value), 'attribute', name)
      else if (common.has(name)) check(value.length <= 512, 'complexity')
      else if (svg && presentation.has(name)) out = safeCss(value, 'value', name)
      else if (svg && name === 'xmlns') check(tag === 'svg' && value === svgNS, 'attribute', name)
      else if (svg && (name === 'd' || name === 'points' || name === 'transform' || name === 'gradientTransform' || name === 'viewBox' || geometry.has(name))) {
        const nums = value.match(numberPattern) ?? []
        coordinates += nums.length
        check(coordinates <= 5000 && nums.every((v) => Math.abs(Number(v)) <= 16_384), 'complexity')
        const rest = value.replace(numberPattern, '')
        if (name === 'd') check(/^[MmLlHhVvCcSsQqTtAaZz,\s]*$/.test(rest), 'svg', name)
        else if (name === 'transform' || name === 'gradientTransform') {
          check(nums.length <= 24 && /^[,\s()]*$/.test(rest.replace(/translate|rotate|scale|matrix|skew[XY]/g, '')), 'svg', name)
        } else check(/^[%,\s]*$/.test(rest.replace(/px|rem|em/g, '')), 'svg', name)
      } else if (!svg && ['colspan', 'rowspan', 'span'].includes(name)) check(/^(?:[1-9]|[12]\d|3[0-2])$/.test(value), 'attribute', name)
      else if (['meter', 'progress'].includes(tag) && ['min', 'max', 'value', 'low', 'high', 'optimum'].includes(name)) check(Number.isFinite(Number(value)), 'attribute', name)
      else check((svg ? svgAttrs : htmlAttrs).has(name), 'attribute', name)
      attrs.set(name, out)
    }
    title ||= attrs.get('aria-label')?.trim() ?? ''
    if (tag === 'svg' && !inSvg) {
      const dims = svgSize(attrs)
      if (language === 'svg') size = dims
      attrs.set('xmlns', svgNS)
    }
    const start = `<${tag}${[...attrs].map(([k, v]) => ` ${k}="${escape(v)}"`).join('')}>`
    if (voidTags.has(tag)) return start
    if (tag === 'style') {
      check(++styles <= 8 && node.childNodes.every((c) => 'value' in c), 'css')
      for (const _child of node.childNodes) count(depth + 1)
      const css = safeCss(node.childNodes.map((c) => 'value' in c ? c.value : '').join(''), 'stylesheet')
      return `${start}${css}</style>`
    }
    const content = node.childNodes.map((child) => render(child, depth + 1, svg)).join('')
    // Both parse5 and the browser consume one newline immediately after <pre>.
    const pad = tag === 'pre' && content.startsWith('\n') ? '\n' : ''
    return `${start}${pad}${content}</${tag}>`
  }
  const markup = (language === 'svg' ? roots : fragment.childNodes).map((node) => render(node, 1, false)).join('')
  return { language, markup, size, title: title.replace(/\s+/g, ' ').slice(0, 64) }
}

export function validateCard(source: CardSource): CleanCard | VisualError {
  try { return sanitize(source) } catch (error) {
    return error instanceof VisualError ? error : new VisualError('syntax')
  }
}
