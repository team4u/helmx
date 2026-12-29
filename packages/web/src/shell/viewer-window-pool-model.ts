import { isDocumentTarget, modalConversationId, type ActiveModal } from '../lib/types.js'
import { rightStageFrameKey } from '../lib/right-stage-model.js'

export type ViewerModalSpec = Extract<
  NonNullable<ActiveModal>,
  { kind: 'artifact' | 'file' | 'hub-changelog' | 'skill-preview' }
>

export interface ViewerPoolItem {
  readonly key: string
  readonly slot: number
  readonly spec: ViewerModalSpec
  readonly suspension?: { origin?: WeakRef<HTMLElement>; onPromote?: () => void }
}

export const isViewerModal = (modal: ActiveModal): modal is ViewerModalSpec =>
  modal !== null &&
  (isDocumentTarget(modal) ||
    modal.kind === 'hub-changelog' ||
    modal.kind === 'skill-preview')

export const isTransientOverlayModal = (modal: ActiveModal): boolean =>
  modal !== null && (modal.kind === 'command-palette' || modal.kind === 'shortcuts')

export function viewerModalKey(spec: ViewerModalSpec): string {
  switch (spec.kind) {
    case 'artifact':
    case 'file':
      return rightStageFrameKey(spec)
    case 'hub-changelog':
      return `changelog:${spec.from ?? ''}`
    case 'skill-preview':
      return `skill:${spec.conversationId ?? 'hub'}:${spec.skillId}`
  }
}

export function reconcileViewerPoolOnActiveModal(
  pool: readonly ViewerPoolItem[],
  prevModal: ActiveModal,
  nextModal: ActiveModal,
  navigatedWhileTransient = false,
): { pool: readonly ViewerPoolItem[]; restore?: ViewerModalSpec } {
  if (isViewerModal(nextModal)) {
    const key = viewerModalKey(nextModal)
    const kept = pool.filter(item => item.suspension && item.key !== key)
    // A document switch replaces the body, while the dialog owns focus and fullscreen.
    const existing = pool.find(item => item.key === key)
    const foreground = isDocumentTarget(nextModal) && pool.find(item => !item.suspension && isDocumentTarget(item.spec))
    const slot = existing?.slot ?? (foreground ? foreground.slot : pool.reduce((next, item) => Math.max(next, item.slot + 1), 0))
    return { pool: [...kept, { key, slot, spec: nextModal }] }
  }
  // A command palette or shortcut list covers the reader without changing its lifetime.
  if (isTransientOverlayModal(nextModal)) return { pool }
  if (isTransientOverlayModal(prevModal) && !navigatedWhileTransient) {
    return { pool, restore: pool.find(item => !item.suspension)?.spec }
  }
  return { pool: pool.filter(item => item.suspension) }
}

export const pruneDeletedConversationsFromPool = (
  pool: ReadonlyArray<ViewerPoolItem>,
  missing: ReadonlySet<number>,
): ViewerPoolItem[] =>
  pool.filter((i) => {
    const convId = modalConversationId(i.spec)
    return convId === undefined || !missing.has(convId)
  })
