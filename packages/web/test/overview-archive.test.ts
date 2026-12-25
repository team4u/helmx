import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { actClick, buttonByText } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { archiveListFixture, conv, disposeOverviewTestEnv, overviewStore, setOverviewBatchMode, withOverview } from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

const archived = (count: number) => Array.from({ length: count }, (_, i) => conv({
  id: i + 1, profileId: 'assistant', title: `Archive ${i + 1}`, tags: [ARCHIVED_TAG, 'keep'],
}))
const apply = async (store: ReturnType<typeof overviewStore>, params: string) => {
  await act(async () => store.navActions.applyExternalLocation(parseLocationHash(`#/overview?sp.bucket=archived${params}`)))
}
const more = (container: HTMLElement) => buttonByText(container, /^Load more archived/)

test('归档按需取页，受限候选窗口继续游标，分组计数和全选恢复覆盖尚未加载的匹配根', async () => {
  const roots = archived(101)
  const excluded = conv({ id: 105, profileId: 'coder', tags: [ARCHIVED_TAG] })
  const store = overviewStore({ conversations: [...roots, excluded], primaryTarget: { kind: 'overview' } })
  const pages: URLSearchParams[] = []
  const restored: number[] = []
  await withFetchJson([
    { match: '/api/conversations', method: 'GET', respond: (call: RecordedFetchCall) => {
      pages.push(new URLSearchParams(call.search))
      return archiveListFixture(store.getConversations(), call.search)
    } },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: (call: RecordedFetchCall) => {
      const id = Number(call.pathname.split('/').at(-1))
      restored.push(id)
      assert.deepEqual(call.json, { tags: ['keep'] })
      return { ...roots[id - 1], tags: ['keep'] }
    } },
  ], () => withOverview(store, async ({ container }) => {
    assert.equal(pages.length, 0)
    assert.ok(container.textContent?.includes('Archived102'))
    await apply(store, '&sp.group=profile')
    assert.deepEqual(pages.map(p => Object.fromEntries(p)), [{ tag: ARCHIVED_TAG, level: 'top', ownedBy: 'human', sort: 'createdAt', limit: '50' }])
    assert.ok(more(container)?.textContent?.includes('50/102'))
    assert.ok(container.querySelector('[data-group-key="profile:assistant"] .screen-section-head')?.textContent?.includes('101'))
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Restore (102)'))
    await actClick(container.querySelector<HTMLButtonElement>('[data-group-key="profile:assistant"] .screen-section-toggle')!)
    assert.ok(buttonByText(container, 'Restore (1)'))
    await setOverviewBatchMode(container, false)
    await actClick(more(container)!)
    assert.equal(pages[1]?.get('cursor'), '50')
    assert.ok(more(container)?.textContent?.includes('100/102'))
    await apply(store, '&sp.profile=assistant')
    assert.equal(JSON.parse(pages[2]!.get('conversationIds')!).length, 100)
    assert.ok(more(container)?.textContent?.includes('50/101'))
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all')!)
    assert.ok(buttonByText(container, 'Restore (101)'))
    await actClick(more(container)!)
    assert.equal(pages[3]?.get('cursor'), '50')
    await actClick(more(container)!)
    assert.equal(pages[4]?.get('conversationIds'), '[1]')
    assert.ok(!pages[4]?.has('cursor') && !container.textContent?.includes('Load more archived'))
    await actClick(buttonByText(container, 'Restore (101)')!)
    assert.deepEqual(restored.sort((a, b) => a - b), roots.map(c => c.id))
  }))
})

test('归档搜索命中末页未标记的孙会话，拒绝迟到页面，加载失败可重试并复用实时摘要', async () => {
  const roots = archived(120)
  const store = overviewStore({ conversations: [...roots, conv({ id: 201, parentConversationId: 1, title: 'Child title' }),
    conv({ id: 202, parentConversationId: 201, title: 'Unique grandchild' })], primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  const first = deferred<void>()
  const requests: RecordedFetchCall[] = []
  await withFetchJson({ 'GET /api/conversations': async (call: RecordedFetchCall) => {
    requests.push(call)
    if (requests.length === 1) await first.promise
    else if (requests.length === 2) throw new Error('archive unavailable')
    return archiveListFixture(store.getConversations(), call.search)
  } }, () => withOverview(store, async ({ container }) => {
    assert.equal(requests.length, 1)
    assert.ok(!container.querySelector('.overview-card'))
    await apply(store, '&sp.q=unique')
    assert.ok(requests[0]!.signal?.aborted)
    assert.equal(new URLSearchParams(requests[1]!.search).get('conversationIds'), '[1]')
    assert.ok(container.textContent?.includes('archive unavailable'))
    await actClick(buttonByText(container, 'Retry')!)
    await act(async () => { first.resolve() })
    assert.ok(container.textContent?.includes('1 of 120 archived conversations'))
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    await actClick(container.querySelector<HTMLButtonElement>('.overview-chip-more')!)
    assert.ok(container.textContent?.includes('Child title'))
    await apply(store, '&sp.q=%23202')
    const requestsBeforeRename = requests.length
    assert.equal(new URLSearchParams(requests.at(-1)!.search).get('conversationIds'), '[1]')
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, title: 'Updated root' } : c) })))
    assert.ok(container.textContent?.includes('Updated root'))
    assert.equal(requests.length, requestsBeforeRename)
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, tags: [] } : c) })))
    assert.ok(container.textContent?.includes('0 of 119 archived conversations') && !container.querySelector('.overview-card'))
  }))
})
