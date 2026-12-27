import {
  collectAuthoritativeScreenItemIds,
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isRightStageFrameSoftPruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTabKeySoftPruned,
  rightStageFrameConversationId,
  type AuthoritativeScreenItems,
  type WorkspaceTabsCatalog,
} from '../../shell/workspace-tabs-model.js'
import { conversationIndex, summaryChange } from '../conversation-index.js'
import type { RightStageFrame } from '../right-stage-model.js'

function screenCoord(key: string): string | undefined {
  if (!key.startsWith('screen:')) return
  const q = key.indexOf('?')
  return key.slice('screen:'.length, q === -1 ? undefined : q)
}

function removedIds<T>(previous: ReadonlySet<T>, current: ReadonlySet<T>): Set<T> {
  const removed = new Set<T>()
  for (const id of previous) if (!current.has(id)) removed.add(id)
  return removed
}

/** A restored tab can be stale on first load. A fresh navigation can precede
 * its directory entry, so subsequent passes act only on observed deletions. */
export class WorkspaceTabCatalogTracker {
  private conversations?: WorkspaceTabsCatalog['conversations']
  private readonly evicted = new Set<number>()
  private checkedPlugins = false
  private profiles?: WorkspaceTabsCatalog['profiles']
  private profileIds?: Set<string>
  private screens?: WorkspaceTabsCatalog['groupedUi']['screens']
  private docs?: WorkspaceTabsCatalog['pluginDocs']
  private items = new Map<string, AuthoritativeScreenItems>()
  private readonly navigated = new Set<string>()

  protectNavigation(key: string): void {
    const coord = screenCoord(key)
    if ((key.startsWith('agent:') && !this.profileIds) || (coord && !this.items.has(coord))) this.navigated.add(key)
  }

  rekey(oldKey: string, newKey: string): void {
    if (this.navigated.delete(oldKey)) this.navigated.add(newKey)
  }

  forgetConversation(id: number): void {
    // A deletion event can arrive before the updated catalog in the same batch.
    if (this.conversations && conversationIndex(this.conversations).has(id)) this.evicted.add(id)
  }

  private deletedConversations({ conversations, conversationsLoaded }: WorkspaceTabsCatalog): Set<number> {
    const deleted = new Set<number>()
    const previous = this.conversations
    if (!conversationsLoaded || conversations === previous) return deleted
    this.conversations = conversations
    if (!previous) return deleted

    // A batch or snapshot may skip intermediate arrays. Only consume a delta
    // from the exact previous catalog, otherwise compare against the live index.
    const change = summaryChange(conversations)
    if (change?.from.deref() === previous) {
      if (change.before && !change.after) deleted.add(change.before.id)
    } else {
      const current = conversationIndex(conversations)
      for (const { id } of previous) if (!current.has(id)) deleted.add(id)
    }
    for (const id of this.evicted) deleted.delete(id)
    this.evicted.clear()
    return deleted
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
      for (const key of this.navigated) {
        if (key.startsWith('agent:') ? hydratedProfiles : hydratedScreenCoords.has(screenCoord(key) ?? '')) {
          protectedHydrationKeys.add(key)
          this.navigated.delete(key)
        }
      }
    }
    return {
      authoritativeScreenItems: this.items, hydratedScreenCoords, removedScreenItemIds,
      hydratedProfiles, deletedProfileIds, dirtyKeys, protectedHydrationKeys,
    }
  }

  update(catalog: WorkspaceTabsCatalog, pluginsChanged: boolean, dirtyKeys: ReadonlySet<string>) {
    const firstConversations = catalog.conversationsLoaded && !this.conversations
    const deleted = this.deletedConversations(catalog)
    const checkPlugins = catalog.pluginsLoaded && (!this.checkedPlugins || pluginsChanged)
    this.checkedPlugins ||= checkPlugins
    const soft = this.updateDirectories(catalog, dirtyKeys)
    const checkSoft = soft.hydratedProfiles || soft.deletedProfileIds.size > 0 || soft.hydratedScreenCoords.size > 0 || soft.removedScreenItemIds.size > 0
    const pruneFrame = (frame: RightStageFrame): boolean => {
      if (checkSoft && isRightStageFrameSoftPruned(frame, catalog, soft)) return true
      if (firstConversations) return isRightStageFramePruned(frame, catalog)
      if (checkPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
      const id = rightStageFrameConversationId(frame)
      return id !== undefined && deleted.has(id)
    }
    const pruneOwner = (key: string): boolean => {
      if (key.startsWith('c/')) return firstConversations ? isWorkspaceTabKeyPruned(key, catalog) : deleted.has(Number(key.slice(2)))
      return (checkPlugins && isWorkspaceTabKeyPruned(key, catalog)) || (checkSoft && isWorkspaceTabKeySoftPruned(key, catalog, soft))
    }
    const stages = firstConversations || deleted.size || checkPlugins || checkSoft ? { pruneFrame, pruneOwner } : undefined
    return { soft, deleted, stages, firstConversations }
  }
}
