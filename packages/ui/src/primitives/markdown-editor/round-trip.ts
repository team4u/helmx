/**
 * Markdown round-trip fidelity for the Headless Milkdown WYSIWYG runtime: pure string / mdast
 * transforms with zero `@milkdown/*` or `highlight.js` imports.
 *
 * Why: CommonMark + GFM parsing and remark stringification mangle three classes of user input, so
 * `preProcessMarkdownForParse` guards them before parse and `postProcessSerializedMarkdown`
 * restores them after serialize:
 * 1. Lossless `{{...}}` template slots: valid tokens are swapped for opaque nonces so GFM
 *    autolink/emphasis cannot split them and are restored in the mdast (`restoreSlotsInMdast`);
 *    escaped `\@`, `\_`, `\*`, `\[`, `\]`, `\:`, etc. are unescaped on serialize;
 * 2. `promptSafe` mode: `remarkDisableRawHtml` disables raw HTML block/inline parsing so
 *    `<instructions>...</instructions>`, `<context>`, `<role>`, `<USER_REQUEST>` stay normal editable
 *    ProseMirror text (never `atom: true` `html` nodes) and serialize back verbatim without `\<`
 *    backslashes, while keeping standalone `[label]` unescaped;
 * 3. GitHub Alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) are
 *    restored from remark's escaped `> \[!...]` form, and `hardBreakStyle: 'newline'` boundary
 *    space entities (`&#x20;` / `&#x09;`) are decoded back to literal spaces/tabs.
 */
import { findTemplateSlotOccurrences } from '@helmx/protocol/browser'
import {
  GITHUB_ALERT_ESCAPED_RE, isMarkdownFenceClose, matchMarkdownFenceOpen, type FenceMarkerState,
} from '../markdown-syntax.js'
import type { MarkdownHardBreakStyle, MarkdownSerializationOptions } from './types.js'

const ROUND_TRIP_FENCE_OPTIONS = { allowBlockquote: true, allowTabIndent: true } as const
const LIST_OR_QUOTE_LINE_RE = /^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?)/
const STANDALONE_XML_TAG_LINE_RE = /^<\/?[A-Za-z_][A-Za-z0-9_.:-]*(?:\s[^>\r\n]*?)?\/?>[ \t]*$/
const ESCAPED_XML_TAG_RE = /\\<(\/?[A-Za-z_][A-Za-z0-9_.:-]*(?:\s[^>\r\n]*?)?\/?)>/g
const ESCAPED_HTML_COMMENT_RE = /\\<!--([\s\S]*?)-->/g
const ESCAPED_SLOT_CANDIDATE_RE = /\{\{(?:\\.|[^{}\r\n])+\}\}/g
const SLOT_PUNCT_UNESCAPE_RE = /\\([@_*[\]:~|<&!?=().,/#+-])/g
const ESCAPED_STANDALONE_BRACKET_RE = /\\\[([^\]\r\n]+)\\?\](?![([:])/g
const LEADING_SPACE_ENTITIES_RE = /^((?:[ \t]*>[ \t]?)*)((?:&#x20;|&#x0?9;)+)/i
const TRAILING_SPACE_ENTITIES_RE = /(\\*)((?:&#x20;|&#x0?9;)+)$/i

/**
 * Applies `transform` only to substrings outside CommonMark inline backtick code spans
 * on a single line so literal `` `code` `` content is never altered.
 */
function transformOutsideInlineCode(
  line: string,
  transform: (segment: string, position: { isLineStart: boolean; isLineEnd: boolean }) => string,
): string {
  if (!line.includes('`')) return transform(line, { isLineStart: true, isLineEnd: true })

  // A run closes only an equal-length opener. Index the next match once so
  // unmatched runs do not repeatedly scan the rest of a long line.
  const runs = Array.from(line.matchAll(/`+/g))
  const next = new Map<number, number>()
  const ends: number[] = []
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i]![0].length
    ends[i] = next.get(length) ?? i
    next.set(length, i)
  }

  let out = ''
  let cursor = 0
  for (let i = 0; i < runs.length; i++) {
    const start = runs[i]!.index
    if (start > cursor) out += transform(line.slice(cursor, start), { isLineStart: cursor === 0, isLineEnd: false })
    i = ends[i]!
    const closing = runs[i]!
    cursor = closing.index + closing[0].length
    out += line.slice(start, cursor)
  }
  return cursor === line.length ? out : out + transform(line.slice(cursor), { isLineStart: false, isLineEnd: true })
}

function transformOutsideFences(markdown: string, transform: (line: string) => string, onFence?: () => void): string {
  let fence: FenceMarkerState | null = null
  return markdown.split('\n').map((line) => {
    if (fence) {
      if (isMarkdownFenceClose(line, fence, ROUND_TRIP_FENCE_OPTIONS)) fence = null
      return line
    }
    fence = matchMarkdownFenceOpen(line, ROUND_TRIP_FENCE_OPTIONS)
    if (!fence) return transform(line)
    onFence?.()
    return line
  }).join('\n')
}

function decodeSpaceEntityRun(entities: string): string {
  return entities.replace(/&#x20;/gi, ' ').replace(/&#x0?9;/gi, '\t')
}

function unescapeTrailingSpaceEntities(segment: string): string {
  if (!segment.includes('&#x')) return segment
  return segment.replace(
    TRAILING_SPACE_ENTITIES_RE,
    (fullMatch, backslashes: string, entities: string) => {
      // Odd backslash count means remark escaped a literal `&#x20;` typed by the user (`\&#x20;`).
      if (backslashes.length % 2 === 1) return fullMatch
      return `${backslashes}${decodeSpaceEntityRun(entities)}`
    },
  )
}

function unescapeTemplateSlotsInSegment(segment: string): string {
  if (!segment.includes('{{') || !segment.includes('\\')) return segment
  return segment.replace(ESCAPED_SLOT_CANDIDATE_RE, (rawCandidate) => {
    if (!rawCandidate.includes('\\')) return rawCandidate
    const unescaped = rawCandidate.replace(SLOT_PUNCT_UNESCAPE_RE, '$1')
    const occs = findTemplateSlotOccurrences(unescaped)
    if (occs.length === 1 && occs[0]!.from === 0 && occs[0]!.to === unescaped.length) {
      return unescaped
    }
    return rawCandidate
  })
}

function unescapePromptSafeSegment(segment: string, isLineStart: boolean): string {
  let next = segment
  if (next.includes('\\<')) {
    next = next.replace(ESCAPED_HTML_COMMENT_RE, '<!--$1-->')
    next = next.replace(ESCAPED_XML_TAG_RE, '<$1>')
  }
  if (next.includes('\\[')) {
    next = next.replace(ESCAPED_STANDALONE_BRACKET_RE, (fullMatch, label: string, offset: number) => {
      if (isLineStart && /^(?: |\t)*[-*+][ \t]+$/.test(next.slice(0, offset)) && /^[ xX]$/.test(label)) {
        return fullMatch
      }
      return `[${label}]`
    })
  }
  return next
}

export interface PreProcessedMarkdown {
  markdown: string
  slotRestoreMap: Map<string, string>
  noncePrefix: string
}

function createUniqueSlotNonce(source: string): string {
  let nonce = 'HELMXSLOTTOKEN'
  let suffix = 0
  while (source.includes(nonce)) {
    suffix += 1
    nonce = `HELMXSLOTTOKEN${suffix}Q`
  }
  return nonce
}

export function preProcessMarkdownForParse(
  markdown: string,
  options: { promptSafe: boolean; hardBreakStyle?: MarkdownHardBreakStyle },
): PreProcessedMarkdown {
  const slotRestoreMap = new Map<string, string>()
  const noncePrefix = createUniqueSlotNonce(markdown)
  const needsSlotCheck = markdown.includes('{{')
  const needsPromptTagGuard = options.promptSafe && markdown.includes('<')
  const needsLeadingSpaceGuard = options.hardBreakStyle === 'newline' && /\n[ \t]{1,3}\S/.test(markdown)

  if (!needsSlotCheck && !needsPromptTagGuard && !needsLeadingSpaceGuard) {
    return { markdown, slotRestoreMap, noncePrefix }
  }

  const protect = (raw: string) => {
    const key = `${noncePrefix}${slotRestoreMap.size}END`
    slotRestoreMap.set(key, raw)
    return key
  }
  const protectSlots = (segment: string) => {
    let built = ''
    let cursor = 0
    for (const slot of findTemplateSlotOccurrences(segment)) {
      built += segment.slice(cursor, slot.from) + protect(slot.raw)
      cursor = slot.to
    }
    return built + segment.slice(cursor)
  }

  let paragraph: 'plain' | 'list-or-quote' | undefined
  const reset = () => { paragraph = undefined }
  const prepared = transformOutsideFences(markdown, (line) => {
    if (line.trim() === '') {
      reset()
      return line
    }
    const separateTag = needsPromptTagGuard && paragraph === 'list-or-quote' && STANDALONE_XML_TAG_LINE_RE.test(line)
    if (separateTag) reset()
    else if (LIST_OR_QUOTE_LINE_RE.test(line)) paragraph = 'list-or-quote'

    if (needsLeadingSpaceGuard && paragraph === 'plain' && !/^[ \t]{0,3}#{1,6}[ \t]/.test(line)) {
      line = line.replace(/^[ \t]{1,3}(?=\S)/, protect)
    }
    if (paragraph !== 'list-or-quote' && !/^[ \t]{0,3}(?:#{1,6}[ \t]|[-*_]{3,}[ \t]*$|\|)/.test(line)) {
      paragraph = 'plain'
    }
    const text = needsSlotCheck ? transformOutsideInlineCode(line, protectSlots) : line
    return separateTag ? `\n${text}` : text
  }, reset)
  return { markdown: prepared, slotRestoreMap, noncePrefix }
}

export interface MdastLikeNode {
  type?: string
  value?: string
  children?: MdastLikeNode[]
}

export function restoreSlotsInMdast(
  node: MdastLikeNode,
  slotRestoreMap: ReadonlyMap<string, string>,
  noncePrefix: string,
): void {
  if (slotRestoreMap.size === 0) return
  if (node.type === 'code' || node.type === 'inlineCode') return
  if (node.type === 'text' && typeof node.value === 'string' && node.value.includes(noncePrefix)) {
    let next = node.value
    for (const [placeholder, original] of slotRestoreMap.entries()) {
      if (next.includes(placeholder)) {
        next = next.split(placeholder).join(original)
      }
    }
    node.value = next
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      restoreSlotsInMdast(child, slotRestoreMap, noncePrefix)
    }
  }
}

export function postProcessSerializedMarkdown(
  markdown: string,
  options: MarkdownSerializationOptions = {},
): string {
  const promptSafe = options.promptSafe === true
  const hardBreakStyle = options.hardBreakStyle ?? 'backslash'
  const preserveTrailingNewline = options.preserveTrailingNewline ?? true
  const decodeBoundarySpaceEntity = promptSafe || hardBreakStyle === 'newline'

  if (markdown === '') return ''

  const joined = transformOutsideFences(markdown, (line) => {
    if (line.includes('\\[!')) {
      line = line.replace(GITHUB_ALERT_ESCAPED_RE, '$1[$2]$3')
    }

    if (decodeBoundarySpaceEntity && line.includes('&#x')) {
      line = line.replace(LEADING_SPACE_ENTITIES_RE, (_m, quotePrefix: string, entities: string) => {
        return `${quotePrefix}${decodeSpaceEntityRun(entities)}`
      })
    }

    if (
      line.includes('{{') ||
      (promptSafe && (line.includes('\\<') || line.includes('\\['))) ||
      (decodeBoundarySpaceEntity && line.includes('&#x'))
    ) {
      line = transformOutsideInlineCode(line, (segment, { isLineStart, isLineEnd }) => {
        let s = unescapeTemplateSlotsInSegment(segment)
        if (promptSafe) {
          s = unescapePromptSafeSegment(s, isLineStart)
        }
        if (decodeBoundarySpaceEntity && isLineEnd) {
          s = unescapeTrailingSpaceEntities(s)
        }
        return s
      })
    }

    return line
  })
  return !preserveTrailingNewline && joined.endsWith('\n') ? joined.slice(0, -1) : joined
}

export function remarkDisableRawHtml(this: { data: () => unknown }): void {
  const data = this.data() as Record<string, unknown>
  const extensions = (data.micromarkExtensions as unknown[] | undefined) ?? []
  extensions.push({ disable: { null: ['htmlFlow', 'htmlText'] } })
  data.micromarkExtensions = extensions
}

const MD_BLOCK_CONSTRUCT_RES: readonly RegExp[] = [
  /^[ \t]{0,3}#{1,6}[ \t]+\S/m,
  /^[ \t]{0,3}(?:`{3,}|~{3,})/m,
  /^[ \t]{0,3}>[ \t]*\S/m,
  /^[ \t]{0,3}[-*+][ \t]+(?:\[[ xX]\][ \t]+)?\S/m,
  /^[ \t]{0,3}\d+[.)][ \t]+\S/m,
  /^[ \t]{0,3}(?:-[ \t]*){3,}$/m,
  /^[ \t]{0,3}(?:\*[ \t]*){3,}$/m,
  /^[ \t]{0,3}(?:_[ \t]*){3,}$/m,
  /^\|?.+\|.+\n\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/m,
]

const MD_INLINE_CONSTRUCT_RES: readonly RegExp[] = [
  /!?\[[^\]\n]+\]\([^)\n]+\)/,
  /(?:^|[^\w\\])\*\*[^*\n]+\*\*(?:$|[^\w])/,
  /(?:^|[^\w\\])__[^_\n]+__(?:$|[^\w])/,
  /~~[^~\n]+~~/,
  /`[^`\n]+`/,
  /(?:^|[\s([{"'“‘（【])\*[^\s*](?:[^*\n]*[^\s*])?\*(?=$|[\s)\]}"'”’）】.,!?;:，。！？；：])/,
]

const SEMANTIC_RICH_HTML_RE =
  /data-pm-slice|<(?:h[1-6]|ul|ol|li|table|thead|tbody|tr|th|td|blockquote|pre|code|a\s+[^>]*href=|strong|b|em|i|del|s|img|hr)(?:[\s>/])/i

const SINGLE_HTTP_URL_RE = /^https?:\/\/\S+$/i

/**
 * Returns `true` when clipboard `text/plain` contains recognizable CommonMark / GFM
 * block or inline syntax that should be parsed into rich ProseMirror nodes on paste.
 */
export function looksLikeMarkdownText(raw: string): boolean {
  const normalized = raw.replace(/\r\n?/g, '\n')
  if (normalized.trim() === '') return false
  return MD_BLOCK_CONSTRUCT_RES.some((re) => re.test(normalized)) || MD_INLINE_CONSTRUCT_RES.some((re) => re.test(normalized))
}

/**
 * Distinguishes real rich HTML (web pages, Docs, ProseMirror slices) from
 * plain-wrapper HTML emitted by code editors (e.g. VS Code `<div><span>...</span></div>`).
 */
export function hasSemanticRichHtml(html: string): boolean {
  return html !== '' && SEMANTIC_RICH_HTML_RE.test(html)
}

/** Returns `true` when pasted text is a single standalone `http(s)://` URL. */
export function isSingleHttpUrl(raw: string): boolean {
  return SINGLE_HTTP_URL_RE.test(raw.trim())
}
