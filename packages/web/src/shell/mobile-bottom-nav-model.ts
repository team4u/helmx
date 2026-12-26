import { parseNavigationTarget, resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import type { GroupedUiSpecs, ResolvedTarget } from '../lib/types.js'

export type MobileBottomNavTab = 'conversations' | 'new' | 'apps' | 'settings'
export interface MobileNavTabCountMeta {
  readonly text: string
  readonly overflow: boolean
  readonly empty: boolean
}

export const MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX = 120

export function formatMobileNavTabCount(count: number): MobileNavTabCountMeta {
  if (!Number.isFinite(count) || count <= 0) return { text: '0', overflow: false, empty: true }
  const n = Math.floor(count)
  return n > 99 ? { text: '99+', overflow: true, empty: false } : { text: String(n), overflow: false, empty: false }
}

export function activeMobileBottomNavTab(target: ResolvedTarget): MobileBottomNavTab | null {
  if (target.kind === 'conversation' || target.kind === 'assistant') return 'conversations'
  if (target.kind === 'overview') return null
  if (target.kind === 'screen') return 'apps'
  if (target.kind === 'agent') return 'new'
  return 'settings'
}

export function buildMobileCreateEntries({ commands, screens }: Pick<GroupedUiSpecs, 'commands' | 'screens'>, locale: HelmxLocale) {
  return commands.flatMap(({ pluginId, spec }) => {
    if (spec.create !== true) return []
    const target = parseNavigationTarget(spec.target)
    if (target?.kind !== 'screen' || !screens.some((screen) => screen.pluginId === target.pluginId && screen.spec.id === target.screenId)) return []
    const title = resolveLocalizedText(spec.title, locale)
    return [{ key: `${pluginId}/${spec.id}`, label: spec.createLabel ? resolveLocalizedText(spec.createLabel, locale) : title, title, icon: spec.icon ?? 'plus', target }]
  }).sort((a, b) => a.title.localeCompare(b.title, locale) || a.key.localeCompare(b.key))
}

export const isVisualViewportKeyboardOpen = (innerHeight: number, vvHeight: number | null | undefined): boolean =>
  vvHeight !== null &&
  vvHeight !== undefined &&
  Number.isFinite(innerHeight) &&
  Number.isFinite(vvHeight) &&
  innerHeight > 0 &&
  vvHeight > 0 &&
  innerHeight - vvHeight > MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX
