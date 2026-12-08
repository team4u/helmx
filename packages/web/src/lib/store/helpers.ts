/**
 * Pure diffing, reconciliation, and equality utilities shared across store slices.
 */
import type { ArtifactMetadata, AskSpec } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../../i18n/catalog.js'
import type { BackgroundBadgeDocRef } from '../../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'
import type { AuthSlice, StoreUpdater } from './types.js'

export const ESC_ABORT_NOTICE_ID = 'esc-abort-confirm'
export const EMPTY_PENDING_ASKS: AskSpec[] = Object.freeze([]) as unknown as AskSpec[]
export const EMPTY_BADGE_DOCS: ReadonlyArray<BackgroundBadgeDocRef> = Object.freeze([])
export const EMPTY_PENDING_BADGE_DOCS: ReadonlySet<string> = new Set<string>()
export const EMPTY_BACKGROUND_INDEX: ConversationBackgroundIndex = new Map()

export const ASSET_LOAD_FAILURE_TITLES: ReadonlyArray<WebMessageKey> = [
  'shell.assets.profilesLoadFailed',
  'shell.assets.modelsLoadFailed',
  'shell.assets.providersLoadFailed',
  'shell.assets.credentialsLoadFailed',
  'shell.assets.skillsLoadFailed',
  'shell.assets.actionsLoadFailed',
  'shell.assets.pluginConfigCatalogLoadFailed',
  'shell.assets.templatesLoadFailed',
]

export function hasChangedRecordKeys<V>(prev: Record<number, V>, next: Record<number, V>): boolean {
  if (prev === next) return false
  for (const key of Object.keys(prev)) {
    const id = Number(key)
    if (!Object.hasOwn(next, id) || prev[id] !== next[id]) return true
  }
  for (const key of Object.keys(next)) {
    const id = Number(key)
    if (!Object.hasOwn(prev, id) || prev[id] !== next[id]) return true
  }
  return false
}

export function hasChangedStringKeys<V>(prev: Record<string, V>, next: Record<string, V>): boolean {
  if (prev === next) return false
  for (const key of Object.keys(prev)) {
    if (!Object.hasOwn(next, key) || prev[key] !== next[key]) return true
  }
  for (const key of Object.keys(next)) {
    if (!Object.hasOwn(prev, key) || prev[key] !== next[key]) return true
  }
  return false
}

export function applyUpdater<T>(prev: T, update: StoreUpdater<T>): T {
  return typeof update === 'function' ? (update as (p: T) => T)(prev) : update
}

function sameArtifactMetadata(a: ArtifactMetadata, b: ArtifactMetadata): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.conversationId === b.conversationId &&
      a.kind === b.kind &&
      a.name === b.name &&
      a.path === b.path &&
      a.mimeType === b.mimeType &&
      a.size === b.size &&
      a.createdAt === b.createdAt)
  )
}

/**
 * 复用未变更产物的数组与单项引用：内容完全一致时返回原数组以跳过订阅重渲染，
 * 列表变更时保留未变项原引用，避免预览模态框因元数据引用刷新误重置解码状态。
 */
export function reconcileArtifactList(
  prev: ReadonlyArray<ArtifactMetadata> | undefined,
  next: ArtifactMetadata[],
): ArtifactMetadata[] {
  if (prev === undefined) return next
  const prevById = new Map(prev.map((item) => [item.id, item]))
  let allSame = prev.length === next.length
  const merged = next.map((item, index) => {
    const existing = prevById.get(item.id)
    if (existing !== undefined && sameArtifactMetadata(existing, item)) {
      if (allSame && prev[index] !== existing) allSame = false
      return existing
    }
    allSame = false
    return item
  })
  return allSame ? (prev as ArtifactMetadata[]) : merged
}

export function shallowEqualAuth(a: AuthSlice, b: AuthSlice): boolean {
  return (
    a.authReady === b.authReady &&
    a.authConfigured === b.authConfigured &&
    a.authenticated === b.authenticated &&
    a.authError === b.authError &&
    a.sseConnected === b.sseConnected &&
    a.connectionError === b.connectionError &&
    a.kernelBootId === b.kernelBootId
  )
}

export function isSameAskArray(a: ReadonlyArray<AskSpec>, b: ReadonlyArray<AskSpec>): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function isSameBadgeDocs(
  a: ReadonlyArray<BackgroundBadgeDocRef>,
  b: ReadonlyArray<BackgroundBadgeDocRef>,
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.pluginId !== b[i]!.pluginId || a[i]!.doc !== b[i]!.doc) return false
  }
  return true
}

export function isSameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const key of a) {
    if (!b.has(key)) return false
  }
  return true
}

export function isSameBackgroundIndex(a: ConversationBackgroundIndex, b: ConversationBackgroundIndex): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [id, entry] of a) {
    const other = b.get(id)
    if (other === undefined || other.active !== entry.active || other.summary !== entry.summary) return false
  }
  return true
}
