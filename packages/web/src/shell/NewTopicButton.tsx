/**
 * Shared New Topic trigger + dropdown candidate menu used across
 * ConversationOverview and the sidebar working set.
 */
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

  const newTopicShortcut = formatModShiftShortcut('O')
  const singleCandidate = candidates.length === 1 ? (candidates[0] ?? null) : null

  const title = singleCandidate
    ? t('shell.agents.newTopicUnderWithShortcut', { label: singleCandidate.label, shortcut: newTopicShortcut })
    : t('conv.pane.newTopicWithShortcut', { shortcut: newTopicShortcut })
  const trigger = (
    <Button
      variant={variant === 'sidebar' ? 'secondary' : 'primary'}
      size="sm"
      className={className}
      icon="plus"
      aria-label={t('conv.pane.newTopic')}
      aria-current={active ? 'page' : undefined}
      title={title}
      onClick={singleCandidate ? () => onSelectProfile(singleCandidate.profileId) : undefined}
    >
      <span className={variant === 'toolbar' ? 'pane-action-label' : undefined}>{t('conv.pane.newTopic')}</span>
      {!singleCandidate && <HelmxIcon name="chevron-down" size={11} />}
    </Button>
  )
  if (singleCandidate) return trigger

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) pickedRef.current = false
      }}
    >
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
          {candidates.map((standing) => {
            const nodeId = standing.primaryConversation?.nodeId
            const remoteNodeId = nodeId !== undefined && nodeId !== '' && nodeId !== 'local' ? nodeId : null
            return (
              <DropdownMenuItem
                key={standing.profileId}
                title={t('shell.agents.newTopicUnder', { label: standing.label })}
                onSelect={() => {
                  pickedRef.current = true
                  onSelectProfile(standing.profileId, { flush: false })
                }}
              >
                <span className="pane-more-item-label">
                  <HelmxIcon name="bot" size={13} />
                  {standing.label}
                  {remoteNodeId !== null && <RemoteNodeTag nodeId={remoteNodeId} />}
                </span>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}
