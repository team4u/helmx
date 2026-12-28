import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { actClick, buttonByText } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { archiveListFixture, conv, disposeOverviewTestEnv, groupDirectoryFixture, overviewStore, setOverviewBatchMode, withOverview } from './helpers/overview-harness.js'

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

test('归档滚动续页只召回一次，折叠停止预取，失败后可以手动重试', async () => {
  const conversations = [conv({ id: 1, profileId: 'coder', tags: [ARCHIVED_TAG] }), ...archived(100).map(c => ({ ...c, id: c.id + 1 }))]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'profile' } } })
  const requests: Array<string | null> = []
  const observers: Array<() => void> = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(scrollIntoView: (entries: Array<{ isIntersecting: boolean }>) => void) {
      observers.push(() => scrollIntoView([{ isIntersecting: true }]))
    }
    observe() {}
    disconnect() {}
  })
  try {
    await withFetchJson({ 'GET /api/conversations': (call: RecordedFetchCall) => {
      requests.push(new URLSearchParams(call.search).get('cursor'))
      if (requests.length === 2) return Response.json({ error: { code: 'archive_unavailable', message: '' } }, { status: 503 })
      return archiveListFixture(conversations, call.search)
    } }, () => withOverview(store, async ({ container }) => {
      const group = container.querySelector('[data-group-key="profile:assistant"] .screen-section-toggle')!
      const beforeCollapse = observers.at(-1)!
      await actClick(group)
      await act(async () => beforeCollapse())
      assert.deepEqual(requests, [null])
      await actClick(group)
      const nextPage = observers.at(-1)!
      await act(async () => { nextPage(); nextPage() })
      assert.deepEqual(requests, [null, '50'])
      assert.ok(container.textContent?.includes('archive_unavailable'))
      await act(async () => nextPage())
      assert.deepEqual(requests, [null, '50'])
      await actClick(buttonByText(container, 'Retry'))
      assert.deepEqual(requests, [null, '50', '50'])
      await act(async () => observers.at(-1)!())
      assert.deepEqual(requests, [null, '50', '50', '100'])
      assert.doesNotMatch(container.textContent ?? '', /Load more archived/)
    }))
  } finally { vi.unstubAllGlobals() }
})

test('固定范围归档按日期分组，Shift 和整组选择覆盖未加载的整组，折叠后排除该组', async () => {
  const fixture = groupDirectoryFixture()
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a', group: 'date', bucket: 'archived' }
  const today = new Date().setHours(0, 0, 0, 0)
  const roots = archived(52).map(root => ({ ...root, status: 'done' as const, unread: true,
    updatedAt: root.id === 52 ? today : root.id <= 2 ? today - 1 : root.updatedAt,
  }))
  const store = overviewStore({
    ...fixture, primaryTarget: { kind: 'overview', params }, conversations: [...roots, conv({ id: 53, tags: [ARCHIVED_TAG] })],
    pluginDocs: { 'demo:teams/roster': { ...fixture.pluginDocs['demo:teams/roster'], byConversation: Object.fromEntries(roots.map(root => [root.id, 'a'])) } },
  })
  const patches: number[] = []
  await withFetchJson([
    { match: '/api/conversations', method: 'GET', respond: (call: RecordedFetchCall) => archiveListFixture(store.getConversations(), call.search) },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: ({ pathname, json }: RecordedFetchCall) => {
      const id = Number(pathname.split('/').at(-1))
      assert.deepEqual(json, { pinned: true, expectedStateSeq: roots[id - 1]!.stateChangeSeq })
      patches.push(id)
      return { ...roots[id - 1], pinned: true }
    } },
  ], () => withOverview(store, async ({ container }) => {
    assert.ok(more(container)?.textContent?.includes('50/52'))
    await setOverviewBatchMode(container, true)
    const yesterday = container.querySelector('[data-group-key="date:yesterday"]')!
    assert.ok(!yesterday.querySelector('.overview-card'))
    const group = () => yesterday.querySelector('.overview-group-batch-check')
    await actClick(group())
    assert.ok(buttonByText(container, 'Restore (2)'))
    await actClick(group())
    const selectRange = async () => {
      await actClick(container.querySelector('[data-group-key="date:today"] .overview-card-open'))
      await actClick(container.querySelector('[data-group-key="date:earlier"] .overview-card'), { shiftKey: true })
    }
    await actClick(container.querySelector('[data-group-key="date:today"] .overview-card-open'))
    await actClick(buttonByText(container, 'Select all'))
    await actClick(buttonByText(container, 'Clear'))
    await actClick(container.querySelector('[data-group-key="date:earlier"] .overview-card'), { shiftKey: true })
    assert.ok(buttonByText(container, 'Restore (1)'))
    await actClick(container.querySelector('[data-group-key="date:earlier"] .overview-card'))
    await selectRange()
    assert.ok(buttonByText(container, 'Restore (4)'))
    assert.doesNotMatch(container.querySelector('.overview-batch-bar')!.textContent!, /Mark selected read/)
    await actClick(yesterday.querySelector('.screen-section-toggle'))
    assert.ok(!group() && buttonByText(container, 'Restore (2)'))
    await actClick(buttonByText(container, 'Exit'))
    await setOverviewBatchMode(container, true)
    await selectRange()
    assert.ok(buttonByText(container, 'Pin (2)'))
    await actClick(yesterday.querySelector('.screen-section-toggle'))
    await actClick(group())
    await actClick(buttonByText(container, 'Pin (4)'))
    assert.deepEqual(patches.sort((a, b) => a - b), [1, 2, 51, 52])
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params })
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
    assert.ok(container.textContent?.includes('Matches (1)'))
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.equal(container.querySelector('.overview-card-title')?.textContent, 'Unique grandchild')
    assert.equal(container.querySelector('.overview-card-sub')?.textContent, 'Archive 1 / Child title')
    await apply(store, '&sp.q=%23202')
    const requestsBeforeRename = requests.length
    assert.equal(new URLSearchParams(requests.at(-1)!.search).get('conversationIds'), '[1]')
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, title: 'Updated root' } : c) })))
    assert.ok(container.textContent?.includes('Updated root'))
    assert.equal(requests.length, requestsBeforeRename)
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, tags: [] } : c) })))
    assert.ok(container.textContent?.includes('Matches (0)') && !container.querySelector('.overview-card'))
  }))
})

test('归档同一根多处命中按实际会话分组计数，根只请求一次，批量恢复排除仅子会话命中的树', async () => {
  const conversations = [
    ...archived(4), conv({ id: 5, title: 'Release', tags: [ARCHIVED_TAG] }),
    conv({ id: 6, title: 'Release notes', parentConversationId: 1, profileId: 'coder' }),
    conv({ id: 7, title: 'Release time', parentConversationId: 6 }),
  ]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'profile', q: 'release' } } })
  const pages: string[] = []
  await withFetchJson({ 'GET /api/conversations': (call: RecordedFetchCall) => {
    pages.push(call.search)
    return archiveListFixture(conversations, call.search)
  } }, () => withOverview(store, async ({ container }) => {
    assert.deepEqual(pages.map(p => new URLSearchParams(p).get('conversationIds')), ['[5,1]'])
    assert.ok(container.textContent?.includes('Archived3'))
    const group = container.querySelector('[data-group-key="profile:assistant"]')!
    assert.equal(container.querySelectorAll('.overview-section').length, 1)
    assert.deepEqual([...container.querySelectorAll('.overview-card-id')].map(el => el.textContent).sort(), ['#5', '#6', '#7'])
    assert.ok(container.textContent?.includes('Archive 1 / Release notes'))
    await setOverviewBatchMode(container, true)
    await actClick(group.querySelector('.overview-group-batch-check'))
    assert.ok(buttonByText(container, 'Restore (1)'))
    assert.equal(container.querySelectorAll('.overview-card-batch-check').length, 1)
  }))
})
