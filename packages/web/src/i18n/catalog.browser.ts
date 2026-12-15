import type { HelmxLocale } from '@helmx/protocol/browser'
import { createLocaleTranslatorCache, formatMessage, type MessageParams } from './messages.js'
import type { WebMessageKey, WebMessageTranslator } from './catalog.js'

type LocaleDictionary = Readonly<Record<string, string>>

const loadedPacks = new Map<HelmxLocale, LocaleDictionary>()
const pendingLoads = new Map<HelmxLocale, Promise<void>>()
const listeners = new Set<() => void>()
let catalogRevision = 0

const LOCALE_LOADERS: Record<HelmxLocale, () => Promise<{ default: LocaleDictionary }>> = {
  en: () => import('virtual:helmx-i18n-en'),
  'zh-CN': () => import('virtual:helmx-i18n-zh-CN'),
}

const translators = createLocaleTranslatorCache<WebMessageTranslator>((locale) => {
  if (!loadedPacks.has(locale)) void preloadWebLocale(locale)
  return (key: WebMessageKey, params?: MessageParams): string => {
    const template = (loadedPacks.get(locale) ?? loadedPacks.get('en'))?.[key]
    return template === undefined ? key : formatMessage(template, params)
  }
})

export function preloadWebLocale(locale: HelmxLocale): Promise<void> {
  if (loadedPacks.has(locale)) return Promise.resolve()
  const existing = pendingLoads.get(locale)
  if (existing !== undefined) return existing
  const promise = LOCALE_LOADERS[locale]()
    .then((mod) => {
      loadedPacks.set(locale, mod.default)
      translators.invalidate(locale)
      catalogRevision += 1
      for (const listener of listeners) listener()
    })
    .finally(() => { pendingLoads.delete(locale) })
  pendingLoads.set(locale, promise)
  return promise
}

export function subscribeWebLocaleCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getWebLocaleCatalogRevision(): number { return catalogRevision }

export function createWebTranslator(locale: HelmxLocale): WebMessageTranslator {
  return translators.get(locale)
}

export type { WebMessageKey, WebMessageTranslator }
export type { MessageEntry, MessageTable, MessageParams } from './messages.js'
