import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { Button, HelmxIcon, Popover, PopoverTrigger } from '@helmx/ui'
import { buildStandbyProfileOptions } from '../conversation/conversation-stores.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ConversationScope } from '../overview/conversation-groups.js'
import { ProfilePicker } from '../profiles/ProfilePicker.js'
import { formatModShiftShortcut } from './shortcuts-model.js'
import type { AgentStanding } from './sidebar-model.js'

export interface NewTopicButtonProps {
  candidates: ReadonlyArray<AgentStanding>
  profiles: ReadonlyArray<Profile>
  onSelectProfile: (profileId: string, opts?: { flush?: boolean }) => void
  variant: 'toolbar' | 'sidebar'
  className?: string
  align?: 'start' | 'end'
  active?: boolean
  scope?: ConversationScope
}

export function NewTopicButton({
  candidates,
  profiles,
  onSelectProfile,
  variant,
  className,
  align = 'end',
  active = false,
  scope,
}: NewTopicButtonProps): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const group = scope?.group
  const options = useMemo(() => {
    if (!group) return buildStandbyProfileOptions(candidates, profiles)
    const { profileId, nodeId, cwd } = group
    const scopedProfiles = profiles.map((profile) => ({ ...profile, nodeId: nodeId ?? profile.nodeId, cwd: cwd ?? profile.cwd }))
    const items = buildStandbyProfileOptions(candidates, scopedProfiles)
    const preferredIndex = items.findIndex((item) => item.profileId === profileId)
    if (preferredIndex > 0) items.unshift(...items.splice(preferredIndex, 1))
    return items
  }, [candidates, profiles, group])
  useEffect(() => { if (options.length < 2) setOpen(false) }, [options.length])
  if (candidates.length === 0) return null

  const shortcut = formatModShiftShortcut('O')
  const single = candidates.length === 1 ? (candidates[0] ?? null) : null
  const scopedLabel = group && t('shell.agents.newTopicUnder', { label: group.label })
  const trigger = (
    <Button
      variant={variant === 'sidebar' ? 'secondary' : 'primary'}
      size="sm"
      className={className}
      icon="plus"
      aria-label={scopedLabel ?? t('conv.pane.newTopic')}
      aria-current={active ? 'page' : undefined}
      title={scopedLabel ?? (
        single
          ? t('shell.agents.newTopicUnderWithShortcut', { label: single.label, shortcut })
          : t('conv.pane.newTopicWithShortcut', { shortcut })
      )}
      onClick={single ? () => onSelectProfile(single.profileId) : undefined}
    >
      <span className={variant === 'toolbar' ? 'pane-action-label' : undefined}>{t('conv.pane.newTopic')}</span>
      {!single && <HelmxIcon name="chevron-down" size={11} />}
    </Button>
  )
  if (single) return trigger

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <ProfilePicker
        open={open}
        label={scopedLabel ?? t('conv.pane.newTopic')}
        options={options}
        align={align}
        sideOffset={4}
        onSelectProfile={(profileId) => {
          setOpen(false)
          onSelectProfile(profileId, { flush: false })
        }}
        onReturnFocus={(picked) => picked}
      />
    </Popover>
  )
}
