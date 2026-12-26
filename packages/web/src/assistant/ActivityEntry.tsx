import { useMemo } from 'react'
import { questionLabel, usePluginClientHost } from '@helmx/plugin-client'
import { resolveLocalizedText } from '@helmx/protocol/browser'
import { Badge, Button, HelmxIcon, ListRow } from '@helmx/ui'
import { askInputLayout } from '../conversation/ask-dock/schema-model.js'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { buildTimelineItems } from '../conversation/timeline-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime, summarizeSingleLine } from '../lib/format.js'
import { resolveUnreadFinalResultTarget } from '../overview/overview-actions-model.js'
import { useTaskPreviewTail } from '../shell/task-preview-tail.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'

const icons = {
  question: 'help-circle', blocked: 'message-square-warning', error: 'alert-circle', done: 'check-circle', running: 'activity', following: 'bookmark-plus',
}
const tones = { question: 'warn', blocked: 'warn', error: 'err', done: 'ok', running: 'accent', following: 'neutral' } as const

interface EntryProps {
  item: ActivityItem
  featured?: boolean
  preview: boolean
  expanded: boolean
  onToggle: () => void
  onLeave?: () => void
}

function ResultEntry(props: EntryProps) {
  const { source } = props.item
  const entries = useTaskPreviewTail(source.id)
  const result = useMemo(() => {
    const target = resolveUnreadFinalResultTarget(source, { entries })
    if (!target.hasAssistantResult || !target.highlightEntryId || !entries.length) return
    const turn = buildTimelineItems(entries).findLast(item => item.kind === 'assistant')
    if (turn?.kind !== 'assistant' || turn.endedWithFailure || !turn.entryIds.includes(target.highlightEntryId)) return
    const text = turn.segments.flatMap(s => s.kind === 'text' && !s.interim ? [s.text] : []).join('\n').trim()
    if (text) return { text, entryId: target.highlightEntryId }
  }, [entries, source])
  return <Entry {...props} detail={result?.text} entryId={result?.entryId} />
}

export function ActivityEntry(props: EntryProps) {
  const { kind, source } = props.item
  // Closed buttons and long lists must never fan out into a request per conversation.
  const settled = source.status === 'done' || source.status === 'idle'
  if ((props.preview || props.expanded) && source.lastEntryId && settled && (kind === 'done' || kind === 'following' || kind === 'blocked')) {
    return <ResultEntry {...props} />
  }
  return <Entry {...props} />
}

function Entry({ item, featured, expanded, onToggle, onLeave, detail, entryId }: EntryProps & { detail?: string; entryId?: number }) {
  const { locale, t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { source, ask, root, kind, at } = item
  const sourceTitle = source.title.trim() || t('conv.labelWithId', { id: source.id })
  const title = useMemo(() => ask ? questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale) : sourceTitle, [ask, locale, sourceTitle])
  const context = [item.project, root.id !== source.id && root.title.trim(), ask && sourceTitle].filter(Boolean).join(' / ')
  const options = useMemo(() => {
    if (!ask || (!expanded && !featured)) return
    if (ask.decisions?.length) return ask.decisions
    const layout = askInputLayout(ask, locale)
    return layout.kind === 'simple' ? layout.fields[0]?.options : undefined
  }, [ask, locale, expanded, featured])
  const askText = ask?.description ?? ask?.hint
  const description = askText ? resolveLocalizedText(askText, locale) : detail || item.detail
  const excerpt = description && stripInlineMarkdown(description.slice(0, 640).replace(/^#{1,6}\s+/, ''))
  const label = copy.labels[kind]
  const stamp = formatMessageTime(at)
  const targetEntry = entryId ?? (kind === 'done' || kind === 'error' ? source.lastEntryId : undefined)
  const jump = () => {
    onLeave?.()
    const target = `conversation:${source.id}`
    if (ask) host.openTarget(target, { askId: ask.id })
    else host.openTarget(targetEntry ? `${target}?entry=${targetEntry}` : target)
  }
  const action = ask ? ask.kind === 'approval' ? copy.review : copy.answer : kind === 'blocked' ? copy.handle : targetEntry ? copy.original : copy.open
  const go = <Button size={featured ? 'md' : 'sm'} variant={featured ? 'primary' : 'secondary'} onClick={jump}>
    {action}<HelmxIcon name="arrow-right" size={14} />
  </Button>
  const meta = <span className="assistant-source">
    {context && <span className="truncate">{context}</span>}<span className="mono">#{source.id}</span>
    <time title={formatFullTimestamp(at)}>{stamp}</time>
  </span>
  const more = expanded && <div className="assistant-detail">
    {!featured && <>{meta}<strong>{title}</strong></>}
    {description && <p>{description.length > 2400 ? `${description.slice(0, 2400)}…` : description}</p>}
    {!!options?.length && <ul className="assistant-options">
      {options.slice(0, 5).map(option => <li key={option.value}>
        {resolveLocalizedText(option.label, locale)}
        {option.recommended && <Badge tone="ok">{copy.recommended}</Badge>}
        {option.description && <small>{resolveLocalizedText(option.description, locale)}</small>}
      </li>)}
      {options.length > 5 && <li>…</li>}
    </ul>}
    {!featured && go}
  </div>
  if (featured) return (
    <article className="assistant-focus">
      <div className="assistant-focus-meta"><Badge tone={tones[kind]}>{label}</Badge>{meta}</div>
      <h2>{expanded ? title : summarizeSingleLine(title, 140)}</h2>
      {!expanded && excerpt && <p className="assistant-excerpt">{summarizeSingleLine(excerpt, 190)}</p>}
      {more}
      <div className="assistant-actions">
        {go}
        {(description || !!options?.length || title.length > 140) && <Button variant="ghost" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? copy.collapse : copy.details}<HelmxIcon name={expanded ? 'chevron-up' : 'chevron-down'} size={13} />
        </Button>}
      </div>
    </article>
  )
  const subtitle = [context, excerpt || label].filter(Boolean).join(' · ')
  return (
    <ListRow selected={expanded} onSelect={onToggle}
      leading={<span className="assistant-symbol" data-tone={tones[kind]}><HelmxIcon name={icons[kind]} size={16} /></span>}
      title={<span className="assistant-line"><span className="truncate">{title}</span><small className="truncate">{subtitle}</small></span>}
      trailing={<><time title={formatFullTimestamp(at)}>{stamp}</time><HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></>}
    >{more}</ListRow>
  )
}
