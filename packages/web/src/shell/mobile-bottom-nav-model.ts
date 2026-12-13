/**
 * Pure helpers for the one-handed mobile bottom navigation bar (`<= 860px`):
 * - Maps every `ResolvedTarget` unambiguously to one of the 4 destination buckets
 *   (`conversations` | `tasks` | `new` | `more`) alongside the center `Tabs` switcher;
 * - Formats the center tab count (`0..99`, `99+`, empty state);
 * - Resolves one-tap target switching using workspace tabs MRU + live conversations;
 * - Derives honest per-tab status lights without duplicating badges across tabs;
 * - Provides pure predicates for soft-keyboard detection (`visualViewport` shrink,
 *   editable element type check, and host `data-helmx-keyboard-open` attribute).
 */
import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import type { StatusLightTone } from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import type { ResolvedTarget } from '../lib/types.js'
import type { GlobalAttentionIndicator, ScreenEntriesAttentionIndicator } from './attention-model.js'
import { buildWorkspaceTabMruKeys, resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export type MobileBottomNavTab = 'conversations' | 'tasks' | 'new' | 'more'

export interface MobileNavTabCountMeta {
  readonly text: string
  readonly overflow: boolean
  readonly empty: boolean
}

export function formatMobileNavTabCount(count: number): MobileNavTabCountMeta {
  if (!Number.isFinite(count) || count <= 0) {
    return { text: '0', overflow: false, empty: true }
  }
  const normalized = Math.floor(count)
  if (normalized > 99) {
    return { text: '99+', overflow: true, empty: false }
  }
  return { text: String(normalized), overflow: false, empty: false }
}

/** Minimum viewport height delta (px) treated as an open software keyboard on mobile. */
export const MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX = 120

const NON_KEYBOARD_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

export function activeMobileBottomNavTab(target: ResolvedTarget): MobileBottomNavTab {
  switch (target.kind) {
    case 'conversation':
      return 'conversations'
    case 'overview':
      return 'tasks'
    case 'agent':
      return 'new'
    default:
      return 'more'
  }
}

/**
 * Resolve the target conversation to jump to when tapping `Chats` from another space:
 * prefers the MRU open conversation tab (not pruned/archived), then the most recently
 * updated non-archived human conversation, or `null` when none exists.
 */
export function resolveMobileConversationsJumpTarget(input: {
  workspaceTabs: WorkspaceTabsControllerState
  conversations: ReadonlyArray<ConversationSummary>
}): Extract<ResolvedTarget, { kind: 'conversation' }> | null {
  const convById = new Map<number, ConversationSummary>(input.conversations.map((c) => [c.id, c] as const))
  for (const key of buildWorkspaceTabMruKeys(input.workspaceTabs.strip)) {
    const target = resolveWorkspaceTabTarget(input.workspaceTabs, key)
    if (target?.kind !== 'conversation') continue
    const conv = convById.get(target.conversationId)
    if (conv !== undefined && !isConversationArchived(conv)) {
      return { kind: 'conversation', conversationId: conv.id }
    }
  }
  const latestHuman = input.conversations
    .filter(
      (c) =>
        c.parentConversationId === undefined &&
        !isConversationArchived(c) &&
        (c.ownedBy ?? 'human') === 'human',
    )
    .reduce<ConversationSummary | null>(
      (best, c) =>
        best === null || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id)
          ? c
          : best,
      null,
    )
  if (latestHuman !== null) {
    return { kind: 'conversation', conversationId: latestHuman.id }
  }
  const latestAny = input.conversations
    .filter((c) => !isConversationArchived(c))
    .reduce<ConversationSummary | null>(
      (best, c) =>
        best === null || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id)
          ? c
          : best,
      null,
    )
  return latestAny !== null ? { kind: 'conversation', conversationId: latestAny.id } : null
}

/**
 * Resolve the MRU open target belonging to a mobile space (`apps` or `settings`).
 */
export function resolveMobileMruOpenTarget(
  workspaceTabs: WorkspaceTabsControllerState,
  kind: 'apps' | 'settings',
  isTargetAvailable?: (target: ResolvedTarget) => boolean,
): ResolvedTarget | null {
  for (const key of buildWorkspaceTabMruKeys(workspaceTabs.strip)) {
    const target = resolveWorkspaceTabTarget(workspaceTabs, key)
    if (target === null) continue
    const matches =
      kind === 'apps'
        ? target.kind === 'screen'
        : target.kind === 'profiles' ||
          target.kind === 'models' ||
          target.kind === 'skills' ||
          target.kind === 'nodes' ||
          target.kind === 'plugins'
    if (!matches) continue
    if (isTargetAvailable !== undefined && !isTargetAvailable(target)) continue
    return target
  }
  return null
}

export interface MobileBottomNavBadges {
  readonly conversationsTone: StatusLightTone | null
  readonly tasksTone: StatusLightTone | null
  readonly moreTone: StatusLightTone | null
}

/**
 * Partition honest status lights across the mobile bottom bar tabs without duplicating
 * the exact same alert across multiple tabs:
 * - `tasks`: surfaces unviewed attention items (`failed` / `blocked`) and active runs when
 *   not already viewing Tasks overview;
 * - `conversations`: surfaces unviewed completed replies (`done`) or running chats when
 *   currently outside the Conversations tab (and not already indicated solely on Tasks);
 * - `more`: surfaces unviewed plugin screen attention (`screenAttention.tone`) when not
 *   currently viewing a plugin screen.
 */
export function resolveMobileBottomNavBadges(input: {
  activeTab: MobileBottomNavTab
  primaryTarget?: ResolvedTarget
  attention: GlobalAttentionIndicator
  screenAttention: ScreenEntriesAttentionIndicator
  profiles?: ReadonlyArray<Profile>
  plugins?: ReadonlyArray<{ id: string } & PluginActivityLike>
}): MobileBottomNavBadges {
  const { activeTab, primaryTarget, attention, screenAttention } = input
  let tasksTone: StatusLightTone | null = null
  if (activeTab !== 'tasks' && attention.totalCount > 0) {
    if (attention.needsAttentionCount > 0) {
      tasksTone = attention.tone === 'failed' ? 'failed' : 'blocked'
    } else if (attention.runningCount > 0 && activeTab === 'conversations') {
      tasksTone = 'working'
    }
  }

  let conversationsTone: StatusLightTone | null = null
  if (activeTab !== 'conversations' && attention.totalCount > 0) {
    if (attention.unreadDoneCount > 0) {
      conversationsTone = 'done'
    } else if (attention.runningCount > 0) {
      conversationsTone = 'working'
    } else if (attention.needsAttentionCount > 0 && tasksTone === null) {
      conversationsTone = attention.tone
    }
  }

  const isViewingScreen =
    primaryTarget !== undefined ? primaryTarget.kind === 'screen' : activeTab === 'more'
  const moreTone: StatusLightTone | null =
    !isViewingScreen && screenAttention.tone !== null ? screenAttention.tone : null

  return {
    conversationsTone,
    tasksTone,
    moreTone,
  }
}

export function isSoftKeyboardEditableElement(el: Element | null | undefined): boolean {
  if (el === null || el === undefined) return false
  if (el.tagName === 'TEXTAREA') {
    return !(el as HTMLTextAreaElement).disabled && !(el as HTMLTextAreaElement).readOnly
  }
  if (el.tagName === 'INPUT') {
    const input = el as HTMLInputElement
    const type = (input.type || 'text').toLowerCase()
    return !input.disabled && !input.readOnly && !NON_KEYBOARD_INPUT_TYPES.has(type)
  }
  const attr = el.getAttribute('contenteditable')
  return (
    (el as HTMLElement).isContentEditable === true ||
    (attr !== null && attr.trim().toLowerCase() !== 'false')
  )
}

export function isVisualViewportKeyboardOpen(
  innerHeight: number,
  visualViewportHeight: number | null | undefined,
): boolean {
  if (
    visualViewportHeight === null ||
    visualViewportHeight === undefined ||
    !Number.isFinite(innerHeight) ||
    !Number.isFinite(visualViewportHeight) ||
    innerHeight <= 0 ||
    visualViewportHeight <= 0
  ) {
    return false
  }
  return innerHeight - visualViewportHeight > MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX
}
