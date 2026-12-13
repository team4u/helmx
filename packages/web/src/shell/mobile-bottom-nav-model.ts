/** Mobile bottom navigation, workspace tab counts and keyboard visibility. */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { ResolvedTarget } from '../lib/types.js'
import { buildWorkspaceTabMruKeys, resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export type MobileBottomNavTab = 'conversations' | 'new' | 'apps' | 'settings'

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

export function activeMobileBottomNavTab(target: ResolvedTarget): MobileBottomNavTab | null {
  switch (target.kind) {
    case 'conversation':
      return 'conversations'
    case 'overview':
      return null
    case 'screen':
      return 'apps'
    case 'agent':
      return 'new'
    default:
      return 'settings'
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
