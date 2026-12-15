/** builtin:json-render client component: safe JSON card rendering for ```ui chat code blocks. */
import { useMemo, type ReactNode } from 'react'
import './styles.css'
import { ViewBoundary, CopyButton } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { JR_COPY } from './copy.ts'
import { JsonCardView } from './card-view.tsx'

export { JsonCardView, type CardRefreshState, type JsonCardViewProps } from './card-view.tsx'

export function JsonRenderCodeBlock({
  language, code, conversationId, chrome = 'standalone', readOnlyPreview = false,
}: MarkdownCodeBlockProps): ReactNode {
  const t = usePluginTranslator()
  const spec = useMemo<Record<string, unknown> | null>(() => {
    try {
      const value = JSON.parse(code) as unknown
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
    } catch { return null }
  }, [code])

  if (!spec) {
    if (chrome === 'embedded') {
      return <pre className="code-block-pre code-block-pre-flush selectable jr-embedded-fallback-pre"><code>{code}</code></pre>
    }
    return (
      <div className="code-block-wrap jr-fallback-wrap">
        <div className="code-block-header"><span>{language || 'text'}</span><CopyButton text={code} /></div>
        <pre className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
      </div>
    )
  }

  return (
    <ViewBoundary label={t(JR_COPY.viewLabel)}>
      <JsonCardView spec={spec} conversationId={conversationId} chrome={chrome} readOnlyPreview={readOnlyPreview} />
    </ViewBoundary>
  )
}
