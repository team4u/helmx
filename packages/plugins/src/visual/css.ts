import { generate, parse, walk } from 'css-tree'
import { check, limits, VisualError, words } from './policy.js'
import { referenceRules } from './references.js'

export const presentation = words(`clip-rule fill-opacity fill-rule stroke-width stroke-linecap stroke-linejoin
  stroke-miterlimit stroke-opacity stroke-dasharray stroke-dashoffset vector-effect paint-order stop-color stop-opacity
  text-anchor dominant-baseline alignment-baseline baseline-shift opacity color font-size font-weight font-style
  font-family letter-spacing word-spacing text-decoration text-transform shape-rendering text-rendering`)

for (const name of referenceRules.keys()) if (name !== 'href') presentation.add(name)

export const properties = words(`animation display position inset top bottom left right z-index box-sizing overflow overflow-x overflow-y
  width height min-width max-width min-height max-height aspect-ratio inline-size block-size max-inline-size min-inline-size
  background background-color background-image background-size background-position background-repeat background-clip
  box-shadow text-shadow outline outline-color outline-offset outline-width outline-style border-collapse border-spacing
  gap row-gap column-gap grid grid-template grid-template-columns grid-template-rows grid-template-areas grid-auto-flow
  grid-auto-columns grid-auto-rows grid-column grid-row grid-column-start grid-column-end grid-row-start grid-row-end grid-area
  flex flex-basis flex-direction flex-flow flex-grow flex-shrink flex-wrap align-items align-self align-content justify-items
  justify-self justify-content place-items place-content place-self order vertical-align table-layout white-space text-align
  text-wrap text-overflow text-underline-offset overflow-wrap word-break line-height font font-variant font-variant-numeric
  font-stretch font-feature-settings transform transform-origin translate rotate scale object-fit list-style-type
  list-style-position visibility isolation content margin margin-block margin-inline padding padding-block padding-inline`)
for (const side of ['top', 'right', 'bottom', 'left', 'inline-start', 'inline-end', 'block-start', 'block-end']) {
  properties.add(`margin-${side}`).add(`padding-${side}`)
}
for (const side of ['', '-top', '-right', '-bottom', '-left', '-inline', '-block']) {
  for (const kind of ['', '-color', '-width', '-style']) properties.add(`border${side}${kind}`)
}
for (const corner of ['', '-top-left', '-top-right', '-bottom-left', '-bottom-right']) properties.add(`border${corner}-radius`)

export const functions = words(`rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark var calc min max clamp
  linear-gradient radial-gradient conic-gradient minmax repeat fit-content translate translatex translatey
  scale scalex scaley rotate skew skewx skewy matrix`)
const nodes = words(`StyleSheet Rule SelectorList Selector ClassSelector IdSelector TypeSelector Combinator
  PseudoClassSelector PseudoElementSelector AnPlusB Nth Atrule AtrulePrelude MediaQueryList MediaQuery Condition Feature
  Block DeclarationList Declaration Value Identifier Dimension Percentage Number Hash String Operator Function Parentheses
  Url WhiteSpace Comment`)
export const units = words('px em rem ch ex vw fr deg rad turn pt')
const custom = /^--[a-zA-Z][\w-]{0,39}$/

function boundedRepeat(value: string): boolean {
  if (/^repeat\((?:[1-9]|1\d|2[0-4]),/i.test(value)) return true
  // Auto-repeat can allocate millions of tracks for a tiny minimum in a very wide grid.
  const match = /^repeat\(auto-(?:fit|fill),minmax\((.+),1fr\)\)$/i.exec(value)
  const min = match?.[1]?.replace(/^min\(100%,(.+)\)$/, '$1').replace(/^min\((.+),100%\)$/, '$1')
  return !!min && /^(?:[1-9]\d{1,2}px|[1-9]\d?r?em)$/.test(min)
}

interface CssContext {
  position(offset: number): void
  reference?(property: string, value: string): void
}

function checkReferenceValue(name: string, value: string) {
  if (referenceRules.has(name) && name !== 'fill' && name !== 'stroke') {
    check(value === 'none' || value.startsWith('url('), 'css', name, 'Use none or a single url(#id) pointing to the matching SVG definition.')
  }
}

/** Parse and emit a closed CSS subset. No raw nodes, escapes, network primitives or unbounded substitutions. */
export function safeCss(source: string, context: 'stylesheet' | 'declarationList' | 'value', ctx: CssContext, attr = ''): string {
  check(source.length <= limits.cssLength, 'complexity', 'CSS length')
  let depth = 0
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!
    if (/[\\<&\u0000]/.test(c)) { ctx.position(i); throw new VisualError('css') }
    if (c === '(' || c === '{') {
      if (++depth > limits.cssDepth) { ctx.position(i); throw new VisualError('complexity', 'CSS nesting') }
    }
    if (c === ')' || c === '}') {
      if (--depth < 0) { ctx.position(i); throw new VisualError('css', c) }
    }
  }
  if (depth !== 0) { ctx.position(source.length); throw new VisualError('css', 'Unclosed block or function') }
  let ast
  try {
    ast = parse(source, { context, positions: true, parseCustomProperty: true, onParseError: error => { throw error } })
  } catch (error) {
    if (error instanceof Error && 'offset' in error && typeof error.offset === 'number') ctx.position(error.offset)
    throw new VisualError('css', 'Invalid syntax')
  }
  const reference = referenceRules.has(attr) ? generate(ast) : undefined
  if (reference !== undefined) checkReferenceValue(attr, reference)
  let count = 0
  walk(ast, function (node) {
    ctx.position(node.loc?.start.offset ?? 0)
    check(++count <= limits.cssNodes, 'complexity')
    check(nodes.has(node.type), 'css', node.type)
    const prop = this.declaration?.property ?? attr
    switch (node.type) {
      case 'Atrule':
        check(node.name === 'media' && node.block && node.prelude && /^\((?:min|max)-width:\d{1,4}(?:px|em|rem)\)$/.test(generate(node.prelude)), 'css', `@${node.name}`)
        break
      case 'Rule': check(!this.rule, 'css'); break
      case 'Selector':
        check(node.children.size <= 12 && node.children.filter((n) => n.type === 'Combinator').size <= 4, 'complexity')
        break
      case 'Combinator': check([' ', '>', '+'].includes(node.name), 'css'); break
      case 'PseudoClassSelector': case 'PseudoElementSelector':
        check(/^::?(?:before|after|first-child|last-child|only-child|root|nth-child\((?:odd|even|\d{1,3})\))$/.test(generate(node)), 'css', node.name)
        break
      case 'Declaration': {
        const name = node.property
        check(properties.has(name) || presentation.has(name) || custom.test(name), 'css', name)
        const value = generate(node.value)
        checkReferenceValue(name, value)
        check(value.length <= 768, 'complexity')
        if (name === 'animation') check(/^(?:fade-in|rise-in) (?:[1-9]\d?|[1-5]\d{2})ms(?: ease-out)?$/.test(value), 'css', name)
        if (name === 'position') check(/^(?:relative|absolute|static)$/.test(value), 'css', name)
        if (name === 'content') check(/^"[^"\\]{0,80}"$/.test(value), 'css', name)
        if (name.endsWith('shadow')) check(value.length <= 120, 'complexity')
        if (name.startsWith('grid')) check(value.length <= 240 && (value.match(/repeat\(/gi)?.length ?? 0) <= 1, 'complexity')
        if (name.startsWith('--')) check(value.length <= 96 && !/[*/]/.test(value), 'complexity')
        break
      }
      case 'Function': {
        const name = node.name.toLowerCase()
        check(functions.has(name), 'css', name)
        if (name === 'var') {
          const variable = node.children.first
          check(variable?.type === 'Identifier' && custom.test(variable.name), 'css', name)
          // A single alias has constant output size. Concatenating aliases can expand exponentially.
          if (prop.startsWith('--')) check(this.declaration && generate(this.declaration.value) === `var(${variable.name})`, 'css', name)
        }
        // Grid line numbers allocate implicit tracks. Only literal positions have a predictable bound.
        check(!/^grid-(?:area|row|column)(?:-start|-end)?$/.test(prop), 'complexity', prop, 'Use literal grid lines between -64 and 64.')
        if (['calc', 'min', 'max', 'clamp'].includes(name)) check(!/[*/]/.test(generate(node)), 'complexity')
        if (name === 'repeat') check(prop.startsWith('grid') && boundedRepeat(generate(node)), 'complexity')
        break
      }
      case 'Identifier':
        // Context paint would let a marker reuse a resource without a counted local URL.
        check(!/^context-(?:fill|stroke)$/i.test(node.name), 'css', node.name, 'Use a solid color or a theme variable inside markers.')
        break
      case 'Url':
        // Stylesheets can match arbitrary elements across SVG boundaries, including the target itself.
        check(ctx.reference && generate(this.declaration?.value ?? ast) === generate(node), 'css', 'url',
          'Place a single url(#id) on the SVG element or its inline style. Remove URLs from stylesheets and variables.')
        ctx.reference(prop, node.value)
        break
      case 'Number': case 'Percentage': case 'Dimension': {
        if (node.type === 'Dimension') check(units.has(node.unit.toLowerCase()) || (prop === 'animation' && node.unit === 'ms'), 'css', node.unit)
        const limit = node.type === 'Number' && prop.startsWith('grid') ? 64
          : prop.endsWith('shadow') || (node.type === 'Dimension' && ['em', 'rem', 'vw'].includes(node.unit.toLowerCase())) ? 100 : 4096
        check(Math.abs(Number(node.value)) <= limit, 'complexity')
        break
      }
      case 'String': check(node.value.length <= 160, 'complexity'); break
      case 'Comment': throw new VisualError('css')
    }
  })
  const result = reference ?? generate(ast)
  check(!/[\\<&]/.test(result), 'css')
  return result
}
