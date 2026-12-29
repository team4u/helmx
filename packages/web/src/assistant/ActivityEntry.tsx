import { useMemo } from 'react'
import { usePluginClientHost } from '@helmx/plugin-client'
import { Button, HelmxIcon, ListRow } from '@helmx/ui'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { resultPreview } from './result-preview.js'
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
  const tail = useTaskPreviewTail(props.item.source.id)
  const result = useMemo(() => resultPreview(props.item, tail), [props.item, tail])
  return <Entry {...props} detail={result?.text} entryId={result?.entryId} />
}

export function ActivityEntry(props: EntryProps) {
  const { kind, source } = props.item
  // Closed buttons and long lists must never fan out into a request per conversation.
  const settled = source.status === 'done' || source.status === 'idle'
  const canPreview = kind === 'done' || kind === 'following' || kind === 'blocked'
  if (canPreview && (props.preview || props.expanded) && source.lastEntryId && settled) {
    return <ResultEntry {...props} />
  }
  return <Entry {...props} />
}

function Entry({ item, expanded, onToggle, onLeave, detail, entryId }: EntryProps & { detail?: string; entryId?: number }) {
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { source, root, kind, at } = item
  const title = source.title.trim() || t('conv.labelWithId', { id: source.id })
  const context = [...new Set([item.project, root.id !== source.id && root.title.trim()])]
    .filter(value => value && value !== title).join(' / ')
  const description = detail || item.detail
  const excerpt = description && stripInlineMarkdown(description.slice(0, 640).replace(/^#{1,6}\s+/, ''))
  const stamp = formatMessageTime(at)
  const jump = () => {
    onLeave()
    const target = `conversation:${source.id}`
    host.openTarget(entryId ? `${target}?entry=${entryId}` : target)
  }
  const action = kind === 'blocked' ? copy.handle : entryId ? copy.original : copy.open
  const meta = <span className="assistant-source">
    {context && <span className="truncate">{context}</span>}<span className="mono">#{source.id}</span>
    <time title={formatFullTimestamp(at)}>{stamp}</time>
  </span>
  const subtitle = [context, excerpt].filter(Boolean).join(' · ')
  return (
    <ListRow selected={expanded} onSelect={onToggle}
      title={<span className="assistant-line"><span className="truncate">{title}</span>{subtitle && <small className="truncate">{subtitle}</small>}</span>}
      trailing={<><time title={formatFullTimestamp(at)}>{stamp}</time><HelmxIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></>}
    >{expanded && <div className="assistant-detail">
      {meta}<strong>{title}</strong>
      {description && <p>{description.length > 2400 ? `${description.slice(0, 2400)}…` : description}</p>}
      {kind !== 'done' && <Button size="sm" onClick={jump}>{action}<HelmxIcon name="arrow-right" size={14} /></Button>}
    </div>}</ListRow>
  )
}
