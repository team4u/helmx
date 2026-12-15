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
export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = { density: 'standard', fontSize: 'md' }
export const APPEARANCE_STATE_OWNER = 'host'
export const APPEARANCE_STATE_KEY = 'appearance'

export const normalizeUiDensity = (raw: unknown): UiDensity =>
  raw === 'comfortable' || raw === 'standard' || raw === 'compact' ? raw : DEFAULT_APPEARANCE_PREFERENCES.density

export const normalizeReadingFontSize = (raw: unknown): ReadingFontSize =>
  raw === 'sm' || raw === 'md' || raw === 'lg' ? raw : DEFAULT_APPEARANCE_PREFERENCES.fontSize

export const normalizeThemePreference = (raw: unknown): ThemePreference =>
  raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system'

export const normalizeLocalePreference = (raw: unknown): LocalePreference =>
  raw === 'auto' || raw === 'en' || raw === 'zh-CN' ? raw : 'auto'

export function parseAppearancePreferences(raw: unknown): AppearancePreferences {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_APPEARANCE_PREFERENCES
  const rec = raw as Record<string, unknown>
  return { density: normalizeUiDensity(rec['density']), fontSize: normalizeReadingFontSize(rec['fontSize']) }
}

export const areAppearancePreferencesEqual = (a: AppearancePreferences, b: AppearancePreferences): boolean =>
  a.density === b.density && a.fontSize === b.fontSize

export const isDefaultAppearancePreferences = (prefs: AppearancePreferences): boolean =>
  areAppearancePreferencesEqual(prefs, DEFAULT_APPEARANCE_PREFERENCES)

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

export function useAppearancePreferences(): UseAppearancePreferencesResult {
  const [preferences, setPreferences, clearPreferences] = usePersistedState<AppearancePreferences>(
    APPEARANCE_STATE_KEY, DEFAULT_APPEARANCE_PREFERENCES,
    { owner: APPEARANCE_STATE_OWNER, tier: 'local', parse: parseAppearancePreferences },
  )
  const setDensity = useCallback((density: UiDensity) => {
    const normalized = normalizeUiDensity(density)
    setPreferences((prev) => { const next = { density: normalized, fontSize: prev.fontSize }; applyDocumentAppearance(next); return next })
  }, [setPreferences])
  const setFontSize = useCallback((fontSize: ReadingFontSize) => {
    const normalized = normalizeReadingFontSize(fontSize)
    setPreferences((prev) => { const next = { density: prev.density, fontSize: normalized }; applyDocumentAppearance(next); return next })
  }, [setPreferences])
  const resetAppearance = useCallback(() => {
    clearPreferences()
    applyDocumentAppearance(DEFAULT_APPEARANCE_PREFERENCES)
  }, [clearPreferences])

  return { preferences, isDefault: isDefaultAppearancePreferences(preferences), setDensity, setFontSize, resetAppearance }
}

export interface OptionalThemeControls {
  readonly themePreference: ThemePreference
  readonly setThemePreference: (pref: ThemePreference) => void
}

export interface OptionalHostPreferences extends OptionalThemeControls {
  readonly localePreference: LocalePreference
  readonly setLocalePreference: (pref: LocalePreference) => void
  readonly quietNotifyEnabled: boolean
  readonly setQuietNotify: (on: boolean) => Promise<void>
}

export function useOptionalHostPreferences(): OptionalHostPreferences | null {
  const prefs = useOptionalThemePreferencesState()
  const actions = useOptionalStoreActions()
  if (prefs === undefined || actions === null) return null
  return {
    themePreference: prefs.themePreference, setThemePreference: actions.setThemePreference,
    localePreference: prefs.localePreference, setLocalePreference: actions.setLocalePreference,
    quietNotifyEnabled: prefs.quietNotifyEnabled, setQuietNotify: actions.setQuietNotify,
  }
}

export function useOptionalThemeControls(): OptionalThemeControls | null {
  const host = useOptionalHostPreferences()
  return host === null ? null : { themePreference: host.themePreference, setThemePreference: host.setThemePreference }
}
