/**
 * Pure state machine & storage helpers for the host's multi-viewer window pool
 * (`artifact-preview`, `workspace-file`, `hub-changelog`, `skill-preview`).
 *
 * Keeps docked/minimized viewer instances mounted across `activeModal` switches,
 * `Mod+K` / `Mod+/` transient command overlays, and conversation navigation,
 * while pruning viewers bound to deleted conversations.
 */
import {
  clampModalDockRatio,
  DEFAULT_MODAL_DOCK_RATIO,
  type ModalWindowMode,
} from '@helmx/ui'
import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'
import { modalConversationId, type ActiveModal } from '../lib/types.js'

export const MODAL_DOCK_RATIO_STORAGE_KEY = 'helmx:modal-dock-ratio'
export const MAX_VIEWER_POOL_SIZE = 5

export type ViewerModalSpec = Extract<
  NonNullable<ActiveModal>,
  { kind: 'artifact-preview' | 'workspace-file' | 'hub-changelog' | 'skill-preview' }
>

export interface ViewerPoolItem {
  readonly key: string
  readonly spec: ViewerModalSpec
  /** True while the window is docked or minimized (survives `activeModal = null` or other modals). */
  readonly parked: boolean
  /** True while temporarily underneath a transient `command-palette` / `shortcuts` modal. */
  readonly suspendedByTransient: boolean
}

export function loadModalDockRatio(storage?: StorageReader | null): number {
  const raw = readStorageItem(MODAL_DOCK_RATIO_STORAGE_KEY, storage)
  if (raw === null || raw.trim() === '') return DEFAULT_MODAL_DOCK_RATIO
  return clampModalDockRatio(Number(raw))
}

export function saveModalDockRatio(ratio: number, storage?: StorageWriter | null): number {
  const clamped = clampModalDockRatio(ratio)
  writeStorageItem(MODAL_DOCK_RATIO_STORAGE_KEY, String(clamped), storage)
  return clamped
}

export function isViewerModal(modal: ActiveModal): modal is ViewerModalSpec {
  return (
    modal !== null &&
    (modal.kind === 'artifact-preview' ||
      modal.kind === 'workspace-file' ||
      modal.kind === 'hub-changelog' ||
      modal.kind === 'skill-preview')
  )
}

export function isTransientOverlayModal(modal: ActiveModal): boolean {
  return modal !== null && (modal.kind === 'command-palette' || modal.kind === 'shortcuts')
}

export function viewerModalKey(spec: ViewerModalSpec): string {
  switch (spec.kind) {
    case 'artifact-preview':
      return `artifact:${spec.artifactId}`
    case 'workspace-file':
      return `file:${spec.conversationId}:${spec.path}`
    case 'hub-changelog':
      return `changelog:${spec.from ?? ''}`
    case 'skill-preview':
      return `skill:${spec.conversationId ?? 'hub'}:${spec.skillId}`
  }
}

export function viewerConversationId(spec: ViewerModalSpec): number | undefined {
  return modalConversationId(spec)
}

export function isSameViewerSpec(a: ViewerModalSpec, b: ViewerModalSpec): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'artifact-preview' && b.kind === 'artifact-preview') {
    return a.artifactId === b.artifactId && (a.conversationId ?? undefined) === (b.conversationId ?? undefined)
  }
  if (a.kind === 'workspace-file' && b.kind === 'workspace-file') {
    return (
      a.conversationId === b.conversationId &&
      a.path === b.path &&
      (a.startLine ?? undefined) === (b.startLine ?? undefined) &&
      (a.endLine ?? undefined) === (b.endLine ?? undefined)
    )
  }
  if (a.kind === 'hub-changelog' && b.kind === 'hub-changelog') {
    return (a.from ?? undefined) === (b.from ?? undefined)
  }
  if (a.kind === 'skill-preview' && b.kind === 'skill-preview') {
    return a.skillId === b.skillId && (a.conversationId ?? undefined) === (b.conversationId ?? undefined)
  }
  return false
}

function enforcePoolCapacity(
  items: ReadonlyArray<ViewerPoolItem>,
  protectedKey?: string,
  limit = MAX_VIEWER_POOL_SIZE,
): ViewerPoolItem[] {
  if (items.length <= limit) return [...items]
  const next = [...items]
  while (next.length > limit) {
    const evictIdx = next.findIndex((item) => item.key !== protectedKey && item.parked)
    if (evictIdx !== -1) {
      next.splice(evictIdx, 1)
    } else {
      const fallbackIdx = next.findIndex((item) => item.key !== protectedKey)
      if (fallbackIdx === -1) break
      next.splice(fallbackIdx, 1)
    }
  }
  return next
}

export interface ReconcileViewerPoolResult {
  readonly pool: ViewerPoolItem[]
  /** Set when `nextModal` matched an already-parked viewer (caller may restore minimized or keep docked). */
  readonly matchedParkedKey: string | null
  /** Set when closing a transient modal should restore a suspended foreground viewer back to `activeModal`. */
  readonly restoreSuspendedSpec: ViewerModalSpec | null
}

export function reconcileViewerPoolOnActiveModal(
  pool: ReadonlyArray<ViewerPoolItem>,
  prevModal: ActiveModal,
  nextModal: ActiveModal,
  options?: { navigatedWhileTransient?: boolean; limit?: number },
): ReconcileViewerPoolResult {
  const limit = options?.limit ?? MAX_VIEWER_POOL_SIZE

  if (isViewerModal(nextModal)) {
    const key = viewerModalKey(nextModal)
    const existing = pool.find((item) => item.key === key)
    // Drop any other unparked foreground modal; keep parked (docked/minimized) windows alive.
    const kept = pool.filter((item) => item.key !== key && item.parked)
    if (existing !== undefined) {
      const updated: ViewerPoolItem = {
        key,
        spec: nextModal,
        parked: existing.parked,
        suspendedByTransient: false,
      }
      return {
        pool: enforcePoolCapacity([...kept, updated], key, limit),
        matchedParkedKey: existing.parked ? key : null,
        restoreSuspendedSpec: null,
      }
    }
    const created: ViewerPoolItem = {
      key,
      spec: nextModal,
      parked: false,
      suspendedByTransient: false,
    }
    return {
      pool: enforcePoolCapacity([...kept, created], key, limit),
      matchedParkedKey: null,
      restoreSuspendedSpec: null,
    }
  }

  if (isTransientOverlayModal(nextModal)) {
    let changed = false
    const nextPool = pool.map((item) => {
      if (!item.parked && !item.suspendedByTransient) {
        changed = true
        return { ...item, suspendedByTransient: true }
      }
      return item
    })
    return {
      pool: changed ? nextPool : [...pool],
      matchedParkedKey: null,
      restoreSuspendedSpec: null,
    }
  }

  // nextModal === null
  if (isTransientOverlayModal(prevModal)) {
    if (options?.navigatedWhileTransient) {
      return {
        pool: pool.filter((item) => item.parked),
        matchedParkedKey: null,
        restoreSuspendedSpec: null,
      }
    }
    const suspended = [...pool].reverse().find((item) => !item.parked && item.suspendedByTransient)
    if (suspended !== undefined) {
      const nextPool = pool.map((item) =>
        item.key === suspended.key ? { ...item, suspendedByTransient: false } : item,
      )
      return {
        pool: nextPool,
        matchedParkedKey: null,
        restoreSuspendedSpec: suspended.spec,
      }
    }
  }

  return {
    pool: pool.filter((item) => item.parked),
    matchedParkedKey: null,
    restoreSuspendedSpec: null,
  }
}

export function applyViewerWindowModeChange(
  pool: ReadonlyArray<ViewerPoolItem>,
  key: string,
  mode: ModalWindowMode,
): ViewerPoolItem[] {
  const target = pool.find((item) => item.key === key)
  if (!target) return [...pool]
  const nextParked = mode === 'docked' || mode === 'minimized'
  if (nextParked) {
    if (target.parked && !target.suspendedByTransient) return [...pool]
    return pool.map((item) =>
      item.key === key ? { ...item, parked: true, suspendedByTransient: false } : item,
    )
  }
  // Floating back to modal/fullscreen: keep parked siblings, replace any other unparked modal.
  return pool
    .filter((item) => item.key === key || item.parked)
    .map((item) =>
      item.key === key ? { ...item, parked: false, suspendedByTransient: false } : item,
    )
}

export function removeViewerByKey(
  pool: ReadonlyArray<ViewerPoolItem>,
  key: string,
): ViewerPoolItem[] {
  const filtered = pool.filter((item) => item.key !== key)
  return filtered.length === pool.length ? [...pool] : filtered
}

export function pruneDeletedConversationsFromPool(
  pool: ReadonlyArray<ViewerPoolItem>,
  validConversationIds: ReadonlySet<number>,
): ViewerPoolItem[] {
  const filtered = pool.filter((item) => {
    const convId = viewerConversationId(item.spec)
    return convId === undefined || validConversationIds.has(convId)
  })
  return filtered.length === pool.length ? [...pool] : filtered
}
