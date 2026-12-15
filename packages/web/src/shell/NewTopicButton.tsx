import { useRef, type ReactNode } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  HelmxIcon,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatModShiftShortcut } from './shortcuts-model.js'
import type { AgentStanding } from './sidebar-model.js'
import { RemoteNodeTag } from './SidebarPrimitives.js'

export interface NewTopicButtonProps {
  candidates: ReadonlyArray<AgentStanding>
  onSelectProfile: (profileId: string, opts?: { flush?: boolean }) => void
  variant: 'toolbar' | 'sidebar'
  className?: string
  align?: 'start' | 'end'
  active?: boolean
}

export function NewTopicButton({
  candidates,
  onSelectProfile,
  variant,
  className,
  align = 'end',
  active = false,
}: NewTopicButtonProps): ReactNode {
  const { t } = useWebLocale()
  const pickedRef = useRef(false)
  if (candidates.length === 0) return null

  const shortcut = formatModShiftShortcut('O')
  const single = candidates.length === 1 ? (candidates[0] ?? null) : null
  const trigger = (
    <Button
      variant={variant === 'sidebar' ? 'secondary' : 'primary'}
      size="sm"
      className={className}
      icon="plus"
      aria-label={t('conv.pane.newTopic')}
      aria-current={active ? 'page' : undefined}
      title={
        single
          ? t('shell.agents.newTopicUnderWithShortcut', { label: single.label, shortcut })
          : t('conv.pane.newTopicWithShortcut', { shortcut })
      }
      onClick={single ? () => onSelectProfile(single.profileId) : undefined}
    >
      <span className={variant === 'toolbar' ? 'pane-action-label' : undefined}>{t('conv.pane.newTopic')}</span>
      {!single && <HelmxIcon name="chevron-down" size={11} />}
    </Button>
  )
  if (single) return trigger

  return (
    <DropdownMenu onOpenChange={(open) => open && (pickedRef.current = false)}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent
          className="pane-more-popover"
          align={align}
          sideOffset={4}
          onCloseAutoFocus={(e) => {
            if (pickedRef.current) {
              pickedRef.current = false
              e.preventDefault()
            }
          }}
        >
          {candidates.map((s) => {
            const nodeId = s.primaryConversation?.nodeId
            const remoteNodeId = nodeId && nodeId !== 'local' ? nodeId : null
            return (
              <DropdownMenuItem
                key={s.profileId}
                title={t('shell.agents.newTopicUnder', { label: s.label })}
                onSelect={() => {
                  pickedRef.current = true
                  onSelectProfile(s.profileId, { flush: false })
                }}
              >
                <span className="pane-more-item-label">
                  <HelmxIcon name="bot" size={13} />
                  {s.label}
                  {remoteNodeId && <RemoteNodeTag nodeId={remoteNodeId} />}
                </span>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}
