import { useCallback } from 'react'
import { usePersistedState } from '@helmx/ui'
import { useOptionalStoreActions, useOptionalThemePreferencesState } from '../lib/store-context.js'
import type { LocalePreference, ThemePreference } from '../lib/types.js'

export type UiDensity = 'comfortable' | 'standard' | 'compact'
export type ReadingFontSize = 'sm' | 'md' | 'lg'

export interface AppearancePreferences {
  readonly density: UiDensity
  readonly fontSize: ReadingFontSize
}

export const UI_DENSITY_VALUES: readonly UiDensity[] = ['comfortable', 'standard', 'compact']
export const READING_FONT_SIZE_VALUES: readonly ReadingFontSize[] = ['sm', 'md', 'lg']

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = {
  density: 'standard',
  fontSize: 'md',
}

export const APPEARANCE_STATE_OWNER = 'host'
export const APPEARANCE_STATE_KEY = 'appearance'

export function normalizeUiDensity(raw: unknown): UiDensity {
  if (raw === 'comfortable' || raw === 'standard' || raw === 'compact') {
    return raw
  }
  return DEFAULT_APPEARANCE_PREFERENCES.density
}

export function normalizeReadingFontSize(raw: unknown): ReadingFontSize {
  if (raw === 'sm' || raw === 'md' || raw === 'lg') {
    return raw
  }
  return DEFAULT_APPEARANCE_PREFERENCES.fontSize
}

export function parseAppearancePreferences(raw: unknown): AppearancePreferences {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_APPEARANCE_PREFERENCES
  }
  const record = raw as Record<string, unknown>
  return {
    density: normalizeUiDensity(record['density']),
    fontSize: normalizeReadingFontSize(record['fontSize']),
  }
}

export function areAppearancePreferencesEqual(
  a: AppearancePreferences,
  b: AppearancePreferences,
): boolean {
  return a.density === b.density && a.fontSize === b.fontSize
}

export function isDefaultAppearancePreferences(prefs: AppearancePreferences): boolean {
  return areAppearancePreferencesEqual(prefs, DEFAULT_APPEARANCE_PREFERENCES)
}

/**
 * Sync density and reading font-size attributes to `document.documentElement`
 * so CSS tokens in `@helmx/ui` (`:root[data-density]`, `:root[data-font-size]`)
 * take effect immediately across the entire workspace.
 */
export function applyDocumentAppearance(
  prefs: AppearancePreferences,
  doc: Document | null = typeof document !== 'undefined' ? document : null,
): void {
  if (doc === null || doc.documentElement === null) return
  doc.documentElement.dataset.density = prefs.density
  doc.documentElement.dataset.fontSize = prefs.fontSize
}

export interface UseAppearancePreferencesResult {
  readonly preferences: AppearancePreferences
  readonly isDefault: boolean
  readonly setDensity: (density: UiDensity) => void
  readonly setFontSize: (fontSize: ReadingFontSize) => void
  readonly resetAppearance: () => void
}

/**
 * Read, update, and persist density + reading font-size preferences via `@helmx/ui`
 * `usePersistedState` (`local` tier under `host:appearance`), syncing DOM attributes immediately.
 */
export function useAppearancePreferences(): UseAppearancePreferencesResult {
  const [preferences, setPreferences, clearPreferences] = usePersistedState<AppearancePreferences>(
    APPEARANCE_STATE_KEY,
    DEFAULT_APPEARANCE_PREFERENCES,
    {
      owner: APPEARANCE_STATE_OWNER,
      tier: 'local',
      parse: parseAppearancePreferences,
    },
  )

  const setDensity = useCallback(
    (density: UiDensity): void => {
      const normalized = normalizeUiDensity(density)
      setPreferences((prev) => {
        const next: AppearancePreferences = {
          density: normalized,
          fontSize: prev.fontSize,
        }
        applyDocumentAppearance(next)
        return next
      })
    },
    [setPreferences],
  )

  const setFontSize = useCallback(
    (fontSize: ReadingFontSize): void => {
      const normalized = normalizeReadingFontSize(fontSize)
      setPreferences((prev) => {
        const next: AppearancePreferences = {
          density: prev.density,
          fontSize: normalized,
        }
        applyDocumentAppearance(next)
        return next
      })
    },
    [setPreferences],
  )

  const resetAppearance = useCallback((): void => {
    clearPreferences()
    applyDocumentAppearance(DEFAULT_APPEARANCE_PREFERENCES)
  }, [clearPreferences])

  return {
    preferences,
    isDefault: isDefaultAppearancePreferences(preferences),
    setDensity,
    setFontSize,
    resetAppearance,
  }
}

export interface OptionalThemeControls {
  readonly themePreference: ThemePreference
  readonly setThemePreference: (pref: ThemePreference) => void
}

export interface OptionalHostPreferences {
  readonly themePreference: ThemePreference
  readonly setThemePreference: (pref: ThemePreference) => void
  readonly localePreference: LocalePreference
  readonly setLocalePreference: (pref: LocalePreference) => void
  readonly quietNotifyEnabled: boolean
  readonly setQuietNotify: (on: boolean) => Promise<void>
}

export function normalizeThemePreference(raw: unknown): ThemePreference {
  if (raw === 'light' || raw === 'dark' || raw === 'system') {
    return raw
  }
  return 'system'
}

export function normalizeLocalePreference(raw: unknown): LocalePreference {
  if (raw === 'auto' || raw === 'en' || raw === 'zh-CN') {
    return raw
  }
  return 'auto'
}

/**
 * Safely read host theme, language, and background notification controls when
 * mounted inside `<HelmxStoreProvider>`, returning `null` in isolated component/test trees.
 */
export function useOptionalHostPreferences(): OptionalHostPreferences | null {
  const prefs = useOptionalThemePreferencesState()
  const actions = useOptionalStoreActions()
  if (prefs === undefined || actions === null) {
    return null
  }
  return {
    themePreference: prefs.themePreference,
    setThemePreference: actions.setThemePreference,
    localePreference: prefs.localePreference,
    setLocalePreference: actions.setLocalePreference,
    quietNotifyEnabled: prefs.quietNotifyEnabled,
    setQuietNotify: actions.setQuietNotify,
  }
}

/**
 * Safely read host theme controls when mounted inside `<HelmxStoreProvider>`,
 * returning `null` in isolated component/test trees.
 */
export function useOptionalThemeControls(): OptionalThemeControls | null {
  const host = useOptionalHostPreferences()
  if (host === null) {
    return null
  }
  return {
    themePreference: host.themePreference,
    setThemePreference: host.setThemePreference,
  }
}
