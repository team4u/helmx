import { HelmxIcon, IconButton, StatusLight, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { sidebarPaneTagLabel, type SidebarTargetPresence } from './sidebar-model.js'

export function StatusDot({ connected }: { connected: boolean }) {
  const { t } = useWebLocale()
  const label = connected ? t('shell.status.liveHealthy') : t('shell.status.liveLost')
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
  /** Roving-list owners take the button out of the Tab order (`-1`); it is reached with ArrowRight. */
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

/** Compact read-only marker for remote conversations: non-local rows at a glance. */
export function RemoteNodeTag({ nodeId }: { nodeId: string }) {
  const { t } = useWebLocale()
  return (
    <span
      className="mono remote-node-tag"
      title={t('shell.node.title', { id: nodeId })}
    >
      @{nodeId}
    </span>
  )
}

const PANE_TAG_TITLE_KEYS: Record<NonNullable<SidebarTargetPresence['paneTag']>, 'shell.pane.main' | 'shell.pane.split' | 'shell.pane.both'> = {
  Main: 'shell.pane.main',
  Split: 'shell.pane.split',
  'Main·Split': 'shell.pane.both',
}

/** Resolve a pane tag's tooltip title through the given translator (pure helper). */
function paneTagTitle(t: WebMessageTranslator, paneTag: NonNullable<SidebarTargetPresence['paneTag']>): string {
  return t(PANE_TAG_TITLE_KEYS[paneTag])
}

/** Pane-affinity micro badge shown at sidebar row ends when the split view is open (Main / Split / Main·Split). */
export function SidebarPaneTag({ paneTag }: { paneTag: SidebarTargetPresence['paneTag'] }) {
  const { t } = useWebLocale()
  if (paneTag === null) return null
  return (
    <span className="nav-pane-tag" title={paneTagTitle(t, paneTag)}>
      {sidebarPaneTagLabel(paneTag, t)}
    </span>
  )
}
