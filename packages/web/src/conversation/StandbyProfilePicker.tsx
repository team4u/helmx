/** Central standby-stage profile selector. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isElementVisibleInDocument, Button, HelmxIcon, useScreenTabHost } from '@helmx/ui'
import { usePanelShortcut } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { PROFILE_PICKER_SHORTCUT, type HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { ProfilePickerRoot } from '../profiles/ProfilePicker.js'
import type { StandbyProfileOption } from './agent-standby/standby-model.js'

export interface StandbyProfilePickerProps {
  profileId: string
  label: string
  options: ReadonlyArray<StandbyProfileOption>
  canSwitch: boolean
  panel: 'primary' | 'split'
  onSelectProfile: (nextProfileId: string, closePicker: () => void) => void
  onReturnFocus: (explicit?: boolean) => boolean
  onFallbackFocusComposer: () => void
  editorFocused?: () => boolean
}

export function StandbyProfilePicker({
  profileId,
  label,
  options,
  canSwitch,
  panel,
  onSelectProfile,
  onReturnFocus,
  onFallbackFocusComposer,
  editorFocused,
}: StandbyProfilePickerProps): ReactNode {
  const { t } = useWebLocale()
  const { active } = useScreenTabHost()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (!canSwitch) setOpen(false) }, [canSwitch])
  usePanelShortcut(rootRef, 'toggle-profile-picker', event => {
    const root = rootRef.current
    if (!active || !root || !isElementVisibleInDocument(root, { checkInert: true, checkVisibilityStyle: true })) return
    // The mobile picker hides its own trigger from assistive technology while open.
    if (!open && root.closest('[aria-hidden="true"]')) return
    const direct = (event as CustomEvent<HelmxShortcutDetail>).detail.source === 'shortcut'
    if (direct && !canSwitch) return
    if (!canSwitch || (!direct && !open && editorFocused && !editorFocused())) { setOpen(false); onFallbackFocusComposer() }
    else setOpen((p) => !p)
    return true
  }, panel)

  return (
    <div ref={rootRef} className="agent-standby-profile-picker">
      {!canSwitch ? (
        <span className="agent-standby-profile-static">
          <HelmxIcon name="bot" size={13} className="agent-standby-profile-icon" />
          <span className="agent-standby-intro-name">{label}</span>
        </span>
      ) : (
        <ProfilePickerRoot
          open={open}
          onOpenChange={setOpen}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              className="agent-standby-profile-trigger"
              aria-label={t('composer.standby.switchProfileAria', { name: label })}
              title={t('composer.standby.switchProfileTitleWithShortcut', { shortcut: PROFILE_PICKER_SHORTCUT })}
              icon="bot"
            >
              <span className="agent-standby-profile-trigger-label">{label}</span>
              <HelmxIcon name="chevron-down" size={13} />
            </Button>
          }
          className="agent-standby-profile-popover"
          label={t('composer.standby.switchProfileHeader')}
          options={options}
          profileId={profileId}
          onSelectProfile={(nextProfileId) => {
            if (nextProfileId !== profileId) onSelectProfile(nextProfileId, () => setOpen(false))
            else setOpen(false)
          }}
          onReturnFocus={onReturnFocus}
        />
      )}
    </div>
  )
}
