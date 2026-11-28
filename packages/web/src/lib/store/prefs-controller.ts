/**
 * Theme, locale, and quiet-notification preference slice controller for HelmxExternalStore.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import { requestBrowserNotificationPermission } from '../browser-notification.js'
import {
  applyDocumentLocale,
  applyDocumentTheme,
  getStoredLocalePreference,
  getStoredPreference,
  getStoredQuietNotify,
  nextThemePreference,
  persistLocalePreference,
  persistQuietNotify,
  persistThemePreference,
  resolveBrowserLocale,
  resolveLocale,
  resolveTheme,
} from '../theme-preferences.js'
import type { LocalePreference, ThemeMode, ThemePreference, ToastNotice } from '../types.js'
import { emptyPlan } from './helpers.js'
import type { NotifyPlan, PrefsSlice } from './types.js'

export interface StorePrefsControllerOptions {
  onEmit: (plan: NotifyPlan) => void
  onLocaleChanged: (plan: NotifyPlan) => void
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  tt: (key: WebMessageKey, params?: Record<string, string | number>) => string
}

export class StorePrefsController {
  private prefsState: PrefsSlice
  private readonly emit: (plan: NotifyPlan) => void
  private readonly onLocaleChanged: (plan: NotifyPlan) => void
  private readonly pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  private readonly tt: (key: WebMessageKey, params?: Record<string, string | number>) => string

  constructor(options: StorePrefsControllerOptions) {
    this.emit = options.onEmit
    this.onLocaleChanged = options.onLocaleChanged
    this.pushNotice = options.pushNotice
    this.tt = options.tt

    const themePreference = getStoredPreference()
    const localePreference = getStoredLocalePreference()
    const locale = resolveLocale(localePreference)
    this.prefsState = {
      themePreference,
      theme: resolveTheme(themePreference),
      localePreference,
      locale,
      quietNotifyEnabled: getStoredQuietNotify(),
    }
  }

  getPrefsSlice = (): PrefsSlice => this.prefsState
  getTheme = (): ThemeMode => this.prefsState.theme
  getLocale = (): HelmxLocale => this.prefsState.locale

  patchPrefs = (patch: Partial<PrefsSlice>, plan = emptyPlan()): void => {
    const prev = this.prefsState
    const next: PrefsSlice = { ...prev, ...patch }
    if (
      prev.theme === next.theme &&
      prev.themePreference === next.themePreference &&
      prev.locale === next.locale &&
      prev.localePreference === next.localePreference &&
      prev.quietNotifyEnabled === next.quietNotifyEnabled
    ) {
      return
    }
    this.prefsState = next
    plan.domains.add('prefs')
    plan.domains.add('all')
    if (next.theme !== prev.theme || next.themePreference !== prev.themePreference) plan.domains.add('theme')
    if (next.locale !== prev.locale || next.localePreference !== prev.localePreference) plan.domains.add('locale')
    if (next.locale !== prev.locale) {
      this.onLocaleChanged(plan)
    }
    if (next.quietNotifyEnabled !== prev.quietNotifyEnabled) plan.domains.add('quietNotify')
    this.emit(plan)
  }

  handleSystemThemeChange = (matchesDark: boolean): void => {
    if (this.prefsState.themePreference !== 'system') return
    const next: ThemeMode = matchesDark ? 'dark' : 'light'
    applyDocumentTheme(next)
    this.patchPrefs({ theme: next })
  }

  handleBrowserLanguageChange = (): void => {
    if (this.prefsState.localePreference !== 'auto') return
    const next = resolveBrowserLocale()
    applyDocumentLocale(next)
    this.patchPrefs({ locale: next })
  }

  setThemePreference = (pref: ThemePreference): void => {
    const effective = resolveTheme(pref)
    applyDocumentTheme(effective)
    persistThemePreference(pref)
    this.patchPrefs({ themePreference: pref, theme: effective })
  }

  setTheme = (next: ThemeMode): void => {
    this.setThemePreference(next)
  }

  toggleTheme = (): void => {
    this.setThemePreference(nextThemePreference(this.prefsState.themePreference))
  }

  setLocalePreference = (next: LocalePreference): void => {
    const effective = resolveLocale(next)
    applyDocumentLocale(effective)
    persistLocalePreference(next)
    this.patchPrefs({ localePreference: next, locale: effective })
  }

  setLocale = (next: HelmxLocale): void => {
    this.setLocalePreference(next)
  }

  setQuietNotify = async (on: boolean): Promise<void> => {
    if (!on) {
      persistQuietNotify(false)
      this.patchPrefs({ quietNotifyEnabled: false })
      return
    }
    const permission = await requestBrowserNotificationPermission()
    if (permission === 'unsupported') {
      this.pushNotice({
        type: 'notification',
        level: 'warning',
        title: this.tt('shell.notify.unsupportedTitle'),
        body: this.tt('shell.notify.unsupportedBody'),
      })
      return
    }
    if (permission !== 'granted') {
      this.pushNotice({
        type: 'notification',
        level: 'warning',
        title: this.tt('shell.notify.permissionDeniedTitle'),
        body: this.tt('shell.notify.permissionDeniedBody'),
      })
      return
    }
    persistQuietNotify(true)
    this.patchPrefs({ quietNotifyEnabled: true })
  }
}
