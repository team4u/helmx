import { HelmxIcon, IconButton, StatusLight, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { sidebarPaneTagLabel, type SidebarTargetPresence } from './sidebar-model.js'

const PANE_TAG_TITLE_KEYS: Record<NonNullable<SidebarTargetPresence['paneTag']>, 'shell.pane.main' | 'shell.pane.split' | 'shell.pane.both'> = {
  Main: 'shell.pane.main',
  Split: 'shell.pane.split',
  'Main·Split': 'shell.pane.both',
}

export function StatusDot({ connected }: { connected: boolean }) {
  const { t } = useWebLocale()
  const label = t(connected ? 'shell.status.liveHealthy' : 'shell.status.liveLost')
  return (
    <span className="activity-rail-status-light" title={label}>
      <StatusLight tone={connected ? 'done' : 'idle'} size="sm" label={label} />
    </span>
  )
}

export function HoverIconButton({
  title,
  icon,
  onClick,
  className,
  tabIndex,
}: {
  title: string
  icon: string
  onClick: (e: React.MouseEvent) => void
  className?: string
  tabIndex?: number
}) {
  return (
    <Tooltip content={title} side="top">
      <IconButton
        variant="ghost"
        size="xs"
        className={className}
        tabIndex={tabIndex}
        icon={<HelmxIcon name={icon} size={13} />}
        aria-label={title}
        onClick={onClick}
      />
    </Tooltip>
  )
}

export function RemoteNodeTag({ nodeId }: { nodeId: string }) {
  const { t } = useWebLocale()
  return (
    <span className="mono remote-node-tag" title={t('shell.node.title', { id: nodeId })}>
      @{nodeId}
    </span>
  )
}

export function SidebarPaneTag({ paneTag }: { paneTag: SidebarTargetPresence['paneTag'] }) {
  const { t } = useWebLocale()
  if (paneTag === null) return null
  return (
    <span className="nav-pane-tag" title={t(PANE_TAG_TITLE_KEYS[paneTag])}>
      {sidebarPaneTagLabel(paneTag, t)}
    </span>
  )
}
