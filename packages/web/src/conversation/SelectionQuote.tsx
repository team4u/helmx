import { useLayoutEffect, useRef, useState } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ContextReferenceChip, type ContextReferenceChipProps } from './ContextReferenceChip.js'

export function SelectionQuote({ reference, surface, scope, onRemove, removeDisabled }: Omit<ContextReferenceChipProps, 'children'> & {
  onRemove?: () => void
  removeDisabled?: boolean
}) {
  const { locale } = useWebLocale()
  const zh = locale === 'zh-CN'
  const [expanded, setExpanded] = useState(false)
  const [overflow, setOverflow] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const { quote, ...address } = reference
  useLayoutEffect(() => {
    const el = body.current
    if (!el || expanded) return
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded, quote?.text])
  if (!quote) return null
  const source = { ...address, provider: quote.sourceProvider ?? reference.provider }
  return <div className="selection-quote">
    <div className="selection-quote-head">
      <HelmxIcon name="quote" size={12} />
      <ContextReferenceChip reference={source} surface={surface} scope={scope} conversationId={quote.conversationId}>
        <span className="truncate">{reference.label}</span>
      </ContextReferenceChip>
      <span className="flex-1" />
      {(overflow || expanded) && <Button variant="ghost" size="xs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? zh ? '收起' : 'Collapse' : zh ? '展开' : 'Expand'}
      </Button>}
      {onRemove && <IconButton size="xs" icon="x" label={zh ? '移除原文引用' : 'Remove quote'} disabled={removeDisabled} onClick={onRemove} />}
    </div>
    <div ref={body} className="selection-quote-body" data-expanded={expanded || undefined}>{quote.text}</div>
  </div>
}
