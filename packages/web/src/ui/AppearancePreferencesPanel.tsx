import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button, Field, PopoverHeader, SegmentedControl, Stack, Switch } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { readBrowserNotificationPermission } from '../lib/browser-notification.js'
import {
  normalizeLocalePreference, normalizeReadingFontSize, normalizeThemePreference,
  normalizeUiDensity, useAppearancePreferences, useOptionalHostPreferences,
} from './appearance-preferences.js'

export interface AppearancePreferencesPanelProps {
  showHeader?: boolean
  className?: string
}

export function AppearancePreferencesPanel({
  showHeader = true, className,
}: AppearancePreferencesPanelProps): ReactNode {
  const { t } = useWebLocale()
  const { preferences, isDefault, setDensity, setFontSize, resetAppearance } = useAppearancePreferences()
  const hostControls = useOptionalHostPreferences()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const [, setPermissionTick] = useState(0)
  const notifySwitchId = useId()
  const notifyHintId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const canResetAppearance = !isDefault || (hostControls !== null && hostControls.themePreference !== 'system')
  const permission = readBrowserNotificationPermission()
  const notificationsHint = t(
    permission === 'unsupported'
      ? 'ui.appearance.notificationsHintUnsupported'
      : permission === 'denied' || (hostControls?.quietNotifyEnabled === true && permission !== 'granted')
        ? 'ui.appearance.notificationsHintDenied'
        : hostControls?.quietNotifyEnabled === true
          ? 'ui.appearance.notificationsHintOn'
          : 'ui.appearance.notificationsHintOff',
  )

  const handleReset = (): void => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const wasFocusedInside = active !== null && panelRef.current?.contains(active) === true
    resetAppearance()
    hostControls?.setThemePreference('system')
    if (wasFocusedInside) {
      panelRef.current?.querySelector<HTMLElement>('[role="tab"], [role="switch"], button:not([disabled])')?.focus({ preventScroll: true })
    }
  }

  const renderSegmentedField = (
    label: string,
    value: string,
    onChange: (next: string) => void,
    items: Array<{ value: string; label: string }>,
  ) => (
    <Field label={label} htmlFor={false}>
      <SegmentedControl size="sm" aria-label={label} value={value} onValueChange={onChange} items={items} />
    </Field>
  )

  return (
    <div ref={panelRef} className={className ? `appearance-preferences-panel ${className}` : 'appearance-preferences-panel'}>
      {showHeader && (
        <PopoverHeader
          title={t('ui.appearance.title')}
          divider
          trailing={canResetAppearance ? (
            <Button variant="inline" size="xs" data-appearance-reset="true" onClick={handleReset}>
              {t('ui.appearance.reset')}
            </Button>
          ) : undefined}
        />
      )}
      <Stack gap="md" className="appearance-preferences-body">
        {hostControls !== null && renderSegmentedField(
          t('ui.appearance.themeLabel'),
          hostControls.themePreference,
          (next) => hostControls.setThemePreference(normalizeThemePreference(next)),
          [
            { value: 'system', label: t('ui.appearance.theme.system') },
            { value: 'light', label: t('ui.appearance.theme.light') },
            { value: 'dark', label: t('ui.appearance.theme.dark') },
          ],
        )}
        {renderSegmentedField(
          t('ui.appearance.densityLabel'),
          preferences.density,
          (next) => setDensity(normalizeUiDensity(next)),
          [
            { value: 'comfortable', label: t('ui.appearance.density.comfortable') },
            { value: 'standard', label: t('ui.appearance.density.standard') },
            { value: 'compact', label: t('ui.appearance.density.compact') },
          ],
        )}
        {renderSegmentedField(
          t('ui.appearance.fontSizeLabel'),
          preferences.fontSize,
          (next) => setFontSize(normalizeReadingFontSize(next)),
          [
            { value: 'sm', label: t('ui.appearance.fontSize.sm') },
            { value: 'md', label: t('ui.appearance.fontSize.md') },
            { value: 'lg', label: t('ui.appearance.fontSize.lg') },
          ],
        )}
        {hostControls !== null && (
          <>
            <div className="popover-separator appearance-preferences-divider" role="separator" />
            {renderSegmentedField(
              t('shell.locale.label'),
              hostControls.localePreference,
              (next) => hostControls.setLocalePreference(normalizeLocalePreference(next)),
              [
                { value: 'auto', label: t('shell.locale.auto') },
                { value: 'en', label: 'English' },
                { value: 'zh-CN', label: '简体中文' },
              ],
            )}
            <div className="appearance-preferences-toggle-field">
              <div className="appearance-preferences-toggle-row">
                <label htmlFor={notifySwitchId} className="helmx-field-label appearance-preferences-toggle-label">
                  {t('ui.appearance.notificationsLabel')}
                </label>
                <Switch
                  id={notifySwitchId}
                  checked={hostControls.quietNotifyEnabled}
                  aria-describedby={notifyHintId}
                  onChange={(next) => {
                    void hostControls.setQuietNotify(next).then(() => {
                      if (mountedRef.current) setPermissionTick((tick) => tick + 1)
                    })
                  }}
                />
              </div>
              <p id={notifyHintId} className="helmx-helper-text">{notificationsHint}</p>
            </div>
          </>
        )}
      </Stack>
    </div>
  )
}
