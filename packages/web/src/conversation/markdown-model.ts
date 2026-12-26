/** MarkdownView heading indexing, remark plugins, and streaming block splitting (zero React deps). */
import { allocateHeadingSlug, extractMdastHeadingText, parseMarkdownAst, slugifyMarkdownHeading, type MarkdownAstNode } from '@helmx/plugin-client/pure'
import {
  GITHUB_ALERT_HEADER_RE, GITHUB_ALERT_MARKER_RE,
  isMarkdownFenceClose, matchMarkdownFenceOpen, type FenceMarkerState, type GitHubAlertKind,
} from '@helmx/ui'

export { allocateHeadingSlug, extractMdastHeadingText, slugifyMarkdownHeading }

export interface AstHeadingInfo { level: number; text: string; line: number; headingIndex: number }

const TRAILING_NEWLINE_RE = /\r?\n$/
const BR_HTML_ONLY_RE = /^<br\s*\/?\s*>$/i
const BLOCK_BR_CONTAINERS: ReadonlySet<string> = new Set(['root', 'blockquote'])

const isBrHtmlNode = (n?: MarkdownAstNode): boolean => n?.type === 'html' && typeof n.value === 'string' && BR_HTML_ONLY_RE.test(n.value.trim())
const isSoleBrParagraph = (n?: MarkdownAstNode): boolean => n?.type === 'paragraph' && Array.isArray(n.children) && n.children.length === 1 && isBrHtmlNode(n.children[0])

export function remarkEmptyLineBreaks() {
  return (tree: unknown): void => {
    const visit = (node: MarkdownAstNode, inTableCell: boolean): void => {
      if (!Array.isArray(node.children)) return
      if (node.type === 'listItem' && node.children.length === 1) {
        if (isBrHtmlNode(node.children[0])) { node.children = []; return }
        if (isSoleBrParagraph(node.children[0])) { node.children[0]!.children = []; return }
      }
      if (node.type === 'listItem' || BLOCK_BR_CONTAINERS.has(node.type ?? '')) {
        for (let i = 0; i < node.children.length; i++) {
          const child = node.children[i]!
          if (isBrHtmlNode(child)) node.children[i] = { type: 'paragraph', children: [{ type: 'break' }] }
          else if (isSoleBrParagraph(child)) child.children = [{ type: 'break' }]
          else visit(child, false)
        }
        return
      }
      if (node.type === 'tableCell' && node.children.length === 1 && isBrHtmlNode(node.children[0])) { node.children = []; return }
      if (node.type === 'tableCell' || inTableCell) {
        for (let i = 0; i < node.children.length; i++) {
          if (isBrHtmlNode(node.children[i])) node.children[i] = { type: 'break' }
          else visit(node.children[i]!, true)
        }
        return
      }
      for (const child of node.children) visit(child, false)
    }
    visit(tree as MarkdownAstNode, false)
  }
}

export function remarkGithubAlerts() {
  return (tree: unknown): void => {
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'blockquote' && Array.isArray(node.children) && node.children.length > 0) {
        const firstChild = node.children[0]
        const firstInline = firstChild?.type === 'paragraph' ? firstChild.children?.[0] : undefined
        if (firstInline?.type === 'text' && typeof firstInline.value === 'string') {
          const match = GITHUB_ALERT_MARKER_RE.exec(firstInline.value)
          if (match !== null) {
            const remainder = firstInline.value.slice(match[0].length)
            const consumedNewline = TRAILING_NEWLINE_RE.test(match[0])
            const secondInline = firstChild!.children![1]
            if (!(remainder === '' && !consumedNewline && secondInline !== undefined && secondInline.type !== 'break')) {
              const alertType = match[1]!.toLowerCase() as GitHubAlertKind
              if (remainder.length > 0) firstInline.value = remainder
              else {
                firstChild!.children!.splice(0, !consumedNewline && secondInline?.type === 'break' ? 2 : 1)
                if (firstChild!.children!.length === 0) node.children.shift()
              }
              node.data ??= {}
              node.data.hProperties = { ...node.data.hProperties, 'data-alert': alertType }
            }
          }
        }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

type PositionedHtmlNode = {
  type?: string
  tagName?: string
  children?: PositionedHtmlNode[]
  position?: { start?: { line?: number }; end?: { line?: number; column?: number } }
  properties?: Record<string, unknown>
}

const sourceBlockTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'blockquote', 'pre', 'table', 'tr', 'hr'])

export function rehypeMarkdownSourcePositions({ lineOffset = 0 }: { lineOffset?: number } = {}) {
  return (tree: unknown): void => {
    const visit = (node: PositionedHtmlNode): void => {
      const startLine = node.position?.start?.line
      const end = node.position?.end
      if (node.tagName && sourceBlockTags.has(node.tagName) && startLine !== undefined && end?.line !== undefined) {
        node.properties ??= {}
        node.properties['dataMdStartLine'] = lineOffset + startLine
        node.properties['dataMdEndLine'] = lineOffset + Math.max(startLine, end.line - Number(end.column === 1))
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as PositionedHtmlNode)
  }
}

function visitHeadings(node: MarkdownAstNode, visit: (heading: MarkdownAstNode) => void) {
  if (node.type === 'heading') visit(node)
  for (const child of node.children ?? []) visitHeadings(child, visit)
}

function headingBase(node: MarkdownAstNode) {
  return node.depth && node.depth >= 1 && node.depth <= 6 ? slugifyMarkdownHeading(extractMdastHeadingText(node)) : ''
}

export function remarkHeadingIndices({ offset = 0, ids }: { offset?: number; ids?: readonly string[] } = {}) {
  return (tree: unknown): void => {
    const occurrences = new Map<string, number>()
    let index = 0
    visitHeadings(tree as MarkdownAstNode, node => {
      const base = ids ? undefined : headingBase(node)
      const id = ids?.[index] ?? (base && allocateHeadingSlug(base, occurrences))
      node.data ??= {}
      node.data.hProperties = { ...node.data.hProperties, 'data-heading-index': offset + index++, ...(id && { id }) }
    })
  }
}

const astHeadingCache = new Map<string, ReadonlyArray<AstHeadingInfo>>()

export function extractAstHeadings(source: string): ReadonlyArray<AstHeadingInfo> {
  if (source === '') return []
  const cached = astHeadingCache.get(source)
  if (cached !== undefined) return cached
  const out: AstHeadingInfo[] = []
  visitHeadings(parseMarkdownAst(source), node => {
    if (node.depth === undefined) return
    out.push({ level: node.depth, text: extractMdastHeadingText(node), line: node.position?.start?.line ?? 1, headingIndex: out.length })
  })
  if (astHeadingCache.size >= 256) {
    const oldest = astHeadingCache.keys().next().value
    if (oldest !== undefined) astHeadingCache.delete(oldest)
  }
  astHeadingCache.set(source, out)
  return out
}

export interface StreamingBlock {
  source: string
  offset: number
  bases?: string[]
  ids?: string[]
}

// Only the unchanged prefix can reuse its assigned IDs. A rewritten heading can shift every later suffix.
export function streamingBlocks(text: string, previous: readonly StreamingBlock[]): StreamingBlock[] {
  const occurrences = new Map<string, number>()
  let offset = 0, unchanged = true
  return splitStreamingMarkdownBlocks(text).map((source, index, blocks) => {
    const cached = previous[index]
    unchanged &&= cached?.source === source
    if (unchanged && cached?.bases) {
      for (const base of cached.bases) if (base) allocateHeadingSlug(base, occurrences)
      offset += cached.bases.length
      return cached
    }
    // With no preceding slugs the growing tail can allocate its IDs directly in remark.
    if (index === blocks.length - 1 && occurrences.size === 0) return { source, offset }
    // Do not retain a new global AST cache key for every token of the growing tail.
    const bases: string[] = []
    visitHeadings(parseMarkdownAst(source), node => bases.push(headingBase(node)))
    const ids = bases.map(base => base && allocateHeadingSlug(base, occurrences))
    const block = { source, offset, bases, ids }
    offset += bases.length
    return block
  })
}

const CONTAINER_PREFIX_RE = /^(?:>|[ \t]+|(?:[-*+]|\d{1,9}[.)])[ \t])/
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}>/
const RAW_HTML_BLOCK_START_RE = /^ {0,3}<[A-Za-z!?/]/
const STANDALONE_BR_LINE_RE = /^ {0,3}<br\s*\/?\s*>[ \t]*$/i
const LIST_ITEM_CONT_RE = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.\)])(?:[ \t]|$))/

function stripContainerPrefixes(line: string): string {
  let rest = line
  for (;;) {
    const next = rest.replace(CONTAINER_PREFIX_RE, '')
    if (next === rest) return rest
    rest = next
  }
}

export interface MarkdownNodePoint { line: number; column: number; offset?: number }
export interface MarkdownNodePosition { start: MarkdownNodePoint; end: MarkdownNodePoint }

const BLOCKQUOTE_MARKS_RE = /^(?: {0,3}> ?)+/

/**
 * 从所属 Markdown 源文本切出 hast `table` 节点的原文，供「复制源码」使用。
 * 引用块内表格的续行带 `> ` 标记，原样粘贴会变成引用块而非表格本身，故按行剥离；
 * 列表项缩进不影响表格解析，保留原样。节点无合法偏移时不提供复制，返回 null。
 */
export function extractTableMarkdownSource(source: string, position: MarkdownNodePosition | undefined): string | null {
  const start = position?.start.offset, end = position?.end.offset
  if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end <= start || end > source.length) return null
  return source.slice(start, end).split('\n').map((line) => line.replace(BLOCKQUOTE_MARKS_RE, '')).join('\n')
}

export function isFencedCodeBlockClosed(blockText: string, position: MarkdownNodePosition | undefined, codeLines: number): boolean {
  // 闭合行必须在解析出的代码正文之后，否则剥去缩进或引用前缀会把正文误判为围栏。
  if (!position || position.end.line !== position.start.line + codeLines + 1) return false
  const lines = blockText.split(/\r\n?|\n/)
  const rawOpen = lines[position.start.line - 1]
  const rawEnd = lines[position.end.line - 1]
  if (rawOpen === undefined || rawEnd === undefined) return false
  const openFence = matchMarkdownFenceOpen(stripContainerPrefixes(rawOpen))
  if (openFence === null) return false
  return isMarkdownFenceClose(stripContainerPrefixes(rawEnd), openFence)
}

export function splitStreamingMarkdownBlocks(text: string): string[] {
  if (text.includes('\r')) return [text]
  const blocks: string[] = []
  let blockStart = 0, lineStart = 0, activeFence: FenceMarkerState | null = null, afterBlankLine = false
  for (const line of text.split('\n')) {
    if (activeFence !== null) {
      if (/\S/.test(line.slice(0, activeFence.indent))) return [text]
      if (isMarkdownFenceClose(line, activeFence)) activeFence = null
    } else if (line.trim() === '') {
      afterBlankLine = true
    } else {
      const stripped = stripContainerPrefixes(line)
      if (stripped.startsWith('[') && !(BLOCKQUOTE_PREFIX_RE.test(line) && GITHUB_ALERT_HEADER_RE.test(stripped))) return [text]
      if (RAW_HTML_BLOCK_START_RE.test(line) && !STANDALONE_BR_LINE_RE.test(line)) return [text]
      if (afterBlankLine && lineStart > blockStart && !LIST_ITEM_CONT_RE.test(line)) {
        const candidate = text.slice(blockStart, lineStart)
        if (candidate.trim() !== '') { blocks.push(candidate); blockStart = lineStart }
      }
      afterBlankLine = false
      const opened = matchMarkdownFenceOpen(line)
      if (opened !== null) activeFence = opened
    }
    lineStart += line.length + 1
  }
  blocks.push(text.slice(blockStart))
  return blocks
}
