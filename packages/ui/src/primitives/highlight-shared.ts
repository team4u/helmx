/** Shared highlight.js aliases, lazy loader, and HTML line splitter (zero static `highlight.js` imports). */
import type { HLJSApi, LanguageFn } from 'highlight.js'

const EXTRA_LANGUAGE_LOADERS = {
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
} as const satisfies Record<string, () => Promise<{ default: LanguageFn }>>

type ExtraHighlightLanguageName = keyof typeof EXTRA_LANGUAGE_LOADERS

const HIGHLIGHT_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  vue: 'xml', svelte: 'xml', astro: 'xml', docker: 'dockerfile', proto: 'protobuf',
  ps1: 'powershell', pwsh: 'powershell', json5: 'json', nginxconf: 'nginx',
  gql: 'graphql', make: 'makefile', mk: 'makefile', gradle: 'groovy', ex: 'elixir', exs: 'elixir',
}

export function resolveHighlightLanguage(raw: string): string {
  const firstToken = raw.trim().toLowerCase().split(/\s+/)[0] ?? ''
  return firstToken === '' ? '' : (HIGHLIGHT_LANGUAGE_ALIASES[firstToken] ?? firstToken)
}

export function registerExtraHighlightLanguages(
  hljs: HLJSApi,
  grammars: Readonly<Record<ExtraHighlightLanguageName, LanguageFn>>,
): HLJSApi {
  for (const [name, grammar] of Object.entries(grammars)) hljs.registerLanguage(name, grammar)
  return hljs
}

let cachedExtendedHljs: HLJSApi | null = null
let extendedHljsPromise: Promise<HLJSApi> | null = null

export const getLoadedExtendedHighlightJs = (): HLJSApi | null => cachedExtendedHljs

export function loadExtendedHighlightJs(): Promise<HLJSApi> {
  if (cachedExtendedHljs !== null) return Promise.resolve(cachedExtendedHljs)
  const entries = Object.entries(EXTRA_LANGUAGE_LOADERS) as Array<[ExtraHighlightLanguageName, () => Promise<{ default: LanguageFn }>]>
  extendedHljsPromise ??= Promise.all([import('highlight.js/lib/common'), ...entries.map(([, load]) => load())])
    .then(([common, ...loaded]) => {
      const hljs = common.default
      entries.forEach(([name], i) => hljs.registerLanguage(name, loaded[i]!.default))
      cachedExtendedHljs = hljs
      return hljs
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
