import type { SnapshotConversationCoverage } from '@helmx/protocol/browser'
import {
  collectAuthoritativeScreenItemIds,
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isRightStageFrameSoftPruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTabKeySoftPruned,
  type AuthoritativeScreenItems,
  type WorkspaceTabsCatalog,
} from '../../shell/workspace-tabs-model.js'
import type { RightStageFrame } from '../right-stage-model.js'
import type { ResolvedTarget } from '../types.js'
import { targetToWorkspaceTabKey, workspaceContentKey } from '../target-path-model.js'

function removedIds<T>(previous: ReadonlySet<T>, current: ReadonlySet<T>): Set<T> {
  const removed = new Set<T>()
  for (const id of previous) if (!current.has(id)) removed.add(id)
  return removed
}

/** A restored tab can be stale on first load. A fresh navigation can precede
 * its directory entry, so subsequent passes act only on observed deletions. */
export class WorkspaceTabCatalogTracker {
  private conversationSnapshot?: { completeIds?: Set<number> }
  private checkedConversationSnapshot?: typeof this.conversationSnapshot
  readonly missingConversations = {
    has: (id: number): boolean => this.conversationSnapshot?.completeIds?.has(id) === false,
  }

  private checkedPlugins = false
  private profiles?: WorkspaceTabsCatalog['profiles']
  private profileIds?: Set<string>
  private screens?: WorkspaceTabsCatalog['groupedUi']['screens']
  private docs?: WorkspaceTabsCatalog['pluginDocs']
  private items = new Map<string, AuthoritativeScreenItems>()
  private readonly navigated = new Map<string, ResolvedTarget>()

  get hasNewConversationSnapshot(): boolean {
    return this.conversationSnapshot !== this.checkedConversationSnapshot
  }

  protectNavigation(target: ResolvedTarget): void {
    if (target.kind === 'agent' && !this.profileIds) this.navigated.set(targetToWorkspaceTabKey(target), target)
    if (target.kind !== 'screen' || !target.params || this.items.has(`${target.pluginId}/${target.screenId}`)) return
    const screen = this.screens?.find(e => e.pluginId === target.pluginId && e.spec.id === target.screenId)
    if (!screen || screen.spec.workspaceTabs?.itemStatus?.pruneMissing) this.navigated.set(workspaceContentKey(target, this.screens), target)
  }

  acceptConversationSnapshot(ids: Set<number>, coverage: SnapshotConversationCoverage): ReadonlySet<number> {
    const previous = this.conversationSnapshot?.completeIds
    const completeIds = coverage === 'complete' ? ids : undefined
    this.conversationSnapshot = { completeIds }
    return completeIds && previous ? removedIds(previous, completeIds) : new Set()
  }

  observeConversationUpsert(id: number): void {
    this.conversationSnapshot?.completeIds?.add(id)
  }

  observeConversationDeletion(id: number): void {
    this.conversationSnapshot?.completeIds?.delete(id)
  }

  private updateDirectories(catalog: WorkspaceTabsCatalog, dirtyKeys: ReadonlySet<string>) {
    const { groupedUi: { screens }, pluginDocs, profiles, profilesReady } = catalog
    const hydratedScreenCoords = new Set<string>()
    const removedScreenItemIds = new Map<string, Set<string>>()
    if (screens !== this.screens || pluginDocs !== this.docs) {
      const items = collectAuthoritativeScreenItemIds(screens, pluginDocs)
      for (const [coord, info] of items) {
        const previous = this.items.get(coord)
        if (!previous) hydratedScreenCoords.add(coord)
        else {
          const removed = removedIds(previous.ids, info.ids)
          if (removed.size) removedScreenItemIds.set(coord, removed)
        }
      }
      this.items = items
      this.screens = screens
      this.docs = pluginDocs
    }
    const hydratedProfiles = !!profilesReady && !this.profileIds
    let deletedProfileIds = new Set<string>()
    if (profilesReady && profiles !== this.profiles) {
      const ids = new Set(profiles.map(p => p.id))
      if (this.profileIds) deletedProfileIds = removedIds(this.profileIds, ids)
      this.profileIds = ids
      this.profiles = profiles
    }
    const protectedHydrationKeys = new Set<string>()
    if (hydratedProfiles || hydratedScreenCoords.size) {
      for (const [id, target] of this.navigated) {
        if (target.kind === 'agent' ? hydratedProfiles : target.kind === 'screen' && hydratedScreenCoords.has(`${target.pluginId}/${target.screenId}`)) {
          protectedHydrationKeys.add(targetToWorkspaceTabKey(target, screens))
          this.navigated.delete(id)
        }
      }
    }
    return {
      authoritativeScreenItems: this.items, hydratedScreenCoords, removedScreenItemIds,
      hydratedProfiles, deletedProfileIds, dirtyKeys, protectedHydrationKeys,
    }
  }

  update(catalog: WorkspaceTabsCatalog, pluginsChanged: boolean, dirtyKeys: ReadonlySet<string>) {
    const firstConversationSnapshot = !!this.conversationSnapshot?.completeIds && !this.checkedConversationSnapshot?.completeIds
    this.checkedConversationSnapshot = this.conversationSnapshot
    const checkPlugins = catalog.pluginsLoaded && (!this.checkedPlugins || pluginsChanged)
    this.checkedPlugins ||= checkPlugins
    const soft = this.updateDirectories(catalog, dirtyKeys)
    const checkSoft = soft.hydratedProfiles || soft.deletedProfileIds.size > 0 || soft.hydratedScreenCoords.size > 0 || soft.removedScreenItemIds.size > 0
    const pruneFrame = (frame: RightStageFrame): boolean => {
      if (checkSoft && isRightStageFrameSoftPruned(frame, catalog, soft)) return true
      // The first snapshot can invalidate saved frames. Later deletions are applied by ID.
      if (firstConversationSnapshot) return isRightStageFramePruned(frame, catalog)
      return checkPlugins && isPluginRightStageFramePruned(frame, catalog)
    }
    const pruneOwner = (key: string): boolean => {
      if (key.startsWith('c/')) return firstConversationSnapshot && isWorkspaceTabKeyPruned(key, catalog)
      return (checkPlugins && isWorkspaceTabKeyPruned(key, catalog)) || (checkSoft && isWorkspaceTabKeySoftPruned(key, catalog, soft))
    }
    const stages = firstConversationSnapshot || checkPlugins || checkSoft ? { pruneFrame, pruneOwner } : undefined
    return { soft, stages, firstConversationSnapshot }
  }
}
