import { parseNavigationTarget, resolveLocalizedText, type ConversationSummary, type HelmxLocale } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { GroupedUiSpecs, ResolvedTarget } from '../lib/types.js'
import { buildWorkspaceTabMruKeys, resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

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

const pickLatest = (list: ConversationSummary[]): ConversationSummary | null =>
  list.reduce<ConversationSummary | null>(
    (best, c) => (!best || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id) ? c : best),
    null,
  )

export function resolveMobileConversationsJumpTarget(input: {
  workspaceTabs: WorkspaceTabsControllerState
  conversations: ReadonlyArray<ConversationSummary>
}): Extract<ResolvedTarget, { kind: 'conversation' }> | null {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  for (const key of buildWorkspaceTabMruKeys(input.workspaceTabs.strip)) {
    const target = resolveWorkspaceTabTarget(input.workspaceTabs, key)
    const conv = target?.kind === 'conversation' ? byId.get(target.conversationId) : undefined
    if (conv && !isConversationArchived(conv)) return { kind: 'conversation', conversationId: conv.id }
  }
  const active = input.conversations.filter((c) => !isConversationArchived(c))
  const chosen =
    pickLatest(active.filter((c) => c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human')) ??
    pickLatest(active)
  return chosen ? { kind: 'conversation', conversationId: chosen.id } : null
}

export const isVisualViewportKeyboardOpen = (innerHeight: number, vvHeight: number | null | undefined): boolean =>
  vvHeight !== null &&
  vvHeight !== undefined &&
  Number.isFinite(innerHeight) &&
  Number.isFinite(vvHeight) &&
  innerHeight > 0 &&
  vvHeight > 0 &&
  innerHeight - vvHeight > MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX
