import { useRef, type ReactNode } from 'react'
import { Button, Field, PopoverHeader, SegmentedControl, Stack } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ThemePreference } from '../lib/types.js'
import {
  normalizeReadingFontSize,
  normalizeUiDensity,
  useAppearancePreferences,
  useOptionalThemeControls,
} from './appearance-preferences.js'

export interface AppearancePreferencesPanelProps {
  /** Whether to render the compact popover header with reset action (default `true`). */
  showHeader?: boolean
  className?: string
}

function normalizeThemeChoice(value: string): ThemePreference {
  if (value === 'light' || value === 'dark' || value === 'system') {
    return value
  }
  return 'system'
}

/**
 * Reusable Quiet Surface appearance preferences panel:
 * lets users adjust theme mode (when store-hosted), workspace density
 * (Comfortable / Standard / Compact), and reading body font size (Small / Default / Large)
 * with immediate live preview and one-click reset.
 */
export function AppearancePreferencesPanel({
  showHeader = true,
  className,
}: AppearancePreferencesPanelProps): ReactNode {
  const { t } = useWebLocale()
  const { preferences, isDefault, setDensity, setFontSize, resetAppearance } =
    useAppearancePreferences()
  const themeControls = useOptionalThemeControls()
  const panelRef = useRef<HTMLDivElement | null>(null)

  const densityLabel = t('ui.appearance.densityLabel')
  const fontSizeLabel = t('ui.appearance.fontSizeLabel')
  const themeLabel = t('ui.appearance.themeLabel')

  const handleReset = (): void => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const wasFocusedInside = active !== null && panelRef.current?.contains(active) === true
    resetAppearance()
    if (wasFocusedInside) {
      const fallbackControl = panelRef.current?.querySelector<HTMLElement>('[role="tab"]')
      fallbackControl?.focus({ preventScroll: true })
    }
  }

  return (
    <div ref={panelRef} className={className}>
      {showHeader ? (
        <PopoverHeader
          title={t('ui.appearance.title')}
          divider
          trailing={
            !isDefault ? (
              <Button variant="inline" size="xs" onClick={handleReset}>
                {t('ui.appearance.reset')}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <Stack gap="md" className="p-2">
        {themeControls !== null ? (
          <Field label={themeLabel} htmlFor={false}>
            <SegmentedControl
              size="sm"
              aria-label={themeLabel}
              value={themeControls.themePreference}
              onValueChange={(next) => themeControls.setThemePreference(normalizeThemeChoice(next))}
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
      </Stack>
    </div>
  )
}
