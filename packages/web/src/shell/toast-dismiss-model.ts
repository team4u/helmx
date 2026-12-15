/**
 * Pure direct-source mark-read / clear-error resolver for Toast notifications.
 *
 * Resolves directly against underlying `conversations` and declarative plugin
 * `ScreenSpec.activity.markRead` / `workspaceTabs.itemStatus.markRead` docs
 * instead of `GlobalActivitySummary`, avoiding UI view-filter distortions
 * (`isViewed` optimistic hiding, `ownedBy === 'helmx'` silence, child-to-root
 * target folding) and unnecessary full-tree recomputation on plain local toasts.
 */
import type { ConversationSummary, ScreenSpec } from '@helmx/protocol/browser'
import type { PluginActivityLike } from '../lib/live-state.js'
import {
  resolveTargetString,
  type QualifiedUiSpec,
  type ResolvedTarget,
  type ToastNotice,
} from '../lib/types.js'
import type { OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import { collectEnabledPluginIds } from './conversation-status-model.js'
import {
  resolveScreenActivitySource,
  type ScreenActivityDocRef,
} from './screen-status-model.js'

export interface ToastDismissModelInput {
  conversations: ReadonlyArray<ConversationSummary>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>>
}

/**
 * Resolve the single standard navigation target of a toast notice:
 * - explicit `target` wins;
 * - otherwise parses declarative `view` deep-link strings (returning null when unresolvable).
 */
export function resolveNoticeTarget(
  notice: Pick<ToastNotice, 'target' | 'view'>,
  conversations: ReadonlyArray<ConversationSummary>,
): ResolvedTarget | null {
  if (notice.target !== undefined) return notice.target
  if (notice.view !== undefined) {
    return resolveTargetString(notice.view, conversations)
  }
  return null
}

/**
 * Collect unique plugin activity public docs referenced by currently visible
 * notices so `ToastOverlay` subscribes strictly to those narrow doc keys
 * (zero subscriptions when no visible toast targets a mark-read-capable screen).
 */
export function collectNoticeDismissDocRefs(
  notices: ReadonlyArray<Pick<ToastNotice, 'target' | 'view' | 'action'>>,
  input: Pick<ToastDismissModelInput, 'conversations' | 'plugins' | 'screens'>,
): ScreenActivityDocRef[] {
  const { conversations, plugins, screens } = input
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  const refs: ScreenActivityDocRef[] = []
  const seen = new Set<string>()

  for (const notice of notices) {
    if (notice.action !== undefined) continue
    const target = resolveNoticeTarget(notice, conversations)
    if (target === null || target.kind !== 'screen') continue
    if (!enabledPluginIds.has(target.pluginId)) continue

    const screen = screens.find(
      (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
    )
    if (screen === undefined) continue
    const source = resolveScreenActivitySource(screen.spec)
    if (source === null || source.markRead === undefined || source.itemParam === undefined) continue

    const docKey = `${target.pluginId}/${source.doc}`
    if (seen.has(docKey)) continue
    seen.add(docKey)
    refs.push({ pluginId: target.pluginId, doc: source.doc })
  }

  return refs
}

function isInConversationSubtree(
  candidateId: number,
  ancestorId: number,
  byId: ReadonlyMap<number, ConversationSummary>,
): boolean {
  let current: number | undefined = candidateId
  const visited = new Set<number>()
  while (current !== undefined && !visited.has(current)) {
    if (current === ancestorId) return true
    visited.add(current)
    current = byId.get(current)?.parentConversationId
  }
  return false
}

function resolveConversationDismissAction(
  conversationId: number,
  conversations: ReadonlyArray<ConversationSummary>,
): OmniboxDismissIndicatorAction | null {
  const byId = new Map<number, ConversationSummary>()
  for (const conv of conversations) byId.set(conv.id, conv)
  const targetConv = byId.get(conversationId)
  if (targetConv === undefined) return null

  const erroredIds: number[] = []
  for (const conv of conversations) {
    if (conv.status === 'error' && isInConversationSubtree(conv.id, targetConv.id, byId)) {
      erroredIds.push(conv.id)
    }
  }
  if (erroredIds.length > 0) {
    return {
      kind: 'clear-conv-error',
      conversationIds: erroredIds,
      labelKey: 'shell.overview.dismissError',
      footerKey: 'modals.omnibox.footerDismissError',
    }
  }

  if (targetConv.status === 'done' && targetConv.unread === true) {
    return {
      kind: 'mark-conv-read',
      conversationId: targetConv.id,
      labelKey: 'shell.overview.markRead',
      footerKey: 'modals.omnibox.footerMarkRead',
    }
  }

  return null
}

function resolveScreenDismissAction(
  target: Extract<ResolvedTarget, { kind: 'screen' }>,
  input: Pick<ToastDismissModelInput, 'plugins' | 'screens' | 'pluginDocs'>,
): OmniboxDismissIndicatorAction | null {
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  if (!enabledPluginIds.has(target.pluginId)) return null

  const screen = input.screens.find(
    (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
  )
  if (screen === undefined) return null

  const source = resolveScreenActivitySource(screen.spec)
  if (source === null || source.markRead === undefined || source.itemParam === undefined) return null

  const targetItemId = target.params?.[source.itemParam]?.trim()
  if (targetItemId === undefined || targetItemId === '') return null

  const docKey = `${target.pluginId}/${source.doc}`
  if (!Object.hasOwn(input.pluginDocs, docKey)) return null
  const rawDoc = input.pluginDocs[docKey]
  if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) return null
  const rawItems = (rawDoc as Record<string, unknown>)[source.itemsField]
  if (!Array.isArray(rawItems)) return null

  const eligibleTones = source.markRead.tones ?? ['done']

  for (const entry of rawItems) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const rawId = record['id']
    const itemId =
      typeof rawId === 'string' ? rawId.trim() : typeof rawId === 'number' ? String(rawId) : ''
    if (itemId !== targetItemId) continue

    const rawTone = record['statusTone']
    if (rawTone !== 'done' && rawTone !== 'failed') return null
    if (!eligibleTones.includes(rawTone)) return null

    const isFailed = rawTone === 'failed'
    return {
      kind: 'mark-plugin-read',
      pluginId: target.pluginId,
      actionId: source.markRead.actionId,
      itemIdParam: source.markRead.itemIdParam ?? 'id',
      itemId,
      labelKey: isFailed ? 'shell.overview.dismissError' : 'shell.overview.markRead',
      footerKey: isFailed ? 'modals.omnibox.footerDismissError' : 'modals.omnibox.footerMarkRead',
    }
  }

  return null
}

/**
 * Resolve an honest server-backed mark-read / clear-error action for a toast notice,
 * or `null` when the notice has an explicit custom action, targets an active/aborted
 * entity, or carries no server-side unread/error state.
 */
export function resolveToastDismissAction(
  notice: Pick<ToastNotice, 'target' | 'view' | 'action'>,
  input: ToastDismissModelInput,
): OmniboxDismissIndicatorAction | null {
  if (notice.action !== undefined) return null
  const target = resolveNoticeTarget(notice, input.conversations)
  if (target === null) return null

  if (target.kind === 'conversation') {
    return resolveConversationDismissAction(target.conversationId, input.conversations)
  }
  if (target.kind === 'screen') {
    return resolveScreenDismissAction(target, input)
  }
  return null
}
