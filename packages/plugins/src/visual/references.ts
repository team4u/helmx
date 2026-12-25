import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { check, limits, words } from './policy.js'

const reusable = words('path rect circle ellipse line polyline polygon g text')
const paint = { sources: new Set([...reusable, 'tspan']), targets: words('linearGradient radialGradient pattern') }
const marker = { sources: words('path line polyline polygon'), targets: words('marker') }
const graphics = new Set([...paint.sources, 'use'])
export const referenceRules = new Map([
  ['fill', paint], ['stroke', paint], ['marker-start', marker], ['marker-mid', marker], ['marker-end', marker],
  ['clip-path', { sources: graphics, targets: words('clipPath') }],
  ['mask', { sources: graphics, targets: words('mask') }],
  ['href', { sources: words('use'), targets: reusable }],
])
export const svgTags = new Set([...words('svg title desc defs style stop tspan use'), ...[...referenceRules.values()].flatMap(rule => [...rule.targets])])
const localOnly = 'Use a single local url(#id) on the SVG element or its inline style. For use, set href="#id".'
const staticOnly = 'Keep referenced shapes and definitions self-contained. Remove nested references and use solid colors.'

interface Reference {
  node: Tree.Element
  property: string
  id: string
  offset: number
}

function owner(node: Tree.Element): Tree.Element | undefined {
  for (let current: Tree.ParentNode | null = node; current && 'tagName' in current; current = current.parentNode) {
    if (current.tagName === 'svg') return current
  }
}

// Inherited paint can fan out across a group. Do not let it flow into another SVG or a use shadow tree.
function paintCopies(node: Tree.Element): number {
  let count = 1
  for (const child of node.childNodes) {
    if (!('tagName' in child)) continue
    check(child.tagName !== 'svg' && child.tagName !== 'use', 'svg', child.tagName,
      'Put url(#id) directly on the painted shapes. Use solid colors for use.', 'svg_reference_chain')
    count += paintCopies(child)
  }
  return count
}

function copies(node: Tree.Element, property: string) {
  if (property === 'fill' || property === 'stroke') return paintCopies(node)
  if (!property.startsWith('marker-')) return 1
  check(node.childNodes.every(child => !('tagName' in child) || ['title', 'desc'].includes(child.tagName)),
    'svg', property, 'Place markers directly on a path, line, polyline or polygon without nested graphics.')
  if (property !== 'marker-mid') return 1
  // Input length bounds implicit segments as well as explicit commands and points.
  const geometry = node.tagName === 'path' ? 'd' : 'points'
  return 1 + (node.attrs.find(a => a.name === geometry)?.value.length ?? 0)
}

/** Browser fragment lookup is document-wide, including HTML siblings and other inline SVGs. */
export class SvgReferences {
  private ids = new Map<string, Tree.Element>()
  private refs: Reference[] = []
  private sources = new Set<Tree.Element>()
  private costs = new Map<Tree.Element, number>()

  identify(node: Tree.Element, id: string) {
    check(/^[A-Za-z_][\w-]{0,63}$/.test(id), 'attribute', 'id', 'Start IDs with a letter or underscore and use up to 64 letters, digits, underscores or hyphens.')
    check(!this.ids.has(id), 'attribute', `id=${id}`, 'Give each element a unique ID across the card and update its references.', 'duplicate_id')
    this.ids.set(id, node)
  }

  add(node: Tree.Element, property: string, value: string, offset: number) {
    const sources = referenceRules.get(property)?.sources
    check(sources && /^#[A-Za-z_][\w-]{0,63}$/.test(value), 'attribute', property, localOnly, 'svg_reference')
    check(sources.has(node.tagName), 'attribute', property, `Put ${property} on ${[...sources].join(' or ')}.`, 'svg_reference')
    check(this.refs.length < limits.references, 'complexity', property, `Use at most ${limits.references} SVG references per card.`)
    this.refs.push({ node, property, id: value.slice(1), offset })
    this.sources.add(node)
  }

  // A resource or reusable shape may never issue another reference, even indirectly through its children.
  private cost(node: Tree.Element): number {
    const cached = this.costs.get(node)
    if (cached !== undefined) return cached
    check(!this.sources.has(node), 'svg', node.tagName, staticOnly, 'svg_reference_chain')
    let cost = 1
    for (const { name, value } of node.attrs) {
      if (name === 'd' || name === 'points') cost += value.length
    }
    for (const child of node.childNodes) {
      if ('tagName' in child) {
        check(reusable.has(child.tagName) || ['title', 'desc', 'tspan', 'stop'].includes(child.tagName), 'svg', child.tagName, staticOnly, 'svg_reference_chain')
        cost += this.cost(child)
      } else if ('value' in child) cost += child.value.length
    }
    this.costs.set(node, cost)
    return cost
  }

  verify(position: { offset: number }, stats: { references: number; expandedCost: number }) {
    stats.references = this.refs.length
    for (const { node, property, id, offset } of this.refs) {
      position.offset = offset
      const target = this.ids.get(id)
      const allowed = referenceRules.get(property)!.targets
      const svg = owner(node)
      check(target && svg && svg === owner(target) && allowed.has(target.tagName), 'svg', `${property} #${id}`,
        `Define #${id} as ${[...allowed].join(' or ')} in the same svg.`, 'svg_reference')
      for (let parent = target.parentNode; parent && 'tagName' in parent; parent = parent.parentNode) {
        check(!this.sources.has(parent), 'svg', property, staticOnly, 'svg_reference_chain')
      }
      stats.expandedCost += copies(node, property) * this.cost(target)
      check(stats.expandedCost <= limits.expandedCost, 'complexity', property, 'Simplify the referenced drawing, reduce copies or use marker-end instead of marker-mid.')
    }
  }
}
