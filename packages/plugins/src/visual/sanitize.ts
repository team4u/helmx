import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { presentation, safeCss } from './css.js'
import { check, limits, VisualError, words } from './policy.js'
import { inspectDrawing, type DrawingLayout } from './layout.js'
import { SvgReferences, svgTags } from './references.js'

export type Format = 'visual' | 'svg'
export interface CardSource { language: Format; code: string }
export interface CleanCard {
  language: Format
  markup: string
  title: string
  size?: { width: number; height: number }
}
export const MAX_SOURCE = limits.bytes
const svgNS = 'http://www.w3.org/2000/svg'
export const htmlTags = words(`div span article section aside header footer main figure figcaption p h1 h2 h3 h4 h5 h6 strong b em
  i small s del ins u sub sup mark code pre kbd samp var blockquote cite q time abbr br hr wbr bdi bdo
  details summary ul ol li dl dt dd table caption colgroup col thead tbody tfoot tr th td progress meter style`)
const voidTags = words('br hr wbr col')
export const common = words('class role aria-label aria-hidden aria-labelledby aria-describedby lang dir')
export const geometry = words('x y cx cy r rx ry x1 x2 y1 y2 fx fy fr dx dy width height offset textLength pathLength')
export const svgAttrs = words(`preserveAspectRatio gradientUnits spreadMethod lengthAdjust`)
export const htmlAttrs = words('title datetime scope')
export const resourceAttrs = new Map([
  ['marker', words('markerWidth markerHeight refX refY markerUnits orient')],
  ['clipPath', words('clipPathUnits')], ['mask', words('maskUnits maskContentUnits')],
  ['pattern', words('patternUnits patternContentUnits patternTransform')],
])
const numberPattern = /[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?/g

function resourceAttribute(name: string, value: string) {
  if (name === 'markerUnits') check(['strokeWidth', 'userSpaceOnUse'].includes(value), 'attribute', name, 'Use strokeWidth or userSpaceOnUse.')
  else if (name.endsWith('Units')) check(['objectBoundingBox', 'userSpaceOnUse'].includes(value), 'attribute', name, 'Use objectBoundingBox or userSpaceOnUse.')
  else if (name === 'orient') {
    check(['auto', 'auto-start-reverse'].includes(value) || (/^[+-]?(?:\d*\.)?\d+(?:deg)?$/.test(value) && Math.abs(parseFloat(value)) <= 360),
      'attribute', name, 'Use auto, auto-start-reverse or a numeric angle within 360 degrees.')
  } else if (name === 'markerWidth' || name === 'markerHeight') {
    check(/^(?:\d*\.)?\d+(?:px)?$/.test(value) && parseFloat(value) > 0 && parseFloat(value) <= limits.markerDimension,
      'attribute', name, `Use a positive marker size up to ${limits.markerDimension}.`)
  } else if (name === 'patternTransform') {
    check(/^(?:rotate|translate)\([\d+.,\s-]+\)$/.test(value) && (value.match(numberPattern) ?? []).every(v => Math.abs(Number(v)) <= limits.coordinateMagnitude),
      'attribute', name, 'Use a single rotate or translate transform on the tile.')
  } else check(/^[+-]?(?:\d*\.)?\d+%?$/.test(value) && Math.abs(parseFloat(value)) <= limits.coordinateMagnitude, 'attribute', name)
}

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
  check(values.length === 4 && values.every((v) => Math.abs(v) <= limits.coordinateMagnitude) && width && height && width >= 1 && height >= 1, 'svg')
  return { width, height }
}

// parse5 normalizes CRLF and decodes entities before css-tree sees the value.
function cssPosition(code: string, start: number, css: string, position: { offset: number }) {
  if (code.startsWith(css, start)) return (index: number) => { position.offset = start + index }
  const offsets: number[] = []
  let cursor = start
  for (let i = 0; i < css.length; i++) {
    offsets.push(cursor)
    if (code.startsWith('\r\n', cursor)) cursor++
    if (code[cursor] === '&' && css[i] !== '&') {
      const entity = /^&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.exec(code.slice(cursor))?.[0]
      if (entity) {
        if (css.codePointAt(i)! > 0xffff) { offsets.push(cursor); i++ }
        cursor += entity.length - 1
      }
    }
    cursor++
  }
  return (index: number) => { position.offset = offsets[index] ?? cursor }
}

function cardStats() {
  return { bytes: 0, nodes: 0, depth: 0, coordinates: 0, styles: 0, references: 0, expandedCost: 0 }
}

/** No browser parser ever sees the source. Emit only literal allowlisted names, quoted attributes and escaped text. */
function sanitize({ language, code }: CardSource, stats: ReturnType<typeof cardStats>, position: { offset: number }): { card: CleanCard; layout: DrawingLayout } {
  stats.bytes = new TextEncoder().encode(code).length
  if (stats.bytes > MAX_SOURCE) {
    position.offset = new TextEncoder().encodeInto(code, new Uint8Array(MAX_SOURCE)).read
    throw new VisualError('size')
  }
  let brackets = 0, equals = 0
  for (const match of code.matchAll(/[<=]/g)) {
    if (match[0] === '<') brackets++
    else equals++
    if (brackets > limits.openingBrackets || equals > limits.equalsSigns) {
      position.offset = match.index
      throw new VisualError('complexity', 'Markup length')
    }
  }
  // The HTML fragment algorithm silently discards document wrappers and their attributes.
  const invalid = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|<(?:html|head|body)(?=[\s/>])/i.exec(code)
  if (invalid) { position.offset = invalid.index; throw new VisualError('syntax') }
  const fragment = parseFragment(code, { sourceCodeLocationInfo: true, onParseError(error) {
    position.offset = error.startOffset
    throw new VisualError('syntax', error.code)
  } })
  const roots = fragment.childNodes.filter((n) => 'tagName' in n || ('value' in n && n.value.trim()))
  position.offset = roots[0]?.sourceCodeLocation?.startOffset ?? 0
  check(roots.some((n) => 'tagName' in n && n.tagName !== 'style'), 'syntax')
  if (language === 'svg') {
    if (roots[0]?.nodeName === 'svg' && roots[1]) position.offset = roots[1].sourceCodeLocation?.startOffset ?? 0
    check(roots.length === 1 && roots[0]?.nodeName === 'svg', 'svg')
  }
  const refs = new SvgReferences()
  let title = ''
  let size: CleanCard['size']
  function count(depth: number) {
    stats.depth = Math.max(stats.depth, depth)
    check(++stats.nodes <= limits.nodes && depth <= limits.depth, 'complexity', 'Tree size', `Use at most ${limits.nodes} nodes and ${limits.depth} levels.`)
  }
  function render(node: Tree.ChildNode, depth: number, inSvg: boolean): string {
    position.offset = node.sourceCodeLocation?.startOffset ?? position.offset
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
    check(voidTags.has(tag) || selfClosed || loc?.endTag || (tag === 'tbody' && !loc), 'syntax', tag, `Add a closing </${tag}> tag.`)
    if (node.attrs.length > limits.attributesPerElement) {
      position.offset = Object.values(loc?.attrs ?? {})[limits.attributesPerElement]?.startOffset ?? position.offset
      throw new VisualError('complexity', 'Attributes', `Use at most ${limits.attributesPerElement} attributes per element.`)
    }
    const attrs = new Map<string, string>()
    for (const { name, value, prefix } of node.attrs) {
      const key = prefix ? `${prefix}:${name}` : name.toLowerCase()
      const attr = loc?.attrs?.[key]
      position.offset = attr?.startOffset ?? loc?.startOffset ?? 0
      check(!prefix && !attrs.has(name), 'attribute', key, prefix === 'xlink' ? 'Use href="#id" on use without a namespace prefix.' : undefined)
      check(value.length <= (name === 'd' || name === 'points' ? 12_288 : 2048), 'complexity')
      let out = value
      if (name === 'style' || (svg && presentation.has(name))) {
        const inline = name === 'style'
        const prefixLength = inline ? /^style\s*=\s*["']?/i.exec(code.slice(position.offset, attr?.endOffset))?.[0].length ?? 0 : 0
        out = safeCss(value, inline ? 'declarationList' : 'value', {
          position: inline ? cssPosition(code, position.offset + prefixLength, value, position) : () => {},
          reference: svg ? (property, id) => refs.add(node, property, id, position.offset) : undefined,
        }, inline ? '' : name)
      } else if (name === 'id') refs.identify(node, value)
      else if (tag === 'details' && name === 'open') out = ''
      else if (tag === 'details' && name === 'name') check(/^[\w-]{1,64}$/.test(value), 'attribute', name)
      else if (common.has(name)) check(value.length <= 512, 'complexity')
      else if (svg && tag === 'use' && name === 'href') refs.add(node, name, value, position.offset)
      else if (svg && resourceAttrs.get(tag)?.has(name)) resourceAttribute(name, value)
      else if (svg && name === 'xmlns') check(tag === 'svg' && value === svgNS, 'attribute', name)
      else if (svg && (name === 'd' || name === 'points' || name === 'transform' || name === 'gradientTransform' || name === 'viewBox' || geometry.has(name))) {
        const nums = value.match(numberPattern) ?? []
        stats.coordinates += nums.length
        check(stats.coordinates <= limits.coordinates && nums.every((v) => Math.abs(Number(v)) <= limits.coordinateMagnitude), 'complexity', name)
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
    position.offset = loc?.startOffset ?? 0
    if (tag === 'use') check(attrs.has('href'), 'attribute', 'href', 'Add href="#id" referencing a shape in the same svg.')
    if (tag === 'pattern') {
      for (const dimension of ['width', 'height']) {
        position.offset = loc?.attrs?.[dimension]?.startOffset ?? loc?.startOffset ?? 0
        const value = attrs.get(dimension) ?? ''
        const min = value.endsWith('%') || attrs.get('patternUnits') === 'userSpaceOnUse' ? 1 : 0.01
        check(/^(?:\d*\.)?\d+%?$/.test(value) && parseFloat(value) >= min, 'attribute', dimension,
          'Give pattern a width and height of at least 1%, 0.01 in objectBoundingBox units or 1 in userSpaceOnUse.')
      }
    }
    title ||= attrs.get('aria-label')?.trim() ?? ''
    if (attrs.has('viewBox') || (tag === 'svg' && !inSvg)) {
      position.offset = loc?.attrs?.viewbox?.startOffset ?? loc?.startOffset ?? 0
      const dims = svgSize(attrs)
      if (tag === 'svg' && !inSvg) {
        if (language === 'svg') size = dims
        attrs.set('xmlns', svgNS)
      }
    }
    const start = `<${tag}${[...attrs].map(([k, v]) => ` ${k}="${escape(v)}"`).join('')}>`
    if (voidTags.has(tag)) return start
    if (tag === 'style') {
      check(++stats.styles <= limits.styles && node.childNodes.every((c) => 'value' in c), 'css')
      for (const child of node.childNodes) {
        position.offset = child.sourceCodeLocation?.startOffset ?? position.offset
        count(depth + 1)
      }
      const text = node.childNodes.map((c) => 'value' in c ? c.value : '').join('')
      const css = safeCss(text, 'stylesheet', { position: cssPosition(code, loc?.startTag?.endOffset ?? 0, text, position) })
      return `${start}${css}</style>`
    }
    const content = node.childNodes.map((child) => render(child, depth + 1, svg)).join('')
    // Both parse5 and the browser consume one newline immediately after <pre>.
    const pad = tag === 'pre' && content.startsWith('\n') ? '\n' : ''
    return `${start}${pad}${content}</${tag}>`
  }
  const markup = (language === 'svg' ? roots : fragment.childNodes).map((node) => render(node, 1, false)).join('')
  refs.verify(position, stats)
  const card = { language, markup, size, title: title.replace(/\s+/g, ' ').slice(0, 64) }
  return { card, layout: inspectDrawing(fragment, language) }
}

export function inspectCard(source: CardSource) {
  const stats = cardStats()
  const position = { offset: 0 }
  try {
    return { ...sanitize(source, stats, position), stats }
  } catch (error) {
    const issue = error instanceof VisualError ? error : new VisualError('syntax')
    return { card: issue.locate(source.code, position.offset), stats, layout: { warnings: [] } as DrawingLayout }
  }
}

export function validateCard(source: CardSource): CleanCard | VisualError {
  return inspectCard(source).card
}
