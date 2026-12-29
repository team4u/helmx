import type { ConversationTreeQuery } from '@helmx/protocol'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { archiveQueryFixture } from './overview-harness.js'

export function sidebarQueryFixture(store: HelmxExternalStore, input: ConversationTreeQuery, conversations = store.getConversationWorkingSet()) {
  if (!input.recentQuiet) return archiveQueryFixture(store, input, conversations)
  const { recentQuiet: _, ...filters } = input
  const query = { ...filters, bucket: 'quiet', rootsOnly: true, includeOptions: false, limit: 100 } as const
  let reply = archiveQueryFixture(store, query, conversations)
  const first = reply
  const quiet = []
  while (reply.page) {
    quiet.push(...reply.page.rows.filter(row => !row.root.pinned && row.tracking !== 'open'))
    if (!reply.page.nextCursor) break
    reply = archiveQueryFixture(store, { ...query, groupKey: reply.page.groupKey, after: reply.page.nextCursor }, conversations)
  }
  const rows = quiet.sort((a, b) => b.root.updatedAt - a.root.updatedAt || b.root.createdAt - a.root.createdAt || b.root.id - a.root.id).slice(0, input.limit ?? 8)
  const groupKey = 'bucket:quiet'
  return { ...first, groups: rows.length ? [{ key: groupKey, kind: 'bucket' as const, count: rows.length }] : [],
    page: rows.length ? { groupKey, startIndex: 0, rows } : null }
}
