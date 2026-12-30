import { useMemo } from 'react'
import { CONVERSATION_TREE_MAX_LIMIT, sameJsonValue, type ConversationTreeQueryResult } from '@helmx/protocol/browser'
import type { HelmxExternalStore } from '../helmx-store.js'
import { pageMatches, readCatalog, rowsChanged, type Catalog } from './conversation-query.js'
import type { ConversationQuery, GroupPage } from './use-conversation-query.js'

type Item = NonNullable<NonNullable<ConversationTreeQueryResult['page']>['selection']>[number]
export type SelectionRoot = Omit<Item, 'rowId' | 'root'> & {
  root: NonNullable<Item['root']>
  groupKey: string
  projectionRevision?: string
  seq: number
}

export function useConversationSelection(store: HelmxExternalStore, query: ConversationQuery | undefined, day: number | undefined,
  result: Catalog | undefined, pages: ReadonlyMap<string, GroupPage>) {
  const view = useMemo(() => JSON.stringify([query, day, result?.bootId]), [query, day, result?.bootId])
  const version = useMemo(() => ({ view }), [view, result?.rowsRevision])
  const selection = useMemo(() => conversationSelection(store, query, result, pages), [store, query, result, pages])
  return { ...selection, version }
}

// Only the visible pages and explicit selections need mutation fields. Evicted slots never retain them.
function conversationSelection(store: HelmxExternalStore, query: ConversationQuery | undefined, result: Catalog | undefined,
  pages: ReadonlyMap<string, GroupPage>) {
  const read = store.requestActions.queryConversationTrees
  const valid = (item: SelectionRoot) => result && !store.isConversationQueryRowObsolete(item.root.id, { bootId: result.bootId, seq: item.seq })
  const groups = new Map(result?.groups.map(({ key, projectionRevision, count }) => {
    const roots: SelectionRoot[] = []
    let loaded = 0
    for (const segment of pages.get(key)?.segments ?? []) {
      if (!segment.rows || segment.stale) continue
      loaded += segment.rows.length
      for (const { row, seq } of segment.rows) {
        if (row.rowId !== row.root.id || row.root.parentConversationId !== undefined) continue
        const { id, ownedBy, status, pinned, unread, tags, stateChangeSeq } = row.root
        roots.push({ root: { id, ownedBy, status, pinned, unread, tags, stateChangeSeq }, seq, groupKey: key, projectionRevision,
          bucket: row.bucket, subtreeRevision: row.subtreeRevision, descendantCount: row.descendantCount })
      }
    }
    return [key, { roots, complete: loaded === count, projectionRevision }]
  }))
  async function readRemaining(keys: readonly string[], signal: AbortSignal) {
    if (!query || !result) throw rowsChanged()
    const additions = new Map<string, SelectionRoot[]>()
    let seq = result.seq
    for (const groupKey of keys) {
      const group = groups.get(groupKey)
      if (!group) throw rowsChanged()
      if (group.complete) { additions.set(groupKey, group.roots); continue }
      const roots: SelectionRoot[] = []
      let start = 0, after: string | undefined
      do {
        const reply = await read({ ...query, groupKey, after, selectionOnly: true, rowsRevision: result.rowsRevision, limit: CONVERSATION_TREE_MAX_LIMIT }, signal)
        if (reply.seq < seq || !reply.page?.selection || !pageMatches(reply, result, groupKey, start)) throw rowsChanged()
        seq = reply.seq
        for (const { root, bucket, subtreeRevision, descendantCount } of reply.page.selection) {
          if (root) roots.push({ root, bucket, subtreeRevision, descendantCount, seq, groupKey, projectionRevision: group.projectionRevision })
        }
        start += reply.page.selection.length
        after = reply.page.nextCursor
      } while (after)
      additions.set(groupKey, roots)
    }
    for (const roots of additions.values()) if (!roots.every(valid)) throw rowsChanged()
    return additions
  }
  async function verifySelection(signal: AbortSignal, roots: readonly SelectionRoot[]) {
    if (!query || !result || !roots.every(valid)) throw rowsChanged()
    const selected = new Map<string, string | undefined>()
    for (const item of roots) {
      const group = groups.get(item.groupKey)
      if (!group) throw rowsChanged()
      if (group.projectionRevision !== item.projectionRevision) {
        // A sibling may have refreshed the group. Only a reloaded, identical selection can renew its proof.
        const current = group.roots.find(row => row.root.id === item.root.id)
        if (!current || !valid(current) || current.bucket !== item.bucket || current.subtreeRevision !== item.subtreeRevision ||
          !sameJsonValue(current.root, item.root)) throw rowsChanged()
      }
      selected.set(item.groupKey, group.projectionRevision)
    }
    await readCatalog(read, query, signal, result, selected)
    if (!roots.every(valid)) throw rowsChanged()
  }
  // A new global cursor does not invalidate the proofs of an unchanged group.
  const unchanged = (item: SelectionRoot) => !!item.projectionRevision &&
    groups.get(item.groupKey)?.projectionRevision === item.projectionRevision && valid(item)
  return { groups, readRemaining, verifySelection, unchanged }
}
