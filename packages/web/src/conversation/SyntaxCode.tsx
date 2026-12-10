import { useEffect, useMemo, useRef, useState } from 'react'
import type { HLJSApi } from 'highlight.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  classifyDiffLine,
  isDiffLanguage,
  resolveHighlightLanguage,
  splitCodeLines,
  splitHighlightedHtmlLines,
  type CodeLineRange,
  type DiffLineKind,
} from './syntax-code-model.js'

export type { CodeLineRange }

/** highlight.js/lib/common + 高频工程语言（零新增依赖）模块级缓存：成功后常驻，失败不缓存可重试。 */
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
    .then(([
      commonMod,
      dockerfileMod,
      protobufMod,
      nginxMod,
      powershellMod,
      cmakeMod,
      dartMod,
      elixirMod,
      groovyMod,
      nixMod,
      scalaMod,
    ]) => {
      const highlighter = commonMod.default
      highlighter.registerLanguage('dockerfile', dockerfileMod.default)
      highlighter.registerLanguage('protobuf', protobufMod.default)
      highlighter.registerLanguage('nginx', nginxMod.default)
      highlighter.registerLanguage('powershell', powershellMod.default)
      highlighter.registerLanguage('cmake', cmakeMod.default)
      highlighter.registerLanguage('dart', dartMod.default)
      highlighter.registerLanguage('elixir', elixirMod.default)
      highlighter.registerLanguage('groovy', groovyMod.default)
      highlighter.registerLanguage('nix', nixMod.default)
      highlighter.registerLanguage('scala', scalaMod.default)
      commonHighlighter = highlighter
      return highlighter
    })
    .catch((err: unknown) => {
      commonHighlighterPromise = null
      throw err
    })
  return commonHighlighterPromise
}

export interface SyntaxCodeProps {
  code: string
  language: string
  showLineNumbers?: boolean
  highlightLines?: CodeLineRange
  wrap?: boolean
}

function diffRowClass(kind: DiffLineKind | null, prefix: 'code-diff-line' | 'code-line'): string {
  if (kind === null) return ''
  return prefix === 'code-diff-line' ? ` code-diff-line--${kind}` : ` code-line--diff-${kind}`
}

/** 高亮按需加载；保留完整源码，复制和原文展示使用同一份字符串。 */
export function SyntaxCode({ code, language, showLineNumbers, highlightLines, wrap = false }: SyntaxCodeProps) {
  const [highlighter, setHighlighter] = useState<HLJSApi | null>(() => commonHighlighter)
  const [error, setError] = useState(false)
  const { t } = useWebLocale()
  const startLineRef = useRef<HTMLDivElement | null>(null)
  const resolvedLanguage = resolveHighlightLanguage(language)
  const diffMode = isDiffLanguage(resolvedLanguage)
  const lineMode = showLineNumbers === true || highlightLines !== undefined

  // 仅负责模块加载：首次就绪前回退纯文本；失败随流式增量（code 变化）重试。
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

  // 高亮 HTML 与当前 code 同帧同步求值：流式增量更新不会先提交一帧纯文本、再在
  // 异步回调里换回高亮 HTML（两帧彩色↔无色切换即代码块闪烁）。
  const html = useMemo(() => {
    if (highlighter === null || resolvedLanguage === '' || !highlighter.getLanguage(resolvedLanguage)) return null
    try {
      return highlighter.highlight(code, { language: resolvedLanguage }).value
    } catch {
      return null
    }
  }, [highlighter, resolvedLanguage, code])

  const lineItems = useMemo(() => {
    if (!lineMode && !diffMode) return null
    const textLines = splitCodeLines(code)
    const htmlLines = html !== null ? splitHighlightedHtmlLines(html, code.endsWith('\n')) : null
    return textLines.map((lineText, idx) => ({
      text: lineText,
      html: htmlLines?.[idx] ?? null,
      diffKind: diffMode ? classifyDiffLine(lineText) : null,
    }))
  }, [lineMode, diffMode, code, html])

  useEffect(() => {
    if (highlightLines === undefined) return
    const target = startLineRef.current
    if (target !== null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center' })
    }
  }, [highlightLines?.start, highlightLines?.end, code])

  if (!lineMode && diffMode && lineItems !== null) {
    return <>
      {error && <span className="code-highlight-error">{t('conv.codeblock.highlightFailed')}</span>}
      <div tabIndex={0} className={`code-block-pre code-diff-pre${wrap ? ' code-lines-pre-wrap' : ''} selectable`}>
        {lineItems.map((line, index) => (
          <div
            key={index + 1}
            data-diff-kind={line.diffKind ?? undefined}
            className={`code-diff-line${diffRowClass(line.diffKind, 'code-diff-line')}`}
          >
            {line.html !== null
              ? <code dangerouslySetInnerHTML={{ __html: line.html }} />
              : <code>{line.text}</code>}
          </div>
        ))}
      </div>
    </>
  }

  if (!lineMode || lineItems === null) {
    return <>
      {error && <span className="code-highlight-error">{t('conv.codeblock.highlightFailed')}</span>}
      <pre tabIndex={0} className={`code-block-pre${wrap ? ' code-block-pre-wrap' : ''} selectable`}>
        {html !== null
          ? <code dangerouslySetInnerHTML={{ __html: html }} />
          : <code>{code}</code>}
      </pre>
    </>
  }

  const rangeStart = highlightLines?.start
  const rangeEnd = highlightLines !== undefined ? (highlightLines.end ?? highlightLines.start) : undefined

  return <>
    {error && <span className="code-highlight-error">{t('conv.codeblock.highlightFailed')}</span>}
    <div tabIndex={0} className={`code-block-pre code-lines-pre${wrap ? ' code-lines-pre-wrap' : ''} selectable`}>
      {lineItems.map((line, index) => {
        const lineNum = index + 1
        const isHighlighted =
          rangeStart !== undefined &&
          rangeEnd !== undefined &&
          lineNum >= rangeStart &&
          lineNum <= rangeEnd
        const diffCls = !isHighlighted ? diffRowClass(line.diffKind, 'code-line') : ''
        return (
          <div
            key={lineNum}
            ref={lineNum === rangeStart ? startLineRef : undefined}
            data-line={lineNum}
            data-highlighted={isHighlighted ? 'true' : undefined}
            data-diff-kind={line.diffKind ?? undefined}
            className={`code-line${isHighlighted ? ' code-line-highlighted' : ''}${diffCls}`}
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
}
