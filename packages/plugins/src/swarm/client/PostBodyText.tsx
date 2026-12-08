/**
 * Collapsible Markdown post body with clickable inline `#seq` reference triggers (Fast Refresh compliant).
 */
import { useCallback, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { Button, resolveLocalizedText } from '@helmx/ui'
import { MarkdownView, usePluginLocale } from '@helmx/plugin-client'
import { previewPostBody } from './board-model.ts'
import { SW_BODY_COLLAPSE, SW_BODY_EXPAND } from './copy.ts'
import { linkifyPostRefs, parseSwarmPostHref } from './model-post-nav.ts'

export interface PostBodyTextProps {
  body: string; collapsible: boolean; selfSeq?: number; conversationId?: number
  onRefClick?: (seq: number, anchorEl: HTMLElement) => void
}

export function PostBodyText({ body, collapsible, selfSeq, conversationId, onRefClick }: PostBodyTextProps): ReactNode {
  const locale = usePluginLocale()
  const [expanded, setExpanded] = useState(false)
  const rawText = !collapsible || expanded ? body : previewPostBody(body)
  const renderedText = useMemo(() => (onRefClick !== undefined ? linkifyPostRefs(rawText, selfSeq) : rawText), [rawText, selfSeq, onRefClick])
  const handleLinkClick = useCallback((href: string, event: MouseEvent<HTMLAnchorElement>) => {
    const seq = onRefClick ? parseSwarmPostHref(href) : undefined
    if (seq === undefined) return
    event.preventDefault()
    onRefClick!(seq, event.currentTarget)
  }, [onRefClick])

  return (
    <div className="sw-panel-post-body flex-col">
      <MarkdownView className="sw-panel-post-text break-word" text={renderedText} conversationId={conversationId} onLinkClick={onRefClick ? handleLinkClick : undefined} />
      {collapsible ? (
        <Button variant="ghost" size="xs" className="sw-panel-post-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {resolveLocalizedText(expanded ? SW_BODY_COLLAPSE : SW_BODY_EXPAND, locale)}
        </Button>
      ) : null}
    </div>
  )
}
