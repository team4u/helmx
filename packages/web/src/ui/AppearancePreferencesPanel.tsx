import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button, Field, PopoverHeader, SegmentedControl, Stack, Switch } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { readBrowserNotificationPermission } from '../lib/browser-notification.js'
import {
  normalizeLocalePreference,
  normalizeReadingFontSize,
  normalizeThemePreference,
  normalizeUiDensity,
  useAppearancePreferences,
  useOptionalHostPreferences,
} from './appearance-preferences.js'

export interface AppearancePreferencesPanelProps {
  /** Whether to render the compact popover header with reset action (default `true`). */
  showHeader?: boolean
  className?: string
}

/**
 * Shared Quiet Surface preferences panel:
 * integrates theme, workspace density, reading text size, interface language,
 * and background browser notifications. Reset restores theme, density, and
 * reading text size while preserving language and notification settings.
 */
export function AppearancePreferencesPanel({
  showHeader = true,
  className,
}: AppearancePreferencesPanelProps): ReactNode {
  const { t } = useWebLocale()
  const { preferences, isDefault, setDensity, setFontSize, resetAppearance } =
    useAppearancePreferences()
  const hostControls = useOptionalHostPreferences()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const [, setPermissionTick] = useState(0)
  const notifySwitchId = useId()
  const notifyHintId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const densityLabel = t('ui.appearance.densityLabel')
  const fontSizeLabel = t('ui.appearance.fontSizeLabel')
  const themeLabel = t('ui.appearance.themeLabel')
  const languageLabel = t('shell.locale.label')
  const notificationsLabel = t('ui.appearance.notificationsLabel')

  const hasCustomTheme = hostControls !== null && hostControls.themePreference !== 'system'
  const canResetAppearance = !isDefault || hasCustomTheme

  const permission = readBrowserNotificationPermission()
  const notificationsHint =
    permission === 'unsupported'
      ? t('ui.appearance.notificationsHintUnsupported')
      : permission === 'denied' || (hostControls?.quietNotifyEnabled === true && permission !== 'granted')
        ? t('ui.appearance.notificationsHintDenied')
        : hostControls?.quietNotifyEnabled === true
          ? t('ui.appearance.notificationsHintOn')
          : t('ui.appearance.notificationsHintOff')

  const handleReset = (): void => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const wasFocusedInside = active !== null && panelRef.current?.contains(active) === true
    resetAppearance()
    hostControls?.setThemePreference('system')
    if (wasFocusedInside) {
      const fallbackControl = panelRef.current?.querySelector<HTMLElement>(
        '[role="tab"], [role="switch"], button:not([disabled])',
      )
      fallbackControl?.focus({ preventScroll: true })
    }
  }

  const handleQuietNotifyChange = async (next: boolean): Promise<void> => {
    if (hostControls === null) return
    await hostControls.setQuietNotify(next)
    if (mountedRef.current) {
      setPermissionTick((tick) => tick + 1)
    }
  }

  return (
    <div
      ref={panelRef}
      className={className ? `appearance-preferences-panel ${className}` : 'appearance-preferences-panel'}
    >
      {showHeader ? (
        <PopoverHeader
          title={t('ui.appearance.title')}
          divider
          trailing={
            canResetAppearance ? (
              <Button
                variant="inline"
                size="xs"
                data-appearance-reset="true"
                onClick={handleReset}
              >
                {t('ui.appearance.reset')}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <Stack gap="md" className="appearance-preferences-body">
        {hostControls !== null ? (
          <Field label={themeLabel} htmlFor={false}>
            <SegmentedControl
              size="sm"
              aria-label={themeLabel}
              value={hostControls.themePreference}
              onValueChange={(next) => hostControls.setThemePreference(normalizeThemePreference(next))}
              items={[
                { value: 'system', label: t('ui.appearance.theme.system') },
                { value: 'light', label: t('ui.appearance.theme.light') },
                { value: 'dark', label: t('ui.appearance.theme.dark') },
              ]}
            />
          </Field>
        ) : null}

        <Field label={densityLabel} htmlFor={false}>
          <SegmentedControl
            size="sm"
            aria-label={densityLabel}
            value={preferences.density}
            onValueChange={(next) => setDensity(normalizeUiDensity(next))}
            items={[
              { value: 'comfortable', label: t('ui.appearance.density.comfortable') },
              { value: 'standard', label: t('ui.appearance.density.standard') },
              { value: 'compact', label: t('ui.appearance.density.compact') },
            ]}
          />
        </Field>

        <Field label={fontSizeLabel} htmlFor={false}>
          <SegmentedControl
            size="sm"
            aria-label={fontSizeLabel}
            value={preferences.fontSize}
            onValueChange={(next) => setFontSize(normalizeReadingFontSize(next))}
            items={[
              { value: 'sm', label: t('ui.appearance.fontSize.sm') },
              { value: 'md', label: t('ui.appearance.fontSize.md') },
              { value: 'lg', label: t('ui.appearance.fontSize.lg') },
            ]}
          />
        </Field>

        {hostControls !== null ? (
          <>
            <div className="popover-separator appearance-preferences-divider" role="separator" />

            <Field label={languageLabel} htmlFor={false}>
              <SegmentedControl
                size="sm"
                aria-label={languageLabel}
                value={hostControls.localePreference}
                onValueChange={(next) =>
                  hostControls.setLocalePreference(normalizeLocalePreference(next))
                }
                items={[
                  { value: 'auto', label: t('shell.locale.auto') },
                  { value: 'en', label: 'English' },
                  { value: 'zh-CN', label: '简体中文' },
                ]}
              />
            </Field>

            <div className="appearance-preferences-toggle-field">
              <div className="appearance-preferences-toggle-row">
                <label htmlFor={notifySwitchId} className="helmx-field-label appearance-preferences-toggle-label">
                  {notificationsLabel}
                </label>
                <Switch
                  id={notifySwitchId}
                  checked={hostControls.quietNotifyEnabled}
                  aria-describedby={notifyHintId}
                  onChange={(next) => {
                    void handleQuietNotifyChange(next)
                  }}
                />
              </div>
              <p id={notifyHintId} className="helmx-helper-text">
                {notificationsHint}
              </p>
            </div>
          </>
        ) : null}
      </Stack>
    </div>
  )
}
