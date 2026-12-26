import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate } from '@helmx/ui'
import type { GroupedUiSpecs } from '../lib/types.js'
import { rightStageFrameKey, type RightStageFrame } from '../lib/right-stage-model.js'
import { newPaneId, type WorkspaceGroup, type SplitPane } from '../lib/split-group-model.js'
import { targetToWorkspaceTabKey } from './workspace-tabs-model.js'

export function paneObjectKey(target: RightStageFrame, screens: GroupedUiSpecs['screens']): string {
  return target.kind === 'conversation' || target.kind === 'screen'
    ? targetToWorkspaceTabKey(target, screens) : rightStageFrameKey(target)
}

export function changeMembers(
  group: WorkspaceGroup, additions: readonly RightStageFrame[], removeId: string | undefined,
  screens: GroupedUiSpecs['screens'],
): WorkspaceGroup {
  const panes = [...group.panes]
  const index = removeId ? panes.findIndex((p) => p.id === removeId) : -1
  if (removeId && index < 0) return group
  const positions = new Map(panes.map((pane, i) => [paneObjectKey(pane.target, screens), i]))
  const inserted: SplitPane[] = []
  let focus: string | undefined
  for (const target of additions) {
    const key = paneObjectKey(target, screens)
    const position = positions.get(key)
    if (position === undefined) {
      const id = newPaneId()
      positions.set(key, panes.length + inserted.length)
      inserted.push({ id, target })
      focus ??= id
    } else if (position < panes.length) {
      const { id } = panes[position]!
      panes[position] = { id, target }
      focus ??= id
    }
  }
  // Replacing with an existing pane is a request to locate it, never to discard its neighbour.
  if (index >= 0 && (inserted.length > 0 || !additions.length)) panes.splice(index, 1, ...inserted)
  else panes.push(...inserted)
  const focusedId = focus ?? (panes.some((p) => p.id === group.focusedId) ? group.focusedId : (panes[index] ?? panes.at(-1))?.id ?? '')
  return { ...group, panes, focusedId, maximizedId: undefined, ratios: panes.length === group.panes.length ? group.ratios : undefined }
}

/** A late answer belongs only to the editor that requested it, never its replacement. */
export class PaneEditors {
  readonly guards = new Map<string, ScreenBeforeTabCloseHandler>()
  metadata: ReadonlyMap<string, ScreenTabMetaUpdate> = new Map()
  private pending = new Set<ScreenBeforeTabCloseHandler>()
  private reserved = new Set<string>()

  async reserve(keys: readonly string[], operation: () => Promise<boolean>): Promise<boolean> {
    if (keys.some((key) => this.reserved.has(key))) return false
    for (const key of keys) this.reserved.add(key)
    try { return await operation() }
    finally { for (const key of keys) this.reserved.delete(key) }
  }

  setGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler) this.guards.set(key, handler)
    else this.guards.delete(key)
  }

  async confirm(key: string): Promise<boolean> {
    const guard = this.guards.get(key)
    if (!guard) return !this.metadata.get(key)?.dirty
    if (this.pending.has(guard)) return false
    this.pending.add(guard)
    try {
      return await guard() === true && this.guards.get(key) === guard
    } catch {
      return false
    } finally { this.pending.delete(guard) }
  }
}
