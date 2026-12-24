import { clampModalDockRatio, DEFAULT_MODAL_DOCK_RATIO, type ModalWindowMode } from '@helmx/ui'
import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'
import { modalConversationId, type ActiveModal } from '../lib/types.js'

export const MODAL_DOCK_RATIO_STORAGE_KEY = 'helmx:modal-dock-ratio'

export type ViewerModalSpec = Extract<
  NonNullable<ActiveModal>,
  { kind: 'artifact-preview' | 'workspace-file' | 'hub-changelog' | 'skill-preview' }
>

export interface ViewerPoolItem {
  readonly key: string
  readonly spec: ViewerModalSpec
  readonly parked: boolean
  readonly suspendedByTransient: boolean
}

export interface ReconcileViewerPoolResult {
  readonly pool: ViewerPoolItem[]
  readonly matchedParkedKey: string | null
  readonly restoreSuspendedSpec: ViewerModalSpec | null
}

export function loadModalDockRatio(storage?: StorageReader | null): number {
  const raw = readStorageItem(MODAL_DOCK_RATIO_STORAGE_KEY, storage)
  return raw === null || raw.trim() === '' ? DEFAULT_MODAL_DOCK_RATIO : clampModalDockRatio(Number(raw))
}

export function saveModalDockRatio(ratio: number, storage?: StorageWriter | null): number {
  const clamped = clampModalDockRatio(ratio)
  writeStorageItem(MODAL_DOCK_RATIO_STORAGE_KEY, String(clamped), storage)
  return clamped
}

export const isViewerModal = (modal: ActiveModal): modal is ViewerModalSpec =>
  modal !== null &&
  (modal.kind === 'artifact-preview' ||
    modal.kind === 'workspace-file' ||
    modal.kind === 'hub-changelog' ||
    modal.kind === 'skill-preview')

export const isTransientOverlayModal = (modal: ActiveModal): boolean =>
  modal !== null && (modal.kind === 'task-view' || modal.kind === 'command-palette' || modal.kind === 'shortcuts')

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

export const viewerConversationId = (spec: ViewerModalSpec): number | undefined => modalConversationId(spec)

export const isParkedViewerMode = (mode: ModalWindowMode): boolean =>
  mode === 'docked' || mode === 'minimized' || mode === 'floating' || mode === 'mini'

export function reconcileViewerPoolOnActiveModal(
  pool: ReadonlyArray<ViewerPoolItem>,
  prevModal: ActiveModal,
  nextModal: ActiveModal,
  options?: { navigatedWhileTransient?: boolean },
): ReconcileViewerPoolResult {
  if (isViewerModal(nextModal)) {
    const key = viewerModalKey(nextModal)
    const existing = pool.find((i) => i.key === key)
    // Parked viewers still own user-visible windows or shelf entries.
    const kept = pool.filter((i) => i.key !== key && i.parked)
    const parked = existing?.parked ?? false
    return {
      pool: [...kept, { key, spec: nextModal, parked, suspendedByTransient: false }],
      matchedParkedKey: parked ? key : null,
      restoreSuspendedSpec: null,
    }
  }
  if (isTransientOverlayModal(nextModal)) {
    let changed = false
    const nextPool = pool.map((i) => (!i.parked && !i.suspendedByTransient ? ((changed = true), { ...i, suspendedByTransient: true }) : i))
    return { pool: changed ? nextPool : [...pool], matchedParkedKey: null, restoreSuspendedSpec: null }
  }
  if (isTransientOverlayModal(prevModal) && !options?.navigatedWhileTransient) {
    const suspended = [...pool].reverse().find((i) => !i.parked && i.suspendedByTransient)
    if (suspended !== undefined) {
      return {
        pool: pool.map((i) => (i.key === suspended.key ? { ...i, suspendedByTransient: false } : i)),
        matchedParkedKey: null,
        restoreSuspendedSpec: suspended.spec,
      }
    }
  }
  return { pool: pool.filter((i) => i.parked), matchedParkedKey: null, restoreSuspendedSpec: null }
}

export function applyViewerWindowModeChange(
  pool: ReadonlyArray<ViewerPoolItem>,
  key: string,
  mode: ModalWindowMode,
): ViewerPoolItem[] {
  const target = pool.find((i) => i.key === key)
  if (!target) return [...pool]
  const nextParked = isParkedViewerMode(mode)
  if (nextParked) {
    return target.parked && !target.suspendedByTransient
      ? [...pool]
      : pool.map((i) => (i.key === key ? { ...i, parked: true, suspendedByTransient: false } : i))
  }
  return pool
    .filter((i) => i.key === key || i.parked)
    .map((i) => (i.key === key ? { ...i, parked: false, suspendedByTransient: false } : i))
}

export const removeViewerByKey = (pool: ReadonlyArray<ViewerPoolItem>, key: string): ViewerPoolItem[] => {
  const filtered = pool.filter((i) => i.key !== key)
  return filtered.length === pool.length ? [...pool] : filtered
}

export const pruneDeletedConversationsFromPool = (
  pool: ReadonlyArray<ViewerPoolItem>,
  validConversationIds: ReadonlySet<number>,
): ViewerPoolItem[] => {
  const filtered = pool.filter((i) => {
    const convId = viewerConversationId(i.spec)
    return convId === undefined || validConversationIds.has(convId)
  })
  return filtered.length === pool.length ? [...pool] : filtered
}
