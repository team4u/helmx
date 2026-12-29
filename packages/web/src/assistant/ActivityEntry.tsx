import { usePluginClientHost } from '@helmx/plugin-client'
import { Button, HelmxIcon, ListRow } from '@helmx/ui'
import { stripInlineMarkdown } from '../conversation/outline-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { useActivityCopy } from './activity-copy.js'
import type { ActivityItem } from './activity-model.js'

interface EntryProps {
  item: ActivityItem
  expanded: boolean
  onToggle: () => void
  onLeave: () => void
}

export function ActivityEntry({ item, expanded, onToggle, onLeave }: EntryProps) {
  const { t } = useWebLocale()
  const copy = useActivityCopy()
  const host = usePluginClientHost()
  const { source, root, at } = item
  const title = source.title.trim() || t('conv.labelWithId', { id: source.id })
  const context = [...new Set([item.project, root.id !== source.id && root.title.trim()])]
    .filter(value => value && value !== title).join(' / ')
  const description = item.detail
  const excerpt = description && stripInlineMarkdown(description.slice(0, 640).replace(/^#{1,6}\s+/, ''))
  const stamp = formatMessageTime(at)
  const jump = () => {
    onLeave()
    host.openTarget(`conversation:${source.id}`)
  }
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
      <Button size="sm" onClick={jump}>{copy.handle}<HelmxIcon name="arrow-right" size={14} /></Button>
    </div>}</ListRow>
  )
}
