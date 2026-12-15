/**
 * Live `highlight.js` syntax highlighting for `code_block` nodes as ProseMirror inline decorations.
 * Reachable solely through `./runtime.ts` so `highlight.js` stays in the lazy runtime chunk.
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

const EXTRA_LANGUAGES: ReadonlyArray<readonly [string, Parameters<typeof hljs.registerLanguage>[1]]> = [
  ['dockerfile', dockerfile], ['protobuf', protobuf], ['nginx', nginx],
  ['powershell', powershell], ['cmake', cmake], ['dart', dart],
  ['elixir', elixir], ['groovy', groovy], ['nix', nix], ['scala', scala],
]
for (const [name, grammar] of EXTRA_LANGUAGES) hljs.registerLanguage(name, grammar)

const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml', svelte: 'xml', astro: 'xml', docker: 'dockerfile', proto: 'protobuf',
  ps1: 'powershell', pwsh: 'powershell', json5: 'json', nginxconf: 'nginx',
  gql: 'graphql', make: 'makefile', mk: 'makefile', gradle: 'groovy', ex: 'elixir', exs: 'elixir',
}

const SKIP_HIGHLIGHT_LANGS = new Set(['', 'mermaid', 'text', 'plaintext'])
const NAMED_HTML_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos'])

const HLJS_TOKEN_CLASSES: Readonly<Record<HljsTokenKind, string>> = {
  comment: 'helmx-md-hljs-comment', keyword: 'helmx-md-hljs-keyword',
  title: 'helmx-md-hljs-title', type: 'helmx-md-hljs-type',
  string: 'helmx-md-hljs-string', variable: 'helmx-md-hljs-variable',
  number: 'helmx-md-hljs-number', muted: 'helmx-md-hljs-muted',
  addition: 'helmx-md-hljs-addition', deletion: 'helmx-md-hljs-deletion',
}

const HLJS_TOKEN_PRIORITY: ReadonlyArray<readonly [HljsTokenKind, ReadonlyArray<string>]> = [
  ['comment', ['hljs-comment', 'hljs-quote']],
  ['addition', ['hljs-addition']],
  ['deletion', ['hljs-deletion']],
  ['title', ['hljs-title', 'hljs-section']],
  ['type', ['hljs-type', 'hljs-class', 'hljs-built_in', 'hljs-bullet']],
  ['keyword', ['hljs-keyword', 'hljs-selector-tag', 'hljs-name']],
  ['string', ['hljs-string', 'hljs-regexp', 'hljs-template-tag']],
  ['variable', ['hljs-attr', 'hljs-variable', 'hljs-template-variable', 'hljs-params', 'hljs-attribute', 'hljs-property']],
  ['number', ['hljs-number', 'hljs-literal', 'hljs-symbol']],
  ['muted', ['hljs-meta', 'hljs-selector-class', 'hljs-selector-id', 'hljs-tag', 'hljs-subst', 'hljs-operator', 'hljs-punctuation']],
]

function resolveHljsTokenKind(rawClassAttr: string, parentClasses: readonly string[]): HljsTokenKind | null {
  const tokens = rawClassAttr.trim().split(/\s+/)
  if (parentClasses.some((c) => c.split(/\s+/).includes('hljs-meta')) && tokens.includes('hljs-keyword')) {
    return 'muted'
  }
  if (tokens.includes('hljs-title') && tokens.includes('class_')) return 'type'
  for (const [kind, names] of HLJS_TOKEN_PRIORITY) {
    if (names.some((n) => tokens.includes(n))) return kind
  }
  return null
}

/** Runs `highlight.js` on `code` and extracts UTF-16 `[from, to)` spans without DOM parsing. */
export function extractCodeHighlightSpans(code: string, language: string): ReadonlyArray<CodeHighlightSpan> {
  if (code.length === 0) return []
  const rawLang = language.trim().toLowerCase().split(/\s+/)[0] ?? ''
  const normalizedLang = HIGHLIGHT_LANGUAGE_ALIASES[rawLang] ?? rawLang
  if (SKIP_HIGHLIGHT_LANGS.has(normalizedLang) || !hljs.getLanguage(normalizedLang)) return []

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
  while (i < html.length) {
    const ch = html[i]!
    if (ch === '<') {
      const closeIdx = html.indexOf('>', i + 1)
      if (closeIdx === -1) break
      const tag = html.slice(i + 1, closeIdx)
      if (tag === '/span') {
        const popped = stack.pop()
        if (popped !== undefined && offset > popped.start) {
          const token = resolveHljsTokenKind(popped.rawClass, stack.map((e) => e.rawClass))
          if (token !== null) {
            spans.push({ from: popped.start, to: offset, token, className: HLJS_TOKEN_CLASSES[token] })
          }
        }
      } else if (tag.startsWith('span')) {
        stack.push({ start: offset, rawClass: /class="([^"]*)"/.exec(tag)?.[1] ?? '' })
      }
      i = closeIdx + 1
      continue
    }
    if (ch === '&') {
      const semiIdx = html.indexOf(';', i + 1)
      if (semiIdx !== -1 && semiIdx - i <= 12) {
        const entity = html.slice(i + 1, semiIdx)
        if (NAMED_HTML_ENTITIES.has(entity)) {
          offset += 1
          i = semiIdx + 1
          continue
        }
        if (entity.startsWith('#')) {
          const isHex = entity[1] === 'x' || entity[1] === 'X'
          const cp = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10)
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
  return offset === code.length ? spans : []
}

const codeBlockSpanCache = new WeakMap<ProseNode, ReadonlyArray<CodeHighlightSpan>>()

export function buildCodeBlockHighlightDecorations(doc: ProseNode): DecorationSet {
  const decorations: Decoration[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true
    if (node.textContent.length === 0) return false
    let spans = codeBlockSpanCache.get(node)
    if (spans === undefined) {
      spans = extractCodeHighlightSpans(node.textContent, typeof node.attrs.language === 'string' ? node.attrs.language : '')
      codeBlockSpanCache.set(node, spans)
    }
    const contentStart = pos + 1
    for (const s of spans) {
      decorations.push(Decoration.inline(contentStart + s.from, contentStart + s.to, { class: HLJS_TOKEN_CLASSES[s.token] }))
    }
    return false
  })
  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty
}
