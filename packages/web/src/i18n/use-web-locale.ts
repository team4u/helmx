import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/protocol/browser'
import { useOptionalLocale } from '../lib/store-context.js'
import {
  createWebTranslator,
  getWebLocaleCatalogRevision,
  preloadWebLocale,
  subscribeWebLocaleCatalog,
  type WebMessageTranslator,
} from './catalog.js'

export interface WebLocaleValue {
  locale: HelmxLocale
  t: WebMessageTranslator
}

export function useWebLocale(): WebLocaleValue {
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE
  const catalogRevision = useSyncExternalStore(
    subscribeWebLocaleCatalog,
    getWebLocaleCatalogRevision,
    getWebLocaleCatalogRevision,
  )
  useEffect(() => { void preloadWebLocale(locale) }, [locale])
  return useMemo(() => ({ locale, t: createWebTranslator(locale) }), [locale, catalogRevision])
}
