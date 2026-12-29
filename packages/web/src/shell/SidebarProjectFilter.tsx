import { useMemo } from 'react'
import { IconButton, Select, StatusLight, usePersistedState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationScopeKey, type ConversationDirectory, type ConversationScope } from '../overview/conversation-groups.js'
import { composeAttentionSummary } from './attention-model.js'
import { directoryAttentionIndex } from './directory-attention-index.js'
import type { AttentionTreeAggregate } from './attention-model.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'

export function SidebarProjectFilter({ directories, scope, value, onChange, incomplete, trees, background, viewed, open, onOpenChange }: {
  directories: readonly ConversationDirectory[]
  scope?: ConversationScope
  value: string
  onChange: (value: string) => void
  incomplete: boolean
  trees: readonly AttentionTreeAggregate[]
  background: ConversationBackgroundIndex
  viewed: ReadonlySet<number>
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useWebLocale()
  const [pins, savePins] = usePersistedState<string[]>('sidebar-pinned-groups', [], {
    tier: 'local', parse: value => Array.isArray(value) && value.every(key => typeof key === 'string') ? value : undefined,
  })
  const options = useMemo(() => {
    const pinned = new Set(pins)
    const projects = directories.flatMap(directory => {
      const stats = directoryAttentionIndex(directory, trees, background, viewed)
      return Array.from(directory.groups.values()).flatMap(group => {
        if (group.archived && group !== scope?.group) return []
        const key = conversationScopeKey(directory, group.id)
        const attention = stats.attention.get(group.id)
        return [{
          value: key, label: directories.length === 1 ? group.label : `${group.label} · ${directory.label}`,
          icon: group.archived ? 'archive' : pinned.has(key) ? 'pin' : directory.icon,
          description: [group.nodeId, group.cwd].filter(Boolean).join(' '),
          meta: attention?.tone ? <StatusLight size="sm" tone={attention.tone} label={composeAttentionSummary(attention, t)} /> : undefined,
          pinned: pinned.has(key), recent: stats.recent.get(group.id) ?? 0,
        }]
      })
    }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.recent - a.recent || a.label.localeCompare(b.label))
    return [
      { value: '', label: t('shell.sidebar.allProjects') },
      { value: 'independent', label: t('shell.sidebar.unlinkedProject'), disabled: incomplete },
      ...projects,
    ]
  }, [directories, scope, trees, background, viewed, pins, incomplete, t])
  const pinned = pins.includes(value)
  const group = scope?.group
  return <div className="sidebar-project-filter">
    <Select size="sm" searchable prefixIcon="folder" aria-label={t('shell.sidebar.filterProject')}
      value={value} options={options} onChange={e => onChange(e.target.value)} open={open} onOpenChange={onOpenChange} />
    {group && !group.archived && <IconButton size="sm" icon={pinned ? 'pin-off' : 'pin'}
      label={t(pinned ? 'shell.sidebar.unpinGroup' : 'shell.sidebar.pinGroup', { name: group.label })}
      onClick={() => savePins(prev => prev.includes(value) ? prev.filter(key => key !== value) : [...prev, value])} />}
  </div>
}
