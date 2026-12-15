import { useEffect, useMemo, useRef, useState } from 'react'
import type { HLJSApi } from 'highlight.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  classifyDiffLine, isDiffLanguage, resolveHighlightLanguage, splitCodeLines,
  splitHighlightedHtmlLines, type CodeLineRange, type DiffLineKind,
} from './syntax-code-model.js'

export type { CodeLineRange }

let commonHighlighter: HLJSApi | null = null
let commonHighlighterPromise: Promise<HLJSApi> | null = null

function loadCommonHighlighter(): Promise<HLJSApi> {
  if (commonHighlighter !== null) return Promise.resolve(commonHighlighter)
  commonHighlighterPromise ??= Promise.all([
    import('highlight.js/lib/common'),
    import('highlight.js/lib/languages/dockerfile'),
    import('highlight.js/lib/languages/protobuf'),
    import('highlight.js/lib/languages/nginx'),
    import('highlight.js/lib/languages/powershell'),
    import('highlight.js/lib/languages/cmake'),
    import('highlight.js/lib/languages/dart'),
    import('highlight.js/lib/languages/elixir'),
    import('highlight.js/lib/languages/groovy'),
    import('highlight.js/lib/languages/nix'),
    import('highlight.js/lib/languages/scala'),
  ])
    .then(([common, ...extra]) => {
      const names = ['dockerfile', 'protobuf', 'nginx', 'powershell', 'cmake', 'dart', 'elixir', 'groovy', 'nix', 'scala'] as const
      const hljs = common.default
      names.forEach((name, idx) => hljs.registerLanguage(name, extra[idx]!.default))
      commonHighlighter = hljs
      return hljs
    })
    .catch((err: unknown) => { commonHighlighterPromise = null; throw err })
  return commonHighlighterPromise
}

export interface SyntaxCodeProps {
  code: string; language: string; showLineNumbers?: boolean; highlightLines?: CodeLineRange; wrap?: boolean
}

const diffRowClass = (kind: DiffLineKind | null, prefix: 'code-diff-line' | 'code-line'): string =>
  kind === null ? '' : prefix === 'code-diff-line' ? ` code-diff-line--${kind}` : ` code-line--diff-${kind}`

export function SyntaxCode({ code, language, showLineNumbers, highlightLines, wrap = false }: SyntaxCodeProps) {
  const [highlighter, setHighlighter] = useState<HLJSApi | null>(() => commonHighlighter)
  const [error, setError] = useState(false)
  const { t } = useWebLocale()
  const startLineRef = useRef<HTMLDivElement | null>(null)
  const resolvedLanguage = resolveHighlightLanguage(language)
  const diffMode = isDiffLanguage(resolvedLanguage)
  const lineMode = showLineNumbers === true || highlightLines !== undefined

  useEffect(() => {
    if (highlighter !== null) return
    setError(false)
    if (resolvedLanguage === '') return
    let active = true
    void loadCommonHighlighter()
      .then((loaded) => { if (active) setHighlighter(loaded) })
      .catch(() => { if (active) setError(true) })
    return () => { active = false }
  }, [highlighter, resolvedLanguage, code])

  const html = useMemo(() => {
    if (highlighter === null || resolvedLanguage === '' || !highlighter.getLanguage(resolvedLanguage)) return null
    try { return highlighter.highlight(code, { language: resolvedLanguage }).value } catch { return null }
  }, [highlighter, resolvedLanguage, code])

  const lineItems = useMemo(() => {
    if (!lineMode && !diffMode) return null
    const textLines = splitCodeLines(code)
    const htmlLines = html !== null ? splitHighlightedHtmlLines(html, code.endsWith('\n')) : null
    return textLines.map((text, idx) => ({ text, html: htmlLines?.[idx] ?? null, diffKind: diffMode ? classifyDiffLine(text) : null }))
  }, [lineMode, diffMode, code, html])

  useEffect(() => {
    if (highlightLines !== undefined) startLineRef.current?.scrollIntoView?.({ block: 'center' })
  }, [highlightLines?.start, highlightLines?.end, code])

  const errEl = error ? <span className="code-highlight-error">{t('conv.codeblock.highlightFailed')}</span> : null

  if (!lineMode && diffMode && lineItems !== null) {
    return (
      <>
        {errEl}
        <div tabIndex={0} className={`code-block-pre code-diff-pre${wrap ? ' code-lines-pre-wrap' : ''} selectable`}>
          {lineItems.map((line, i) => (
            <div key={i + 1} data-diff-kind={line.diffKind ?? undefined} className={`code-diff-line${diffRowClass(line.diffKind, 'code-diff-line')}`}>
              {line.html !== null ? <code dangerouslySetInnerHTML={{ __html: line.html }} /> : <code>{line.text}</code>}
            </div>
          ))}
        </div>
      </>
    )
  }

  if (!lineMode || lineItems === null) {
    return (
      <>
        {errEl}
        <pre tabIndex={0} className={`code-block-pre${wrap ? ' code-block-pre-wrap' : ''} selectable`}>
          {html !== null ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{code}</code>}
        </pre>
      </>
    )
  }

  const rangeStart = highlightLines?.start
  const rangeEnd = highlightLines !== undefined ? (highlightLines.end ?? highlightLines.start) : undefined
  return (
    <>
      {errEl}
      <div tabIndex={0} className={`code-block-pre code-lines-pre${wrap ? ' code-lines-pre-wrap' : ''} selectable`}>
        {lineItems.map((line, i) => {
          const lineNum = i + 1
          const isHighlighted = rangeStart !== undefined && rangeEnd !== undefined && lineNum >= rangeStart && lineNum <= rangeEnd
          return (
            <div
              key={lineNum}
              ref={lineNum === rangeStart ? startLineRef : undefined}
              data-line={lineNum}
              data-highlighted={isHighlighted ? 'true' : undefined}
              data-diff-kind={line.diffKind ?? undefined}
              className={`code-line${isHighlighted ? ' code-line-highlighted' : ''}${!isHighlighted ? diffRowClass(line.diffKind, 'code-line') : ''}`}
            >
              <span className="code-line-num" aria-hidden="true">{lineNum}</span>
              {line.html !== null
                ? <code className="code-line-text" dangerouslySetInnerHTML={{ __html: line.html }} />
                : <code className="code-line-text">{line.text}</code>}
            </div>
          )
        })}
      </div>
    </>
  )
}
