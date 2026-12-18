/** MarkdownView heading indexing, remark plugins, and streaming block splitting (zero React deps). */
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'

type MarkdownAstNode = {
  type?: string; depth?: number; value?: string; url?: string; alt?: string
  children?: MarkdownAstNode[]; position?: { start?: { line?: number } }; data?: { hProperties?: Record<string, unknown> }
}

export interface AstHeadingInfo { level: 1 | 2 | 3; text: string; line: number; headingIndex: number }
export interface BlockHeadingStats { h1ToH3Count: number; baseSlugs: string[] }

export function extractMdastHeadingText(node: MarkdownAstNode): string {
  const parts: string[] = []
  const collect = (cur: MarkdownAstNode): void => {
    if (typeof cur.value === 'string' && (cur.type === 'text' || cur.type === 'inlineCode')) { parts.push(cur.value); return }
    if (cur.type === 'image' && typeof cur.alt === 'string') { parts.push(cur.alt); return }
    if (cur.type === 'break') { parts.push(' '); return }
    for (const child of cur.children ?? []) collect(child)
  }
  collect(node)
  return parts.join('').replace(/\s+/g, ' ').trim()
}

export const slugifyMarkdownHeading = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]+/gu, '').replace(/\s/g, '-')

export function allocateHeadingSlug(base: string, occurrences: Map<string, number>): string {
  let candidate = base
  if (occurrences.has(base)) {
    let suffix = occurrences.get(base)!
    candidate = `${base}-${suffix}`
    while (occurrences.has(candidate)) candidate = `${base}-${++suffix}`
    occurrences.set(base, suffix + 1)
  } else {
    occurrences.set(base, 1)
  }
  if (!occurrences.has(candidate)) occurrences.set(candidate, 1)
  return candidate
}

export function encodeHeadingSlugSeed(occurrences: ReadonlyMap<string, number>, blockBaseSlugs: readonly string[]): string {
  if (occurrences.size === 0 || blockBaseSlugs.length === 0) return ''
  const uniqueBases = new Set(blockBaseSlugs)
  const entries: string[] = []
  for (const [key, count] of occurrences.entries()) {
    let relevant = uniqueBases.has(key)
    if (!relevant) for (const base of uniqueBases) if (key.startsWith(`${base}-`)) { relevant = true; break }
    if (relevant) entries.push(`${encodeURIComponent(key)}=${count}`)
  }
  return entries.join('&')
}

function decodeHeadingSlugSeed(seed: string | undefined): Map<string, number> {
  const occ = new Map<string, number>()
  if (!seed) return occ
  for (const pair of seed.split('&')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const key = decodeURIComponent(pair.slice(0, eq))
    const count = Number.parseInt(pair.slice(eq + 1), 10)
    if (key !== '' && Number.isFinite(count) && count > 0) occ.set(key, count)
  }
  return occ
}

export const GITHUB_ALERT_TYPES = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type GithubAlertType = (typeof GITHUB_ALERT_TYPES)[number]
const GITHUB_ALERT_TYPE_SET: ReadonlySet<string> = new Set(GITHUB_ALERT_TYPES)
export const isGithubAlertType = (v: unknown): v is GithubAlertType => typeof v === 'string' && GITHUB_ALERT_TYPE_SET.has(v)

const GITHUB_ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i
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
              const alertType = match[1]!.toLowerCase() as GithubAlertType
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

export interface HeadingIndicesOptions { offset?: number }
export function remarkHeadingIndices(options?: HeadingIndicesOptions) {
  const offset = options?.offset ?? 0
  return (tree: unknown): void => {
    let idx = offset
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'heading' && node.depth !== undefined && node.depth <= 3) {
        node.data ??= {}
        node.data.hProperties = { ...node.data.hProperties, 'data-heading-index': idx++ }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

export interface HeadingSlugsOptions { slugSeed?: string }
export function remarkHeadingSlugs(options?: HeadingSlugsOptions) {
  const seed = options?.slugSeed
  return (tree: unknown): void => {
    const occ = decodeHeadingSlugSeed(seed)
    const visit = (node: MarkdownAstNode): void => {
      if (node.type === 'heading' && node.depth !== undefined && node.depth >= 1 && node.depth <= 6) {
        const base = slugifyMarkdownHeading(extractMdastHeadingText(node))
        if (base !== '') {
          node.data ??= {}
          node.data.hProperties = { ...node.data.hProperties, id: allocateHeadingSlug(base, occ) }
        }
      }
      for (const child of node.children ?? []) visit(child)
    }
    visit(tree as MarkdownAstNode)
  }
}

let astProcessor: ReturnType<typeof createAstProcessor> | null = null
const astHeadingCache = new Map<string, ReadonlyArray<AstHeadingInfo>>()
const createAstProcessor = () => unified().use(remarkParse).use(remarkGfm)
const parseMarkdownAst = (source: string): MarkdownAstNode => {
  const p = (astProcessor ??= createAstProcessor())
  return p.runSync(p.parse(source)) as unknown as MarkdownAstNode
}

export function extractAstHeadingsUpToH3(source: string): ReadonlyArray<AstHeadingInfo> {
  if (source === '') return []
  const cached = astHeadingCache.get(source)
  if (cached !== undefined) return cached
  const out: AstHeadingInfo[] = []
  let headingIndex = 0
  const visit = (node: MarkdownAstNode): void => {
    if (node.type === 'heading' && node.depth !== undefined && node.depth >= 1 && node.depth <= 3) {
      out.push({ level: node.depth as 1 | 2 | 3, text: extractMdastHeadingText(node), line: node.position?.start?.line ?? 1, headingIndex: headingIndex++ })
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(parseMarkdownAst(source))
  if (astHeadingCache.size >= 256) {
    const oldest = astHeadingCache.keys().next().value
    if (oldest !== undefined) astHeadingCache.delete(oldest)
  }
  astHeadingCache.set(source, out)
  return out
}

export function extractBlockHeadingStats(source: string): BlockHeadingStats {
  if (source === '') return { h1ToH3Count: 0, baseSlugs: [] }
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
  visit(parseMarkdownAst(source))
  return { h1ToH3Count, baseSlugs }
}

export const countHeadingsUpToH3 = (source: string): number => extractAstHeadingsUpToH3(source).length

const CONTAINER_PREFIX_RE = /^(?: {0,3}> ?| {1,8}|[-*+] |\d{1,9}[.\)] )/
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}>/
const GITHUB_ALERT_HEADER_RE = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i
const RAW_HTML_BLOCK_START_RE = /^ {0,3}<[A-Za-z!?/]/
const STANDALONE_BR_LINE_RE = /^ {0,3}<br\s*\/?\s*>[ \t]*$/i
const FENCE_MARKER_RE = /^ {0,3}(`{3,}|~{3,})/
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

const CLOSING_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/**
 * 判断 react-markdown 交给 `pre` 的围栏代码块节点是否已闭合。
 * mdast 把闭合围栏行计入 code 节点，因此 `end` 行本身必须是纯围栏行才算闭合；
 * 流式截断时 `end` 落在内容行（或尾随空行）上。
 * 引用块 / 列表项内的围栏原始行带容器前缀（`> ` 与 list marker），先剥离再匹配。
 */
export function isFencedCodeBlockClosed(blockText: string, position: MarkdownNodePosition): boolean {
  const lines = blockText.split('\n')
  const rawOpen = lines[position.start.line - 1]
  const rawEnd = lines[position.end.line - 1]
  if (rawOpen === undefined || rawEnd === undefined) return true
  const openMarker = FENCE_MARKER_RE.exec(stripContainerPrefixes(rawOpen))?.[1]
  const closeMarker = CLOSING_FENCE_RE.exec(stripContainerPrefixes(rawEnd))?.[1]
  if (openMarker === undefined || closeMarker === undefined) return false
  return closeMarker[0] === openMarker[0] && closeMarker.length >= openMarker.length
}

export function splitStreamingMarkdownBlocks(text: string): string[] {
  if (text.includes('\r')) return [text]
  const blocks: string[] = []
  let blockStart = 0, lineStart = 0, fenceChar: '`' | '~' | null = null, fenceLength = 0, fenceIndent = 0, afterBlankLine = false
  for (const line of text.split('\n')) {
    if (fenceChar !== null) {
      if (/\S/.test(line.slice(0, fenceIndent))) return [text]
      const marker = FENCE_MARKER_RE.exec(line)?.[1] ?? ''
      if (marker !== '' && marker[0] === fenceChar && marker.length >= fenceLength && line.trim() === marker) fenceChar = null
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
      const marker = FENCE_MARKER_RE.exec(line)?.[1] ?? ''
      if (marker !== '') {
        const info = line.slice(line.indexOf(marker) + marker.length)
        if (!(marker[0] === '`' && info.includes('`'))) {
          fenceChar = marker[0] as '`' | '~'; fenceLength = marker.length; fenceIndent = line.indexOf(marker)
        }
      }
    }
    lineStart += line.length + 1
  }
  blocks.push(text.slice(blockStart))
  return blocks
}
