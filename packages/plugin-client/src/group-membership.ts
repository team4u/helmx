import {
  CONVERSATION_GROUP_MEMBERSHIP_LIMIT, CONVERSATION_TREE_DEFAULT_LIMIT, CoreRpcError, isPlainObject,
  type ConversationGroupMembership, type ConversationGroupMembershipRequest, type ConversationSummary,
  type ConversationTreeQuery, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { formatErrorMessage, isPosInt } from './client-utils.js'
import { usePluginClientHost } from './host-port.js'

export interface GroupMembershipDirectory {
  revision?: number
  membership?: 'session'
  byConversation?: Record<string, string>
}

export type GroupMembershipLookup = (id: number) => string | null | undefined
export type GroupMembershipRead = (input: ConversationGroupMembershipRequest, signal: AbortSignal) => Promise<unknown>
export type GroupMembershipSource = { pluginId: string; name: string; revision?: number }

export function useGroupMembershipBatch(sources: readonly GroupMembershipSource[], ids: readonly number[], read: GroupMembershipRead, enabled = true) {
  const key = JSON.stringify([sources, [...new Set(ids.filter(isPosInt))].sort((a, b) => a - b)])
  const request = useMemo(() => {
    const [sources, ids] = JSON.parse(key) as [GroupMembershipSource[], number[]]
    return enabled && sources.length && ids.length ? { sources, ids } : undefined
  }, [key, enabled, read])
  const [result, setResult] = useState<{ request: typeof request; values?: Map<string, Map<number, string | null>>;
    unavailable?: Map<string, Map<number, Exclude<ConversationGroupMembership['status'], 'known'>>>; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const run = async () => {
      const values = new Map<string, Map<number, string | null>>()
      const unavailable = new Map<string, Map<number, 'missing' | 'child'>>()
      await Promise.all(request.sources.map(async ({ pluginId, name }) => {
        const entries = new Map<number, string | null>()
        const absent = new Map<number, 'missing' | 'child'>()
        for (let offset = 0; offset < request.ids.length; offset += CONVERSATION_GROUP_MEMBERSHIP_LIMIT) {
          controller.signal.throwIfAborted()
          const conversationIds = request.ids.slice(offset, offset + CONVERSATION_GROUP_MEMBERSHIP_LIMIT)
          const reply = await read({ pluginId, name, conversationIds }, controller.signal)
          if (!isPlainObject(reply) || !Array.isArray(reply.items)) throw new Error('Invalid group membership response')
          const pending = new Set(conversationIds)
          for (const item of reply.items) {
            if (!isPlainObject(item) || typeof item.conversationId !== 'number' || !pending.delete(item.conversationId)) throw new Error('Invalid group membership row')
            if (item.status === 'known' && (item.groupId === null || typeof item.groupId === 'string')) entries.set(item.conversationId, item.groupId)
            else if (item.status === 'missing' || item.status === 'child') absent.set(item.conversationId, item.status)
            else throw new Error('Invalid group membership status')
          }
          if (pending.size) throw new Error('Incomplete group membership response')
        }
        values.set(`${pluginId}/${name}`, entries)
        unavailable.set(`${pluginId}/${name}`, absent)
      }))
      if (!controller.signal.aborted) setResult({ request, values, unavailable })
    }
    void run().catch(error => {
      if (!controller.signal.aborted) {
        setResult({ request, error: formatErrorMessage(error) })
        controller.abort()
      }
    })
    return () => controller.abort()
  }, [request, read, attempt])
  const current = request && result?.request === request ? result : undefined
  const retry = useCallback(() => { setResult(undefined); setAttempt(attempt => attempt + 1) }, [])
  return { values: current?.values, unavailable: current?.unavailable, error: current?.error,
    pending: !current && sources.length > 0 && ids.some(isPosInt), retry }
}

function useReadEpoch() {
  const host = usePluginClientHost()
  const read = host.getGroupMembershipEpoch ?? host.getAuthenticated
  const epoch = useSyncExternalStore<string | boolean | null>(host.subscribeGroupMemberships ?? host.subscribeAuthenticated, read, read)
  return { host, epoch, connected: epoch !== null && epoch !== false }
}

export function useDirectoryMembership(pluginId: string | undefined, name: string | undefined, directory: GroupMembershipDirectory | undefined, ids: readonly number[]) {
  const { host, epoch, connected } = useReadEpoch()
  const read = useMemo<GroupMembershipRead>(() => (input, signal) => {
    if (!host.readGroupMemberships) return Promise.reject(new Error('Group membership reads are unavailable'))
    return host.readGroupMemberships(input, signal)
  }, [host, epoch, directory])
  const point = directory?.membership === 'session'
  const lookup = useGroupMembershipBatch(point && pluginId && name ? [{ pluginId, name, revision: directory?.revision }] : [], ids, read, connected)
  const values = lookup.values?.get(`${pluginId}/${name}`)
  const get: GroupMembershipLookup = id => point ? values?.get(id) : directory?.byConversation ? directory.byConversation[id] ?? null : undefined
  return { ...lookup, get, status: (id: number) => get(id) !== undefined ? 'known' as const : lookup.unavailable?.get(`${pluginId}/${name}`)?.get(id) }
}

type DirectoryKey = `groups:${string}/${string}`
export type ConversationQuery = Pick<ConversationTreeQuery,
  'q' | 'source' | 'bucket' | 'profileId' | 'nodeId' | 'project' | 'locale' | 'timeZone' | 'viewedConversationIds' | 'rootsOnly' | 'includeDirectoryMatches' | 'limit'> & {
  scope?: 'independent' | `${DirectoryKey}/${string}`
  groupBy?: 'status' | 'profile' | 'node' | 'project' | 'date' | DirectoryKey
}

type Catalog = Pick<ConversationTreeQueryResult, 'groups' | 'rowsRevision' | 'metadataRevision' | 'nextMetadataOffset'>
type Position = { catalog: Catalog; index: number; after?: string; previous?: Position }

// Keep only cursor history. Fetch another catalog slice only when crossing its last group.
function catalog({ groups, rowsRevision, metadataRevision, nextMetadataOffset }: ConversationTreeQueryResult): Catalog {
  return { groups, rowsRevision, metadataRevision, nextMetadataOffset }
}

const changed = () => new CoreRpcError('conversation_query_rows_changed', 'Conversation results changed', 409)

function cardChanged(root: ConversationTreeRow['root'], live: ConversationSummary) {
  return live.title !== root.title || live.hasGroupMembership !== root.hasGroupMembership || live.pinned !== root.pinned ||
    live.parentConversationId !== root.parentConversationId || (live.ownedBy ?? 'human') !== root.ownedBy ||
    live.tags.length !== root.tags.length || live.tags.some((tag, index) => tag !== root.tags[index])
}

async function readPage(read: (fields: ConversationTreeQuery) => Promise<ConversationTreeQueryResult>, at?: Position) {
  if (at && !at.catalog.groups[at.index]) {
    const { rowsRevision, metadataRevision, nextMetadataOffset } = at.catalog
    if (!metadataRevision || !nextMetadataOffset) throw changed()
    const more = await read({ groupsOnly: true, rowsRevision, metadataRevision, metadataOffset: nextMetadataOffset })
    if (more.metadataRevision !== metadataRevision || !more.groups.length ||
        more.nextMetadataOffset !== undefined && more.nextMetadataOffset <= nextMetadataOffset) throw changed()
    at = { ...at, catalog: catalog(more), index: 0 }
  }
  const reply = await read(at ? { groupKey: at.catalog.groups[at.index]!.key, after: at.after, rowsRevision: at.catalog.rowsRevision } : {})
  const { page } = reply
  at ??= { catalog: catalog(reply), index: 0 }
  if (page?.groupKey !== at.catalog.groups[at.index]?.key) throw changed()
  const next = page?.nextCursor ? { ...at, after: page.nextCursor, previous: at }
    : at.catalog.groups[at.index + 1] || at.catalog.nextMetadataOffset ? { catalog: at.catalog, index: at.index + 1, previous: at } : undefined
  return { rows: page?.rows ?? [], next }
}

/** One server page at a time. Passing undefined suspends discovery and clears the cursor. */
export function useConversationQuery(query: ConversationQuery | undefined, revision?: string | number) {
  const { host, epoch, connected } = useReadEpoch()
  const key = query && JSON.stringify(query)
  const request = useMemo(() => key && connected ? {
    input: { source: 'all', rootsOnly: true, limit: CONVERSATION_TREE_DEFAULT_LIMIT, ...JSON.parse(key) as ConversationQuery, includeOptions: false } as const,
    epoch,
  } : undefined, [host, key, revision, epoch, connected])
  const [cursor, move] = useState<{ request: typeof request; position?: Position; restarted?: boolean }>({ request })
  if (cursor.request !== request) move({ request })
  const { position } = cursor
  const [state, setState] = useState<{ cursor: typeof cursor; rows?: ConversationTreeRow[]; next?: Position; error?: string }>()
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    const read = async (fields: ConversationTreeQuery) => {
      if (!host.queryConversationTrees) throw new Error('Conversation queries are unavailable')
      const reply = await host.queryConversationTrees({ ...request.input, ...fields }, signal)
      signal.throwIfAborted()
      if (typeof request.epoch === 'string' && request.epoch && reply.bootId !== request.epoch ||
          fields.rowsRevision && reply.rowsRevision !== fields.rowsRevision) throw changed()
      // A live update can precede the first subscription while the page is in flight.
      for (const { root } of reply.page?.rows ?? []) {
        const live = host.getConversationSummary(root.id)
        if (live && live.stateChangeSeq > root.stateChangeSeq && cardChanged(root, live)) throw changed()
      }
      return reply
    }
    void readPage(read, position).then(page => {
      if (!signal.aborted) setState({ cursor, ...page })
    }, error => {
      if (signal.aborted) return
      // A snapshot may cancel the shared read without changing this reader's connection ID.
      const stale = error?.name === 'AbortError' || ['conversation_query_rows_changed', 'conversation_query_catalog_changed', 'conversation_query_metadata_changed'].includes(error?.code)
      if (stale && !cursor.restarted) move({ request, restarted: true })
      else setState({ cursor, error: formatErrorMessage(error) || 'Conversation query failed' })
    })
    return () => controller.abort()
  }, [host, request, cursor, position])
  const current = cursor.request === request && state?.cursor === cursor ? state : undefined
  useEffect(() => {
    // This subscription observes SSE only. Retaining every card via summary state would fetch every cold ID again.
    const stops = current?.rows?.map(({ root }) => host.subscribeConversationSummary(root.id, () => {
      const live = host.getConversationSummary(root.id)
      if (!live || live.stateChangeSeq >= root.stateChangeSeq && cardChanged(root, live)) {
        move(active => active === cursor ? { request, position } : active)
      }
    }))
    return () => stops?.forEach(stop => stop())
  }, [host, request, cursor, position, current])
  return { rows: current?.rows, error: current?.error, pending: !!query && !current,
    retry: () => move({ request, position }),
    previous: position?.previous ? () => move({ request, position: position.previous }) : undefined,
    next: current?.next ? () => move({ request, position: current.next }) : undefined }
}
