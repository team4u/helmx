import { Fragment, useMemo } from 'react'
import { questionLabel, usePluginClientHost } from '@helmx/plugin-client'
import { resolveLocalizedText, type AskSpec, type HelmxLocale } from '@helmx/protocol/browser'
import { Badge, Button, HelmxIcon, ListRow } from '@helmx/ui'
import { WorkAskCard } from '../conversation/ask-dock/WorkAsk.js'
import { askInputLayout, type AskDisplayField } from '../conversation/ask-dock/schema-model.js'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { presentAssistantTurn } from '../conversation/tool-execution-model.js'
import { buildTimelineItems } from '../conversation/timeline-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isQuiet } from '../lib/quiet-turn.js'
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

interface PreviewField {
  key: string
  prompt?: string
  options?: AskDisplayField['options']
}

function previewFields(ask: AskSpec, locale: HelmxLocale, title: string): PreviewField[] {
  if (ask.decisions?.length) return [{ key: 'decisions', options: ask.decisions }]
  const layout = askInputLayout(ask, locale)
  if (layout.kind !== 'simple' && layout.kind !== 'form') return []
  return layout.fields.flatMap(field => {
    if ('condition' in field && field.condition) return []
    const key = 'name' in field ? field.name : field.key
    const label = resolveLocalizedText(field.label, locale)
    const prompt = label !== key && label !== title ? label : undefined
    if (!field.options?.length && (!prompt || ask.kind !== 'question')) return []
    return [{ key, prompt, options: field.options }]
  })
}

function ResultEntry(props: EntryProps) {
  const { source } = props.item
  const entries = useTaskPreviewTail(source.id)
  const result = useMemo(() => {
    const target = resolveUnreadFinalResultTarget(source, { entries })
    if (!target.hasAssistantResult || !target.highlightEntryId || !entries.length) return
    const turn = buildTimelineItems(entries).findLast(item => item.kind === 'assistant')
    if (turn?.kind !== 'assistant' || turn.endedWithFailure || !turn.entryIds.includes(target.highlightEntryId)) return
    const text = presentAssistantTurn(turn).copyText.trim()
    if (text) return { text, entryId: target.highlightEntryId }
  }, [entries, source])
  return <Entry {...props} detail={result?.text} entryId={result?.entryId} />
}

export function ActivityEntry(props: EntryProps) {
  const { kind, source } = props.item
  // Closed buttons and long lists must never fan out into a request per conversation.
  const settled = source.status === 'done' || source.status === 'idle'
  const canPreview = kind === 'done' || !props.item.work && (kind === 'following' || kind === 'blocked')
  if (canPreview && (props.preview || props.expanded) && source.lastEntryId && settled) {
    return <ResultEntry {...props} />
  }
  return <Entry {...props} />
}

function Entry({ item, featured, expanded, onToggle, onLeave, detail, entryId }: EntryProps & { detail?: string; entryId?: number }) {
  const { locale, t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { source, root, kind, at, work } = item
  const ask = item.ask?.status === 'pending' ? item.ask : undefined
  const sourceTitle = source.title.trim() || t('conv.labelWithId', { id: source.id })
  const title = useMemo(() => ask && !(work && expanded)
    ? questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale) : work?.title ?? sourceTitle, [ask, locale, sourceTitle, work, expanded])
  const context = [...new Set([item.project, root.id !== source.id && root.title.trim(), (ask || work) && sourceTitle, ask && !expanded && work?.title])]
    .filter(value => value && value !== title).join(' / ')
  const fields = useMemo(() => ask && !work && (expanded || featured) ? previewFields(ask, locale, title) : [], [ask, work, locale, expanded, featured, title])
  const askText = ask?.description ?? ask?.hint
  const text = askText ? resolveLocalizedText(askText, locale) : detail || item.detail
  const excerpt = text && stripInlineMarkdown(text.slice(0, 640).replace(/^#{1,6}\s+/, ''))
  const duplicate = ask && text && (text.trim() === title.trim() || (text.length <= 640 && excerpt === title.trim()))
  const description = duplicate ? undefined : text
  const phase = !ask && work?.phase
  const label = phase && Object.hasOwn(copy.phases, phase) ? copy.phases[phase]! : copy.labels[kind]
  const stamp = formatMessageTime(at)
  const targetEntry = entryId ?? (kind === 'done' && !isQuiet(source) || kind === 'error' ? source.lastEntryId : undefined)
  const jump = () => {
    if (ask && work && !work.isCurrent()) return
    onLeave?.()
    if (ask) return host.openTarget(`conversation:${ask.conversationId}`, { askId: ask.id })
    const target = `conversation:${source.id}`
    host.openTarget(targetEntry ? `${target}?entry=${targetEntry}` : target)
  }
  const answerHere = ask && work && !expanded
  const action = ask && work && expanded ? copy.open
    : ask ? ask.kind === 'approval' ? copy.review : copy.answer
    : kind === 'blocked' ? copy.handle : targetEntry ? copy.original : copy.open
  const primary = featured ? !(work && ask && expanded) : onLeave && ask && expanded && !work
  const go = <Button size={featured ? 'md' : 'sm'} variant={primary ? 'primary' : 'secondary'}
    aria-label={ask && !featured ? `${action} · ${title} · #${source.id}` : undefined} onClick={answerHere ? onToggle : jump}>
    {action}<HelmxIcon name={answerHere ? 'chevron-down' : 'arrow-right'} size={14} />
  </Button>
  const meta = <span className="assistant-source">
    {context && <span className="truncate">{context}</span>}<span className="mono">#{source.id}</span>
    <time title={formatFullTimestamp(at)}>{stamp}</time>
  </span>
  const more = expanded && work && ask ? <div onClick={event => event.stopPropagation()}>
    <WorkAskCard row={work} compact />
  </div> : expanded && (!ask || description || fields.length > 0) ? <div className="assistant-detail">
    {!featured && !ask && <>{meta}<strong>{title}</strong></>}
    {work && <Badge tone={tones[kind]}>{label}</Badge>}
    {description && <p>{description.length > 2400 ? `${description.slice(0, 2400)}…` : description}</p>}
    {fields.map(({ key, prompt, options }) => <Fragment key={key}>
      {prompt && <strong>{prompt}</strong>}
      {!!options?.length && <ul className="assistant-options">
        {options.map(option => <li key={option.value}>
          {resolveLocalizedText(option.label, locale)}
          {option.recommended && <Badge tone="ok">{copy.recommended}</Badge>}
          {option.description && <small>{resolveLocalizedText(option.description, locale)}</small>}
        </li>)}
      </ul>}
    </Fragment>)}
    {!featured && !ask && go}
  </div> : null
  if (featured) return (
    <article className="assistant-focus">
      <div className="assistant-focus-meta"><Badge tone={tones[kind]}>{label}</Badge>{meta}</div>
      <h2>{expanded ? title : summarizeSingleLine(title, 140)}</h2>
      {!expanded && description && excerpt && <p className="assistant-excerpt">{summarizeSingleLine(excerpt, 190)}</p>}
      {more}
      <div className="assistant-actions">
        {go}
        {(work && ask ? expanded : description || fields.length > 0 || title.length > 140) && <Button variant="ghost" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? copy.collapse : copy.details}<HelmxIcon name={expanded ? 'chevron-up' : 'chevron-down'} size={13} />
        </Button>}
      </div>
    </article>
  )
  if (ask) return (
    <ListRow data-request-key={item.key} className="assistant-request" selected={expanded} onSelect={onToggle}
      leading={<HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />}
      title={<span className="assistant-line"><span className={expanded ? undefined : 'truncate'}>{title}</span>{meta}</span>}
      trailing={go}
    >{more}</ListRow>
  )
  const subtitle = [work && label, context, excerpt || (!work && label)].filter(Boolean).join(' · ')
  return (
    <ListRow selected={expanded} onSelect={onToggle}
      leading={<span className="assistant-symbol" data-tone={tones[kind]}><HelmxIcon name={icons[kind]} size={16} /></span>}
      title={<span className="assistant-line"><span className="truncate">{title}</span><small className="truncate">{subtitle}</small></span>}
      trailing={<><time title={formatFullTimestamp(at)}>{stamp}</time><HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></>}
    >{more}</ListRow>
  )
}
