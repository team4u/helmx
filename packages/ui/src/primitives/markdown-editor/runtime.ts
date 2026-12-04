/**
 * Dynamically imported Headless Milkdown WYSIWYG Markdown runtime for `@helmx/ui`.
 *
 * Encapsulates `@milkdown/core` + CommonMark + GFM + History + ProseMirror + `highlight.js/lib/common`
 * so the editor engine and syntax highlighter stay code-split in async chunks (`vendor-milkdown` /
 * `vendor-markdown`) and never enter initial app or server bundles.
 *
 * Capabilities:
 * 1. Preserves GitHub Alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`)
 *    without `> \[!...]`;
 * 2. Lossless `{{...}}` template slots: protects valid `{{...}}` tokens from GFM autolink/emphasis
 *    splitting on parse and unescapes `\@`, `\_`, `\*`, `\[`, `\]`, `\:`, etc. on serialize;
 * 3. `promptSafe` mode: disables raw HTML block/inline parsing so `<instructions>...</instructions>`,
 *    `<context>`, `<role>`, `<USER_REQUEST>` stay normal editable ProseMirror text (never `atom: true`
 *    `html` nodes) and serialize back verbatim without `\<` backslashes, while keeping standalone
 *    `[label]` unescaped;
 * 4. Trailing newline fidelity & `hardBreakStyle: 'newline'` single-break + plain multi-line paste
 *    support for `composer` mode;
 * 5. Unified `code_block` NodeView (`StandardCodeBlock` visual grammar: 26px sticky header with
 *    searchable language trigger, line-wrap toggle, and copy confirmation) + live `highlight.js`
 *    `Decoration.inline` syntax highlighting.
 */
import { findTemplateSlotOccurrences } from '@helmx/protocol/browser'
import {
  Editor,
  commands,
  commandsCtx,
  config,
  defaultValueCtx,
  editorState,
  editorViewCtx,
  editorViewOptionsCtx,
  init,
  keymap,
  parser,
  parserCtx,
  pasteRule,
  remarkPluginsCtx,
  remarkStringifyOptionsCtx,
  rootCtx,
  schema,
  serializer,
  serializerCtx,
  type CmdKey,
} from '@milkdown/core'
import {
  bulletListSchema,
  commonmark,
  createCodeBlockCommand,
  hardbreakAttr,
  hardbreakSchema,
  imageSchema,
  insertHrCommand,
  linkSchema,
  listItemSchema,
  orderedListSchema,
  paragraphSchema,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/preset-commonmark'
import {
  gfm,
  insertTableCommand,
  toggleStrikethroughCommand,
} from '@milkdown/preset-gfm'
import { history, redoCommand, undoCommand } from '@milkdown/plugin-history'
import { $prose } from '@milkdown/utils'
import { lift, setBlockType } from '@milkdown/prose/commands'
import { Fragment, Slice, type MarkType, type Node as ProseNode, type Schema } from '@milkdown/prose/model'
import { liftListItem } from '@milkdown/prose/schema-list'
import { type EditorState, Plugin, PluginKey, Selection, TextSelection } from '@milkdown/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import hljs from 'highlight.js/lib/common'
import { copyToClipboard } from '../../clipboard.js'
import type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  HljsTokenKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorResolvedImage,
  MarkdownEditorRuntime,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
  RoundTripTestResult,
} from './types.js'

export type {
  CodeBlockLabels,
  CodeBlockPreviewSlot,
  CodeHighlightSpan,
  CodeLanguagePickerRequest,
  GitHubAlertKind,
  HljsTokenKind,
  MarkdownControlAttributes,
  MarkdownEditorActiveState,
  MarkdownEditorCursorContext,
  MarkdownEditorResolvedImage,
  MarkdownEditorRuntime,
  MarkdownHardBreakStyle,
  MarkdownSerializationOptions,
  MarkdownWysiwygEditorInstance,
  MarkdownWysiwygEditorOptions,
  RoundTripTestResult,
}

const DEFAULT_CODE_BLOCK_LABELS: CodeBlockLabels = Object.freeze({
  enableWrap: 'Wrap lines',
  disableWrap: 'Disable line wrap',
  copy: 'Copy code',
  copied: 'Copied',
  editCode: 'Code',
  collapseCode: 'Preview',
  selectLanguage: 'Select code block language',
})

const REMARK_STRINGIFY_OPTIONS = {
  bullet: '-' as const,
  emphasis: '*' as const,
  strong: '*' as const,
  fences: true,
  listItemIndent: 'one' as const,
  rule: '-' as const,
}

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

const STRUCTURED_BLOCK_NODE_NAMES: ReadonlySet<string> = new Set([
  'list_item',
  'blockquote',
  'code_block',
  'table',
  'table_row',
  'table_cell',
  'table_header',
])

const HLJS_TOKEN_CLASSES = {
  comment: 'helmx-md-hljs-comment',
  keyword: 'helmx-md-hljs-keyword',
  title: 'helmx-md-hljs-title',
  type: 'helmx-md-hljs-type',
  string: 'helmx-md-hljs-string',
  variable: 'helmx-md-hljs-variable',
  number: 'helmx-md-hljs-number',
  muted: 'helmx-md-hljs-muted',
  addition: 'helmx-md-hljs-addition',
  deletion: 'helmx-md-hljs-deletion',
} as const

const GITHUB_ALERT_CLASSES = {
  note: 'helmx-md-alert helmx-md-alert--note',
  tip: 'helmx-md-alert helmx-md-alert--tip',
  important: 'helmx-md-alert helmx-md-alert--important',
  warning: 'helmx-md-alert helmx-md-alert--warning',
  caution: 'helmx-md-alert helmx-md-alert--caution',
} as const

const GITHUB_ALERT_PREFIX_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=[ \t]*(?:\n|$))/i

export const EMPTY_ACTIVE_STATE: MarkdownEditorActiveState = Object.freeze({
  headingLevel: 0,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  codeBlock: false,
  codeBlockLanguage: '',
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  linkHref: null,
})

export const EMPTY_CURSOR_CONTEXT: MarkdownEditorCursorContext = Object.freeze({
  textBeforeCursor: '',
  textAfterCursor: '',
  hasSelection: false,
  isAtDocStart: true,
  isAtDocEnd: true,
  inStructuredBlock: false,
})

function resolveHljsTokenKind(rawClassAttr: string, parentClasses: readonly string[]): HljsTokenKind | null {
  const tokens = rawClassAttr.trim().split(/\s+/)
  if (parentClasses.some((cls) => cls.split(/\s+/).includes('hljs-meta')) && tokens.includes('hljs-keyword')) {
    return 'muted'
  }
  if (tokens.includes('hljs-comment') || tokens.includes('hljs-quote')) return 'comment'
  if (tokens.includes('hljs-addition')) return 'addition'
  if (tokens.includes('hljs-deletion')) return 'deletion'
  if (tokens.includes('hljs-title') && tokens.includes('class_')) return 'type'
  if (tokens.includes('hljs-title') || tokens.includes('hljs-section')) return 'title'
  if (
    tokens.includes('hljs-type') ||
    tokens.includes('hljs-class') ||
    tokens.includes('hljs-built_in') ||
    tokens.includes('hljs-bullet')
  ) {
    return 'type'
  }
  if (
    tokens.includes('hljs-keyword') ||
    tokens.includes('hljs-selector-tag') ||
    tokens.includes('hljs-name')
  ) {
    return 'keyword'
  }
  if (
    tokens.includes('hljs-string') ||
    tokens.includes('hljs-regexp') ||
    tokens.includes('hljs-template-tag')
  ) {
    return 'string'
  }
  if (
    tokens.includes('hljs-attr') ||
    tokens.includes('hljs-variable') ||
    tokens.includes('hljs-template-variable') ||
    tokens.includes('hljs-params') ||
    tokens.includes('hljs-attribute') ||
    tokens.includes('hljs-property')
  ) {
    return 'variable'
  }
  if (
    tokens.includes('hljs-number') ||
    tokens.includes('hljs-literal') ||
    tokens.includes('hljs-symbol')
  ) {
    return 'number'
  }
  if (
    tokens.includes('hljs-meta') ||
    tokens.includes('hljs-selector-class') ||
    tokens.includes('hljs-selector-id') ||
    tokens.includes('hljs-tag') ||
    tokens.includes('hljs-subst') ||
    tokens.includes('hljs-operator') ||
    tokens.includes('hljs-punctuation')
  ) {
    return 'muted'
  }
  return null
}

/**
 * Runs `highlight.js/lib/common` on `code` and extracts UTF-16 `[from, to)` highlight spans
 * without touching DOM parsing (gracefully skips `mermaid`, empty, or unregistered languages).
 */
export function extractCodeHighlightSpans(
  code: string,
  language: string,
): ReadonlyArray<CodeHighlightSpan> {
  if (code.length === 0) return []
  const normalizedLang = language.trim().toLowerCase().split(/\s+/)[0] ?? ''
  if (
    normalizedLang === '' ||
    normalizedLang === 'mermaid' ||
    normalizedLang === 'text' ||
    normalizedLang === 'plaintext' ||
    !hljs.getLanguage(normalizedLang)
  ) {
    return []
  }

  let html: string
  try {
    html = hljs.highlight(code, { language: normalizedLang, ignoreIllegals: true }).value
  } catch {
    return []
  }

  const spans: CodeHighlightSpan[] = []
  const stack: Array<{ start: number; rawClass: string }> = []
  let offset = 0
  let i = 0
  const len = html.length

  while (i < len) {
    const ch = html[i]!
    if (ch === '<') {
      const closeIdx = html.indexOf('>', i + 1)
      if (closeIdx === -1) break
      const tagContent = html.slice(i + 1, closeIdx)
      if (tagContent === '/span') {
        const popped = stack.pop()
        if (popped !== undefined && offset > popped.start) {
          const parentClasses = stack.map((entry) => entry.rawClass)
          const token = resolveHljsTokenKind(popped.rawClass, parentClasses)
          if (token !== null) {
            spans.push({
              from: popped.start,
              to: offset,
              token,
              className: HLJS_TOKEN_CLASSES[token],
            })
          }
        }
      } else if (tagContent.startsWith('span')) {
        const classMatch = /class="([^"]*)"/.exec(tagContent)
        stack.push({ start: offset, rawClass: classMatch?.[1] ?? '' })
      }
      i = closeIdx + 1
      continue
    }

    if (ch === '&') {
      const semiIdx = html.indexOf(';', i + 1)
      if (semiIdx !== -1 && semiIdx - i <= 12) {
        const entity = html.slice(i + 1, semiIdx)
        if (
          entity === 'amp' ||
          entity === 'lt' ||
          entity === 'gt' ||
          entity === 'quot' ||
          entity === 'apos'
        ) {
          offset += 1
          i = semiIdx + 1
          continue
        }
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const cp = Number.parseInt(entity.slice(2), 16)
          if (Number.isFinite(cp) && cp >= 0) {
            offset += String.fromCodePoint(cp).length
            i = semiIdx + 1
            continue
          }
        } else if (entity.startsWith('#')) {
          const cp = Number.parseInt(entity.slice(1), 10)
          if (Number.isFinite(cp) && cp >= 0) {
            offset += String.fromCodePoint(cp).length
            i = semiIdx + 1
            continue
          }
        }
      }
    }

    offset += 1
    i += 1
  }

  if (offset !== code.length) return []
  return spans
}

const codeBlockSpanCache = new WeakMap<ProseNode, ReadonlyArray<CodeHighlightSpan>>()

function buildCodeBlockHighlightDecorations(doc: ProseNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true
    if (node.textContent.length === 0) return false
    let spans = codeBlockSpanCache.get(node)
    if (spans === undefined) {
      const lang = typeof node.attrs.language === 'string' ? node.attrs.language : ''
      spans = extractCodeHighlightSpans(node.textContent, lang)
      codeBlockSpanCache.set(node, spans)
    }
    const contentStart = pos + 1
    for (const span of spans) {
      decorations.push(
        Decoration.inline(contentStart + span.from, contentStart + span.to, {
          class: HLJS_TOKEN_CLASSES[span.token],
        }),
      )
    }
    return false
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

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

interface PreProcessedMarkdown {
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

function preProcessMarkdownForParse(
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

interface MdastLikeNode {
  type?: string
  value?: string
  children?: MdastLikeNode[]
}

function restoreSlotsInMdast(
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

function isDocVisuallyEmpty(doc: ProseNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild !== null &&
    doc.firstChild.type.name === 'paragraph' &&
    doc.firstChild.content.size === 0
  )
}

function isMarkActive(state: EditorState, markType: MarkType | undefined): boolean {
  if (markType === undefined) return false
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const marks = state.storedMarks ?? $from.marks()
    return Boolean(markType.isInSet(marks))
  }
  return state.doc.rangeHasMark(from, to, markType)
}

function getActiveLinkHref(state: EditorState, linkType: MarkType | undefined): string | null {
  if (linkType === undefined) return null
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const mark = linkType.isInSet(state.storedMarks ?? $from.marks())
    if (mark !== undefined && mark !== null) {
      return typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
    }
    return null
  }
  let href: string | null = null
  state.doc.nodesBetween(from, to, (node) => {
    if (href !== null) return false
    const mark = linkType.isInSet(node.marks)
    if (mark !== undefined && mark !== null) {
      href = typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
      return false
    }
    return true
  })
  return href
}

function computeActiveState(state: EditorState | undefined): MarkdownEditorActiveState {
  if (!state?.selection) return EMPTY_ACTIVE_STATE
  const { $from } = state.selection
  let headingLevel: 0 | 1 | 2 | 3 = 0
  let codeBlock = false
  let codeBlockLanguage = ''
  let blockquote = false
  let bulletList = false
  let orderedList = false
  let taskList = false
  let sawListContainer = false

  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth)
    const name = node.type.name
    if (name === 'heading' && headingLevel === 0) {
      const level = Number(node.attrs.level)
      if (level === 1 || level === 2 || level === 3) {
        headingLevel = level
      }
    } else if (name === 'code_block' && !codeBlock) {
      codeBlock = true
      codeBlockLanguage = typeof node.attrs.language === 'string' ? node.attrs.language : ''
    } else if (name === 'blockquote') {
      blockquote = true
    } else if (name === 'list_item' && !sawListContainer) {
      if (node.attrs.checked !== null && node.attrs.checked !== undefined) {
        taskList = true
      }
    } else if (name === 'bullet_list' && !sawListContainer) {
      sawListContainer = true
      if (!taskList) bulletList = true
    } else if (name === 'ordered_list' && !sawListContainer) {
      sawListContainer = true
      orderedList = true
    }
  }

  const marks = state.schema.marks
  return {
    headingLevel,
    bold: isMarkActive(state, marks.strong),
    italic: isMarkActive(state, marks.emphasis),
    strike: isMarkActive(state, marks.strike_through),
    inlineCode: isMarkActive(state, marks.inlineCode),
    codeBlock,
    codeBlockLanguage,
    bulletList,
    orderedList,
    taskList,
    blockquote,
    linkHref: getActiveLinkHref(state, marks.link),
  }
}

const LEAF_TEXT_SERIALIZER = (leaf: ProseNode): string =>
  leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC'

function computeCursorContext(state: EditorState | undefined): MarkdownEditorCursorContext {
  if (!state?.selection) return EMPTY_CURSOR_CONTEXT
  const { from, to, empty, $from } = state.selection
  let inStructuredBlock = false
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if (STRUCTURED_BLOCK_NODE_NAMES.has($from.node(depth).type.name)) {
      inStructuredBlock = true
      break
    }
  }
  const textBeforeCursor = state.doc.textBetween(0, from, '\n', LEAF_TEXT_SERIALIZER)
  const textAfterCursor = state.doc.textBetween(to, state.doc.content.size, '\n', LEAF_TEXT_SERIALIZER)
  const startPos = Selection.atStart(state.doc).from
  const endPos = Selection.atEnd(state.doc).to
  return {
    textBeforeCursor,
    textAfterCursor,
    hasSelection: !empty,
    isAtDocStart: empty && from <= startPos,
    isAtDocEnd: empty && to >= endPos,
    inStructuredBlock,
  }
}

function resolveDeleteStartPos(doc: ProseNode, cursorPos: number, deleteChars: number): number {
  if (deleteChars <= 0) return cursorPos
  const $cursor = doc.resolve(cursorPos)
  const blockStart = $cursor.start()
  if (cursorPos - blockStart >= deleteChars) {
    const candidatePos = cursorPos - deleteChars
    const textSlice = doc.textBetween(candidatePos, cursorPos, '\n', LEAF_TEXT_SERIALIZER)
    if (textSlice.length === deleteChars) {
      return candidatePos
    }
  }

  let low = 0
  let high = cursorPos
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const len = doc.textBetween(mid, cursorPos, '\n', LEAF_TEXT_SERIALIZER).length
    if (len >= deleteChars) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return Math.max(1, low - 1)
}

function buildPlainTextSlice(pmSchema: Schema, rawText: string, newlineAsHardbreak: boolean): Slice {
  const normalized = rawText.replace(/\r\n?/g, '\n')
  const paragraphType = pmSchema.nodes.paragraph
  const hardbreakType = pmSchema.nodes.hardbreak
  if (!paragraphType) {
    return new Slice(Fragment.from(pmSchema.text(normalized)), 0, 0)
  }

  if (!newlineAsHardbreak) {
    const paragraphs = normalized.split('\n').map((line) =>
      paragraphType.create(null, line.length > 0 ? [pmSchema.text(line)] : []),
    )
    return new Slice(Fragment.fromArray(paragraphs), 1, 1)
  }

  const blocks = normalized.split(/\n{2,}/)
  const paragraphs = blocks.map((block) => {
    const lines = block.split('\n')
    const inlineNodes: ProseNode[] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (i > 0 && hardbreakType !== undefined) {
        inlineNodes.push(hardbreakType.create({ isInline: true }))
      }
      if (line.length > 0) {
        inlineNodes.push(pmSchema.text(line))
      }
    }
    return paragraphType.create(null, inlineNodes)
  })
  return new Slice(Fragment.fromArray(paragraphs), 1, 1)
}

function replaceRangeWithPlainFragment(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  hardBreakStyle: MarkdownHardBreakStyle,
): void {
  const { state } = view
  const normalized = text.replace(/\r\n?/g, '\n')
  const inCodeBlock = findEnclosingNodeDepth(state, 'code_block') !== -1

  if (normalized === '') {
    if (from !== to) {
      const tr = state.tr.delete(from, to)
      view.dispatch(tr.scrollIntoView())
    }
    return
  }

  if (inCodeBlock || !normalized.includes('\n')) {
    let tr = state.tr.insertText(normalized, from, to)
    const endPos = from + normalized.length
    tr = tr.setSelection(TextSelection.create(tr.doc, endPos))
    view.dispatch(tr.scrollIntoView())
    return
  }

  const slice = buildPlainTextSlice(state.schema, normalized, hardBreakStyle === 'newline')
  const tr = state.tr.replaceRange(from, to, slice)
  view.dispatch(tr.scrollIntoView())
}

function buildTemplateSlotDecorations(doc: ProseNode, enabled: boolean): DecorationSet {
  if (!enabled) return DecorationSet.empty
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (!node.isText || typeof node.text !== 'string' || !node.text.includes('{{')) return true
    if (node.marks.some((mark) => mark.type.name === 'inlineCode')) return true
    const occs = findTemplateSlotOccurrences(node.text)
    for (const occ of occs) {
      decorations.push(
        Decoration.inline(pos + occ.from, pos + occ.to, {
          class: 'helmx-md-slot-pill',
          'data-slot-kind': occ.kind,
          ...(occ.format !== undefined ? { 'data-slot-format': occ.format } : {}),
        }),
      )
    }
    return true
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

function buildGitHubAlertDecorations(doc: ProseNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') return false
    if (node.type.name === 'blockquote') {
      const firstChild = node.firstChild
      if (firstChild !== null && firstChild.type.name === 'paragraph') {
        const match = GITHUB_ALERT_PREFIX_RE.exec(firstChild.textContent)
        if (match !== null) {
          const kind = match[1]!.toLowerCase() as GitHubAlertKind
          decorations.push(
            Decoration.node(pos, pos + node.nodeSize, {
              class: GITHUB_ALERT_CLASSES[kind],
              'data-alert-type': kind,
            }),
          )
        }
      }
    }
    return true
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}

function findEnclosingNodeDepth(state: EditorState, nodeName: string): number {
  const { $from } = state.selection
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.node(depth).type.name === nodeName) return depth
  }
  return -1
}

function findMarkRange(
  state: EditorState,
  pos: number,
  markType: MarkType,
): { from: number; to: number } | null {
  const $pos = state.doc.resolve(pos)
  const parent = $pos.parent
  const parentStart = $pos.start()
  let from = -1
  let to = -1

  parent.forEach((child, offset) => {
    const childStart = parentStart + offset
    const childEnd = childStart + child.nodeSize
    if (childStart <= pos && pos <= childEnd && markType.isInSet(child.marks)) {
      if (from === -1) from = childStart
      to = childEnd
    }
  })

  if (from === -1 || to === -1) return null
  return { from, to }
}

function createNoopDestroyedInstance(initialMarkdown: string): MarkdownWysiwygEditorInstance {
  const noop = (): void => {}
  return {
    toggleHeading: noop,
    toggleBold: noop,
    toggleItalic: noop,
    toggleStrike: noop,
    toggleInlineCode: noop,
    insertCodeBlock: noop,
    setCodeBlockLanguage: noop,
    toggleBulletList: noop,
    toggleOrderedList: noop,
    toggleTaskList: noop,
    toggleBlockquote: noop,
    insertHr: noop,
    setLink: noop,
    insertImage: noop,
    insertLink: noop,
    insertTable: noop,
    undo: noop,
    redo: noop,
    setEditable: noop,
    setPlaceholder: noop,
    setHighlightTemplateSlots: noop,
    setCodeBlockLabels: noop,
    refreshCodeBlockPreviews: noop,
    setControlAttributes: noop,
    setMarkdown: noop,
    applyMarkdownEdit: noop,
    getCursorContext: () => EMPTY_CURSOR_CONTEXT,
    replaceBeforeCursor: noop,
    insertText: noop,
    replaceAllPlainText: noop,
    focus: noop,
    getActiveState: () => EMPTY_ACTIVE_STATE,
    getMarkdown: () => initialMarkdown,
    destroy: noop,
  }
}

const INTERACTION_PLUGIN_KEY = new PluginKey('helmx-md-editor-interaction')
const SLOT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-slot-decorations')
const CODE_HIGHLIGHT_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-code-highlight')
const ALERT_DECORATION_PLUGIN_KEY = new PluginKey<DecorationSet>('helmx-md-alert-decorations')

let codePreviewSlotSeq = 0

const SVG_NS = 'http://www.w3.org/2000/svg'

function createVectorIcon(
  ownerDocument: Document,
  size: number,
  paths: ReadonlyArray<Record<string, string>>,
): SVGSVGElement {
  const svg = ownerDocument.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.75')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const spec of paths) {
    const tag = spec.tag ?? 'path'
    const el = ownerDocument.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(spec)) {
      if (k !== 'tag') el.setAttribute(k, v)
    }
    svg.appendChild(el)
  }
  return svg
}

interface CodeBlockNodeViewController {
  syncState: () => void
  syncSelection: (state: EditorState) => void
  destroy: () => void
}

function normalizeCodeFenceLanguage(rawLanguage: string): string {
  return rawLanguage.trim().toLowerCase().split(/\s+/)[0] ?? ''
}

function isSelectionTouchingRange(state: EditorState, blockPos: number, blockNodeSize: number): boolean {
  const contentStart = blockPos + 1
  const contentEnd = blockPos + blockNodeSize - 1
  const { from, to } = state.selection
  return from <= contentEnd && to >= contentStart
}

function createCodeBlockNodeView(params: {
  initialNode: ProseNode
  view: EditorView
  getPos: (() => number | undefined) | boolean
  ownerDocument: Document
  isEditable: () => boolean
  getLabels: () => CodeBlockLabels
  hasPreview: (language: string) => boolean
  upsertPreviewSlot: (slot: CodeBlockPreviewSlot) => void
  removePreviewSlot: (slotId: string) => void
  onRequestLanguagePicker?: (req: CodeLanguagePickerRequest) => void
  onRegisterController: (ctrl: CodeBlockNodeViewController) => () => void
}) {
  const {
    ownerDocument,
    view,
    isEditable,
    getLabels,
    hasPreview,
    upsertPreviewSlot,
    removePreviewSlot,
    onRequestLanguagePicker,
  } = params
  const slotId = `helmx-md-preview-${++codePreviewSlotSeq}`
  let currentNode = params.initialNode
  let currentLanguage =
    typeof currentNode.attrs.language === 'string' ? currentNode.attrs.language : ''
  let normalizedLanguage = normalizeCodeFenceLanguage(currentLanguage)
  let previewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)

  const resolvePos = (): number | undefined =>
    typeof params.getPos === 'function' ? params.getPos() : undefined

  const initialPos = resolvePos()
  const initiallyInside =
    initialPos !== undefined && view.state?.selection
      ? isSelectionTouchingRange(view.state, initialPos, currentNode.nodeSize)
      : false

  let editExpanded =
    !previewable || currentNode.textContent.trim() === '' || initiallyInside
  let wrapped = false
  let copied = false
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null
  let destroyed = false

  const wrapEl = ownerDocument.createElement('div')
  wrapEl.className = 'helmx-md-codeblock'

  const headerEl = ownerDocument.createElement('div')
  headerEl.className = 'helmx-md-codeblock-header'
  headerEl.setAttribute('contenteditable', 'false')

  const langBtn = ownerDocument.createElement('button')
  langBtn.type = 'button'
  langBtn.className = 'helmx-md-codeblock-lang-btn'

  const langTextEl = ownerDocument.createElement('span')
  langTextEl.className = 'helmx-md-codeblock-lang-text'
  langTextEl.textContent = currentLanguage === '' ? 'text' : currentLanguage

  const chevronSvg = createVectorIcon(ownerDocument, 11, [{ d: 'm6 9 6 6 6-6' }])
  langBtn.append(langTextEl, chevronSvg)

  const actionsEl = ownerDocument.createElement('div')
  actionsEl.className = 'helmx-md-codeblock-actions'

  const modeBtn = ownerDocument.createElement('button')
  modeBtn.type = 'button'
  modeBtn.className = 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden'

  const wrapBtn = ownerDocument.createElement('button')
  wrapBtn.type = 'button'
  wrapBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn'
  wrapBtn.setAttribute('aria-pressed', 'false')
  wrapBtn.appendChild(
    createVectorIcon(ownerDocument, 12, [
      { tag: 'line', x1: '3', y1: '6', x2: '21', y2: '6' },
      { d: 'M3 12h15a3 3 0 1 1 0 6h-4' },
      { tag: 'polyline', points: '16 16 14 18 16 20' },
      { tag: 'line', x1: '3', y1: '18', x2: '10', y2: '18' },
    ]),
  )

  const copyBtn = ownerDocument.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'

  const renderCopyIcon = (isCopied: boolean): void => {
    const icon = isCopied
      ? createVectorIcon(ownerDocument, 12, [{ tag: 'polyline', points: '20 6 9 17 4 12' }])
      : createVectorIcon(ownerDocument, 12, [
          { tag: 'rect', width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' },
          { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' },
        ])
    copyBtn.replaceChildren(icon)
  }
  renderCopyIcon(false)

  actionsEl.append(modeBtn, wrapBtn, copyBtn)
  headerEl.append(langBtn, actionsEl)

  const preEl = ownerDocument.createElement('pre')
  preEl.className = 'helmx-md-codeblock-pre'

  const codeEl = ownerDocument.createElement('code')
  codeEl.className = 'helmx-md-codeblock-code'
  preEl.appendChild(codeEl)

  const previewContainerEl = ownerDocument.createElement('div')
  previewContainerEl.className = 'helmx-md-code-preview helmx-md-code-preview--hidden'
  previewContainerEl.setAttribute('contenteditable', 'false')

  wrapEl.append(headerEl, preEl, previewContainerEl)

  const syncDomAndPreview = (): void => {
    if (destroyed) return
    normalizedLanguage = normalizeCodeFenceLanguage(currentLanguage)
    const nextPreviewable = normalizedLanguage !== '' && hasPreview(normalizedLanguage)
    if (nextPreviewable !== previewable) {
      previewable = nextPreviewable
      if (previewable) {
        const posNow = resolvePos()
        const insideNow =
          posNow !== undefined && view.state?.selection
            ? isSelectionTouchingRange(view.state, posNow, currentNode.nodeSize)
            : false
        editExpanded = currentNode.textContent.trim() === '' || insideNow
      } else {
        editExpanded = true
      }
    }

    const labels = getLabels()
    const editableNow = isEditable()
    langBtn.disabled = !editableNow
    langBtn.setAttribute('aria-label', labels.selectLanguage)
    langBtn.title = labels.selectLanguage

    const isCollapsedPreviewOnly = previewable && !editExpanded

    if (previewable) {
      modeBtn.className = 'helmx-md-codeblock-mode-btn'
      modeBtn.textContent = editExpanded ? labels.collapseCode : labels.editCode
      modeBtn.setAttribute('aria-pressed', editExpanded ? 'true' : 'false')
      previewContainerEl.className = editExpanded
        ? 'helmx-md-code-preview helmx-md-code-preview--split'
        : 'helmx-md-code-preview'
      upsertPreviewSlot({
        id: slotId,
        container: previewContainerEl,
        language: normalizedLanguage,
        code: currentNode.textContent,
      })
    } else {
      modeBtn.className = 'helmx-md-codeblock-mode-btn helmx-md-codeblock-mode-btn--hidden'
      previewContainerEl.className = 'helmx-md-code-preview helmx-md-code-preview--hidden'
      removePreviewSlot(slotId)
    }

    if (isCollapsedPreviewOnly) {
      preEl.className = 'helmx-md-codeblock-pre helmx-md-codeblock-pre--collapsed'
      wrapBtn.className =
        'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn helmx-md-codeblock-wrap-btn--hidden'
    } else {
      preEl.className = wrapped
        ? 'helmx-md-codeblock-pre helmx-md-codeblock-pre--wrap'
        : 'helmx-md-codeblock-pre'
      wrapBtn.className = 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn'
    }

    const wrapLabel = wrapped ? labels.disableWrap : labels.enableWrap
    wrapBtn.setAttribute('aria-label', wrapLabel)
    wrapBtn.title = wrapLabel
    wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false')

    const copyLabel = copied ? labels.copied : labels.copy
    copyBtn.setAttribute('aria-label', copyLabel)
    copyBtn.title = copyLabel
    if (copied) copyBtn.setAttribute('data-copied', 'true')
    else copyBtn.removeAttribute('data-copied')
  }

  const focusInsideBlock = (): void => {
    const pos = resolvePos()
    if (pos === undefined) return
    const targetOffset = Math.min(view.state.doc.content.size, pos + currentNode.nodeSize - 1)
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, targetOffset)))
    view.focus()
  }

  const moveSelectionOutsideBlockIfInside = (): void => {
    const pos = resolvePos()
    if (pos === undefined) return
    if (!isSelectionTouchingRange(view.state, pos, currentNode.nodeSize)) return
    const afterPos = pos + currentNode.nodeSize
    if (afterPos < view.state.doc.content.size) {
      const nextSel = Selection.near(view.state.doc.resolve(afterPos), 1)
      if (!isSelectionTouchingRange(view.state.apply(view.state.tr.setSelection(nextSel)), pos, currentNode.nodeSize)) {
        view.dispatch(view.state.tr.setSelection(nextSel))
        return
      }
    }
    if (pos > 0) {
      const prevSel = Selection.near(view.state.doc.resolve(pos), -1)
      view.dispatch(view.state.tr.setSelection(prevSel))
    }
  }

  syncDomAndPreview()

  langBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  langBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed || !isEditable()) return
    onRequestLanguagePicker?.({
      anchorEl: langBtn,
      pos: resolvePos(),
      language: currentLanguage,
    })
  })

  modeBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  modeBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed || !previewable) return
    if (editExpanded) {
      moveSelectionOutsideBlockIfInside()
      editExpanded = false
      syncDomAndPreview()
    } else {
      editExpanded = true
      syncDomAndPreview()
      if (isEditable()) {
        focusInsideBlock()
      }
    }
  })

  previewContainerEl.addEventListener('click', (event) => {
    if (destroyed || !previewable || editExpanded || !isEditable()) return
    const target = event.target
    if (target instanceof Element && target.closest('button, a, input, select, textarea') !== null) {
      return
    }
    event.preventDefault()
    editExpanded = true
    syncDomAndPreview()
    focusInsideBlock()
  })

  wrapBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  wrapBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed) return
    wrapped = !wrapped
    syncDomAndPreview()
  })

  copyBtn.addEventListener('mousedown', (event) => {
    event.preventDefault()
    event.stopPropagation()
  })

  copyBtn.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (destroyed) return
    void copyToClipboard(currentNode.textContent).then(() => {
      if (destroyed) return
      copied = true
      renderCopyIcon(true)
      syncDomAndPreview()
      if (copyResetTimer !== null) clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null
        if (destroyed) return
        copied = false
        renderCopyIcon(false)
        syncDomAndPreview()
      }, 1500)
    })
  })

  const destroyController = (): void => {
    if (destroyed) return
    destroyed = true
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer)
      copyResetTimer = null
    }
    removePreviewSlot(slotId)
    unregister()
  }

  const unregister = params.onRegisterController({
    syncState: syncDomAndPreview,
    syncSelection(nextState: EditorState) {
      if (destroyed || !previewable || editExpanded) return
      const pos = resolvePos()
      if (pos !== undefined && isSelectionTouchingRange(nextState, pos, currentNode.nodeSize)) {
        editExpanded = true
        syncDomAndPreview()
      }
    },
    destroy: destroyController,
  })

  return {
    dom: wrapEl,
    contentDOM: codeEl,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      const prevCode = currentNode.textContent
      currentNode = updatedNode
      const nextLanguage =
        typeof updatedNode.attrs.language === 'string' ? updatedNode.attrs.language : ''
      const langChanged = nextLanguage !== currentLanguage
      if (langChanged) {
        currentLanguage = nextLanguage
        langTextEl.textContent = currentLanguage === '' ? 'text' : currentLanguage
      }
      if (langChanged || updatedNode.textContent !== prevCode) {
        syncDomAndPreview()
      }
      return true
    },
    stopEvent(event: Event): boolean {
      return (
        event.target instanceof Node &&
        (headerEl.contains(event.target) || previewContainerEl.contains(event.target))
      )
    },
    ignoreMutation(mutation: { target: Node }): boolean {
      return !codeEl.contains(mutation.target)
    },
    destroy(): void {
      destroyController()
    },
  }
}

function isDirectExternalImageSrc(src: string): boolean {
  const trimmed = src.trim()
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('//')
  )
}

function isSafeResolvedImageUrl(url: string): boolean {
  const trimmed = url.trim()
  return (
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/')
  )
}

function createResolvedImageNodeView(
  initialNode: ProseNode,
  ownerDocument: Document,
  resolveImageSrc: (src: string, signal: AbortSignal) => Promise<MarkdownEditorResolvedImage | null>,
  onRegisterCleanup?: (cleanup: () => void) => () => void,
) {
  const wrap = ownerDocument.createElement('span')
  wrap.className = 'helmx-md-image-wrap'

  let currentNode = initialNode
  let currentSrc = typeof initialNode.attrs.src === 'string' ? initialNode.attrs.src : ''
  let nodeDestroyed = false
  let activeAbort: AbortController | null = null
  let activeDispose: (() => void) | null = null
  let loadSeq = 0
  let unregisterCleanup: (() => void) | null = null

  const releaseActive = (): void => {
    activeAbort?.abort()
    activeAbort = null
    if (activeDispose !== null) {
      const fn = activeDispose
      activeDispose = null
      try {
        fn()
      } catch {
        // Ignore teardown errors from image cache release.
      }
    }
  }

  const destroyNodeView = (): void => {
    if (nodeDestroyed) return
    nodeDestroyed = true
    loadSeq += 1
    unregisterCleanup?.()
    unregisterCleanup = null
    releaseActive()
  }

  if (onRegisterCleanup !== undefined) {
    unregisterCleanup = onRegisterCleanup(destroyNodeView)
  }

  const renderPlaceholder = (altText: string, rawSrc: string): void => {
    const chip = ownerDocument.createElement('span')
    chip.className = 'helmx-md-image-placeholder'
    chip.textContent = altText || rawSrc || 'image'
    chip.setAttribute('data-raw-src', rawSrc)
    wrap.replaceChildren(chip)
  }

  const renderImg = (resolvedUrl: string, rawSrc: string, altText: string, titleText: string): void => {
    const img = ownerDocument.createElement('img')
    img.className = 'helmx-md-image'
    img.src = resolvedUrl
    img.alt = altText
    if (titleText !== '') img.title = titleText
    img.setAttribute('data-raw-src', rawSrc)
    img.addEventListener('error', () => {
      if (!nodeDestroyed) {
        renderPlaceholder(altText, rawSrc)
      }
    })
    wrap.replaceChildren(img)
  }

  const loadSrc = (node: ProseNode): void => {
    releaseActive()
    loadSeq += 1
    const seq = loadSeq
    const rawSrc = typeof node.attrs.src === 'string' ? node.attrs.src : ''
    const altText = typeof node.attrs.alt === 'string' ? node.attrs.alt : ''
    const titleText = typeof node.attrs.title === 'string' ? node.attrs.title : ''
    currentSrc = rawSrc

    if (rawSrc.trim() === '') {
      renderPlaceholder(altText, rawSrc)
      return
    }
    if (isDirectExternalImageSrc(rawSrc)) {
      renderImg(rawSrc, rawSrc, altText, titleText)
      return
    }
    if (/^file:/i.test(rawSrc.trim())) {
      renderPlaceholder(altText, rawSrc)
      return
    }

    renderPlaceholder(altText, rawSrc)
    const controller = new AbortController()
    activeAbort = controller

    void resolveImageSrc(rawSrc, controller.signal)
      .then((resolved) => {
        if (nodeDestroyed || controller.signal.aborted || seq !== loadSeq) {
          resolved?.dispose?.()
          return
        }
        if (resolved === null || !isSafeResolvedImageUrl(resolved.url)) {
          resolved?.dispose?.()
          renderPlaceholder(altText, rawSrc)
          return
        }
        activeDispose = resolved.dispose ?? null
        const latestAlt = typeof currentNode.attrs.alt === 'string' ? currentNode.attrs.alt : altText
        const latestTitle = typeof currentNode.attrs.title === 'string' ? currentNode.attrs.title : titleText
        renderImg(resolved.url, rawSrc, latestAlt, latestTitle)
      })
      .catch(() => {
        if (!nodeDestroyed && seq === loadSeq) {
          renderPlaceholder(altText, rawSrc)
        }
      })
  }

  loadSrc(initialNode)

  return {
    dom: wrap,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      currentNode = updatedNode
      const nextSrc = typeof updatedNode.attrs.src === 'string' ? updatedNode.attrs.src : ''
      const nextAlt = typeof updatedNode.attrs.alt === 'string' ? updatedNode.attrs.alt : ''
      const nextTitle = typeof updatedNode.attrs.title === 'string' ? updatedNode.attrs.title : ''
      if (nextSrc !== currentSrc) {
        loadSrc(updatedNode)
        return true
      }
      const img = wrap.querySelector('img')
      if (img !== null) {
        img.alt = nextAlt
        if (nextTitle !== '') img.title = nextTitle
        else img.removeAttribute('title')
      } else {
        const chip = wrap.querySelector('.helmx-md-image-placeholder')
        if (chip !== null) {
          chip.textContent = nextAlt || nextSrc || 'image'
        }
      }
      return true
    },
    destroy(): void {
      destroyNodeView()
    },
  }
}

function createTableNodeView(node: ProseNode, ownerDocument: Document) {
  const wrap = ownerDocument.createElement('div')
  wrap.className = 'helmx-md-table-wrap'
  const table = ownerDocument.createElement('table')
  const tbody = ownerDocument.createElement('tbody')
  table.appendChild(tbody)
  wrap.appendChild(table)

  return {
    dom: wrap,
    contentDOM: tbody,
    update(updatedNode: ProseNode): boolean {
      return updatedNode.type === node.type
    },
    ignoreMutation(mutation: { type: string; target: Node }): boolean {
      return (
        mutation.type === 'attributes' &&
        (mutation.target === wrap || mutation.target === table)
      )
    },
  }
}

function remarkDisableRawHtml(this: { data: () => unknown }): void {
  const data = this.data() as Record<string, unknown>
  const extensions = (data.micromarkExtensions as unknown[] | undefined) ?? []
  extensions.push({ disable: { null: ['htmlFlow', 'htmlText'] } })
  data.micromarkExtensions = extensions
}

function hasImageClipboardPayload(dt: DataTransfer | null): boolean {
  if (!dt) return false
  for (const file of Array.from(dt.files ?? [])) {
    if (file.type.startsWith('image/')) return true
  }
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) return true
  }
  return false
}

function syncDomAttributes(
  dom: HTMLElement,
  params: {
    isEmpty: boolean
    placeholder?: string
  } & MarkdownControlAttributes,
): void {
  if (params.isEmpty) dom.setAttribute('data-empty', 'true')
  else dom.removeAttribute('data-empty')

  if (params.placeholder && params.placeholder !== '') {
    dom.setAttribute('data-placeholder', params.placeholder)
  } else {
    dom.removeAttribute('data-placeholder')
  }

  if (params.controlId && params.controlId !== '') dom.setAttribute('id', params.controlId)
  else dom.removeAttribute('id')

  if (params.ariaLabel && params.ariaLabel !== '') dom.setAttribute('aria-label', params.ariaLabel)
  else dom.removeAttribute('aria-label')

  if (params.ariaDescribedBy && params.ariaDescribedBy !== '') {
    dom.setAttribute('aria-describedby', params.ariaDescribedBy)
  } else {
    dom.removeAttribute('aria-describedby')
  }

  if (params.ariaInvalid) dom.setAttribute('aria-invalid', 'true')
  else dom.removeAttribute('aria-invalid')

  if (params.ariaRequired) dom.setAttribute('aria-required', 'true')
  else dom.removeAttribute('aria-required')
}

export async function createMarkdownWysiwygEditor(
  options: MarkdownWysiwygEditorOptions,
): Promise<MarkdownWysiwygEditorInstance> {
  if (options.signal?.aborted) {
    return createNoopDestroyedInstance(options.initialMarkdown)
  }

  const promptSafe = options.promptSafe === true
  const hardBreakStyle: MarkdownHardBreakStyle = options.hardBreakStyle ?? 'backslash'

  let destroyed = false
  let cleanedUp = false
  let hydrated = false
  let suppressUserChange = false
  let editable = options.editable ?? true
  let highlightSlots = options.highlightTemplateSlots === true
  let placeholder = options.placeholder
  let codeBlockLabels: CodeBlockLabels = options.codeBlockLabels ?? DEFAULT_CODE_BLOCK_LABELS
  let controlAttrs: MarkdownControlAttributes = {
    controlId: options.controlId,
    ariaLabel: options.ariaLabel,
    ariaDescribedBy: options.ariaDescribedBy,
    ariaInvalid: options.ariaInvalid,
    ariaRequired: options.ariaRequired,
  }
  let preserveTrailingNewline = options.initialMarkdown.endsWith('\n')
  let lastSerialized = options.initialMarkdown

  let activeSlotRestoreMap = new Map<string, string>()
  let activeNoncePrefix = 'HELMXSLOTTOKEN'

  const prepareMarkdownForParse = (raw: string): string => {
    const pre = preProcessMarkdownForParse(raw, { promptSafe, hardBreakStyle })
    activeSlotRestoreMap = pre.slotRestoreMap
    activeNoncePrefix = pre.noncePrefix
    return pre.markdown
  }

  let editor: Editor | null = null
  const activeNodeViewCleanups = new Set<() => void>()
  const activeCodeBlockControllers = new Set<CodeBlockNodeViewController>()
  const previewSlotsById = new Map<string, CodeBlockPreviewSlot>()

  const emitPreviewSlots = (): void => {
    if (destroyed) return
    options.onCodeBlockPreviewSlotsChange?.([...previewSlotsById.values()])
  }

  const upsertPreviewSlot = (slot: CodeBlockPreviewSlot): void => {
    const existing = previewSlotsById.get(slot.id)
    if (
      existing !== undefined &&
      existing.container === slot.container &&
      existing.language === slot.language &&
      existing.code === slot.code
    ) {
      return
    }
    previewSlotsById.set(slot.id, slot)
    emitPreviewSlots()
  }

  const removePreviewSlot = (slotId: string): void => {
    if (previewSlotsById.delete(slotId)) {
      emitPreviewSlots()
    }
  }

  const registerNodeViewCleanup = (cleanup: () => void): (() => void) => {
    activeNodeViewCleanups.add(cleanup)
    return () => {
      activeNodeViewCleanups.delete(cleanup)
    }
  }
  const registerCodeBlockController = (ctrl: CodeBlockNodeViewController): (() => void) => {
    activeCodeBlockControllers.add(ctrl)
    return () => {
      activeCodeBlockControllers.delete(ctrl)
    }
  }
  const syncCodeBlockControllers = (): void => {
    for (const ctrl of activeCodeBlockControllers) {
      ctrl.syncState()
    }
  }
  const flushNodeViewCleanups = (): void => {
    const codeCtrls = [...activeCodeBlockControllers]
    activeCodeBlockControllers.clear()
    for (const ctrl of codeCtrls) {
      try {
        ctrl.destroy()
      } catch {
        // Ignore teardown errors.
      }
    }
    const fns = [...activeNodeViewCleanups]
    activeNodeViewCleanups.clear()
    for (const fn of fns) {
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
    if (previewSlotsById.size > 0) {
      previewSlotsById.clear()
      options.onCodeBlockPreviewSlotsChange?.([])
    }
  }

  const mountEl = options.container.ownerDocument.createElement('div')
  mountEl.className = 'helmx-md-mount'
  options.container.appendChild(mountEl)

  const cleanupMountedEditor = (): void => {
    if (cleanedUp) return
    cleanedUp = true
    destroyed = true
    options.signal?.removeEventListener('abort', onAbort)
    flushNodeViewCleanups()
    mountEl.remove()
    const target = editor
    editor = null
    if (target !== null) {
      void target
        .destroy(true)
        .catch(() => {
          // Ignore teardown errors during unmount.
        })
        .finally(() => {
          mountEl.remove()
        })
    }
  }

  function onAbort(): void {
    destroyed = true
    if (hydrated) {
      cleanupMountedEditor()
    }
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const serializeDoc = (doc: ProseNode): string => {
    if (editor === null) return lastSerialized
    if (isDocVisuallyEmpty(doc) && !preserveTrailingNewline) {
      lastSerialized = ''
      return ''
    }
    const raw = editor.action((ctx) => ctx.get(serializerCtx)(doc))
    const processed = postProcessSerializedMarkdown(raw, {
      promptSafe,
      hardBreakStyle,
      preserveTrailingNewline,
    })
    lastSerialized = processed
    return processed
  }

  const slotDecorationPlugin = $prose(
    () =>
      new Plugin<DecorationSet>({
        key: SLOT_DECORATION_PLUGIN_KEY,
        state: {
          init(_config, state) {
            return buildTemplateSlotDecorations(state.doc, highlightSlots)
          },
          apply(tr, oldSet, _oldState, newState) {
            if (tr.getMeta(SLOT_DECORATION_PLUGIN_KEY) !== undefined || tr.docChanged) {
              return buildTemplateSlotDecorations(newState.doc, highlightSlots)
            }
            return oldSet
          },
        },
        props: {
          decorations(state) {
            return SLOT_DECORATION_PLUGIN_KEY.getState(state) ?? DecorationSet.empty
          },
        },
      }),
  )

  const codeHighlightPlugin = $prose(
    () =>
      new Plugin<DecorationSet>({
        key: CODE_HIGHLIGHT_PLUGIN_KEY,
        state: {
          init(_config, state) {
            return buildCodeBlockHighlightDecorations(state.doc)
          },
          apply(tr, oldSet, _oldState, newState) {
            if (tr.docChanged) {
              return buildCodeBlockHighlightDecorations(newState.doc)
            }
            return oldSet
          },
        },
        props: {
          decorations(state) {
            return CODE_HIGHLIGHT_PLUGIN_KEY.getState(state) ?? DecorationSet.empty
          },
        },
      }),
  )

  const alertDecorationPlugin = $prose(
    () =>
      new Plugin<DecorationSet>({
        key: ALERT_DECORATION_PLUGIN_KEY,
        state: {
          init(_config, state) {
            return buildGitHubAlertDecorations(state.doc)
          },
          apply(tr, oldSet, _oldState, newState) {
            if (tr.docChanged) {
              return buildGitHubAlertDecorations(newState.doc)
            }
            return oldSet
          },
        },
        props: {
          decorations(state) {
            return ALERT_DECORATION_PLUGIN_KEY.getState(state) ?? DecorationSet.empty
          },
        },
      }),
  )

  const interactionPlugin = $prose(
    () =>
      new Plugin({
        key: INTERACTION_PLUGIN_KEY,
        view: (initialView) => {
          syncDomAttributes(initialView.dom, {
            isEmpty: isDocVisuallyEmpty(initialView.state.doc),
            placeholder,
            ...controlAttrs,
          })
          return {
            update(view, prevState) {
              if (destroyed) return
              const docChanged = !prevState.doc.eq(view.state.doc)
              const selectionChanged = !prevState.selection.eq(view.state.selection)
              if (docChanged) {
                syncDomAttributes(view.dom, {
                  isEmpty: isDocVisuallyEmpty(view.state.doc),
                  placeholder,
                  ...controlAttrs,
                })
              }
              if (docChanged || selectionChanged) {
                for (const ctrl of activeCodeBlockControllers) {
                  ctrl.syncSelection(view.state)
                }
                options.onSelectionChange?.(computeActiveState(view.state))
                options.onCursorContextChange?.(computeCursorContext(view.state))
              }
              if (!hydrated || suppressUserChange || !docChanged) return
              const nextMarkdown = serializeDoc(view.state.doc)
              options.onUserMarkdownChange(nextMarkdown)
            },
          }
        },
        props: {
          nodeViews: {
            code_block: (node, view, getPos) =>
              createCodeBlockNodeView({
                initialNode: node,
                view,
                getPos,
                ownerDocument: options.container.ownerDocument,
                isEditable: () => editable,
                getLabels: () => codeBlockLabels,
                hasPreview: (lang) => options.hasCodeBlockPreview?.(lang) === true,
                upsertPreviewSlot,
                removePreviewSlot,
                onRequestLanguagePicker: options.onRequestCodeLanguagePicker,
                onRegisterController: registerCodeBlockController,
              }),
            table: (node: ProseNode) =>
              createTableNodeView(node, options.container.ownerDocument),
            ...(options.resolveImageSrc !== undefined
              ? {
                  image: (node: ProseNode) =>
                    createResolvedImageNodeView(
                      node,
                      options.container.ownerDocument,
                      options.resolveImageSrc!,
                      registerNodeViewCleanup,
                    ),
                }
              : {}),
          },
          handleKeyDown: (view, event) => {
            if (destroyed) return false
            if (event.isComposing || event.keyCode === 229) return false

            if (options.onKeyDown !== undefined) {
              const ctx = computeCursorContext(view.state)
              const handled = options.onKeyDown(event, ctx)
              if (handled === true || event.defaultPrevented) {
                return true
              }
            }

            if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
              if (options.onSave !== undefined) {
                event.preventDefault()
                event.stopPropagation()
                options.onSave()
                return true
              }
            }

            if (
              hardBreakStyle === 'newline' &&
              event.key === 'Enter' &&
              event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey
            ) {
              event.preventDefault()
              const inCode = findEnclosingNodeDepth(view.state, 'code_block') !== -1
              if (inCode) {
                view.dispatch(view.state.tr.insertText('\n').scrollIntoView())
              } else {
                const hbType = view.state.schema.nodes.hardbreak
                if (hbType !== undefined) {
                  const tr = view.state.tr.replaceSelectionWith(hbType.create({ isInline: true }), true)
                  view.dispatch(tr.scrollIntoView())
                }
              }
              return true
            }

            return false
          },
          ...(hardBreakStyle === 'newline'
            ? {
                handlePaste: (view, event) => {
                  if (destroyed || !editable) return false
                  const dt = event.clipboardData
                  if (!dt || hasImageClipboardPayload(dt)) return false
                  const plain = dt.getData('text/plain')
                  if (plain === '') return false
                  const html = dt.getData('text/html')
                  if (plain.includes('\n') || plain.includes('\r') || html !== '') {
                    event.preventDefault()
                    const { from, to } = view.state.selection
                    replaceRangeWithPlainFragment(view, from, to, plain, 'newline')
                    return true
                  }
                  return false
                },
              }
            : {}),
          handleDOMEvents: {
            click: (view, event) => {
              if (destroyed) return false
              const target = event.target
              if (!(target instanceof Element)) return false

              const anchor = target.closest('a[href]')
              if (anchor instanceof HTMLAnchorElement) {
                const href = anchor.getAttribute('href')
                if (href !== null && href !== '') {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey) {
                    options.onLinkClick?.(href, event)
                    return true
                  }
                  return false
                }
              }

              if (editable) {
                const taskLi = target.closest('li[data-item-type="task"]')
                if (taskLi instanceof HTMLElement) {
                  const rect = taskLi.getBoundingClientRect()
                  const inCheckboxGutter =
                    event.clientX >= rect.left - 4 &&
                    event.clientX <= rect.left + 26 &&
                    event.clientY >= rect.top &&
                    event.clientY <= rect.top + 30
                  if (inCheckboxGutter) {
                    const domPos = view.posAtDOM(taskLi, 0)
                    const $pos = view.state.doc.resolve(domPos)
                    for (let depth = $pos.depth; depth >= 1; depth -= 1) {
                      const node = $pos.node(depth)
                      if (node.type.name === 'list_item' && node.attrs.checked !== null) {
                        const nodePos = $pos.before(depth)
                        event.preventDefault()
                        view.dispatch(
                          view.state.tr.setNodeAttribute(nodePos, 'checked', !node.attrs.checked),
                        )
                        return true
                      }
                    }
                  }
                }
              }

              return false
            },
          },
        },
      }),
  )

  try {
    const preparedInitial = prepareMarkdownForParse(options.initialMarkdown)

    const remarkSlotRestorePlugin = () => (tree: unknown) => {
      if (activeSlotRestoreMap.size > 0 && tree && typeof tree === 'object') {
        restoreSlotsInMdast(tree as MdastLikeNode, activeSlotRestoreMap, activeNoncePrefix)
      }
    }

    const candidate = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, mountEl)
        ctx.set(defaultValueCtx, preparedInitial)
        ctx.set(remarkStringifyOptionsCtx, { ...REMARK_STRINGIFY_OPTIONS })
        ctx.update(remarkPluginsCtx, (prev) => {
          type Item = (typeof prev)[number]
          const extra: Item[] = [
            ...(promptSafe
              ? [{ plugin: remarkDisableRawHtml as unknown as Item['plugin'], options: {} }]
              : []),
            { plugin: remarkSlotRestorePlugin as unknown as Item['plugin'], options: {} },
          ]
          return [...prev, ...extra]
        })
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          editable: () => editable,
          attributes: {
            class: 'helmx-md-prosemirror',
            spellcheck: 'false',
          },
        }))
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .config((ctx) => {
        if (hardBreakStyle === 'newline') {
          ctx.update(hardbreakSchema.key, (prev) => (innerCtx) => {
            const base = prev(innerCtx)
            return {
              ...base,
              toDOM: (node) => ['br', innerCtx.get(hardbreakAttr.key)(node)],
              toMarkdown: {
                match: (node) => node.type.name === 'hardbreak',
                runner: (state) => {
                  state.addNode('text', undefined, '\n')
                },
              },
            }
          })
        }
      })
      .use(slotDecorationPlugin)
      .use(codeHighlightPlugin)
      .use(alertDecorationPlugin)
      .use(interactionPlugin)

    editor = candidate
    await candidate.create()
    activeSlotRestoreMap = new Map()

    if (destroyed || options.signal?.aborted) {
      destroyed = true
      cleanedUp = true
      options.signal?.removeEventListener('abort', onAbort)
      flushNodeViewCleanups()
      mountEl.remove()
      await candidate.destroy(true)
      mountEl.remove()
      return createNoopDestroyedInstance(options.initialMarkdown)
    }

    hydrated = true

    const withView = (fn: (view: EditorView) => void): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        fn(view)
      })
    }

    const emitSelectionAndCursor = (): void => {
      withView((view) => {
        options.onSelectionChange?.(computeActiveState(view.state))
        options.onCursorContextChange?.(computeCursorContext(view.state))
      })
    }

    const runMilkdownCommand = <T,>(key: CmdKey<T>, payload?: T): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        view.focus()
        ctx.get(commandsCtx).call(key, payload)
      })
      emitSelectionAndCursor()
    }

    const setTaskCheckedInCurrentList = (view: EditorView, checked: boolean | null): void => {
      const { state } = view
      const { $from } = state.selection
      const listItemDepth = findEnclosingNodeDepth(state, 'list_item')
      if (listItemDepth === -1) return
      const itemPos = $from.before(listItemDepth)
      view.dispatch(state.tr.setNodeAttribute(itemPos, 'checked', checked))
    }

    const instance: MarkdownWysiwygEditorInstance = {
      toggleHeading(level) {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.headingLevel === level) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapInHeadingCommand.key, level)
          }
        })
        emitSelectionAndCursor()
      },
      toggleBold() {
        runMilkdownCommand(toggleStrongCommand.key)
      },
      toggleItalic() {
        runMilkdownCommand(toggleEmphasisCommand.key)
      },
      toggleStrike() {
        runMilkdownCommand(toggleStrikethroughCommand.key)
      },
      toggleInlineCode() {
        runMilkdownCommand(toggleInlineCodeCommand.key)
      },
      insertCodeBlock(language = '') {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.codeBlock) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(createCodeBlockCommand.key, language)
          }
        })
        emitSelectionAndCursor()
      },
      setCodeBlockLanguage(pos, language) {
        if (destroyed || editor === null) return
        const normalizedLang = language.trim()
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { state } = view
          let targetPos: number | null = null

          if (pos !== undefined && pos >= 0 && pos < state.doc.content.size) {
            const candidate = state.doc.nodeAt(pos)
            if (candidate !== null && candidate.type.name === 'code_block') {
              targetPos = pos
            }
          }

          if (targetPos === null) {
            const depth = findEnclosingNodeDepth(state, 'code_block')
            if (depth !== -1) {
              targetPos = state.selection.$from.before(depth)
            }
          }

          if (targetPos === null) return
          const targetNode = state.doc.nodeAt(targetPos)
          if (targetNode === null || targetNode.type.name !== 'code_block') return

          let tr = state.tr.setNodeMarkup(targetPos, undefined, {
            ...targetNode.attrs,
            language: normalizedLang,
          })

          // Place caret inside the code block if current selection lies outside it.
          const contentStart = targetPos + 1
          const contentEnd = targetPos + targetNode.nodeSize - 1
          if (state.selection.from < contentStart || state.selection.to > contentEnd) {
            tr = tr.setSelection(TextSelection.create(tr.doc, contentEnd))
          }

          view.dispatch(tr)
          view.focus()
        })
        emitSelectionAndCursor()
      },
      toggleBulletList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.bulletList) {
            liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
          } else if (current.taskList) {
            setTaskCheckedInCurrentList(view, null)
          } else if (current.orderedList) {
            const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (ordDepth !== -1) {
              const pos = view.state.selection.$from.before(ordDepth)
              view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
            }
          } else {
            ctx.get(commandsCtx).call(wrapInBulletListCommand.key)
          }
        })
        emitSelectionAndCursor()
      },
      toggleOrderedList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.orderedList) {
            liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
          } else if (current.bulletList || current.taskList) {
            const bulletDepth = findEnclosingNodeDepth(view.state, 'bullet_list')
            if (bulletDepth !== -1) {
              const pos = view.state.selection.$from.before(bulletDepth)
              let tr = view.state.tr.setNodeMarkup(pos, orderedListSchema.type(ctx))
              const listNode = tr.doc.nodeAt(pos)
              if (listNode !== null) {
                listNode.forEach((child, offset) => {
                  if (child.type.name === 'list_item' && child.attrs.checked !== null) {
                    tr = tr.setNodeAttribute(pos + 1 + offset, 'checked', null)
                  }
                })
              }
              view.dispatch(tr)
            }
          } else {
            ctx.get(commandsCtx).call(wrapInOrderedListCommand.key)
          }
        })
        emitSelectionAndCursor()
      },
      toggleTaskList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.taskList) {
            const lifted = liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
            if (!lifted) {
              setTaskCheckedInCurrentList(view, null)
            }
            return
          }
          if (current.orderedList) {
            const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (ordDepth !== -1) {
              const pos = view.state.selection.$from.before(ordDepth)
              view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
            }
            setTaskCheckedInCurrentList(view, false)
            return
          }
          if (current.bulletList) {
            setTaskCheckedInCurrentList(view, false)
            return
          }
          const wrapped = ctx.get(commandsCtx).call(wrapInBulletListCommand.key)
          if (wrapped) {
            setTaskCheckedInCurrentList(view, false)
          }
        })
        emitSelectionAndCursor()
      },
      toggleBlockquote() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          if (findEnclosingNodeDepth(view.state, 'blockquote') !== -1) {
            lift(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapInBlockquoteCommand.key)
          }
        })
        emitSelectionAndCursor()
      },
      insertHr() {
        runMilkdownCommand(insertHrCommand.key)
      },
      setLink(href) {
        if (destroyed || editor === null) return
        const trimmed = href.trim()
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const { from, to, empty } = state.selection

          if (trimmed === '') {
            if (!empty) {
              view.dispatch(state.tr.removeMark(from, to, linkType))
            } else {
              const range = findMarkRange(state, from, linkType)
              if (range !== null) {
                view.dispatch(state.tr.removeMark(range.from, range.to, linkType))
              }
            }
            return
          }

          const mark = linkType.create({ href: trimmed })
          if (!empty) {
            view.dispatch(state.tr.removeMark(from, to, linkType).addMark(from, to, mark))
            return
          }

          const existingRange = findMarkRange(state, from, linkType)
          if (existingRange !== null) {
            view.dispatch(
              state.tr
                .removeMark(existingRange.from, existingRange.to, linkType)
                .addMark(existingRange.from, existingRange.to, mark),
            )
            return
          }

          const textNode = state.schema.text(trimmed, [mark])
          const tr = state.tr.replaceSelectionWith(textNode, false)
          view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + trimmed.length)))
        })
        emitSelectionAndCursor()
      },
      insertImage(attrs) {
        if (destroyed || editor === null) return
        const src = attrs.src.trim()
        if (src === '') return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const imgType = imageSchema.type(ctx)
          const imgNode = imgType.create({
            src,
            alt: attrs.alt ?? '',
            title: attrs.title ?? '',
          })
          const tr = view.state.tr.replaceSelectionWith(imgNode, false)
          view.dispatch(tr.scrollIntoView())
        })
        emitSelectionAndCursor()
      },
      insertLink(attrs) {
        if (destroyed || editor === null) return
        const href = attrs.href.trim()
        if (href === '') return
        const label = attrs.text.trim() || href
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const from = state.selection.from
          const mark = linkType.create({ href })
          const textNode = state.schema.text(label, [mark])
          let tr = state.tr.replaceSelectionWith(textNode, false)
          tr = tr.setSelection(TextSelection.create(tr.doc, from + label.length))
          tr = tr.setStoredMarks([])
          view.dispatch(tr.scrollIntoView())
        })
        emitSelectionAndCursor()
      },
      insertTable(rows = 3, cols = 3) {
        runMilkdownCommand(insertTableCommand.key, { row: rows, col: cols })
      },
      undo() {
        runMilkdownCommand(undoCommand.key)
      },
      redo() {
        runMilkdownCommand(redoCommand.key)
      },
      setEditable(nextEditable) {
        editable = nextEditable
        withView((view) => {
          view.setProps({ editable: () => editable })
        })
        syncCodeBlockControllers()
      },
      setPlaceholder(nextPlaceholder) {
        placeholder = nextPlaceholder
        withView((view) => {
          syncDomAttributes(view.dom, {
            isEmpty: isDocVisuallyEmpty(view.state.doc),
            placeholder,
            ...controlAttrs,
          })
        })
      },
      setHighlightTemplateSlots(enabled) {
        if (highlightSlots === enabled) return
        highlightSlots = enabled
        withView((view) => {
          view.dispatch(view.state.tr.setMeta(SLOT_DECORATION_PLUGIN_KEY, enabled))
        })
      },
      setCodeBlockLabels(nextLabels) {
        codeBlockLabels = nextLabels
        syncCodeBlockControllers()
      },
      refreshCodeBlockPreviews() {
        syncCodeBlockControllers()
      },
      setControlAttributes(nextAttrs) {
        controlAttrs = { ...nextAttrs }
        withView((view) => {
          syncDomAttributes(view.dom, {
            isEmpty: isDocVisuallyEmpty(view.state.doc),
            placeholder,
            ...controlAttrs,
          })
        })
      },
      setMarkdown(nextMarkdown) {
        if (destroyed || editor === null) return
        preserveTrailingNewline = nextMarkdown.endsWith('\n')
        lastSerialized = nextMarkdown
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const mdParser = ctx.get(parserCtx)
          const prepared = prepareMarkdownForParse(nextMarkdown)
          let nextDoc: ProseNode
          try {
            nextDoc = mdParser(prepared)
          } finally {
            activeSlotRestoreMap = new Map()
          }
          // CommonMark trims trailing ASCII spaces on paragraphs; preserve them in prompt-safe
          // composer mode so programmatic prefills like `setDraft('/btw ')` keep the trailing space.
          if (promptSafe && !nextMarkdown.endsWith('\n')) {
            const trailingSpaces = /([ ]+)$/.exec(nextMarkdown)?.[1]
            const lastIdx = nextDoc.childCount - 1
            const lastBlock = lastIdx >= 0 ? nextDoc.child(lastIdx) : null
            if (
              trailingSpaces !== undefined &&
              lastBlock !== null &&
              lastBlock.type.name === 'paragraph' &&
              !lastBlock.textContent.endsWith(trailingSpaces)
            ) {
              const updatedParagraph = lastBlock.copy(
                lastBlock.content.append(Fragment.from(nextDoc.type.schema.text(trailingSpaces))),
              )
              nextDoc = nextDoc.copy(nextDoc.content.replaceChild(lastIdx, updatedParagraph))
            }
          }
          if (view.state.doc.eq(nextDoc)) {
            syncDomAttributes(view.dom, {
              isEmpty: isDocVisuallyEmpty(view.state.doc),
              placeholder,
              ...controlAttrs,
            })
            return
          }
          suppressUserChange = true
          try {
            let tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
            tr = tr.setMeta('addToHistory', false)
            tr = tr.setSelection(Selection.atEnd(tr.doc))
            view.dispatch(tr)
          } finally {
            suppressUserChange = false
          }
        })
        emitSelectionAndCursor()
      },
      applyMarkdownEdit(nextMarkdown) {
        if (destroyed || editor === null) return
        preserveTrailingNewline = nextMarkdown.endsWith('\n')
        let changedInView = false
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const mdParser = ctx.get(parserCtx)
          const prepared = prepareMarkdownForParse(nextMarkdown)
          let nextDoc: ProseNode
          try {
            nextDoc = mdParser(prepared)
          } finally {
            activeSlotRestoreMap = new Map()
          }
          // CommonMark trims trailing ASCII spaces on paragraphs; preserve them in prompt-safe
          // composer mode so programmatic prefills like `setDraft('/btw ')` keep the trailing space.
          if (promptSafe && !nextMarkdown.endsWith('\n')) {
            const trailingSpaces = /([ ]+)$/.exec(nextMarkdown)?.[1]
            const lastIdx = nextDoc.childCount - 1
            const lastBlock = lastIdx >= 0 ? nextDoc.child(lastIdx) : null
            if (
              trailingSpaces !== undefined &&
              lastBlock !== null &&
              lastBlock.type.name === 'paragraph' &&
              !lastBlock.textContent.endsWith(trailingSpaces)
            ) {
              const updatedParagraph = lastBlock.copy(
                lastBlock.content.append(Fragment.from(nextDoc.type.schema.text(trailingSpaces))),
              )
              nextDoc = nextDoc.copy(nextDoc.content.replaceChild(lastIdx, updatedParagraph))
            }
          }
          if (view.state.doc.eq(nextDoc)) {
            syncDomAttributes(view.dom, {
              isEmpty: isDocVisuallyEmpty(view.state.doc),
              placeholder,
              ...controlAttrs,
            })
            return
          }
          const prevFrom = view.state.selection.from
          let tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
          const clampedPos = Math.max(0, Math.min(prevFrom, tr.doc.content.size))
          tr = tr.setSelection(Selection.near(tr.doc.resolve(clampedPos)))
          view.dispatch(tr)
          changedInView = true
        })
        if (!changedInView && nextMarkdown !== lastSerialized) {
          lastSerialized = nextMarkdown
          if (hydrated) {
            options.onUserMarkdownChange(nextMarkdown)
          }
        }
        emitSelectionAndCursor()
      },
      getCursorContext() {
        if (destroyed || editor === null) return EMPTY_CURSOR_CONTEXT
        return editor.action((ctx) => computeCursorContext(ctx.get(editorViewCtx).state))
      },
      replaceBeforeCursor(deleteChars, insertFragment) {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { from, to } = view.state.selection
          const deleteFrom = resolveDeleteStartPos(view.state.doc, from, Math.max(0, deleteChars))
          replaceRangeWithPlainFragment(view, deleteFrom, to, insertFragment, hardBreakStyle)
          view.focus()
        })
        emitSelectionAndCursor()
      },
      insertText(fragment) {
        if (destroyed || editor === null || fragment === '') return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { from, to } = view.state.selection
          replaceRangeWithPlainFragment(view, from, to, fragment, hardBreakStyle)
          view.focus()
        })
        emitSelectionAndCursor()
      },
      replaceAllPlainText(nextText) {
        if (destroyed || editor === null) return
        const normalized = nextText.replace(/\r\n?/g, '\n')
        preserveTrailingNewline = normalized.endsWith('\n')
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { state } = view
          const paragraphType = state.schema.nodes.paragraph
          if (paragraphType === undefined) return
          const content =
            normalized === ''
              ? Fragment.from(paragraphType.create())
              : buildPlainTextSlice(state.schema, normalized, hardBreakStyle === 'newline').content
          let tr = state.tr.replaceWith(0, state.doc.content.size, content)
          tr = tr.setSelection(Selection.atEnd(tr.doc))
          view.dispatch(tr.scrollIntoView())
          view.focus()
        })
        emitSelectionAndCursor()
      },
      focus(pos) {
        withView((view) => {
          if (pos === 'start') {
            view.dispatch(view.state.tr.setSelection(Selection.atStart(view.state.doc)))
          } else if (pos === 'end') {
            view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)))
          }
          for (const ctrl of activeCodeBlockControllers) {
            ctrl.syncSelection(view.state)
          }
          view.focus()
        })
      },
      getActiveState() {
        if (destroyed || editor === null) return EMPTY_ACTIVE_STATE
        return editor.action((ctx) => computeActiveState(ctx.get(editorViewCtx).state))
      },
      getMarkdown() {
        if (destroyed || editor === null) return lastSerialized
        return editor.action((ctx) => serializeDoc(ctx.get(editorViewCtx).state.doc))
      },
      destroy() {
        cleanupMountedEditor()
      },
    }

    emitSelectionAndCursor()
    return instance
  } catch (err) {
    cleanupMountedEditor()
    throw err
  }
}

const _assertRuntimeContract: MarkdownEditorRuntime = {
  createMarkdownWysiwygEditor,
}
void _assertRuntimeContract

export async function inspectRoundTripMarkdownForTest(
  markdown: string,
  options: { promptSafe?: boolean; hardBreakStyle?: MarkdownHardBreakStyle } = {},
): Promise<RoundTripTestResult> {
  const promptSafe = options.promptSafe === true
  const hardBreakStyle: MarkdownHardBreakStyle = options.hardBreakStyle ?? 'backslash'
  const preserveTrailingNewline = markdown.endsWith('\n')

  const g = globalThis as Record<string, unknown>
  const needsEventShim = typeof g.addEventListener !== 'function'
  const prevAdd = g.addEventListener
  const prevRemove = g.removeEventListener
  const prevDispatch = g.dispatchEvent

  if (needsEventShim) {
    const target = new EventTarget()
    g.addEventListener = target.addEventListener.bind(target)
    g.removeEventListener = target.removeEventListener.bind(target)
    g.dispatchEvent = target.dispatchEvent.bind(target)
  }

  let userCleanups: Array<unknown> = []
  let internalCleanups: Array<unknown> = []

  try {
    const pre = preProcessMarkdownForParse(markdown, { promptSafe, hardBreakStyle })
    const remarkSlotRestorePlugin = () => (tree: unknown) => {
      if (pre.slotRestoreMap.size > 0 && tree && typeof tree === 'object') {
        restoreSlotsInMdast(tree as MdastLikeNode, pre.slotRestoreMap, pre.noncePrefix)
      }
    }

    const headlessEditor = Editor.make()
    const ctx = headlessEditor.ctx
    const internalPlugins = [
      schema,
      parser,
      serializer,
      commands,
      keymap,
      pasteRule,
      editorState,
      init(headlessEditor),
      config((innerCtx) => {
        innerCtx.set(remarkStringifyOptionsCtx, { ...REMARK_STRINGIFY_OPTIONS })
        innerCtx.update(remarkPluginsCtx, (prev) => {
          type Item = (typeof prev)[number]
          const extra: Item[] = [
            ...(promptSafe
              ? [{ plugin: remarkDisableRawHtml as unknown as Item['plugin'], options: {} }]
              : []),
            { plugin: remarkSlotRestorePlugin as unknown as Item['plugin'], options: {} },
          ]
          return [...prev, ...extra]
        })
      }),
    ]
    const userPlugins = [
      ...commonmark,
      ...gfm,
      ...(hardBreakStyle === 'newline'
        ? [
            config((innerCtx) => {
              innerCtx.update(hardbreakSchema.key, (prev) => (c) => {
                const base = prev(c)
                return {
                  ...base,
                  toMarkdown: {
                    match: (node) => node.type.name === 'hardbreak',
                    runner: (state) => {
                      state.addNode('text', undefined, '\n')
                    },
                  },
                }
              })
            }),
          ]
        : []),
    ]

    const internalHandlers = internalPlugins.map((plugin) => plugin(ctx))
    const userHandlers = userPlugins.map((plugin) => plugin(ctx))

    ;[internalCleanups, userCleanups] = await Promise.all([
      Promise.all(internalHandlers.map((handler) => Promise.resolve(handler()))),
      Promise.all(userHandlers.map((handler) => Promise.resolve(handler()))),
    ])

    const mdParser = ctx.get(parserCtx)
    const mdSerializer = ctx.get(serializerCtx)
    const doc = mdParser(pre.markdown)
    const nodeTypes: string[] = []
    doc.descendants((node) => {
      nodeTypes.push(node.type.name)
      return true
    })
    if (isDocVisuallyEmpty(doc) && !preserveTrailingNewline) {
      return { markdown: '', nodeTypes }
    }
    const serialized = mdSerializer(doc)
    return {
      markdown: postProcessSerializedMarkdown(serialized, {
        promptSafe,
        hardBreakStyle,
        preserveTrailingNewline,
      }),
      nodeTypes,
    }
  } finally {
    await Promise.all(
      userCleanups.map((cleanup) => (typeof cleanup === 'function' ? Promise.resolve(cleanup()) : undefined)),
    )
    await Promise.all(
      internalCleanups.map((cleanup) => (typeof cleanup === 'function' ? Promise.resolve(cleanup()) : undefined)),
    )
    if (needsEventShim) {
      if (prevAdd === undefined) delete g.addEventListener
      else g.addEventListener = prevAdd
      if (prevRemove === undefined) delete g.removeEventListener
      else g.removeEventListener = prevRemove
      if (prevDispatch === undefined) delete g.dispatchEvent
      else g.dispatchEvent = prevDispatch
    }
  }
}

export async function roundTripMarkdownForTest(
  markdown: string,
  options: { promptSafe?: boolean; hardBreakStyle?: MarkdownHardBreakStyle } = {},
): Promise<string> {
  const result = await inspectRoundTripMarkdownForTest(markdown, options)
  return result.markdown
}
