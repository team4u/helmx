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
import { conversationIndex } from '../lib/conversation-index.js'
import type { PluginActivityLike, SseCursor } from '../lib/live-state.js'
import {
  resolveTargetString,
  type QualifiedUiSpec,
  type ResolvedTarget,
  type ToastNotice,
} from '../lib/types.js'
import { clearConvError, markConvRead, markPluginRead, type OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import { canMarkResultRead, conversationSubtreeStatus } from './background-activity-model.js'
import { type PendingRequests, collectEnabledPluginIds, conversationSubtreeIds, type ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  findScreenItem,
  resolveScreenActivitySource,
  screenMarkReadAction,
  type ScreenActivityDocRef,
} from './screen-status-model.js'

export interface ToastDismissModelInput {
  conversations: ReadonlyArray<ConversationSummary>
  getColdWatermark?: (id: number) => SseCursor | undefined
  background?: ConversationBackgroundIndex
  pendingAsks?: PendingRequests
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

    const source = dismissSource(target, screens)
    if (!source) continue

    const docKey = `${target.pluginId}/${source.doc}`
    if (seen.has(docKey)) continue
    seen.add(docKey)
    refs.push({ pluginId: target.pluginId, doc: source.doc })
  }

  return refs
}

// The notice can wait behind other toasts or outlive its overlay. Keep the proof with its identity.
const noticeVersions = new WeakMap<object, { cursor: SseCursor | null; versions: Map<number, number> }>()

export function captureNoticeVersions(notice: ToastNotice, conversations: readonly ConversationSummary[], cursor: SseCursor | null) {
  if (notice.action) return
  const target = resolveNoticeTarget(notice, conversations)
  if (target?.kind !== 'conversation') return
  const byId = conversationIndex(conversations)
  const versions = new Map<number, number>()
  for (const id of conversationSubtreeIds(conversations, [target.conversationId], true)) {
    const member = byId.get(id)
    if (member && (id === target.conversationId || member.status === 'error')) versions.set(id, member.stateChangeSeq)
  }
  noticeVersions.set(notice, { cursor, versions })
}

function resolveConversationDismissAction(
  notice: object, conversationId: number,
  { conversations, background, pendingAsks, getColdWatermark }: ToastDismissModelInput,
): OmniboxDismissIndicatorAction | null {
  const targetConv = conversationIndex(conversations).get(conversationId)
  if (!targetConv) return null
  const proof = noticeVersions.get(notice)
  const current = (c: ConversationSummary) => {
    if (!proof) return true
    if (proof.versions.has(c.id)) return proof.versions.get(c.id) === c.stateChangeSeq
    // Cold hydration after a newer server frame cannot prove which result the toast described.
    const watermark = getColdWatermark?.(c.id)
    return c.id === conversationId && watermark && proof.cursor?.bootId === watermark.bootId && watermark.seq <= proof.cursor.seq
  }
  const subtree = conversationSubtreeIds(conversations, [conversationId], true)
  const errors = conversations.filter(c => c.status === 'error' && subtree.has(c.id))
  if (errors.length) return errors.every(current) ? clearConvError(errors) : null
  if (!current(targetConv)) return null
  const tree = conversationSubtreeStatus(targetConv, conversations, background, pendingAsks)
  return canMarkResultRead(tree) ? markConvRead(targetConv) : null
}

function dismissSource(target: Extract<ResolvedTarget, { kind: 'screen' }>, screens: ToastDismissModelInput['screens']) {
  const screen = screens.find((entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId)
  const source = screen && resolveScreenActivitySource(screen.spec)
  if (!source?.markRead || source.itemParam === undefined) return null
  return { ...source, markRead: source.markRead, itemParam: source.itemParam }
}

function resolveScreenDismissAction(
  target: Extract<ResolvedTarget, { kind: 'screen' }>,
  input: Pick<ToastDismissModelInput, 'plugins' | 'screens' | 'pluginDocs'>,
): OmniboxDismissIndicatorAction | null {
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  if (!enabledPluginIds.has(target.pluginId)) return null

  const source = dismissSource(target, input.screens)
  if (!source) return null
  const targetItemId = target.params?.[source.itemParam]?.trim()
  if (targetItemId === undefined || targetItemId === '') return null

  const docKey = `${target.pluginId}/${source.doc}`
  if (!Object.hasOwn(input.pluginDocs, docKey)) return null
  const tone = findScreenItem(input.pluginDocs[docKey], source.itemsField, targetItemId, true)?.['statusTone']
  const markRead = screenMarkReadAction(source.markRead, tone)
  return markRead ? markPluginRead(target.pluginId, targetItemId, markRead, tone === 'failed') : null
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
    return resolveConversationDismissAction(notice, target.conversationId, input)
  }
  if (target.kind === 'screen') {
    return resolveScreenDismissAction(target, input)
  }
  return null
}
