/**
 * Live `highlight.js` syntax highlighting for `code_block` nodes as ProseMirror inline decorations.
 *
 * Why: `highlight.js/lib/common` is the heaviest dependency of the runtime, so it is isolated here and
 * reachable only through `./runtime.ts` (the sole lazy entry) — `loader.ts` / `presets.ts` never
 * touch it. `extractCodeHighlightSpans` turns hljs HTML into UTF-16 `[from, to)` spans without DOM
 * parsing (gracefully skips `mermaid`, empty, or unregistered languages); spans are cached per
 * immutable ProseMirror node so unchanged blocks are never re-highlighted.
 */
import type { Node as ProseNode } from '@milkdown/prose/model'
import { Decoration, DecorationSet } from '@milkdown/prose/view'
import hljs from 'highlight.js/lib/common'
import cmake from 'highlight.js/lib/languages/cmake'
import dart from 'highlight.js/lib/languages/dart'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import elixir from 'highlight.js/lib/languages/elixir'
import groovy from 'highlight.js/lib/languages/groovy'
import nginx from 'highlight.js/lib/languages/nginx'
import nix from 'highlight.js/lib/languages/nix'
import powershell from 'highlight.js/lib/languages/powershell'
import protobuf from 'highlight.js/lib/languages/protobuf'
import scala from 'highlight.js/lib/languages/scala'
import type { CodeHighlightSpan, HljsTokenKind } from './types.js'

hljs.registerLanguage('dockerfile', dockerfile)
hljs.registerLanguage('protobuf', protobuf)
hljs.registerLanguage('nginx', nginx)
hljs.registerLanguage('powershell', powershell)
hljs.registerLanguage('cmake', cmake)
hljs.registerLanguage('dart', dart)
hljs.registerLanguage('elixir', elixir)
hljs.registerLanguage('groovy', groovy)
hljs.registerLanguage('nix', nix)
hljs.registerLanguage('scala', scala)

const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  docker: 'dockerfile',
  proto: 'protobuf',
  ps1: 'powershell',
  pwsh: 'powershell',
  json5: 'json',
  nginxconf: 'nginx',
  gql: 'graphql',
  make: 'makefile',
  mk: 'makefile',
  gradle: 'groovy',
  ex: 'elixir',
  exs: 'elixir',
}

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
  const rawLang = language.trim().toLowerCase().split(/\s+/)[0] ?? ''
  const normalizedLang = HIGHLIGHT_LANGUAGE_ALIASES[rawLang] ?? rawLang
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

export function buildCodeBlockHighlightDecorations(doc: ProseNode): DecorationSet {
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
