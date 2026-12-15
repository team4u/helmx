import type { HelmxLocale } from '@helmx/protocol/browser'
import { normalizeLocaleTag } from '@helmx/protocol/browser'
import {
  readStorageItem,
  setOrRemoveStorageItem,
  type StorageReader,
  type StorageRemover,
  type StorageWriter,
} from './storage.js'
import type { LocalePreference, ThemeMode, ThemePreference } from './types.js'

export const THEME_STORAGE_KEY = 'helmx:theme'
export const QUIET_NOTIFY_STORAGE_KEY = 'helmx:quiet-notify'
export const LOCALE_STORAGE_KEY = 'helmx:locale'
export const THEME_COLOR_LIGHT = '#f4f4f6'
export const THEME_COLOR_DARK = '#1a1a1e'

export function getStoredPreference(storage?: StorageReader | null): ThemePreference {
  const saved = readStorageItem(THEME_STORAGE_KEY, storage)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

export function persistThemePreference(pref: ThemePreference, storage?: (StorageWriter & StorageRemover) | null): void {
  setOrRemoveStorageItem(THEME_STORAGE_KEY, pref === 'system' ? null : pref, storage)
}

export const nextThemePreference = (prev: ThemePreference): ThemePreference =>
  prev === 'system' ? 'light' : prev === 'light' ? 'dark' : 'system'

export const getStoredQuietNotify = (storage?: StorageReader | null): boolean =>
  readStorageItem(QUIET_NOTIFY_STORAGE_KEY, storage) === '1'

export function persistQuietNotify(enabled: boolean, storage?: (StorageWriter & StorageRemover) | null): void {
  setOrRemoveStorageItem(QUIET_NOTIFY_STORAGE_KEY, enabled ? '1' : null, storage)
}

export function getStoredLocalePreference(storage?: StorageReader | null): LocalePreference {
  const raw = readStorageItem(LOCALE_STORAGE_KEY, storage)
  return raw === null ? 'auto' : normalizeLocaleTag(raw)
}

export function persistLocalePreference(pref: LocalePreference, storage?: (StorageWriter & StorageRemover) | null): void {
  setOrRemoveStorageItem(LOCALE_STORAGE_KEY, pref === 'auto' ? null : pref, storage)
}

export function resolveBrowserLocale(languages?: readonly string[]): HelmxLocale {
  const candidates =
    languages ??
    (typeof navigator !== 'undefined'
      ? navigator.languages?.length
        ? navigator.languages
        : [navigator.language]
      : [])
  return normalizeLocaleTag(candidates.find((tag) => typeof tag === 'string' && tag.trim() !== ''))
}

export const resolveLocale = (pref: LocalePreference, languages?: readonly string[]): HelmxLocale =>
  pref === 'auto' ? resolveBrowserLocale(languages) : pref

export const resolveInitialLocale = (storage?: StorageReader | null, languages?: readonly string[]): HelmxLocale =>
  resolveLocale(getStoredLocalePreference(storage), languages)

export function applyDocumentLocale(locale: HelmxLocale): void {
  if (typeof document !== 'undefined') document.documentElement.lang = locale
}

export function getSystemTheme(matchMediaFn?: (query: string) => { matches: boolean }): ThemeMode {
  const matches = matchMediaFn
    ? matchMediaFn('(prefers-color-scheme: dark)').matches
    : typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  return matches ? 'dark' : 'light'
}

export const resolveTheme = (pref: ThemePreference, systemTheme?: ThemeMode): ThemeMode =>
  pref === 'system' ? (systemTheme ?? getSystemTheme()) : pref

export function applyDocumentTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  const color = theme === 'dark' ? THEME_COLOR_DARK : THEME_COLOR_LIGHT
  for (const meta of document.querySelectorAll?.('meta[name="theme-color"]') ?? []) {
    meta.setAttribute('content', color)
  }
}
