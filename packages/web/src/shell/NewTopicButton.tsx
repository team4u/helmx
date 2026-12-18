import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { Button, HelmxIcon, Popover, PopoverTrigger } from '@helmx/ui'
import { buildStandbyProfileOptions } from '../conversation/conversation-stores.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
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
}

export function NewTopicButton({
  candidates,
  profiles,
  onSelectProfile,
  variant,
  className,
  align = 'end',
  active = false,
}: NewTopicButtonProps): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const options = useMemo(() => buildStandbyProfileOptions(candidates, profiles), [candidates, profiles])
  useEffect(() => { if (options.length < 2) setOpen(false) }, [options.length])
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <ProfilePicker
        open={open}
        label={t('conv.pane.newTopic')}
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
