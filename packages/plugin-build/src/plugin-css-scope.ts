/**
 * Build-time layered, zero-specificity CSS scoping for Helmx plugin stylesheets.
 *
 * Design rationale (synchronized host + plugin cascade contract):
 * - Host stylesheets (`packages/web/src/styles.css`) declare the explicit cascade
 *   order `@layer ui-base, ui-primitives, host-components, plugin-ui;`.
 * - Every plugin stylesheet is wrapped in `@layer plugin-ui { ... }` (keeping any
 *   leading `@charset` / `@import` statements outside per CSS spec) so plugin
 *   overrides predictably win over `host-components` without `!important` wars.
 * - Plugin UI roots (`PluginScope`, `Screen`) and Radix portal surfaces stamp
 *   `data-plugin-id="<id>"`, and plugin selectors are scoped at compile time under
 *   `:where([data-plugin-id="<id>"])` (zero specificity overhead, zero browser runtime
 *   CSS parsing cost).
 * - `@keyframes` / `@-webkit-keyframes` / `@-moz-keyframes` names and matching
 *   `animation` / `animation-name` references are prefixed per plugin so
 *   identically named animations from different plugins never collide.
 *
 * Stylesheet structure (rules, nesting, at-rules, declarations) is read from the PostCSS AST; the
 * code below is only domain policy: selector scoping/anchoring, top-level combinator detection and
 * `animation` value token rewriting. Malformed CSS makes PostCSS throw, which fails the compile
 * explicitly instead of emitting a half-scoped stylesheet.
 */
import { HelmxError } from '@helmx/protocol';
import postcss, { type AnyNode, type AtRule, type ChildNode, type Declaration, type Root, type Rule } from 'postcss';

export const PLUGIN_CSS_SCOPE_ATTR = 'data-plugin-id' as const
export const PLUGIN_LAYER_NAME = 'plugin-ui' as const

const KEYFRAMES_AT_RULES = new Set([
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
])

/** At-rules whose nested style rules stay in the plugin scope; every other at-rule (e.g. `@font-face`) passes through verbatim. */
const RECURSIVE_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'starting-style',
  'document',
  '-moz-document',
])

const ANIMATION_PROPERTIES = new Set([
  'animation',
  'animation-name',
  '-webkit-animation',
  '-webkit-animation-name',
  '-moz-animation',
  '-moz-animation-name',
])

const ANIMATION_KEYWORDS = new Set([
  'none',
  'initial',
  'inherit',
  'unset',
  'revert',
  'revert-layer',
  'infinite',
  'normal',
  'reverse',
  'alternate',
  'alternate-reverse',
  'forwards',
  'backwards',
  'both',
  'running',
  'paused',
  'ease',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'linear',
  'step-start',
  'step-end',
  'auto',
])

function isCssWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}

/** Advances from an opening quote (`"` or `'`) to the index immediately after its closing quote. */
function advancePastQuotedString(text: string, quoteStart: number): number {
  const quote = text.charAt(quoteStart)
  let i = quoteStart + 1
  const len = text.length
  while (i < len) {
    const ch = text.charAt(i)
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    i++
  }
  return len
}

/** If a CSS comment starts at `start`, returns the index immediately after `* /`; otherwise `start`. */
function advancePastComment(text: string, start: number): number {
  if (text.charAt(start) !== '/' || text.charAt(start + 1) !== '*') return start
  const end = text.indexOf('*/', start + 2)
  return end === -1 ? text.length : end + 2
}

/** Advances `start` past CSS whitespace and comments. */
function skipWhitespaceAndComments(text: string, start: number): number {
  let i = start
  const len = text.length
  while (i < len) {
    if (isCssWhitespace(text.charAt(i))) {
      i++
      continue
    }
    const afterComment = advancePastComment(text, i)
    if (afterComment !== i) {
      i = afterComment
      continue
    }
    break
  }
  return i
}

/**
 * Strips `/* ... * /` comments only outside quoted strings so patterns like
 * `[data-x="/*keep* /"]` or `content: "/*keep* /"` are preserved verbatim.
 */
function stripCssComments(text: string): string {
  if (!text.includes('/*')) return text
  let out = ''
  let i = 0
  const len = text.length
  while (i < len) {
    const ch = text.charAt(i)
    if (ch === '"' || ch === "'") {
      const next = advancePastQuotedString(text, i)
      out += text.slice(i, next)
      i = next
      continue
    }
    const afterComment = advancePastComment(text, i)
    if (afterComment !== i) {
      i = afterComment
      continue
    }
    out += ch
    i++
  }
  return out
}

function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildKeyframePrefix(pluginId: string): string {
  const slug = pluginId.replace(/[^a-zA-Z0-9-]/g, (ch) => {
    const cp = ch.codePointAt(0)
    return cp !== undefined ? `_${cp.toString(16)}_` : '_'
  })
  return `helmx-kf-${slug}-`
}

type TopLevelCombinator = ' ' | '>' | '+' | '~' | null

function advancePastEscape(text: string, slashIndex: number): number {
  const len = text.length
  if (slashIndex + 1 >= len) return len
  const hexMatch = text.slice(slashIndex + 1).match(/^[0-9a-fA-F]{1,6}[ \t\r\n\f]?/)
  if (hexMatch !== null) {
    return slashIndex + 1 + hexMatch[0].length
  }
  return slashIndex + 2
}

/**
 * Finds the first top-level CSS combinator (`' '`, `'>'`, `'+'`, or `'~'`) outside quoted strings,
 * parentheses `(...)`, square brackets `[...]`, CSS escapes, and comments.
 */
function findFirstTopLevelCombinator(selector: string): TopLevelCombinator {
  const len = selector.length
  let paren = 0
  let bracket = 0
  let i = skipWhitespaceAndComments(selector, 0)
  let sawCompound = false

  while (i < len) {
    const ch = selector.charAt(i)
    if (ch === '\\') {
      sawCompound = true
      i = advancePastEscape(selector, i)
      continue
    }
    if (ch === '"' || ch === "'") {
      sawCompound = true
      i = advancePastQuotedString(selector, i)
      continue
    }
    const afterComment = advancePastComment(selector, i)
    if (afterComment !== i) {
      i = afterComment
      continue
    }
    if (ch === '(') {
      sawCompound = true
      paren++
      i++
      continue
    }
    if (ch === '[') {
      sawCompound = true
      bracket++
      i++
      continue
    }
    if (ch === ')') {
      sawCompound = true
      // A stray closer must not drive depth negative, or a following top-level whitespace would be missed.
      if (paren > 0) paren--
      i++
      continue
    }
    if (ch === ']') {
      sawCompound = true
      if (bracket > 0) bracket--
      i++
      continue
    }
    if (paren === 0 && bracket === 0) {
      if (ch === '>' || ch === '+' || ch === '~') {
        return ch
      }
      if (isCssWhitespace(ch)) {
        const next = skipWhitespaceAndComments(selector, i)
        if (next >= len) return null
        const nextCh = selector.charAt(next)
        if (nextCh === '>' || nextCh === '+' || nextCh === '~') {
          return nextCh
        }
        if (sawCompound) {
          return ' '
        }
        i = next
        continue
      }
    }
    sawCompound = true
    i++
  }

  return null
}

const ROOT_SCOPE_SELECTOR_PATTERN = /^(:root|:host|html|body)(?=[\s>+~.:[#]|$)(.*)$/i

/** Rewrites one single selector so it matches both inline descendants and self-stamped portal roots. */
function scopeSingleSelector(rawSelector: string, scopeAttr: string): string {
  const trimmed = rawSelector.trim()
  if (trimmed === '') return ''
  // Idempotent: already scoped for data-plugin-id.
  if (trimmed.includes(`[${PLUGIN_CSS_SCOPE_ATTR}=`)) return trimmed
  // Bare leading sibling combinators (`+ .x`, `~ .x`) would match outside the plugin root if prefixed.
  if (trimmed.startsWith('+') || trimmed.startsWith('~')) return ''

  const firstCombinator = findFirstTopLevelCombinator(trimmed)
  const isSiblingCombinator = firstCombinator === '+' || firstCombinator === '~'

  // :root / :host / html / body map onto the plugin scope anchor itself so plugin
  // custom properties or base resets cannot leak to the host document.
  if (/^(:root|:host|html|body)$/i.test(trimmed)) {
    return scopeAttr
  }
  const rootPrefix = trimmed.match(ROOT_SCOPE_SELECTOR_PATTERN)
  if (rootPrefix !== null) {
    // `:root + .x` / `html ~ .x` / `body + .x` would target siblings outside the plugin root.
    if (isSiblingCombinator) return ''
    const rest = rootPrefix[2] ?? ''
    return `${scopeAttr}${rest}`
  }

  // Universal selector only matches descendants inside the plugin subtree.
  if (trimmed === '*' || /^\*(?=[\s>+~])/.test(trimmed)) {
    return `${scopeAttr} ${trimmed}`
  }

  // When the first top-level combinator is `+` or `~`, emitting a self-match variant on the
  // plugin root would match host-DOM siblings outside the plugin subtree; emit descendant-only.
  if (isSiblingCombinator) {
    return `${scopeAttr} ${trimmed}`
  }

  // Type selector at start (e.g. `button.foo`, `table td`): place `:where(...)`
  // AFTER the tag name for the self-match variant (`button:where([...]).foo`).
  const leadingTag = trimmed.match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)(.*)$/)
  if (leadingTag !== null && leadingTag[1] !== undefined) {
    const tag = leadingTag[1]
    const rest = leadingTag[2] ?? ''
    return `${scopeAttr} ${trimmed}, ${tag}${scopeAttr}${rest}`
  }

  // Class / id / attribute / pseudo selector (e.g. `.drawer`, `.card:hover`, `[data-x]`):
  // match both descendants inside PluginScope and self-stamped portal roots (DialogContent / Screen).
  return `${scopeAttr} ${trimmed}, ${scopeAttr}${trimmed}`
}

/** Splits a selector list on top-level commas (PostCSS `list.comma`: quote/paren/escape aware, trimmed parts). */
function splitSelectorList(selectorText: string): string[] {
  return postcss.list.comma(selectorText)
}

/** Scopes nested style-rule selectors that introduce sibling combinators (`& + .b`, `+ .b`, `:root + .b`). */
function scopeNestedSelectorList(
  prelude: string,
  scopeAttr: string,
): { changed: boolean; droppedAll: boolean; text: string } {
  const withoutComments = stripCssComments(prelude).trim()
  if (withoutComments === '') return { changed: false, droppedAll: false, text: prelude }

  const parts = splitSelectorList(withoutComments)
  const outParts: string[] = []
  let changed = false

  for (const part of parts) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    if (trimmed.includes(`[${PLUGIN_CSS_SCOPE_ATTR}=`)) {
      outParts.push(trimmed)
      continue
    }
    const firstCombinator = findFirstTopLevelCombinator(trimmed)
    if (trimmed.startsWith('+') || trimmed.startsWith('~')) {
      outParts.push(`${scopeAttr} & ${trimmed}`)
      changed = true
      continue
    }
    if (firstCombinator === '+' || firstCombinator === '~') {
      if (ROOT_SCOPE_SELECTOR_PATTERN.test(trimmed)) {
        changed = true
        continue
      }
      outParts.push(`${scopeAttr} ${trimmed}`)
      changed = true
      continue
    }
    outParts.push(trimmed)
  }

  if (outParts.length === 0 && changed) {
    return { changed: true, droppedAll: true, text: '' }
  }
  if (!changed) {
    return { changed: false, droppedAll: false, text: prelude }
  }
  return { changed: true, droppedAll: false, text: outParts.join(', ') }
}

function scopeSelectorList(selectorText: string, scopeAttr: string): string {
  const withoutComments = stripCssComments(selectorText).trim()
  if (withoutComments === '') return selectorText
  const scoped = splitSelectorList(withoutComments)
    .map((part) => scopeSingleSelector(part, scopeAttr))
    .filter((part) => part.length > 0)
  return scoped.join(', ')
}

function parseKeyframeName(
  atRuleName: string,
  params: string,
): { atRule: string; unquotedName: string; quote: string | null } | null {
  const match = `@${atRuleName} ${params}`.match(
    /^(@(?:-webkit-|-moz-)?keyframes)\s+(?:"([^"]+)"|'([^']+)'|([a-zA-Z_-][a-zA-Z0-9_-]*))$/i,
  )
  const atRule = match?.[1]
  if (match === null || atRule === undefined) return null
  if (match[2] !== undefined) return { atRule, unquotedName: match[2], quote: '"' }
  if (match[3] !== undefined) return { atRule, unquotedName: match[3], quote: "'" }
  const ident = match[4]
  if (ident === undefined) return null
  return { atRule, unquotedName: ident, quote: null }
}

/** Rewrites matching animation names inside an `animation` / `animation-name` declaration value. */
function rewriteAnimationValue(value: string, keyframeMap: ReadonlyMap<string, string>): string {
  let out = ''
  let i = 0
  let parenDepth = 0
  const len = value.length

  while (i < len) {
    const ch = value.charAt(i)
    const afterComment = advancePastComment(value, i)
    if (afterComment !== i) {
      out += value.slice(i, afterComment)
      i = afterComment
      continue
    }
    if (ch === '(') {
      parenDepth++
      out += ch
      i++
      continue
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--
      out += ch
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const next = advancePastQuotedString(value, i)
      const raw = value.slice(i, next)
      const inner = next > i + 1 && value.charAt(next - 1) === ch ? value.slice(i + 1, next - 1) : ''
      const renamed = keyframeMap.get(inner)
      if (parenDepth === 0 && renamed !== undefined) {
        out += `${ch}${renamed}${ch}`
      } else {
        out += raw
      }
      i = next
      continue
    }
    if (parenDepth === 0 && /[a-zA-Z_-]/.test(ch)) {
      const prev = i > 0 ? value.charAt(i - 1) : ''
      let j = i + 1
      while (j < len && /[a-zA-Z0-9_-]/.test(value.charAt(j))) j++
      const ident = value.slice(i, j)
      const next = j < len ? value.charAt(j) : ''
      // Ignore numeric units (e.g. `1s`, `200ms`), custom properties (`--x`),
      // function names (`cubic-bezier(...)`), and standard animation keywords.
      const isUnit = /[0-9.]/.test(prev)
      const isFunc = next === '('
      if (!isUnit && !isFunc && !ident.startsWith('--') && !ANIMATION_KEYWORDS.has(ident.toLowerCase())) {
        out += keyframeMap.get(ident) ?? ident
      } else {
        out += ident
      }
      i = j
      continue
    }
    out += ch
    i++
  }

  return out
}

/** Ancestors between `node` and its root, nearest first. */
function ancestors(node: ChildNode): AnyNode[] {
  const chain: AnyNode[] = []
  let current: AnyNode = node
  while (current.parent !== undefined && current.parent.type !== 'root') {
    current = current.parent as AnyNode
    chain.push(current)
  }
  return chain
}

/** True when `node` sits inside any at-rule that passes through verbatim (`@font-face`, `@keyframes`, unknown at-rules). */
function insidePassThroughAtRule(node: ChildNode): boolean {
  return ancestors(node).some((ancestor) => ancestor.type === 'atrule' && !RECURSIVE_AT_RULES.has(ancestor.name.toLowerCase()))
}

/** True when `node` is nested (directly or through at-rules) inside a style rule, i.e. uses nesting semantics. */
function hasRuleAncestor(node: ChildNode): boolean {
  return ancestors(node).some((ancestor) => ancestor.type === 'rule')
}

/**
 * Drops `node` like a source-text edit: the whitespace that preceded it stays, the following sibling keeps
 * its own leading whitespace (PostCSS's root-level removal would move ours onto it), and a statement that
 * becomes last keeps its `;` (PostCSS emits it from the container's `semicolon` flag).
 */
function removeKeepingLeadingWhitespace(node: ChildNode): void {
  const parent = node.parent
  const siblings = parent?.nodes
  const next = siblings?.[siblings.indexOf(node) + 1]
  const leading = node.raws.before ?? ''
  const nextLeading = next?.raws.before ?? ''
  node.remove()
  if (next !== undefined) next.raws.before = leading + nextLeading
  else if (parent !== undefined) parent.raws.after = leading + (parent.raws.after ?? '')
  const lastStatement = [...(parent?.nodes ?? [])].reverse().find((child) => child.type !== 'comment')
  if (parent !== undefined && lastStatement !== undefined && (lastStatement.type === 'decl' || (lastStatement.type === 'atrule' && lastStatement.nodes === undefined))) {
    parent.raws.semicolon = true
  }
}

/** Keyframe at-rules (outside pass-through at-rules) with their plugin-prefixed names. */
interface ScopedKeyframes {
  rule: AtRule;
  unquotedName: string;
  scopedName: string;
  quote: string | null;
}

function collectKeyframeRules(root: Root, kfPrefix: string): ScopedKeyframes[] {
  const collected: ScopedKeyframes[] = []
  root.walkAtRules((atRule) => {
    if (!KEYFRAMES_AT_RULES.has(atRule.name.toLowerCase()) || insidePassThroughAtRule(atRule)) return
    const parsed = parseKeyframeName(atRule.name, atRule.params)
    if (parsed === null) return
    const scopedName = parsed.unquotedName.startsWith(kfPrefix) ? parsed.unquotedName : `${kfPrefix}${parsed.unquotedName}`
    collected.push({ rule: atRule, unquotedName: parsed.unquotedName, scopedName, quote: parsed.quote })
  })
  return collected
}

/** Leading block-less `@charset` / `@import` statements (comments in between included), which must stay outside `@layer`. */
function leadingStatements(root: Root): AtRule[] {
  const leading: AtRule[] = []
  for (const node of root.nodes) {
    if (node.type === 'comment') continue
    if (node.type !== 'atrule' || node.nodes !== undefined || !/^(charset|import)$/i.test(node.name)) break
    leading.push(node)
  }
  return leading
}

/**
 * Scope a plugin's stylesheet under `@layer plugin-ui` and `:where([data-plugin-id="<pluginId>"])`,
 * while scoping plugin `@keyframes` names and matching `animation` declarations.
 * Pure, idempotent, zero-specificity-overhead, and safe for `@media`,
 * `@supports`, `@container`, `@keyframes`, `@font-face`, nested CSS rules, and portalled roots.
 */
export function scopePluginCss(css: string, pluginId: string): string {
  if (css.trim() === '' || pluginId.trim() === '') return css
  const scopeAttr = `:where([${PLUGIN_CSS_SCOPE_ATTR}="${escapeCssAttrValue(pluginId)}"])`
  const kfPrefix = buildKeyframePrefix(pluginId)
  let root: Root
  try {
    root = postcss.parse(css)
  } catch (err) {
    throw new HelmxError(
      'client_compile_failed',
      `plugin ${pluginId} stylesheet cannot be scoped: ${err instanceof Error ? err.message : String(err)}`,
      422,
      { pluginId },
    )
  }

  // Leading `@charset` / `@import` statements must stay outside `@layer` per CSS spec. Their source span and
  // the "already wrapped" shape are captured before any mutation: dropped rules change `root.nodes`.
  const leadingNodes = leadingStatements(root)
  const leadingSet = new Set<unknown>(leadingNodes)
  const leadingEnd = leadingNodes[leadingNodes.length - 1]?.source?.end?.offset ?? 0
  const significant = root.nodes.filter((node) => node.type !== 'comment' && !leadingSet.has(node))
  const wrapper = significant[0]
  const alreadyWrapped =
    significant.length === 1 &&
    wrapper !== undefined &&
    wrapper.type === 'atrule' &&
    wrapper.name.toLowerCase() === 'layer' &&
    wrapper.params === PLUGIN_LAYER_NAME

  // Keyframe names are collected first so `animation` references textually preceding the rule still rewrite.
  const keyframes = collectKeyframeRules(root, kfPrefix)
  const keyframeMap = new Map(keyframes.map((entry) => [entry.unquotedName, entry.scopedName]))

  const rules: Rule[] = []
  root.walkRules((rule) => {
    rules.push(rule)
  })
  for (const rule of rules) {
    if (rule.root() !== root || insidePassThroughAtRule(rule)) continue
    if (hasRuleAncestor(rule)) {
      // Native nesting: only selectors that introduce sibling combinators need anchoring inside the scope.
      const nested = scopeNestedSelectorList(rule.selector, scopeAttr)
      if (nested.droppedAll) {
        removeKeepingLeadingWhitespace(rule)
      } else if (nested.changed) {
        rule.selector = nested.text
        rule.raws.between = ' '
      }
      continue
    }
    const scoped = scopeSelectorList(rule.selector, scopeAttr)
    if (scoped === '') {
      removeKeepingLeadingWhitespace(rule)
      continue
    }
    rule.selector = scoped
    rule.raws.between = ' '
  }

  const declarations: Declaration[] = []
  root.walkDecls((decl) => {
    declarations.push(decl)
  })
  for (const decl of declarations) {
    if (decl.root() === root && hasRuleAncestor(decl) && !insidePassThroughAtRule(decl) && ANIMATION_PROPERTIES.has(decl.prop.toLowerCase())) {
      // Keep the source value text (trailing whitespace / comments before `;`) byte-identical: PostCSS
      // only reuses the raw value while it matches `value`, so both are rewritten together.
      const raw = decl.raws.value;
      decl.value = rewriteAnimationValue(decl.value, keyframeMap);
      decl.raws.value = { value: decl.value, raw: rewriteAnimationValue(raw?.raw ?? decl.value, keyframeMap) };
    }
  }

  for (const { rule, scopedName, quote } of keyframes) {
    rule.params = quote !== null ? `${quote}${scopedName}${quote}` : scopedName
    rule.raws.afterName = ' '
    rule.raws.between = ' '
  }

  // The rest is re-emitted from the AST (unmodified nodes keep their source text byte for byte).
  const rest = root.toString().slice(leadingEnd)
  const leading = css.slice(0, leadingEnd)
  if (rest.trim() === '') return leading
  if (alreadyWrapped) return leading + rest
  return `${leading}@layer ${PLUGIN_LAYER_NAME} {\n${rest}\n}`;
}
