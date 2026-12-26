import { modalConversationId, type ActiveModal } from '../lib/types.js'

export type ViewerModalSpec = Extract<
  NonNullable<ActiveModal>,
  { kind: 'artifact-preview' | 'workspace-file' | 'hub-changelog' | 'skill-preview' }
>

export interface ViewerPoolItem {
  readonly key: string
  readonly spec: ViewerModalSpec
  readonly suspension?: { origin?: WeakRef<HTMLElement>; onPromote?: () => void }
}

export const isViewerModal = (modal: ActiveModal): modal is ViewerModalSpec =>
  modal !== null &&
  (modal.kind === 'artifact-preview' ||
    modal.kind === 'workspace-file' ||
    modal.kind === 'hub-changelog' ||
    modal.kind === 'skill-preview')

export const isTransientOverlayModal = (modal: ActiveModal): boolean =>
  modal !== null && (modal.kind === 'command-palette' || modal.kind === 'shortcuts')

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

export function reconcileViewerPoolOnActiveModal(
  pool: readonly ViewerPoolItem[],
  prevModal: ActiveModal,
  nextModal: ActiveModal,
  navigatedWhileTransient = false,
): { pool: readonly ViewerPoolItem[]; restore?: ViewerModalSpec } {
  if (isViewerModal(nextModal)) {
    const key = viewerModalKey(nextModal)
    const kept = pool.filter(item => item.suspension && item.key !== key)
    return { pool: [...kept, { key, spec: nextModal }] }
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
  validConversationIds: Pick<ReadonlySet<number>, 'has'>,
): ViewerPoolItem[] =>
  pool.filter((i) => {
    const convId = modalConversationId(i.spec)
    return convId === undefined || validConversationIds.has(convId)
  })
