/** Run independently with pnpm exec tsx --tsconfig tsconfig.dev.json packages/kernel/test/conversation-list.bench.ts */
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { selectConversationWorkingSet, conversationWorkingSetTargets } from '@helmx/protocol'
import { makeConversationSummary } from '@helmx/test-kit'
import { conversationTreeFixture } from '../src/testing/conversation-tree-source.js'
import { ConversationTreeQueryCache, indexConversationTreeQuery, prepareConversationTreeQuery, readConversationTreeQuery } from '../src/runtime/conversation-tree-query.js'

const redact = (s: string) => s
const bootId = 'bench'
const now = 1_900_000_000_000
const elapsed = (start: number) => +(performance.now() - start).toFixed(2)
for (const [roots, children, active] of [[1000, 1000, 10], [10_000, 20_000, 100], [100_000, 100_000, 500]] as const) {
  const rows = Array.from({ length: roots + children }, (_, i) => makeConversationSummary({
    id: i + 1, createdAt: now + i, updatedAt: now + i, touchedAt: now + (i * 7919) % roots,
    parentConversationId: i < roots ? undefined : i % roots + 1,
    status: i >= roots && i < roots + active ? 'working' : 'idle',
  }))
  const conversations = conversationTreeFixture(rows)
  const snapshot = { conversations, profiles: [], activePlugins: new Set<string>(), redact,
    directories: { directories: new Map(), unavailableDirectories: new Set<string>() } }
  const query = prepareConversationTreeQuery({}, bootId, now)
  const cache = new ConversationTreeQueryCache()
  const context = { bootId, seq: 1, read: conversations.read, redact }
  const build = () => indexConversationTreeQuery(query, snapshot)
  const measure = () => {
    const start = performance.now()
    const index = build()
    cache.get(query, '1')
    cache.set(query.digest, index)
    const first = readConversationTreeQuery({}, query, index, context)
    const firstMs = elapsed(start)
    assert.equal(first.counts.running, active)
    const hot = performance.now()
    for (let i = 0; i < 100; i++) readConversationTreeQuery({}, query, cache.get(query, '1')!, context)
    const hot100Ms = elapsed(hot)
    const working = performance.now()
    const ids = selectConversationWorkingSet({ ordered: conversations.ordered, read: conversations.meta, required: [],
      targets: conversationWorkingSetTargets([]), isActive: conversations.hasActivity, inDefaultGroup: () => true })
    return { firstMs, hot100Ms, workingSetMs: elapsed(working), retained: ids.size, indexBytesEstimate: index.estimatedRowBytes }
  }
  measure()
  const runs = Array.from({ length: 5 }, measure)
  const median = (key: keyof typeof runs[number]) => runs.map(run => run[key]).sort((a, b) => a - b)[2]
  console.log({ roots, children, active, firstMs: median('firstMs'), hot100Ms: median('hot100Ms'), workingSetMs: median('workingSetMs'),
    retained: median('retained'), indexBytesEstimate: median('indexBytesEstimate') })
}
