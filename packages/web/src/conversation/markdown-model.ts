/**
 * MarkdownView heading indexing and streaming block splitting pure functions
 * (no components, no React deps).
 *
 * Block-splitting safety argument (CommonMark/GFM semantics):
 * - Split only at "blank line + non-list-continuation line": apart from link reference
 *   definitions / footnote definitions (document-level global context where a later definition
 *   can retroactively change how an earlier `[label]` renders) and raw HTML blocks (which may
 *   continue across blank lines), no CommonMark block construct survives a blank line —
 *   paragraph lazy continuation requires no blank line in between, list continuation across
 *   blanks requires indented or marker lines, and blockquote / setext / GFM tables all end at
 *   a blank line. Parsing both sides of a blank-line boundary independently is therefore
 *   equivalent to parsing the whole document;
 * - Top-level fenced code blocks are tracked line by line (a closing fence repeats the opening
 *   character and is at least as long); nothing splits inside a fence. A line whose opening info
 *   contains the fence character is not a legal opening per CommonMark (it is paragraph text),
 *   so it never enters fence tracking and cannot swallow later global definitions; when fence
 *   tracking loses credibility (non-blank text left of the content column) the whole document
 *   falls back — a prefix block that may have missed later global context is never kept;
 * - Every prefix block except the last is immune to later appends: appends only touch the
 *   document tail, and the only constructs that can retroactively change earlier rendering are
 *   global definitions and raw HTML (both gated to whole-document fallback), so a prefix block
 *   with unchanged content can safely reuse its parse result (memo hits).
 */

import type { MarkdownInlineToken, MarkdownInlineTokenTransformer } from '@helmx/plugin-client'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

type MarkdownAstNode = {
  type?: string
  depth?: number
  value?: string
  url?: string
  alt?: string
  children?: MarkdownAstNode[]
  position?: { start?: { line?: number } }
  data?: { hProperties?: Record<string, unknown> }
}

export interface AstHeadingInfo {
  level: 1 | 2 | 3
  text: string
  /** 1-indexed start line in the parsed source string. */
  line: number
  /** 0-indexed DOM order among H1~H3 headings (matches `data-heading-index`). */
  headingIndex: number
}

export interface BlockHeadingStats {
  h1ToH3Count: number
  baseSlugs: string[]
}

/** Extract plain display text from a Markdown heading AST node (matching mdast-util-to-string semantics). */
export function extractMdastHeadingText(node: MarkdownAstNode): string {
  const parts: string[] = []
  const collect = (current: MarkdownAstNode): void => {
    if (typeof current.value === 'string' && (current.type === 'text' || current.type === 'inlineCode')) {
      parts.push(current.value)
      return
    }
    if (current.type === 'image' && typeof current.alt === 'string') {
      parts.push(current.alt)
      return
    }
    if (current.type === 'break') {
      parts.push(' ')
      return
    }
    for (const child of current.children ?? []) {
      collect(child)
    }
  }
  collect(node)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

/**
 * GitHub-compatible heading slug generator (zero dependencies, supports Unicode/CJK):
 * lowercases, strips punctuation outside letters/numbers/whitespace/hyphens/underscores,
 * and replaces whitespace with `-`. Returns `''` for punctuation-only or empty text.
 */
export function slugifyMarkdownHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s/g, '-')
}

/** Allocate the next unique heading slug in `occurrences` (GitHub `-1`, `-2`, ... disambiguation). */
export function allocateHeadingSlug(base: string, occurrences: Map<string, number>): string {
  let candidate = base
  if (occurrences.has(base)) {
    let suffix = occurrences.get(base)!
    candidate = `${base}-${suffix}`
    while (occurrences.has(candidate)) {
      suffix += 1
      candidate = `${base}-${suffix}`
    }
    occurrences.set(base, suffix + 1)
  } else {
    occurrences.set(base, 1)
  }
  if (!occurrences.has(candidate)) {
    occurrences.set(candidate, 1)
  }
  return candidate
}

/** Serialize only the prior slug counts relevant to `blockBaseSlugs` as a memo-stable string seed. */
export function encodeHeadingSlugSeed(
  occurrences: ReadonlyMap<string, number>,
  blockBaseSlugs: readonly string[],
): string {
  if (occurrences.size === 0 || blockBaseSlugs.length === 0) return ''
  const uniqueBases = new Set(blockBaseSlugs)
  const entries: string[] = []
  for (const [key, count] of occurrences.entries()) {
    let relevant = uniqueBases.has(key)
    if (!relevant) {
      for (const base of uniqueBases) {
        if (key.startsWith(`${base}-`)) {
          relevant = true
          break
        }
      }
    }
    if (relevant) {
      entries.push(`${encodeURIComponent(key)}=${count}`)
    }
  }
  return entries.join('&')
}

function decodeHeadingSlugSeed(seed: string | undefined): Map<string, number> {
  const occurrences = new Map<string, number>()
  if (seed === undefined || seed === '') return occurrences
  for (const pair of seed.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const key = decodeURIComponent(pair.slice(0, eq))
    const count = Number.parseInt(pair.slice(eq + 1), 10)
    if (key !== '' && Number.isFinite(count) && count > 0) {
      occurrences.set(key, count)
    }
  }
  return occurrences
}

export const GITHUB_ALERT_TYPES = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type GithubAlertType = (typeof GITHUB_ALERT_TYPES)[number]

const GITHUB_ALERT_TYPE_SET: ReadonlySet<string> = new Set(GITHUB_ALERT_TYPES)

export function isGithubAlertType(value: unknown): value is GithubAlertType {
  return typeof value === 'string' && GITHUB_ALERT_TYPE_SET.has(value)
}

const GITHUB_ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i
const TRAILING_NEWLINE_RE = /\r?\n$/
const BR_HTML_ONLY_RE = /^<br\s*\/?\s*>$/i
const BLOCK_BR_CONTAINERS: ReadonlySet<string> = new Set(['root', 'blockquote'])

function isBrHtmlNode(node: MarkdownAstNode | undefined): boolean {
  return (
    node !== undefined &&
    node.type === 'html' &&
    typeof node.value === 'string' &&
    BR_HTML_ONLY_RE.test(node.value.trim())
  )
}

function isSoleBrParagraph(node: MarkdownAstNode | undefined): boolean {
  return (
    node !== undefined &&
    node.type === 'paragraph' &&
    Array.isArray(node.children) &&
    node.children.length === 1 &&
    isBrHtmlNode(node.children[0])
  )
}

/**
 * Safely fold Milkdown empty-line/empty-item `<br />` placeholders and GFM table-cell `<br>`
 * line breaks without enabling `rehype-raw` or altering literal `<br />` text in normal prose.
 */
export function remarkEmptyLineBreaks() {
  return (tree: unknown): void => {
    const visit = (node: MarkdownAstNode, inTableCell: boolean): void => {
      if (!Array.isArray(node.children)) return

      if (node.type === 'listItem') {
        if (node.children.length === 1) {
          const sole = node.children[0]
          if (isBrHtmlNode(sole)) {
            node.children = []
            return
          }
          if (isSoleBrParagraph(sole)) {
            sole!.children = []
            return
          }
        }
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i]!
          if (isBrHtmlNode(child)) {
            node.children[i] = { type: 'paragraph', children: [{ type: 'break' }] }
          } else if (isSoleBrParagraph(child)) {
            child.children = [{ type: 'break' }]
          } else {
            visit(child, false)
          }
        }
        return
      }

      if (BLOCK_BR_CONTAINERS.has(node.type ?? '')) {
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i]!
          if (isBrHtmlNode(child)) {
            node.children[i] = { type: 'paragraph', children: [{ type: 'break' }] }
          } else if (isSoleBrParagraph(child)) {
            child.children = [{ type: 'break' }]
          } else {
            visit(child, false)
          }
        }
        return
      }

      if (node.type === 'tableCell') {
        if (node.children.length === 1 && isBrHtmlNode(node.children[0])) {
          node.children = []
          return
        }
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i]!
          if (isBrHtmlNode(child)) {
            node.children[i] = { type: 'break' }
          } else {
            visit(child, true)
          }
        }
        return
      }

      if (inTableCell) {
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i]!
          if (isBrHtmlNode(child)) {
            node.children[i] = { type: 'break' }
          } else {
            visit(child, true)
          }
        }
        return
      }

      for (const child of node.children) visit(child, false)
    }

    visit(tree as MarkdownAstNode, false)
  }
}

/**
 * Annotate GitHub-style alert blockquotes (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`,
 * `> [!WARNING]`, `> [!CAUTION]`) with `data-alert` and strip the leading marker line.
 * Runs after `remarkGfm` and before `remarkBreaks` so single-line break conversion never
 * inserts a leading `<br>` at the start of the alert body.
 */
export function remarkGithubAlerts() {
  return (tree: unknown): void => {
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'blockquote' && Array.isArray(node.children) && node.children.length > 0) {
        const firstChild = node.children[0]
        if (
          firstChild !== undefined &&
          firstChild.type === 'paragraph' &&
          Array.isArray(firstChild.children) &&
          firstChild.children.length > 0
        ) {
          const firstInline = firstChild.children[0]
          if (firstInline !== undefined && firstInline.type === 'text' && typeof firstInline.value === 'string') {
            const match = GITHUB_ALERT_MARKER_RE.exec(firstInline.value)
            if (match !== null) {
              const remainder = firstInline.value.slice(match[0].length)
              const consumedNewline = TRAILING_NEWLINE_RE.test(match[0])
              const secondInline = firstChild.children[1]
              const hasSameLineInlineSibling =
                remainder === '' &&
                !consumedNewline &&
                secondInline !== undefined &&
                secondInline.type !== 'break'

              if (!hasSameLineInlineSibling) {
                const alertType = match[1]!.toLowerCase() as GithubAlertType
                if (remainder.length > 0) {
                  firstInline.value = remainder
                } else {
                  const removeCount = !consumedNewline && secondInline?.type === 'break' ? 2 : 1
                  firstChild.children.splice(0, removeCount)
                  if (firstChild.children.length === 0) {
                    node.children.shift()
                  }
                }
                node.data ??= {}
                node.data.hProperties = {
                  ...node.data.hProperties,
                  'data-alert': alertType,
                }
              }
            }
          }
        }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

export interface HeadingIndicesOptions {
  /** Count of H1~H3 that appeared before this block (keeps numbering continuous across blocks during chunked rendering, matching whole-document rendering). */
  offset?: number
}

/** Add in-document location indexes to H1~H3 headings in the same order as outline-model (optional start offset). */
export function remarkHeadingIndices(options?: HeadingIndicesOptions) {
  const offset = options?.offset ?? 0
  return (tree: unknown): void => {
    let headingIndex = offset
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'heading' && node.depth !== undefined && node.depth <= 3) {
        node.data ??= {}
        node.data.hProperties = {
          ...node.data.hProperties,
          'data-heading-index': headingIndex,
        }
        headingIndex += 1
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

export interface HeadingSlugsOptions {
  /** Encoded prior heading slug occurrence counts from preceding streaming blocks. */
  slugSeed?: string
}

/**
 * Generic inline display marker convention (see `MarkdownInlineTokenPlugin` in @helmx/plugin-client): a remark
 * plugin rewrites a literal into a `link` whose url/text stay the raw literal and whose hProperties carry the
 * adapter kind + id; MarkdownView turns every marked link into a `MarkdownInlineToken` for the adapter's renderer
 * (or an ordinary link when no renderer is supplied).
 */
export const MARKDOWN_INLINE_TOKEN_KIND_ATTR = 'data-helmx-inline-kind' as const
export const MARKDOWN_INLINE_TOKEN_ID_ATTR = 'data-helmx-inline-id' as const

/** Read a generic marker (react-markdown passes marker hProperties through as `a` props); `null` when the link is not one. */
export function markInlineToken(props: Record<string, unknown>, href: string | undefined): MarkdownInlineToken | null {
  const kind = props[MARKDOWN_INLINE_TOKEN_KIND_ATTR]
  const id = props[MARKDOWN_INLINE_TOKEN_ID_ATTR]
  if (typeof kind !== 'string' || typeof id !== 'string') return null
  return { kind, id, raw: typeof href === 'string' ? href : '' }
}

/** `MarkdownInlineToken.kind` of the `/skill:<id>` adapter used by TimelineHumanMessage. */
export const SKILL_INVOCATION_TOKEN_KIND = 'skill-invocation' as const

const SKILL_INVOCATION_TOKEN_RE = /(?:^|\s)\/skill:([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?=$|\s)/

/**
 * Skill adapter: mark the leading run of `/skill:<id>` tokens of a human message as inline display tokens
 * (generic markers, rendered by TimelineHumanMessage). Only the contiguous run that opens the document is
 * touched — a `/skill:` later in the body, a malformed id, or a token inside code / links stays literal text
 * so the Markdown mirrors exactly what the kernel inlined for this turn.
 *
 * The kernel parser is plain-text based and treats a blank line as whitespace, so the run continues across
 * paragraph boundaries: a paragraph whose children are all markers (plus whitespace) is "fully consumed" and
 * the next block is examined too; the first non-paragraph block or paragraph that keeps prose ends the run.
 * Paragraph structure is preserved (chips are never merged across the user's blank line). Must run before
 * `remarkBreaks` so a newline between two tokens is still inside one text node. Pure whitespace between two
 * consecutive tokens is dropped (the gap is CSS); whitespace after the last token is kept because it separates
 * the chip from the following prose.
 */
export function remarkLeadingSkillInvocations(): MarkdownInlineTokenTransformer {
  return (tree: unknown): void => {
    const root = tree as MarkdownAstNode
    let inLeadingRun = true
    for (const block of root.children ?? []) {
      if (!inLeadingRun) return
      // A heading / list / code block… ends the leading run: it and every later block stay verbatim.
      if (block.type !== 'paragraph' || !Array.isArray(block.children)) return
      const next: MarkdownAstNode[] = []
      for (const node of block.children as MarkdownAstNode[]) {
        if (!inLeadingRun) {
          next.push(node)
          continue
        }
        // Inline markup (emphasis / inlineCode / link / image…) is prose: it ends the leading run.
        if (node.type !== 'text' || typeof node.value !== 'string') {
          inLeadingRun = false
          next.push(node)
          continue
        }
        let rest = node.value
        for (;;) {
          const match = SKILL_INVOCATION_TOKEN_RE.exec(rest)
          const before = rest.slice(0, match?.index ?? rest.length)
          const whitespaceOnly = before.trim() === ''
          if (match === null) {
            // Trailing whitespace may be followed by a chip in the next node / paragraph: the run stays open and the
            // whitespace is kept for the "fully consumed" check below. Prose ends the leading run (everything from
            // this text on stays verbatim).
            if (!whitespaceOnly) inLeadingRun = false
            break
          }
          // First non-whitespace prose ends the leading run: this text (and every later node) stays verbatim.
          if (!whitespaceOnly) {
            inLeadingRun = false
            break
          }
          const id = match[1]!
          const token = `/skill:${id}`
          // Whitespace between two chips is dropped (CSS owns the gap); whitespace after the last chip is kept as
          // the separator before the following prose node (it never reaches here as `before` once the run ended).
          if (before !== '' && next[next.length - 1]?.type !== 'link') {
            next.push({ type: 'text', value: before })
          }
          next.push({
            type: 'link',
            url: token,
            data: {
              hProperties: {
                [MARKDOWN_INLINE_TOKEN_KIND_ATTR]: SKILL_INVOCATION_TOKEN_KIND,
                [MARKDOWN_INLINE_TOKEN_ID_ATTR]: id,
              },
            },
            children: [{ type: 'text', value: token }],
          })
          rest = rest.slice(match.index + match[0].length)
        }
        if (rest !== '') next.push({ type: 'text', value: rest })
      }
      // A paragraph left with nothing but markers (and whitespace) is fully consumed: drop the whitespace and keep
      // the run open across the blank line (the paragraph itself stays, so the line break the user typed still renders).
      const fullyConsumed =
        inLeadingRun &&
        next.length > 0 &&
        next.every((node) => node.type === 'link' || (node.type === 'text' && typeof node.value === 'string' && node.value.trim() === ''))
      block.children = fullyConsumed ? next.filter((node) => node.type === 'link') : next
      if (!fullyConsumed) inLeadingRun = false
    }
  }
}

/**
 * Attach deterministic GitHub-compatible `id` slugs to all H1~H6 headings so
 * in-document `#section` anchor links resolve cleanly inside `.msg-ai-body`.
 */
export function remarkHeadingSlugs(options?: HeadingSlugsOptions) {
  const seed = options?.slugSeed
  return (tree: unknown): void => {
    const occurrences = decodeHeadingSlugSeed(seed)
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'heading' && node.depth !== undefined && node.depth >= 1 && node.depth <= 6) {
        const base = slugifyMarkdownHeading(extractMdastHeadingText(node))
        if (base !== '') {
          const slug = allocateHeadingSlug(base, occurrences)
          node.data ??= {}
          node.data.hProperties = {
            ...node.data.hProperties,
            id: slug,
          }
        }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

let astProcessor: ReturnType<typeof createMarkdownAstProcessor> | null = null
const AST_HEADING_CACHE_LIMIT = 256
const astHeadingCache = new Map<string, ReadonlyArray<AstHeadingInfo>>()

function createMarkdownAstProcessor() {
  // Same parser family as react-markdown (remark-parse + remark-gfm), read-only, no side effects
  return unified().use(remarkParse).use(remarkGfm)
}

function parseMarkdownAst(source: string): MarkdownAstNode {
  const processor = (astProcessor ??= createMarkdownAstProcessor())
  return processor.runSync(processor.parse(source)) as unknown as MarkdownAstNode
}

/**
 * Extract all H1~H3 headings from a Markdown source via the real AST (ATX, Setext,
 * blockquote/list-nested headings; fenced and indented code blocks skipped).
 * Guarantees 1:1 index alignment with `remarkHeadingIndices`.
 */
export function extractAstHeadingsUpToH3(source: string): ReadonlyArray<AstHeadingInfo> {
  if (source === '') return []
  const cached = astHeadingCache.get(source)
  if (cached !== undefined) return cached

  const tree = parseMarkdownAst(source)
  const out: AstHeadingInfo[] = []
  let headingIndex = 0
  const visit = (node: MarkdownAstNode): void => {
    if (node.type === 'heading' && node.depth !== undefined && node.depth >= 1 && node.depth <= 3) {
      const text = extractMdastHeadingText(node)
      const line = node.position?.start?.line ?? 1
      out.push({
        level: node.depth as 1 | 2 | 3,
        text,
        line,
        headingIndex,
      })
      headingIndex += 1
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)

  if (astHeadingCache.size >= AST_HEADING_CACHE_LIMIT) {
    const oldest = astHeadingCache.keys().next().value
    if (oldest !== undefined) astHeadingCache.delete(oldest)
  }
  astHeadingCache.set(source, out)
  return out
}

/**
 * Extract heading count (H1~H3) and raw H1~H6 base slugs for a single streaming block
 * in one AST pass so chunked rendering stays byte-for-byte identical to whole-document rendering.
 */
export function extractBlockHeadingStats(source: string): BlockHeadingStats {
  if (source === '') return { h1ToH3Count: 0, baseSlugs: [] }
  const tree = parseMarkdownAst(source)
  let h1ToH3Count = 0
  const baseSlugs: string[] = []
  const visit = (node: MarkdownAstNode): void => {
    if (node.type === 'heading' && node.depth !== undefined && node.depth >= 1 && node.depth <= 6) {
      if (node.depth <= 3) h1ToH3Count += 1
      const base = slugifyMarkdownHeading(extractMdastHeadingText(node))
      if (base !== '') baseSlugs.push(base)
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
  return { h1ToH3Count, baseSlugs }
}

/**
 * Count H1~H3 headings in a Markdown source (ATX and setext, counted at any container nesting
 * like blockquotes / lists; hash lines inside fenced or indented code blocks are literal content
 * and not counted). The count comes from the real AST, not a regex, matching the heading set
 * remarkHeadingIndices sees. Pure function: the same source always yields the same value.
 */
export function countHeadingsUpToH3(source: string): number {
  return extractAstHeadingsUpToH3(source).length
}

/** Container prefixes (blockquote / list markers / indentation): strip layer by layer before judging the line start. */
const CONTAINER_PREFIX_PATTERN = /^(?: {0,3}> ?| {1,8}|[-*+] |\d{1,9}[.\)] )/
const BLOCKQUOTE_PREFIX_PATTERN = /^ {0,3}>/
const GITHUB_ALERT_HEADER_PATTERN = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i
const RAW_HTML_BLOCK_START_PATTERN = /^ {0,3}<[A-Za-z!?/]/
/** Standalone `<br />` HTML block (CommonMark Type 6) always ends at the next blank line and never swallows following blocks. */
const STANDALONE_BR_LINE_PATTERN = /^ {0,3}<br\s*\/?\s*>[ \t]*$/i
/** Three or more backticks/tildes (up to 3 leading spaces) form a fence-opening candidate. */
const FENCE_MARKER_PATTERN = /^ {0,3}(`{3,}|~{3,})/
/** After a blank line these lines still continue the previous block: indented content or new list marker lines (ordered included). */
const LIST_ITEM_CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.\)])(?:[ \t]|$))/

function stripContainerPrefixes(line: string): string {
  let rest = line
  for (;;) {
    const next = rest.replace(CONTAINER_PREFIX_PATTERN, '')
    if (next === rest) break
    rest = next
  }
  return rest
}

/**
 * Split streaming text into independently parseable blocks: joining all blocks in order always
 * equals the source; every block except the last is immune to later appends. Block boundaries
 * are a pure function of the text and fixed from the first frame (no length threshold: short
 * texts split too); appends only grow the last block and never reshape prefix blocks, so
 * code-block / plugin component identity stays stable across frames. When safety cannot be
 * proven, return a single-element array (whole-document rendering) — semantic correctness wins:
 * - the text contains CR (the scanner assumes \n line endings);
 * - any line starting with '[' after stripping container prefixes forces whole-document mode:
 *   it could open a reference/footnote definition — labels span lines and may contain escaped
 *   ']', so a line-oriented regex cannot safely decide the boundary; over-blocking ordinary
 *   inline links / indented code is acceptable (conservatively losing an optimization, not
 *   correctness);
 * - any raw HTML block start (may continue across blanks) forces whole-document mode;
 * - fence tracking losing credibility (non-blank left of the content column, the container may
 *   have ended) forces whole-document mode.
 * Not every text is guaranteed to be splittable.
 */
export function splitStreamingMarkdownBlocks(text: string): string[] {
  if (text.includes('\r')) return [text]

  const blocks: string[] = []
  let blockStart = 0
  let lineStart = 0
  let fenceChar: '`' | '~' | null = null
  let fenceLength = 0
  let fenceIndent = 0
  let afterBlankLine = false

  for (const line of text.split('\n')) {
    if (fenceChar !== null) {
      // Non-blank left of the fence content column: the container (list item etc.) may end
      // here; later swallowed global definitions may still appear — fall back to the whole
      // document instead of keeping prefix blocks.
      if (/\S/.test(line.slice(0, fenceIndent))) return [text]
      const marker = FENCE_MARKER_PATTERN.exec(line)?.[1] ?? ''
      if (marker !== '' && marker[0] === fenceChar && marker.length >= fenceLength && line.trim() === marker) {
        fenceChar = null
      }
    } else {
      if (line.trim() === '') {
        afterBlankLine = true
      } else {
        // Document-level global construct gate: a '[' line start after stripping container
        // prefixes might be a reference/footnote definition (labels span lines, ']' may be
        // escaped; line-level detection is unsafe); raw HTML blocks can continue across blank
        // lines. Both make block-wise parsing non-equivalent — render whole-document on sight
        // (same-shaped text inside a trusted fence is literal content and skipped; standalone
        // GitHub alert headers like `> [!NOTE]` cannot open link definitions and keep splitting).
        const stripped = stripContainerPrefixes(line)
        const isGithubAlertHeader =
          BLOCKQUOTE_PREFIX_PATTERN.test(line) && GITHUB_ALERT_HEADER_PATTERN.test(stripped)
        if (stripped.startsWith('[') && !isGithubAlertHeader) return [text]
        if (RAW_HTML_BLOCK_START_PATTERN.test(line) && !STANDALONE_BR_LINE_PATTERN.test(line)) return [text]
        if (afterBlankLine && lineStart > blockStart && !LIST_ITEM_CONTINUATION_PATTERN.test(line)) {
          const candidate = text.slice(blockStart, lineStart)
          // A whitespace-only segment never becomes its own block (join-identity requires blanks to merge into the following block; leading whitespace has no segment semantics)
          if (candidate.trim() !== '') {
            blocks.push(candidate)
            blockStart = lineStart
          }
        }
        afterBlankLine = false
        const marker = FENCE_MARKER_PATTERN.exec(line)?.[1] ?? ''
        if (marker !== '') {
          // CommonMark: a backtick fence whose info contains a backtick is not a legal
          // opening — the line is paragraph text. It never enters fence tracking and later
          // lines keep receiving the global gate (otherwise later definitions get swallowed).
          const info = line.slice(line.indexOf(marker) + marker.length)
          if (!(marker[0] === '`' && info.includes('`'))) {
            fenceChar = marker[0] as '`' | '~'
            fenceLength = marker.length
            fenceIndent = line.indexOf(marker)
          }
        }
      }
    }
    lineStart += line.length + 1
  }
  blocks.push(text.slice(blockStart))
  return blocks
}
