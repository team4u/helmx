import {
  CONVERSATION_GROUP_MEMBERSHIP_LIMIT, CONVERSATION_TREE_DEFAULT_LIMIT, isPlainObject,
  type ConversationGroupMembership, type ConversationGroupMembershipRequest, type ConversationTreeQuery,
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

/** The host owns paging, live invalidation and recovery for all conversation views. */
export function useConversationQuery(query: ConversationQuery | undefined, revision?: string | number) {
  const { host, epoch, connected } = useReadEpoch()
  const key = query && JSON.stringify(query)
  const input = useMemo(() => key && connected ? {
    source: 'all', rootsOnly: true, limit: CONVERSATION_TREE_DEFAULT_LIMIT, ...JSON.parse(key) as ConversationQuery, includeOptions: false,
  } as const : undefined, [key, revision, epoch, connected])
  const page = host.useConversationPage(input)
  return { ...page, pending: page.pending || !!query && !connected }
}
