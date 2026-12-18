/** Central standby-stage profile selector (Radix Popover). */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { HelmxIcon, Popover, PopoverTrigger } from '@helmx/ui'
import { usePanelShortcut } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatModShiftShortcut } from '../shell/shortcuts-model.js'
import { RemoteNodeTag } from '../shell/SidebarPrimitives.js'
import { ProfilePicker } from '../profiles/ProfilePicker.js'
import type { StandbyProfileOption } from './conversation-stores.js'

export interface StandbyProfilePickerProps {
  profileId: string
  label: string
  remoteNodeId: string | null
  options: ReadonlyArray<StandbyProfileOption>
  canSwitch: boolean
  panel: 'primary' | 'split'
  onSelectProfile: (nextProfileId: string, closePicker: () => void) => void
  onReturnFocus: (explicit?: boolean) => boolean
  onFallbackFocusComposer: () => void
}

export function StandbyProfilePicker({
  profileId,
  label,
  remoteNodeId,
  options,
  canSwitch,
  panel,
  onSelectProfile,
  onReturnFocus,
  onFallbackFocusComposer,
}: StandbyProfilePickerProps): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (!canSwitch) setOpen(false) }, [canSwitch])
  usePanelShortcut(rootRef, 'toggle-profile-picker', () => {
    if (!canSwitch) { setOpen(false); onFallbackFocusComposer(); return }
    setOpen((p) => !p)
  }, panel)

  return (
    <div ref={rootRef} className="agent-standby-profile-picker">
      {!canSwitch ? (
        <span className="agent-standby-profile-static">
          <HelmxIcon name="bot" size={16} className="agent-standby-profile-icon" />
          <span className="agent-standby-intro-name">{label}</span>
          {remoteNodeId !== null ? <RemoteNodeTag nodeId={remoteNodeId} /> : null}
        </span>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="agent-standby-profile-trigger"
              aria-label={t('composer.standby.switchProfileAria', { name: label })}
              title={t('composer.standby.switchProfileTitleWithShortcut', { shortcut: formatModShiftShortcut('O') })}
              aria-haspopup="dialog"
              aria-expanded={open}
            >
              <HelmxIcon name="bot" size={15} className="agent-standby-profile-icon" />
              <span className="agent-standby-profile-trigger-label">{label}</span>
              {remoteNodeId !== null ? <RemoteNodeTag nodeId={remoteNodeId} /> : null}
              <HelmxIcon name="chevron-down" size={13} className="agent-standby-profile-trigger-chevron" />
            </button>
          </PopoverTrigger>
          <ProfilePicker
            open={open}
            className="composer-popover agent-standby-profile-popover"
            label={t('composer.standby.switchProfileHeader')}
            options={options}
            profileId={profileId}
            onSelectProfile={(nextProfileId) => {
              if (nextProfileId !== profileId) onSelectProfile(nextProfileId, () => setOpen(false))
              else setOpen(false)
            }}
            onReturnFocus={onReturnFocus}
          />
        </Popover>
      )}
    </div>
  )
}
