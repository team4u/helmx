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
import type { MarkdownHardBreakStyle, MarkdownSerializationOptions } from './types.js'

const GITHUB_ALERT_ESCAPED_RE =
  /^([ \t]*(?:>[ \t]*)+)\\\[(!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION))\\?\]([ \t]*)$/i

const FENCE_OPEN_RE = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})(.*)$/
const BLOCKQUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}/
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

  let out = ''
  let cursor = 0
  const len = line.length

  while (cursor < len) {
    const tickStart = line.indexOf('`', cursor)
    if (tickStart === -1) {
      out += transform(line.slice(cursor), {
        isLineStart: cursor === 0,
        isLineEnd: true,
      })
      break
    }

    if (tickStart > cursor) {
      out += transform(line.slice(cursor, tickStart), {
        isLineStart: cursor === 0,
        isLineEnd: false,
      })
    }

    let tickEnd = tickStart
    while (tickEnd < len && line[tickEnd] === '`') tickEnd += 1
    const tickLen = tickEnd - tickStart

    let search = tickEnd
    let matchedCloseEnd = -1
    while (search < len) {
      const candidate = line.indexOf('`', search)
      if (candidate === -1) break
      let cEnd = candidate
      while (cEnd < len && line[cEnd] === '`') cEnd += 1
      if (cEnd - candidate === tickLen) {
        matchedCloseEnd = cEnd
        break
      }
      search = cEnd
    }

    if (matchedCloseEnd !== -1) {
      out += line.slice(tickStart, matchedCloseEnd)
      cursor = matchedCloseEnd
    } else {
      out += line.slice(tickStart, tickEnd)
      cursor = tickEnd
    }
  }

  return out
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

  const lines = markdown.split('\n')
  const outLines: string[] = []
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0
  let inListOrQuoteContinuation = false
  let inPlainParagraph = false
  let slotCounter = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!

    if (activeFenceChar !== null) {
      const stripped = line.replace(BLOCKQUOTE_PREFIX_RE, '')
      const closeRe =
        activeFenceChar === '`'
          ? new RegExp(`^\`{${activeFenceLen},}[ \\t]*$`)
          : new RegExp(`^~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(stripped)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      outLines.push(line)
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const rest = fenceMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        inListOrQuoteContinuation = false
        inPlainParagraph = false
        outLines.push(line)
        continue
      }
    }

    if (line.trim() === '') {
      inListOrQuoteContinuation = false
      inPlainParagraph = false
      outLines.push(line)
      continue
    }

    if (needsPromptTagGuard && inListOrQuoteContinuation && STANDALONE_XML_TAG_LINE_RE.test(line)) {
      outLines.push('')
      inListOrQuoteContinuation = false
      inPlainParagraph = false
    } else if (LIST_OR_QUOTE_LINE_RE.test(line)) {
      inListOrQuoteContinuation = true
      inPlainParagraph = false
    }

    let workingLine = line
    if (
      needsLeadingSpaceGuard &&
      inPlainParagraph &&
      !LIST_OR_QUOTE_LINE_RE.test(workingLine) &&
      !/^[ \t]{0,3}#{1,6}[ \t]/.test(workingLine)
    ) {
      const indentMatch = /^([ \t]{1,3})(?=\S)/.exec(workingLine)
      if (indentMatch !== null) {
        const key = `${noncePrefix}${slotCounter}END`
        slotCounter += 1
        slotRestoreMap.set(key, indentMatch[1]!)
        workingLine = `${key}${workingLine.slice(indentMatch[1]!.length)}`
      }
    }

    if (!inListOrQuoteContinuation && !/^[ \t]{0,3}(?:#{1,6}[ \t]|[-*_]{3,}[ \t]*$|\|)/.test(workingLine)) {
      inPlainParagraph = true
    }

    const transformed = needsSlotCheck
      ? transformOutsideInlineCode(workingLine, (segment) => {
          const occs = findTemplateSlotOccurrences(segment)
          if (occs.length === 0) return segment
          let built = ''
          let last = 0
          for (const occ of occs) {
            built += segment.slice(last, occ.from)
            const key = `${noncePrefix}${slotCounter}END`
            slotCounter += 1
            slotRestoreMap.set(key, occ.raw)
            built += key
            last = occ.to
          }
          built += segment.slice(last)
          return built
        })
      : workingLine

    outLines.push(transformed)
  }

  return {
    markdown: outLines.join('\n'),
    slotRestoreMap,
    noncePrefix,
  }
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

  const lines = markdown.split('\n')
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!
    if (activeFenceChar !== null) {
      const stripped = line.replace(BLOCKQUOTE_PREFIX_RE, '')
      const closeRe =
        activeFenceChar === '`'
          ? new RegExp(`^\`{${activeFenceLen},}[ \\t]*$`)
          : new RegExp(`^~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(stripped)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const rest = fenceMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        continue
      }
    }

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

    lines[i] = line
  }

  let joined = lines.join('\n')
  if (!preserveTrailingNewline && joined.endsWith('\n')) {
    joined = joined.slice(0, -1)
  }
  return joined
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
  for (const re of MD_BLOCK_CONSTRUCT_RES) {
    if (re.test(normalized)) return true
  }
  for (const re of MD_INLINE_CONSTRUCT_RES) {
    if (re.test(normalized)) return true
  }
  return false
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
