/**
 * Shared highlight.js language registry, alias normalization, lazy loader,
 * and HTML line-splitting helpers with zero static `highlight.js` runtime imports
 * so callers keep `highlight.js` in async code-split chunks.
 */
import type { HLJSApi, LanguageFn } from 'highlight.js'

export const EXTRA_HIGHLIGHT_LANGUAGE_NAMES = [
  'dockerfile',
  'protobuf',
  'nginx',
  'powershell',
  'cmake',
  'dart',
  'elixir',
  'groovy',
  'nix',
  'scala',
] as const

export type ExtraHighlightLanguageName = (typeof EXTRA_HIGHLIGHT_LANGUAGE_NAMES)[number]

export const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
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

export function resolveHighlightLanguage(raw: string): string {
  const firstToken = raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return firstToken === '' ? '' : (HIGHLIGHT_LANGUAGE_ALIASES[firstToken] ?? firstToken)
}

export function registerExtraHighlightLanguages(
  hljs: HLJSApi,
  grammars: Readonly<Record<ExtraHighlightLanguageName, LanguageFn>>,
): HLJSApi {
  for (const name of EXTRA_HIGHLIGHT_LANGUAGE_NAMES) {
    hljs.registerLanguage(name, grammars[name])
  }
  return hljs
}

const EXTRA_LANGUAGE_LOADERS: Readonly<Record<ExtraHighlightLanguageName, () => Promise<{ default: LanguageFn }>>> = {
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
  protobuf: () => import('highlight.js/lib/languages/protobuf'),
  nginx: () => import('highlight.js/lib/languages/nginx'),
  powershell: () => import('highlight.js/lib/languages/powershell'),
  cmake: () => import('highlight.js/lib/languages/cmake'),
  dart: () => import('highlight.js/lib/languages/dart'),
  elixir: () => import('highlight.js/lib/languages/elixir'),
  groovy: () => import('highlight.js/lib/languages/groovy'),
  nix: () => import('highlight.js/lib/languages/nix'),
  scala: () => import('highlight.js/lib/languages/scala'),
}

let cachedExtendedHljs: HLJSApi | null = null
let extendedHljsPromise: Promise<HLJSApi> | null = null

export function getLoadedExtendedHighlightJs(): HLJSApi | null {
  return cachedExtendedHljs
}

/** Lazily imports `highlight.js/lib/common` plus all extra registered languages (deduped, retries on failure). */
export function loadExtendedHighlightJs(): Promise<HLJSApi> {
  if (cachedExtendedHljs !== null) return Promise.resolve(cachedExtendedHljs)
  extendedHljsPromise ??= Promise.all([
    import('highlight.js/lib/common'),
    ...EXTRA_HIGHLIGHT_LANGUAGE_NAMES.map((name) => EXTRA_LANGUAGE_LOADERS[name]()),
  ])
    .then(([common, ...loaded]) => {
      const grammars = Object.fromEntries(
        EXTRA_HIGHLIGHT_LANGUAGE_NAMES.map((name, idx) => [name, loaded[idx]!.default]),
      ) as Record<ExtraHighlightLanguageName, LanguageFn>
      cachedExtendedHljs = registerExtraHighlightLanguages(common.default, grammars)
      return cachedExtendedHljs
    })
    .catch((err: unknown) => {
      extendedHljsPromise = null
      throw err
    })
  return extendedHljsPromise
}

const SPAN_TAG_RE = /<(\/?)span\b[^>]*>/gi

/** Splits highlighted HTML into per-line fragments while balancing any `<span>` tags crossing line breaks. */
export function splitHighlightedHtmlLines(html: string, dropTrailingEmpty: boolean): string[] {
  const rawLines = html.split('\n')
  if (dropTrailingEmpty && rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  const openTags: string[] = []
  return rawLines.map((segment) => {
    const prefix = openTags.join('')
    SPAN_TAG_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SPAN_TAG_RE.exec(segment)) !== null) {
      if (match[1] === '/') openTags.pop()
      else openTags.push(match[0])
    }
    return `${prefix}${segment}${openTags.length > 0 ? '</span>'.repeat(openTags.length) : ''}`
  })
}
