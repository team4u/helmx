import {
  WORKSPACE_TAB_STATUS_TONES,
  parseLocalizedText,
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type ScreenSpec,
  type WorkspaceTabStatusTone,
} from '@helmx/protocol/browser'
import { MAX_ANCESTRY_DEPTH } from '../conversation/ancestry-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { QualifiedUiSpec, ResolvedTarget } from '../lib/types.js'
import { formatLocationHash } from '../lib/url-hash-model.js'
import type { ConversationBackgroundIndex } from './conversation-status-model.js'
import { buildScreenActivityTargetParams, collectScreenActivityDocs, resolveScreenActivitySource } from './screen-status-model.js'

export type BrowserNotificationPermission = 'default' | 'granted' | 'denied' | 'unsupported'
export type ScreenItemQuietTone = 'blocked' | 'done' | 'failed'

export interface RootTreeActivity {
  rootId: number
  activeConversationIds: ReadonlySet<number>
  blockedConversationIds: ReadonlySet<number>
}

export interface ActivitySnapshot {
  trees: ReadonlyMap<number, RootTreeActivity>
  pendingBadgeDocs: ReadonlySet<string>
  badgeUnknown: boolean
}

export interface QuietNotificationDraft {
  title: string
  body: string
  primaryConversationId: number | null
}

export interface ScreenItemQuietDocRef {
  pluginId: string
  doc: string
}

export interface ScreenItemQuietEntry {
  key: string
  docKey: string
  pluginId: string
  screenId: string
  screenLabel: LocalizedText
  targetParams: Record<string, string>
  itemId: string
  itemTitle?: LocalizedText
  statusTone: WorkspaceTabStatusTone | null
  statusLabel?: LocalizedText
}

export interface ScreenItemActivitySnapshot {
  items: ReadonlyMap<string, ScreenItemQuietEntry>
  loadedDocKeys: ReadonlySet<string>
  declaredDocKeys: ReadonlySet<string>
}

export interface ScreenItemNotificationDraft {
  title: string
  body: string
  tag: string
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  url: string
}

const MAX_LISTED_CONVERSATIONS = 3
const VALID_SCREEN_TONES: ReadonlySet<string> = new Set<string>(WORKSPACE_TAB_STATUS_TONES)
const convLabel = (c: ConversationSummary): string => `#${c.id} ${c.title}`

export function resolveNotificationRootId(byId: ReadonlyMap<number, ConversationSummary>, conversationId: number): number {
  let cur = conversationId
  const visited = new Set<number>([conversationId])
  for (let d = 0; d < MAX_ANCESTRY_DEPTH; d++) {
    const parentId = byId.get(cur)?.parentConversationId
    if (parentId === undefined || visited.has(parentId) || !byId.has(parentId)) break
    visited.add(parentId)
    cur = parentId
  }
  return cur
}

export const getBlockedWatermark = (c: Pick<ConversationSummary, 'stateChangeSeq' | 'pendingAskCount'>): string =>
  `${c.stateChangeSeq}:${c.pendingAskCount}`

export function resolveActivitySnapshot(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  pendingBadgeDocs?: ReadonlySet<string>
}): ActivitySnapshot {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const trees = new Map<number, { rootId: number; activeConversationIds: Set<number>; blockedConversationIds: Set<number> }>()
  for (const c of input.conversations) {
    const active = c.status === 'working' || input.background.get(c.id)?.active === true
    const blocked = c.status === 'blocked'
    if (!active && !blocked) continue
    const rootId = resolveNotificationRootId(byId, c.id)
    let tree = trees.get(rootId)
    if (!tree) { tree = { rootId, activeConversationIds: new Set(), blockedConversationIds: new Set() }; trees.set(rootId, tree) }
    if (active) tree.activeConversationIds.add(c.id)
    if (blocked) tree.blockedConversationIds.add(c.id)
  }
  const pendingBadgeDocs = input.pendingBadgeDocs ?? new Set<string>()
  return { trees, pendingBadgeDocs, badgeUnknown: pendingBadgeDocs.size > 0 }
}

export function composeTreeCompletionNotification(input: {
  rootId: number
  accumulatedConversationIds: ReadonlySet<number>
  rootOwnedByHelmx?: boolean
  conversations: ReadonlyArray<ConversationSummary>
  t: WebMessageTranslator
}): QuietNotificationDraft | null {
  if (input.accumulatedConversationIds.size === 0) return null
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const acc = [...input.accumulatedConversationIds]
    .map((id) => byId.get(id))
    .filter((c): c is ConversationSummary => c !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  const hasFailure = acc.some((c) => c.status === 'error')
  const title = input.t(hasFailure ? 'shell.quiet.endedTitle' : 'shell.quiet.completedTitle')
  const rootConv = byId.get(input.rootId) ?? (acc.length > 0 ? byId.get(resolveNotificationRootId(byId, acc[0]!.id)) : undefined)
  const isAutomated = rootConv ? rootConv.ownedBy === 'helmx' : input.rootOwnedByHelmx === true
  if (isAutomated && !hasFailure) return null
  if (!rootConv) return { title, body: input.t(hasFailure ? 'shell.quiet.finishedWithFailures' : 'shell.quiet.finishedBody'), primaryConversationId: null }
  return {
    title,
    body: hasFailure ? `${convLabel(rootConv)} · ${input.t('shell.quiet.hasFailures')}` : convLabel(rootConv),
    primaryConversationId: rootConv.id,
  }
}

export function composeTreeBlockedNotification(input: {
  rootId: number
  blockedConversationIds: ReadonlySet<number>
  accumulatedConversationIds?: ReadonlySet<number>
  conversations: ReadonlyArray<ConversationSummary>
  t: WebMessageTranslator
}): QuietNotificationDraft | null {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const blocked = [...input.blockedConversationIds]
    .map((id) => byId.get(id))
    .filter((c): c is ConversationSummary => c !== undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  if (blocked.length === 0) return null
  const hasFailure = [...(input.accumulatedConversationIds ?? [])].some((id) => byId.get(id)?.status === 'error')
  const rootIds: number[] = []
  const seen = new Set<number>()
  for (const c of blocked) {
    const rid = resolveNotificationRootId(byId, c.id)
    if (!seen.has(rid) && byId.has(rid)) { seen.add(rid); rootIds.push(rid) }
  }
  const parts = rootIds.slice(0, MAX_LISTED_CONVERSATIONS).map((id) => convLabel(byId.get(id)!))
  if (rootIds.length > parts.length) parts.push(input.t('shell.quiet.totalPending', { count: rootIds.length }))
  if (hasFailure) parts.push(input.t('shell.quiet.hasFailures'))
  return { title: input.t('shell.quiet.waitingTitle'), body: input.t('shell.quiet.pendingIntro', { list: parts.join(' · ') }), primaryConversationId: blocked[0]!.id }
}

export const shouldDeliverQuietNotification = (input: {
  authenticated: boolean
  preferenceEnabled: boolean
  permission: BrowserNotificationPermission
  connected: boolean
  pageActive: boolean
}): boolean => input.authenticated && input.preferenceEnabled && input.permission === 'granted' && input.connected && !input.pageActive

export const isScreenItemQuietTone = (tone: WorkspaceTabStatusTone | null | undefined): tone is ScreenItemQuietTone =>
  tone === 'blocked' || tone === 'done' || tone === 'failed'

export const collectScreenItemStatusDocs = (screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>): ScreenItemQuietDocRef[] =>
  collectScreenActivityDocs(screens, { quietNotifyOnly: true }).map(({ pluginId, doc }) => ({ pluginId, doc }))

export function resolveScreenItemActivitySnapshot(input: {
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>>
}): ScreenItemActivitySnapshot {
  const items = new Map<string, ScreenItemQuietEntry>()
  const loadedDocKeys = new Set<string>()
  const declaredDocKeys = new Set<string>()
  for (const screen of input.screens) {
    const source = resolveScreenActivitySource(screen.spec)
    if (!source?.quietNotify) continue
    const docKey = `${screen.pluginId}/${source.doc}`
    declaredDocKeys.add(docKey)
    if (!Object.hasOwn(input.pluginDocs, docKey)) continue
    loadedDocKeys.add(docKey)
    const rawDoc = input.pluginDocs[docKey]
    if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) continue
    const rawItems = (rawDoc as Record<string, unknown>)[source.itemsField]
    if (!Array.isArray(rawItems)) continue
    for (const rawEntry of rawItems) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
      const rec = rawEntry as Record<string, unknown>
      const itemId = typeof rec['id'] === 'string' ? rec['id'] : typeof rec['id'] === 'number' ? String(rec['id']) : ''
      if (!itemId) continue
      const rawTone = rec['statusTone']
      const statusTone: WorkspaceTabStatusTone | null = typeof rawTone === 'string' && VALID_SCREEN_TONES.has(rawTone) ? (rawTone as WorkspaceTabStatusTone) : null
      const rawTitle = rec['title']
      const itemTitle: LocalizedText | undefined =
        typeof rawTitle === 'string' ? rawTitle.trim() || undefined : parseLocalizedText(rawTitle) !== undefined ? (rawTitle as LocalizedText) : undefined
      const rawLabel = rec['statusLabel']
      const statusLabel = rawLabel != null && (typeof rawLabel === 'string' || typeof rawLabel === 'object') ? (rawLabel as LocalizedText) : undefined
      const key = `${screen.pluginId}/${screen.spec.id}:${itemId}`
      items.set(key, {
        key,
        docKey,
        pluginId: screen.pluginId,
        screenId: screen.spec.id,
        screenLabel: screen.spec.label,
        targetParams: buildScreenActivityTargetParams(source, itemId, rec['params']) ?? {},
        itemId,
        ...(itemTitle !== undefined ? { itemTitle } : {}),
        statusTone,
        ...(statusLabel !== undefined ? { statusLabel } : {}),
      })
    }
  }
  return { items, loadedDocKeys, declaredDocKeys }
}

export function composeScreenItemNotification(input: {
  item: ScreenItemQuietEntry
  tone: ScreenItemQuietTone
  locale: HelmxLocale
  t: WebMessageTranslator
}): ScreenItemNotificationDraft {
  const { item, tone, locale, t } = input
  const screenName = resolveLocalizedText(item.screenLabel, locale).trim() || item.screenId
  const title = t(tone === 'blocked' ? 'shell.quiet.screenBlockedTitle' : tone === 'failed' ? 'shell.quiet.screenFailedTitle' : 'shell.quiet.screenDoneTitle', { screen: screenName })
  const displayName = (item.itemTitle !== undefined ? resolveLocalizedText(item.itemTitle, locale).trim() : '') || item.itemId
  const statusLabel = item.statusLabel !== undefined ? resolveLocalizedText(item.statusLabel, locale).trim() : ''
  const target: Extract<ResolvedTarget, { kind: 'screen' }> = {
    kind: 'screen',
    pluginId: item.pluginId,
    screenId: item.screenId,
    ...(Object.keys(item.targetParams).length > 0 ? { params: item.targetParams } : {}),
  }
  return {
    title,
    body: statusLabel && statusLabel !== displayName ? `${displayName} · ${statusLabel}` : displayName,
    tag: `helmx-screen-${item.pluginId}-${item.screenId}-${item.itemId}`,
    target,
    url: `/${formatLocationHash({ primaryTarget: target, rightFrame: null, activeModal: null })}`,
  }
}
