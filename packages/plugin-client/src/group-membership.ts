import { CONVERSATION_GROUP_MEMBERSHIP_LIMIT, isPlainObject, type ConversationGroupMembership, type ConversationGroupMembershipRequest, type ConversationTreeRow } from '@helmx/protocol/browser'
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

export function useDirectoryMembership(pluginId: string | undefined, name: string | undefined, directory: GroupMembershipDirectory | undefined, ids: readonly number[]) {
  const host = usePluginClientHost()
  const epoch = useSyncExternalStore<string | boolean | null>(host.subscribeGroupMemberships ?? host.subscribeAuthenticated,
    host.getGroupMembershipEpoch ?? host.getAuthenticated, host.getGroupMembershipEpoch ?? host.getAuthenticated)
  const read = useMemo<GroupMembershipRead>(() => (input, signal) => {
    if (!host.readGroupMemberships) return Promise.reject(new Error('Group membership reads are unavailable'))
    return host.readGroupMemberships(input, signal)
  }, [host, epoch, directory])
  const point = directory?.membership === 'session'
  const lookup = useGroupMembershipBatch(point && pluginId && name ? [{ pluginId, name, revision: directory?.revision }] : [], ids, read, epoch !== null && epoch !== false)
  const values = lookup.values?.get(`${pluginId}/${name}`)
  const get: GroupMembershipLookup = id => point ? values?.get(id) : directory?.byConversation ? directory.byConversation[id] ?? null : undefined
  return { ...lookup, get, status: (id: number) => get(id) !== undefined ? 'known' as const : lookup.unavailable?.get(`${pluginId}/${name}`)?.get(id) }
}

type GroupPagePosition = { groupKey: string; after?: string; rowsRevision: string; following: readonly string[] }

/** Read a single page from the server's scoped conversation query. */
export function useGroupMemberPage(pluginId: string | undefined, doc: string | undefined, groupId: string | undefined, revision?: number, nodeId?: string) {
  const host = usePluginClientHost()
  const epoch = useSyncExternalStore<string | boolean | null>(host.subscribeGroupMemberships ?? host.subscribeAuthenticated,
    host.getGroupMembershipEpoch ?? host.getAuthenticated, host.getGroupMembershipEpoch ?? host.getAuthenticated)
  const key = pluginId && doc && groupId ? `groups:${pluginId}/${doc}` as const : undefined
  const scope = key ? `${key}/${groupId}` : undefined
  const request = useMemo(() => key && scope && epoch !== null && epoch !== false ? { key, scope, revision, epoch, nodeId } : undefined, [key, scope, revision, epoch, nodeId])
  const [cursor, setCursor] = useState<{ request: typeof request; pages: (GroupPagePosition | undefined)[] }>()
  const pages = cursor?.request === request ? cursor?.pages : undefined
  const position = pages?.at(-1)
  const [state, setState] = useState<{ request: typeof request; position?: GroupPagePosition; rows?: ConversationTreeRow[]; next?: GroupPagePosition; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const run = async () => {
      if (!host.queryConversationTrees) throw new Error('Scoped conversation reads are unavailable')
      const result = await host.queryConversationTrees({ scope: request.scope, groupBy: request.key, nodeId: request.nodeId,
        groupKey: position?.groupKey, after: position?.after, rowsRevision: position?.rowsRevision,
        rootsOnly: true, source: 'all', includeOptions: false, limit: 50 }, controller.signal)
      if (request.epoch && typeof request.epoch === 'string' && result.bootId !== request.epoch) throw new Error('Conversation query belongs to an earlier connection')
      const page = result.page
      const following = position?.following ?? result.groups.slice(1).map(group => group.key)
      const next = page?.nextCursor ? { groupKey: page.groupKey, after: page.nextCursor, rowsRevision: result.rowsRevision, following }
        : following[0] ? { groupKey: following[0], rowsRevision: result.rowsRevision, following: following.slice(1) } : undefined
      if (!controller.signal.aborted) setState({ request, position, rows: page?.rows ?? [], next })
    }
    void run().catch(error => {
      if (!controller.signal.aborted) setState({ request, position, error: formatErrorMessage(error) })
    })
    return () => controller.abort()
  }, [host, request, position, attempt])
  const current = request && state?.request === request && state.position === position ? state : undefined
  return { rows: current?.rows, error: current?.error, pending: !!scope && !current,
    retry: () => { setCursor(undefined); setState(undefined); setAttempt(n => n + 1) }, previous: pages && pages.length > 1
      ? () => setCursor({ request, pages: pages.slice(0, -1) }) : undefined,
    next: current?.next ? () => setCursor({ request, pages: [...(pages ?? [undefined]), current.next] }) : undefined }
}
