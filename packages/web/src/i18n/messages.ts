import type { HelmxLocale } from '@helmx/protocol/browser'

export type MessageEntry = Readonly<{ en: string; 'zh-CN': string }>
export type MessageTuple = readonly [en: string, zhCN: string]
export type MessageTable = Readonly<Record<string, MessageEntry>>
export type MessageParams = Readonly<Record<string, string | number>>
export type MessageTranslator<Table extends MessageTable = MessageTable> = (
  key: keyof Table & string,
  params?: MessageParams,
) => string

export function defineMessages<const T extends Record<string, MessageTuple>>(
  entries: T,
): { readonly [K in keyof T]: MessageEntry } {
  const out: Record<string, MessageEntry> = {}
  for (const [key, [en, zhCN]] of Object.entries(entries)) {
    out[key] = { en, 'zh-CN': zhCN }
  }
  return out as { readonly [K in keyof T]: MessageEntry }
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]!) : match,
  )
}

export function translateMessage(
  table: MessageTable,
  locale: HelmxLocale,
  key: string,
  params?: MessageParams,
): string {
  const entry = table[key]
  return entry === undefined ? key : formatMessage(entry[locale], params)
}

export function createMessageTranslator<Table extends MessageTable>(
  locale: HelmxLocale,
  table: Table,
): MessageTranslator<Table> {
  return (key, params) => translateMessage(table, locale, key, params)
}

export function createLocaleTranslatorCache<T extends (...args: never[]) => string>(
  build: (locale: HelmxLocale) => T,
): { get: (locale: HelmxLocale) => T; invalidate: (locale: HelmxLocale) => void } {
  const cache = new Map<HelmxLocale, T>()
  return {
    get(locale) {
      let cached = cache.get(locale)
      if (cached === undefined) {
        cached = build(locale)
        cache.set(locale, cached)
      }
      return cached
    },
    invalidate(locale) {
      cache.delete(locale)
    },
  }
}
