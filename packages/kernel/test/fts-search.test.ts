import assert from 'node:assert/strict'
import { test } from 'vitest'
import { MAX_SEARCH_CONVERSATION_IDS, type ConversationSearchOptions } from '@helmx/protocol'
import { openTestStore } from './helpers/runtime-fixture.js'

test('FTS page size does not cap a single conversation and hasMore tracks the next eligible hit', async (t) => {
  const { store } = await openTestStore(t, { prefix: 'helmx-fts-pages-' })
  for (let entryId = 1; entryId <= 25; entryId += 1) store.indexFts(1, entryId, 'deploy 部署', `deploy 部署 step ${entryId}`)
  for (const q of ['deploy', '部署', 'deploy 部署']) {
    const scope = { conversationId: 1 }
    const all = await store.search(q, { ...scope, limit: 50 })
    assert.equal(all.hits.length, 25)
    assert.equal(all.hasMore, false)
    assert.ok(all.hits.every(({ entryId }) => Number.isSafeInteger(entryId)))
    const pages = await Promise.all([0, 10, 20, 25].map((offset) => store.search(q, { ...scope, offset, limit: 10 })))
    assert.deepEqual(pages.flatMap(({ hits }) => hits), all.hits)
    assert.deepEqual(pages.map(({ hasMore }) => hasMore), [true, true, false, false])
    const lastCapped = await store.search(q, { ...scope, maxPerConversation: 3, offset: 2, limit: 1 })
    assert.deepEqual(lastCapped, { hits: all.hits.slice(2, 3), hasMore: false })
  }
})

test('FTS filters the ID set before ranking, conversation quotas, offset and hasMore', async (t) => {
  const { store } = await openTestStore(t, { prefix: 'helmx-fts-ids-' })
  for (const id of [1, 2, 3, 4, 5]) {
    for (let entryId = 1; entryId <= 4; entryId++) store.indexFts(id, entryId, 'deploy 部署', 'deploy 部署')
  }
  const large = Array.from({ length: MAX_SEARCH_CONVERSATION_IDS }, (_, i) => i + 10)
  large[large.length - 1] = 1
  for (const q of ['deploy', '部署', 'deploy 部署']) {
    const scope = { conversationIds: [1, 3, 1, 99] }
    const all = await store.search(q, scope)
    assert.deepEqual(all.hits.map(h => [h.conversationId, h.entryId]), [[3, 4], [3, 3], [1, 4], [1, 3]])
    const pages = await Promise.all([0, 1, 2].map(offset => store.search(q, { ...scope, maxPerConversation: 1, limit: 1, offset })))
    assert.deepEqual(pages.flatMap(p => p.hits), [all.hits[0], all.hits[2]])
    assert.deepEqual(pages.map(p => p.hasMore), [true, false, false])
    assert.deepEqual(await store.search(q, { conversationIds: [] }), { hits: [], hasMore: false })
    assert.deepEqual(await store.search(q, { conversationIds: large }), { hits: all.hits.slice(2), hasMore: false })
  }
})

test('FTS deduplicates titles and applies conversation quotas before paginating', async (t) => {
  const { store } = await openTestStore(t, { prefix: 'helmx-fts-titles-' })
  for (let entryId = 1; entryId <= 24; entryId += 1) {
    store.indexFts(1, entryId, 'deploy 部署', `title only ${entryId}`)
    store.indexFts(2, entryId, 'deploy 部署', `no match ${entryId}`)
  }
  store.indexFts(2, 25, 'deploy 部署', 'deploy 部署 evidence A')
  store.indexFts(2, 26, 'deploy 部署', 'deploy 部署 evidence B')
  store.indexFts(3, 1, 'third', 'deploy 部署 evidence C')
  for (const q of ['deploy', '部署']) {
    for (const options of [{}, { maxPerConversation: 1 }] satisfies ConversationSearchOptions[]) {
      const all = await store.search(q, { ...options, limit: 100 })
      assert.equal(all.hits.length, options.maxPerConversation === 1 ? 3 : 4)
      assert.deepEqual(all.hits.filter((hit) => hit.entryId === undefined).map((hit) => hit.conversationId), [1])
      const pages = await Promise.all(all.hits.map((_, offset) => store.search(q, { ...options, limit: 1, offset })))
      assert.deepEqual(pages.flatMap(({ hits }) => hits), all.hits)
      assert.ok(pages.slice(0, -1).every(({ hasMore }) => hasMore))
      assert.equal(pages.at(-1)?.hasMore, false)
    }
  }
})
