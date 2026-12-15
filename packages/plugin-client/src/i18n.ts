/**
 * Locale & translation hooks for plugin client components (Fast Refresh friendly).
 */
import { useContext, useMemo } from 'react'
import {
  DEFAULT_HELMX_LOCALE,
  createLocaleTranslator,
  type HelmxLocale,
  type LocaleTranslator,
} from '@helmx/protocol/browser'
import { PluginClientHostContext } from './host-port.js'
import { useHostSubscription } from './internal/hooks.js'
import { PluginClientContext, getContextBoundHostPort } from './plugin-context.js'

export function usePluginLocale(): HelmxLocale {
  const ctx = useContext(PluginClientContext)
  const host = useContext(PluginClientHostContext)
  const boundPort = getContextBoundHostPort(ctx)
  const activePort = boundPort ?? (ctx === null ? (host ?? undefined) : undefined)
  const portLocale = useHostSubscription(activePort, activePort?.subscribePrefs, activePort?.getLocale, undefined)

  if (ctx !== null && boundPort === undefined) return ctx.locale ?? DEFAULT_HELMX_LOCALE
  return portLocale ?? ctx?.locale ?? DEFAULT_HELMX_LOCALE
}

export function usePluginTranslator(): LocaleTranslator {
  const locale = usePluginLocale()
  return useMemo(() => createLocaleTranslator(locale), [locale])
}

export {
  HELMX_LOCALES,
  DEFAULT_HELMX_LOCALE,
  isHelmxLocale,
  normalizeLocaleTag,
  parseLocalizedText,
  resolveLocalizedText,
  createLocaleTranslator,
} from '@helmx/protocol/browser'
export type { HelmxLocale, LocalizedText, ExecutionText, LocaleTranslator } from '@helmx/protocol/browser'
