/**
 * Shared bilingual copy-table builder & `{placeholder}` formatter (pure TS, zero React/DOM).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/protocol/browser'

export type CopyEntryTuple = readonly [en: string, zhCN: string]
export type ScopedCopyStrings<E extends Record<string, CopyEntryTuple>> = { [K in keyof E]: string }

export interface ScopedCopyBundle<T extends object, TOverride = Partial<T>> {
  readonly en: Readonly<T>
  readonly zhCN: Readonly<T>
  readonly resolve: (locale?: HelmxLocale) => T
  readonly merge: (base: T, override?: TOverride) => T
}

export function formatCopyTemplate(template: string, params: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : match,
  )
}

export function mergeDefinedCopy<T extends object>(base: T, override: Partial<T>): T {
  const next = { ...base } as Record<string, unknown>
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    if (value !== undefined) next[key] = value
  }
  return next as T
}

export function createScopedCopy<
  E extends Record<string, CopyEntryTuple>,
  T extends object = ScopedCopyStrings<E>,
  TOverride = Partial<T>,
  TExtra extends object = Record<never, never>,
>(
  entries: E,
  options?: {
    readonly extra?: { readonly en: TExtra; readonly zhCN: TExtra }
    readonly merge?: (base: T, override: TOverride) => T
  },
): ScopedCopyBundle<T, TOverride> {
  const enObj: Record<string, unknown> = options?.extra ? { ...options.extra.en } : {}
  const zhObj: Record<string, unknown> = options?.extra ? { ...options.extra.zhCN } : {}
  for (const [key, [enVal, zhVal]] of Object.entries(entries)) {
    enObj[key] = enVal
    zhObj[key] = zhVal
  }
  const en = Object.freeze(enObj as T)
  const zhCN = Object.freeze(zhObj as T)
  const customMerge = options?.merge
  return {
    en,
    zhCN,
    resolve: (locale: HelmxLocale = DEFAULT_HELMX_LOCALE): T => (locale === 'zh-CN' ? zhCN : en),
    merge: (base: T, override?: TOverride): T =>
      override === undefined
        ? base
        : customMerge !== undefined
          ? customMerge(base, override)
          : mergeDefinedCopy(base, override as Partial<T>),
  }
}
