import { useMemo } from 'react'
import { usePluginClientHost } from '@helmx/plugin-client'
import { Button, HelmxIcon, ListRow } from '@helmx/ui'
import { AskReminder } from '../conversation/ask-dock/AskReminder.js'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { presentAssistantTurn } from '../conversation/turn-presentation.js'
import { buildTimelineItems } from '../conversation/timeline-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { resolveUnreadFinalResultTarget } from '../overview/overview-actions-model.js'
import { useTaskPreviewTail } from '../shell/task-preview-tail.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'

interface EntryProps {
  item: ActivityItem
  preview: boolean
  expanded: boolean
  onToggle: () => void
  onLeave: () => void
}

function ResultEntry(props: EntryProps) {
  const { source, work } = props.item
  const tail = useTaskPreviewTail(source.id)
  const result = useMemo(() => {
    // Never substitute another reply from the tail for a cited result.
    const entries = work ? tail.filter(entry => entry.id === work.resultEntryId) : tail
    const target = resolveUnreadFinalResultTarget(source, { entries })
    if (!target.hasAssistantResult || !target.highlightEntryId || !entries.length) return
    const turn = buildTimelineItems(entries).findLast(item => item.kind === 'assistant')
    if (turn?.kind !== 'assistant' || turn.endedWithFailure || !turn.entryIds.includes(target.highlightEntryId)) return
    const text = presentAssistantTurn(turn).copyText.trim()
    if (text) return { text, entryId: target.highlightEntryId }
  }, [tail, source, work])
  return <Entry {...props} detail={result?.text} entryId={result?.entryId} />
}

export function ActivityEntry(props: EntryProps) {
  const { kind, source, ask, work, project, root } = props.item
  if (ask) {
    const context = [...new Set([project, root.id !== source.id && source.title, work?.title])].filter(Boolean).join(' / ')
    return <AskReminder ask={ask} context={context} isCurrent={work?.isCurrent} onLeave={props.onLeave} />
  }
  // Closed buttons and long lists must never fan out into a request per conversation.
  const settled = source.status === 'done' || source.status === 'idle'
  const canPreview = kind === 'done' || !props.item.work && (kind === 'following' || kind === 'blocked')
  if (canPreview && (props.preview || props.expanded) && source.lastEntryId && settled) {
    return <ResultEntry {...props} />
  }
  return <Entry {...props} />
}

function Entry({ item, expanded, onToggle, onLeave, detail, entryId }: EntryProps & { detail?: string; entryId?: number }) {
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { source, root, kind, at, work } = item
  const sourceTitle = source.title.trim() || t('conv.labelWithId', { id: source.id })
  const title = work?.title ?? sourceTitle
  const context = [...new Set([item.project, root.id !== source.id && root.title.trim(), work && sourceTitle])]
    .filter(value => value && value !== title).join(' / ')
  const description = detail || item.detail
  const excerpt = description && stripInlineMarkdown(description.slice(0, 640).replace(/^#{1,6}\s+/, ''))
  const phase = kind !== 'running' && kind !== 'error' && !(work?.requiresUser && work.summary) && work?.phase
  const label = phase && Object.hasOwn(copy.phases, phase) ? copy.phases[phase] : undefined
  const stamp = formatMessageTime(at)
  const targetEntry = work ? (kind === 'done' ? work.resultEntryId : undefined)
    : entryId ?? (kind === 'done' && !isQuiet(source) || kind === 'error' ? source.lastEntryId : undefined)
  const jump = () => {
    onLeave()
    const target = `conversation:${source.id}`
    host.openTarget(targetEntry ? `${target}?entry=${targetEntry}` : target)
  }
  const action = kind === 'blocked' ? copy.handle : targetEntry ? copy.original : copy.open
  const meta = <span className="assistant-source">
    {context && <span className="truncate">{context}</span>}<span className="mono">#{source.id}</span>
    <time title={formatFullTimestamp(at)}>{stamp}</time>
  </span>
  const result = kind === 'done' && !work && source.id === root.id
  const heading = result ? excerpt || copy.result : title
  const subtitle = [label, context, !result && excerpt].filter(Boolean).join(' · ')
  return (
    <ListRow selected={expanded} onSelect={onToggle}
      title={<span className="assistant-line"><span className="truncate">{heading}</span>{subtitle && <small className="truncate">{subtitle}</small>}</span>}
      trailing={<><time title={formatFullTimestamp(at)}>{stamp}</time><HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></>}
    >{expanded && <div className="assistant-detail">
      {meta}<strong>{title}</strong>
      {description && <p>{description.length > 2400 ? `${description.slice(0, 2400)}…` : description}</p>}
      <Button size="sm" onClick={jump}>{action}<HelmxIcon name="arrow-right" size={14} /></Button>
    </div>}</ListRow>
  )
}
