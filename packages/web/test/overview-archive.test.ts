import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { CONVERSATION_TREE_MAX_QUERY_LENGTH, HelmxError, type ConversationSummary, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { patchOverviewSearchDebounceMs } from '../src/overview/overview-timing.js'
import { actClick, actType, buttonByText, waitForCondition } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { archiveQueryFixture, conv, disposeOverviewTestEnv, dropdownMenuItems, groupDirectoryFixture, openDropdownTrigger, overviewSettle, overviewStore, setOverviewBatchMode, withQueryOverview } from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

const archived = (count: number) => Array.from({ length: count }, (_, i) => conv({
  id: i + 1, profileId: 'assistant', title: `Archive ${i + 1}`, tags: [ARCHIVED_TAG, 'keep'],
}))
const apply = async (store: ReturnType<typeof overviewStore>, params: string) => {
  await act(async () => store.navActions.applyExternalLocation(parseLocationHash(`#/overview?sp.bucket=archived${params}`)))
}
const more = (container: HTMLElement) => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.startsWith('Load more archived'))
const query = (call: RecordedFetchCall) => call.json as ConversationTreeQuery
// Keep real cursor and revision handling while exercising page boundaries with fewer DOM nodes.
const shortPage = (input: ConversationTreeQuery): ConversationTreeQuery => ({ ...input, limit: 4 })
const group = (container: HTMLElement, key: string) => container.querySelector(`[data-group-key="${key}"]`)!
const heading = (container: HTMLElement, key: string) => group(container, key).querySelector<HTMLButtonElement>('.screen-section-toggle')!
const cards = (container: ParentNode) => [...container.querySelectorAll('.overview-card-id')].map(el => el.textContent)
const deleteDialog = () => document.querySelector('[role="alertdialog"]')!

function serverQuery(store: ReturnType<typeof overviewStore>, input: ConversationTreeQuery, conversations: ConversationSummary[]) {
  try { return archiveQueryFixture(store, input, conversations) }
  catch (error) {
    if (!(error instanceof HelmxError)) throw error
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status })
  }
}

test('归档读取分组目录和组内游标，跨页全选、整组取消与批量恢复覆盖尚未加载的匹配根', async () => {
  const roots = archived(5)
  const excluded = conv({ id: 105, profileId: 'coder', tags: [ARCHIVED_TAG] })
  const store = overviewStore({ conversations: [...roots, excluded], primaryTarget: { kind: 'overview' } })
  const requests: ConversationTreeQuery[] = []
  const restored: number[] = []
  await withFetchJson([
    { match: '/api/conversations/query', method: 'POST', respond: (call: RecordedFetchCall) => {
      requests.push(query(call))
      return archiveQueryFixture(store, shortPage(query(call)))
    } },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: (call: RecordedFetchCall) => {
      const id = Number(call.pathname.split('/').at(-1))
      restored.push(id)
      assert.deepEqual(call.json, { tags: ['keep'], expectedStateSeq: roots[id - 1]!.stateChangeSeq })
      return { ...roots[id - 1], tags: ['keep'] }
    } },
  ], () => withQueryOverview(store, async ({ container }) => {
    assert.deepEqual(requests.map(({ bucket, groupsOnly }) => [bucket, groupsOnly]), [['all', true]])
    requests.length = 0
    assert.ok(container.textContent?.includes('Archived6'))
    await apply(store, '&sp.group=profile')
    assert.deepEqual(requests.map(({ groupsOnly, groupKey }) => [groupsOnly, groupKey]), [[true, undefined], [undefined, 'profile:coder']])
    assert.ok(group(container, 'profile:assistant').querySelector('.screen-section-head')?.textContent?.includes('5'))
    assert.deepEqual(cards(container), ['#105'])
    await setOverviewBatchMode(container, true)
    assert.equal(requests.length, 2)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Restore (6)'))
    await actClick(group(container, 'profile:assistant').querySelector('.overview-group-batch-check'))
    assert.ok(buttonByText(container, 'Restore (1)'))
    await setOverviewBatchMode(container, false)
    await actClick(more(container)!)
    assert.equal(requests.at(-1)?.groupKey, 'profile:assistant')
    assert.ok(more(container)?.textContent?.includes('5/6'))
    await apply(store, '&sp.profile=assistant')
    assert.deepEqual(requests.slice(-2).map(({ profileId, groupKey, groupsOnly }) => [profileId, groupKey, groupsOnly]), [
      ['assistant', undefined, true], ['assistant', 'flat', undefined],
    ])
    assert.ok(more(container)?.textContent?.includes('4/5'))
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all')!)
    assert.ok(requests.at(-1)?.selectionOnly)
    assert.equal(cards(container).length, 4)
    await actClick(buttonByText(container, 'Restore (5)'))
    assert.deepEqual(restored.sort((a, b) => a - b), roots.map(c => c.id))
  }))
})

test('归档总览批量恢复后按 ID 撤销冷会话', async () => {
  const [root] = archived(1)
  assert.ok(root)
  let current = root
  const watermark = { bootId: 'undo', seq: 1 }
  const store = overviewStore({ conversations: [], kernelBootId: watermark.bootId, primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  store.sseCursor = watermark
  store.observeConversationSnapshot({ ...watermark, conversationCoverage: 'sparse' }, [])
  let summaryReads = 0
  await withFetchJson({
    'POST /api/conversations/query': (call: RecordedFetchCall) => ({ ...archiveQueryFixture(store, query(call), [current]), ...watermark }),
    'PATCH /api/conversations/1': (call: RecordedFetchCall) => {
      const patch = call.json as { tags: string[]; expectedStateSeq: number }
      assert.equal(patch.expectedStateSeq, current.stateChangeSeq)
      current = { ...current, tags: patch.tags, stateChangeSeq: current.stateChangeSeq + 1 }
      return current
    },
    'GET /api/conversations': (call: RecordedFetchCall) => {
      const params = new URLSearchParams(call.search)
      assert.equal(params.get('withWatermark'), 'true')
      assert.deepEqual(JSON.parse(params.get('conversationIds')!), [1])
      summaryReads++
      return { conversations: [current], watermark }
    },
  }, () => withQueryOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    await actClick(buttonByText(container, 'Restore (1)'))
    assert.deepEqual(current.tags, ['keep'])
    const undo = store.getNotices().find(notice => notice.action)?.action
    assert.ok(undo)
    await act(async () => undo.onAction())
    assert.equal(summaryReads, 1)
    assert.ok(current.tags.includes(ARCHIVED_TAG))
    assert.deepEqual(store.getConversationWorkingSet(), [])
  }))
})

test('切换普通总览筛选时，旧选择在新卡片页返回前不能提交删除', async () => {
  const roots = [conv({ id: 1, profileId: 'assistant' }), conv({ id: 2, profileId: 'coder' })]
  const store = overviewStore({ conversations: roots, primaryTarget: { kind: 'overview', params: { profile: 'assistant' } } })
  const pending = deferred<void>()
  const started = deferred<void>()
  const deleted: unknown[] = []
  await withFetchJson({
    'POST /api/conversations/query': async (call: RecordedFetchCall) => {
      const input = query(call)
      if (input.profileId === 'coder' && input.groupKey) {
        started.resolve()
        await pending.promise
      }
      return archiveQueryFixture(store, input, roots)
    },
    'POST /api/conversations/bulk-delete': (call: RecordedFetchCall) => { deleted.push(call.json); return {} },
  }, () => withQueryOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Delete (1)'))
    await act(async () => store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.profile=coder')))
    await started.promise
    try {
      const remove = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.startsWith('Delete'))
      assert.ok(!remove || remove.disabled)
      await act(async () => { remove?.click() })
      assert.equal(deleteDialog(), null)
      assert.deepEqual(deleted, [])
    } finally {
      await act(async () => pending.resolve())
    }
    assert.deepEqual(cards(container), ['#2'])
  }))
})

test('进行中分组的卡片更新保留空闲组续页和跨页选择', async () => {
  const idle = Array.from({ length: 51 }, (_, index) => conv({ id: index + 1 }))
  const root = conv({ id: 101, status: 'working' })
  const child = conv({ id: 102, parentConversationId: root.id })
  const store = overviewStore({ conversations: [...idle, root, child], primaryTarget: { kind: 'overview' } })
  const requests: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    requests.push(query(call))
    return archiveQueryFixture(store, query(call))
  } }, () => withQueryOverview(store, async ({ container }) => {
    const loadMore = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.startsWith('Load more conversations'))
    assert.ok(loadMore())
    await actClick(loadMore())
    assert.equal(loadMore(), undefined)
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Delete (52)'))
    requests.length = 0
    await act(async () => store.updateLive(live => ({ ...live, seq: live.seq + 1,
      conversations: live.conversations.map(summary => summary.id === child.id ? { ...summary, status: 'working' } : summary),
    })))
    assert.deepEqual(requests.map(input => input.groupKey), [undefined, 'bucket:running'])
    assert.equal(loadMore(), undefined)
    assert.ok(buttonByText(container, 'Delete (52)'))
    await act(async () => store.updateLive(live => ({ ...live, seq: live.seq + 1,
      conversations: [conv({ id: 103, status: 'working' }), ...live.conversations],
    })))
    assert.ok(loadMore())
    assert.ok(buttonByText(container, 'Delete (52)'))
    assert.equal(group(container, 'bucket:idle').querySelector('.overview-group-batch-check')?.getAttribute('aria-pressed'), 'true')
  }))
})

test.each(['sibling', 'selected', 'reordered'])('归档刷新后只复用已重新核实的选择（%s）', async change => {
  const roots = archived(2)
  const store = overviewStore({ conversations: roots, primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  const writes: unknown[] = []
  await withFetchJson({
    'POST /api/conversations/query': (call: RecordedFetchCall) => archiveQueryFixture(store, query(call)),
    'PATCH /api/conversations/2': (call: RecordedFetchCall) => { writes.push(call.json); return { ...roots[1], pinned: true } },
  }, () => withQueryOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await actClick(container.querySelector('.overview-card[data-conversation-id="2"]'))
    await act(async () => store.updateLive(live => ({ ...live, seq: live.seq + 1,
      conversations: live.conversations.map(c => {
        if (c.id === 1) return change === 'reordered' ? { ...c, touchedAt: roots[1]!.touchedAt + 1 } : { ...c, pinned: true }
        return change === 'selected' ? { ...c, stateChangeSeq: c.stateChangeSeq + 1 } : c
      }),
    })))
    if (change === 'reordered') {
      assert.deepEqual(cards(container), ['#1', '#2'])
      assert.ok(buttonByText(container, 'Restore (0)').disabled)
    } else await actClick(buttonByText(container, 'Pin (1)'))
    assert.deepEqual(writes, change === 'sibling' ? [{ pinned: true, expectedStateSeq: roots[1]!.stateChangeSeq }] : [])
  }))
})

test('Shift 补页失败后再次点击相同终点仍从原卡片选取', async () => {
  const store = overviewStore({ conversations: archived(51), primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  let attempts = 0
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    if (query(call).selectionOnly && ++attempts === 1) return Response.json({ error: { code: 'unavailable', message: 'Retry' } }, { status: 503 })
    return archiveQueryFixture(store, query(call))
  } }, () => withQueryOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    const items = container.querySelectorAll('.overview-card')
    await actClick(items[0])
    await actClick(items[9], { shiftKey: true })
    assert.ok(buttonByText(container, 'Restore (1)'))
    await actClick(items[9], { shiftKey: true })
    assert.equal(attempts, 2)
    assert.ok(buttonByText(container, 'Restore (10)'))
  }))
})

test('同一 Hub 的快照取消在途续页后自动恢复目录和后续刷新', async () => {
  const store = overviewStore({ conversations: archived(5), kernelBootId: 'same', primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  const delayed = deferred<Response>()
  let catalogs = 0, pending: AbortSignal | undefined | null
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    if (query(call).after) { pending = call.signal; return delayed.promise }
    if (query(call).groupsOnly) catalogs++
    return archiveQueryFixture(store, shortPage(query(call)))
  } }, () => withQueryOverview(store, async ({ container }) => {
    await actClick(more(container))
    await act(async () => {
      store.requests.resetOnSnapshot({ bootId: 'same', seq: 10 })
      store.updateLive(live => ({ ...live, seq: 10, conversations: archived(6) }))
      delayed.resolve(Response.json({}))
    })
    assert.ok(pending?.aborted)
    assert.ok(more(container)?.textContent?.includes('4/6'))
    await act(async () => store.updateLive(live => ({ ...live, seq: 11, conversations: archived(7) })))
    assert.ok(more(container)?.textContent?.includes('4/7'))
    assert.equal(catalogs, 3)
  }))
})

test('归档滚动跳过折叠组，续页单飞，失败留在原处重试且保留焦点', async () => {
  const conversations = [conv({ id: 1, profileId: 'coder', tags: [ARCHIVED_TAG] }), ...archived(9).map(c => ({ ...c, id: c.id + 1 }))]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'profile' } } })
  const requests: ConversationTreeQuery[] = []
  const observers: Array<() => void> = []
  let failContinuation = true
  vi.stubGlobal('IntersectionObserver', class {
    constructor(scrollIntoView: (entries: Array<{ isIntersecting: boolean }>) => void) {
      observers.push(() => scrollIntoView([{ isIntersecting: true }]))
    }
    observe() {}
    disconnect() {}
  })
  try {
    await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
      const input = query(call)
      requests.push(input)
      if (input.after && failContinuation) {
        failContinuation = false
        return Response.json({ error: { code: 'archive_unavailable', message: '' } }, { status: 503 })
      }
      const response = archiveQueryFixture(store, shortPage(input))
      return { ...response, seq: response.seq + requests.length }
    } }, () => withQueryOverview(store, async ({ container }) => {
      const beforeCollapse = observers.at(-1)!
      await actClick(heading(container, 'profile:assistant'))
      await act(async () => { beforeCollapse(); observers.at(-1)!() })
      assert.deepEqual(requests.map(r => r.groupKey), [undefined, 'profile:assistant', 'profile:coder'])
      assert.deepEqual(cards(container), ['#1'])
      // Reenter with the persisted first group collapsed. Only the other group gets a page.
      await act(async () => store.navActions.applyExternalLocation(parseLocationHash('#/overview')))
      await apply(store, '&sp.group=profile')
      assert.deepEqual(requests.slice(-2).map(r => r.groupKey), [undefined, 'profile:coder'])
      await actClick(heading(container, 'profile:assistant'))
      assert.equal(requests.at(-1)?.groupKey, 'profile:assistant')
      const nextPage = observers.at(-1)!
      const load = more(container)!
      await act(async () => { load.focus(); nextPage(); nextPage() })
      const failed = requests.at(-1)
      assert.ok(failed?.after && container.textContent?.includes('archive_unavailable'))
      assert.ok(document.activeElement === load)
      await act(async () => nextPage())
      assert.ok(requests.at(-1) === failed)
      await actClick(buttonByText(container, 'Retry'))
      assert.deepEqual(requests.at(-1), failed)
      assert.ok(document.activeElement === load)
      assert.ok(more(container)?.textContent?.includes('9/10'))
      await act(async () => observers.at(-1)!())
      assert.ok(requests.at(-1)?.after && requests.at(-1)?.after !== failed.after)
      assert.doesNotMatch(container.textContent ?? '', /Load more archived/)
      assert.ok(container.contains(document.activeElement) && document.activeElement?.matches('.overview-card-open, .overview-view-menu-btn'))
    }))
  } finally { vi.unstubAllGlobals() }
})

test('固定范围归档按日期分组，Shift 和整组选择覆盖未加载的会话，折叠后排除该组', async () => {
  const fixture = groupDirectoryFixture()
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a', group: 'date', bucket: 'archived' }
  const today = new Date().setHours(0, 0, 0, 0)
  const roots = archived(7).map(root => {
    const touchedAt = root.id === 1 ? today - 1 : root.id === 2 ? 1 : today
    return { ...root, status: 'done' as const, unread: true, touchedAt, updatedAt: touchedAt }
  })
  const store = overviewStore({
    ...fixture, primaryTarget: { kind: 'overview', params }, conversations: [...roots, conv({ id: 54, tags: [ARCHIVED_TAG], touchedAt: today, updatedAt: today })],
    pluginDocs: { 'demo:teams/roster': { ...fixture.pluginDocs['demo:teams/roster'], byConversation: Object.fromEntries(roots.map(root => [root.id, 'a'])) } },
  })
  const patches: number[] = []
  await withFetchJson([
    { match: '/api/conversations/query', method: 'POST', respond: (call: RecordedFetchCall) => {
      const input = query(call)
      assert.equal(input.groupBy, 'date')
      assert.equal(input.scope, params.scope)
      assert.ok(input.timeZone)
      return archiveQueryFixture(store, shortPage(input))
    } },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: ({ pathname, json }: RecordedFetchCall) => {
      const id = Number(pathname.split('/').at(-1))
      assert.deepEqual(json, { pinned: true, expectedStateSeq: roots[id - 1]!.stateChangeSeq, expectedScope: params.scope })
      patches.push(id)
      return { ...roots[id - 1], pinned: true }
    } },
  ], () => withQueryOverview(store, async ({ container }) => {
    assert.ok(more(container)?.textContent?.includes('4/7'))
    await actClick(heading(container, 'date:today'))
    await actClick(heading(container, 'date:yesterday'))
    await actClick(heading(container, 'date:today'))
    assert.ok(!cards(container).includes('#3'))
    await setOverviewBatchMode(container, true)
    const selectToday = () => group(container, 'date:today').querySelector('.overview-group-batch-check')
    await actClick(selectToday())
    assert.ok(buttonByText(container, 'Restore (5)'))
    await actClick(selectToday())
    const selectRange = async () => {
      await actClick(group(container, 'date:today').querySelector('.overview-card-open'))
      await actClick(group(container, 'date:earlier').querySelector('.overview-card'), { shiftKey: true })
    }
    await actClick(group(container, 'date:today').querySelector('.overview-card-open'))
    await actClick(buttonByText(container, 'Select all'))
    await actClick(buttonByText(container, 'Clear'))
    await actClick(group(container, 'date:earlier').querySelector('.overview-card'), { shiftKey: true })
    assert.ok(buttonByText(container, 'Restore (1)'))
    await actClick(group(container, 'date:earlier').querySelector('.overview-card'))
    await selectRange()
    assert.ok(buttonByText(container, 'Restore (6)'))
    assert.doesNotMatch(container.querySelector('.overview-batch-bar')!.textContent!, /Mark selected read/)
    await actClick(heading(container, 'date:today'))
    assert.ok(!selectToday() && buttonByText(container, 'Restore (1)'))
    await actClick(buttonByText(container, 'Clear'))
    await actClick(heading(container, 'date:today'))
    await actClick(heading(container, 'date:yesterday'))
    await selectRange()
    await actClick(buttonByText(container, 'Pin (7)'))
    assert.deepEqual(patches.sort((a, b) => a - b), roots.map(root => root.id))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params })
  }))
})

test('归档搜索使用真实子命中与服务端祖先路径，丢弃旧筛选响应并补充实时摘要', async () => {
  const roots = archived(1)
  const parent = conv({ id: 201, parentConversationId: 1, title: 'Child title' })
  const grandchild = conv({ id: 202, parentConversationId: 201, title: 'Unique grandchild', touchedAt: 300_000, updatedAt: 400_000 })
  const store = overviewStore({ conversations: roots, primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  const first = deferred<void>()
  const requests: RecordedFetchCall[] = []
  await withFetchJson({ 'POST /api/conversations/query': async (call: RecordedFetchCall) => {
    requests.push(call)
    const input = query(call)
    const snapshot = archiveQueryFixture(store, input, [...store.getConversationWorkingSet(), parent, grandchild])
    if (input.groupKey && !input.q) await first.promise
    else if (input.q && requests.length === 3) throw new Error('archive unavailable')
    return { ...snapshot, seq: input.q ? 4 : 90 }
  } }, () => withQueryOverview(store, async ({ container }) => {
    assert.equal(requests.length, 2)
    assert.ok(!container.querySelector('.overview-card'))
    await apply(store, '&sp.q=unique')
    assert.ok(requests[1]!.signal?.aborted)
    assert.equal(query(requests[2]!).q, 'unique')
    assert.ok(container.textContent?.includes('archive unavailable'))
    await actClick(buttonByText(container, 'Retry')!)
    await act(async () => { first.resolve() })
    assert.ok(container.textContent?.includes('Matches (1)'))
    assert.deepEqual(cards(container), ['#202'])
    assert.equal(container.querySelector('.overview-card-title')?.textContent, 'Unique grandchild')
    assert.equal(container.querySelector('.conversation-ancestor-path')?.textContent, 'Archive 1 / Child title')
    assert.equal(container.querySelector('.overview-card-sub time')?.getAttribute('datetime'), new Date(grandchild.touchedAt).toISOString())
    await apply(store, '&sp.q=%23202')
    assert.equal(query(requests.at(-1)!).q, '#202')
    const requestsBeforeRename = requests.length
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, title: 'Updated root' } : c) })))
    assert.ok(container.textContent?.includes('Updated root'))
    assert.deepEqual(requests.slice(requestsBeforeRename).map(input => query(input).groupsOnly), [true])
  }))
})

test('同根多处命中分别计数，页面卡片只采用归档查询返回的行，整组仅选真实命中的根', async () => {
  const conversations = [
    ...archived(4), conv({ id: 5, title: 'Release', tags: [ARCHIVED_TAG] }),
    conv({ id: 6, title: 'Release notes', parentConversationId: 1, profileId: 'coder' }),
    conv({ id: 7, title: 'Release time', parentConversationId: 6 }),
  ]
  const localOnly = conv({ id: 8, title: 'Release local', parentConversationId: 1 })
  const store = overviewStore({ conversations: [...conversations, localOnly], primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'profile', q: 'release' } } })
  const pages: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    pages.push(query(call))
    return archiveQueryFixture(store, query(call), conversations)
  } }, () => withQueryOverview(store, async ({ container }) => {
    assert.deepEqual(pages.map(p => p.groupKey), [undefined, 'profile:assistant'])
    assert.ok(container.textContent?.includes('Archived3'))
    assert.equal(container.querySelectorAll('.overview-section').length, 1)
    assert.deepEqual(cards(container), ['#5', '#7', '#6'])
    assert.ok(container.textContent?.includes('Archive 1 / Release notes'))
    await setOverviewBatchMode(container, true)
    await actClick(group(container, 'profile:assistant').querySelector('.overview-group-batch-check'))
    assert.ok(buttonByText(container, 'Restore (1)'))
    assert.equal(container.querySelectorAll('.overview-card-batch-check').length, 1)
  }))
})

test('归档分组目录按版本续读，等量变更后重读，组内页只返回该组', async () => {
  const roots = archived(257).map(root => ({ ...root, cwd: `/work/${root.id}` }))
  const store = overviewStore({ conversations: roots, primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'project' } } })
  const continuation = deferred<void>()
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  const requests: ConversationTreeQuery[] = []
  let server = roots
  await withFetchJson({ 'POST /api/conversations/query': async (call: RecordedFetchCall) => {
    const input = query(call)
    requests.push(input)
    if (requests.length === 2) {
      await continuation.promise
      server = roots.map(root => root.id === 257 ? { ...root, cwd: '/work/renamed', stateChangeSeq: root.stateChangeSeq + 1 } : root)
    }
    try {
      const reply = archiveQueryFixture(store, input, server)
      if (input.groupsOnly) assert.ok(reply.options)
      if (input.groupKey) assert.deepEqual(reply.groups.map(group => group.key), [input.groupKey])
      return { ...reply, seq: requests.length }
    } catch (error) {
      if (!(error instanceof HelmxError)) throw error
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status })
    }
  } }, () => withQueryOverview(store, async ({ container }) => {
    assert.equal(requests.length, 2)
    assert.ok(requests[1]?.metadataOffset && requests[1].metadataRevision)
    assert.ok(!container.querySelector('.overview-section, .overview-card'))
    await act(async () => continuation.resolve())
    assert.deepEqual(requests.map(r => [r.groupsOnly, r.metadataOffset, r.groupKey]), [
      [true, undefined, undefined], [true, 256, undefined], [true, undefined, undefined], [true, 256, undefined],
      [true, 512, undefined], [undefined, undefined, 'project:/work/renamed'],
    ])
    assert.notEqual(requests[1]?.metadataRevision, requests[3]?.metadataRevision)
    assert.deepEqual(cards(container), ['#257'])
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Restore (257)'))
    await actClick(more(container))
    assert.equal(requests.at(-1)?.groupKey, 'project:/work/256')
    assert.ok(buttonByText(container, 'Restore (257)'))
  })).finally(() => height.mockRestore())
})

test('主总览和固定工作台各自取页，刷新事件水位与 Hub 重启保留两侧筛选', async () => {
  const fixture = groupDirectoryFixture()
  const primary = { kind: 'overview', params: { bucket: 'archived', q: 'archive' } } as const
  const split = { kind: 'overview', params: { fixed: '1', scope: 'groups:demo:teams/roster/a', bucket: 'archived', q: '#201' } } as const
  const roots = archived(5)
  const server = [...roots, conv({ id: 201, parentConversationId: 1, title: 'Scoped child' })]
  const retained = roots.slice(1)
  const store = overviewStore({ ...fixture, kernelBootId: 'first', primaryTarget: primary, rightTarget: split, conversations: retained })
  store.observeConversationSnapshot({ bootId: 'first', seq: 6, conversationCoverage: 'sparse' }, retained)
  const requests: Array<{ input: ConversationTreeQuery; bootId: string }> = []
  let staleContinuation = true
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    const input = query(call)
    const result = archiveQueryFixture(store, shortPage(input), server)
    requests.push({ input, bootId: result.bootId })
    const stale = input.after && staleContinuation
    if (stale) staleContinuation = false
    return { ...result, seq: result.bootId === 'first' ? stale ? 8 : input.after ? 10 : 9 : 1 }
  } }, () => withQueryOverview(store, ({ container: main }) => withQueryOverview(store, async ({ container: workbench }) => {
    assert.deepEqual(cards(workbench), ['#201'])
    assert.equal(workbench.querySelector('.conversation-ancestor-path')?.textContent, 'Archive 1')
    assert.equal(store.getConversationSummary(1), undefined)
    assert.equal(store.getConversationSummary(201), undefined)
    assert.ok(requests.filter(r => r.input.q === '#201').every(r => r.input.scope === split.params.scope))
    assert.ok(!cards(main).includes('#201'))
    const firstCard = main.querySelector<HTMLButtonElement>('.overview-card-open')!
    await act(async () => firstCard.focus())
    await actClick(more(main))
    assert.match(main.textContent ?? '', /conversation_query_stale_page/)
    assert.ok(firstCard.isConnected && document.activeElement === firstCard)
    await actClick(buttonByText(main, 'Retry'))
    assert.ok(!more(main) && firstCard.isConnected && document.activeElement === firstCard)
    assert.equal(requests.at(-1)?.input.after, requests.at(-2)?.input.after)
    assert.deepEqual(cards(workbench), ['#201'])
    await act(async () => store.setKernelBootId('second'))
    const restarted = requests.filter(r => r.bootId === 'second')
    assert.equal(restarted.length, 4)
    assert.ok(restarted.every(r => !r.input.after))
    assert.deepEqual(store.getPrimaryTarget(), primary)
    assert.deepEqual(store.getRightTarget(), split)
    assert.deepEqual(cards(workbench), ['#201'])
    assert.ok(more(main)?.textContent?.includes('4/5'))
  }, true)))
})


test.each([false, true])('归档全选只纳入服务端直接命中的根，删除前复核版本（变更 %s）', async changed => {
  const [first, second] = archived(2).map(root => ({ ...root, title: `Release ${root.id}` }))
  const child = conv({ id: 3, title: 'Release child', parentConversationId: 1 })
  const store = overviewStore({ conversations: [first!, second!, child], primaryTarget: { kind: 'overview', params: { bucket: 'archived', q: 'release' } } })
  let server = [{ ...first!, title: 'Renamed' }, second!, child]
  const requests: ConversationTreeQuery[] = []
  const deletes: unknown[] = []
  await withFetchJson({
    'POST /api/conversations/query': (call: RecordedFetchCall) => {
      const input = query(call)
      requests.push(input)
      return serverQuery(store, input, server)
    },
    'POST /api/conversations/bulk-delete': ({ json }: RecordedFetchCall) => {
      deletes.push(json)
      return { deleted: [2], failures: [] }
    },
  }, () => withQueryOverview(store, async ({ container }) => {
    assert.deepEqual(cards(container), ['#2', '#3'])
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    assert.ok(buttonByText(container, 'Restore (1)'))
    assert.equal(requests.length, 2)
    const version = requests[1]?.rowsRevision
    assert.ok(version)
    await actClick(buttonByText(container, 'Delete (1)'))
    if (changed) server = [first!, { ...second!, title: 'Renamed' }, child]
    await actClick(buttonByText(deleteDialog(), /^Delete$/))
    assert.equal(requests[2]?.groupsOnly, true)
    assert.equal(requests[2]?.rowsRevision, version)
    assert.deepEqual(deletes, changed ? [] : [{ ids: [2], expectedArchived: true, expectedSubtrees: [{ id: 2, revision: 'empty' }] }])
    if (changed) {
      assert.deepEqual(cards(container), ['#1', '#3'])
      assert.ok(buttonByText(container, 'Delete (0)')?.disabled)
      assert.match(store.getNotices().at(-1)?.title ?? '', /Archive results changed/)
    }
  }))
})

test.each(['snapshot', 'delete', 'live'] as const)('同 boot 冷页处理 %s 的缺失证据', async evidence => {
  const [cold, retained] = archived(2)
  const bootId = 'same-boot'
  const store = overviewStore({ kernelBootId: bootId, conversations: [retained!],
    primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  store.observeConversationSnapshot({ bootId, seq: 1 }, [cold!, retained!])
  const release = deferred<void>()
  let server = [cold!, retained!]
  let requested = 0
  await withFetchJson({ 'POST /api/conversations/query': async (call: RecordedFetchCall) => {
    const reply = archiveQueryFixture(store, query(call), server)
    if (++requested === 2) {
      await release.promise
      return { ...reply, seq: 2 }
    }
    return { ...reply, seq: requested === 1 ? 2 : 3 }
  } }, () => withQueryOverview(store, async ({ container }) => {
    assert.equal(requested, 2)
    await act(async () => {
      if (evidence === 'snapshot') store.observeConversationSnapshot({ bootId, seq: 3 }, [retained!])
      if (evidence === 'delete') store.observeConversationDeletion(cold!.id, 3)
      if (evidence !== 'live') server = [retained!]
      store.updateLive(prev => ({ ...prev, seq: 3 }))
      release.resolve()
    })
    assert.deepEqual(cards(container), evidence === 'live' ? ['#2', '#1'] : ['#2'])
    assert.equal(requested, evidence === 'live' ? 2 : 4)
  }))
})

test.each([false, true])('等量跨组换位校验成员版本，持续变化转为手动重试（持续 %s）', async churn => {
  const roots = archived(2).map(root => ({ ...root, cwd: root.id === 1 ? '/work/a' : '/work/b' }))
  const swapped = roots.map(root => ({ ...root, cwd: root.id === 1 ? '/work/b' : '/work/a' }))
  const store = overviewStore({ conversations: roots, primaryTarget: { kind: 'overview', params: { bucket: 'archived', group: 'project' } } })
  let server = roots
  let flipContinuation = churn
  const requests: ConversationTreeQuery[] = []
  let intersect: () => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(onIntersect: (entries: Array<{ isIntersecting: boolean }>) => void) {
      intersect = () => onIntersect([{ isIntersecting: true }])
    }
    observe() {}
    disconnect() {}
  })
  try {
    await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
      const input = query(call)
      const last = requests.at(-1)
      requests.push(input)
      if (flipContinuation && input.groupKey && last?.groupKey) server = server === roots ? swapped : roots
      return serverQuery(store, input, server)
    } }, () => withQueryOverview(store, async ({ container }) => {
      assert.deepEqual(cards(container), ['#2'])
      if (!churn) server = swapped
      await act(async () => intersect())
      assert.deepEqual(requests.map(input => input.groupKey ?? 'catalog'), [
        'catalog', 'project:/work/b', 'project:/work/a', 'catalog', 'project:/work/a',
      ])
      if (churn) {
        // The first group loaded successfully on the retry. The next automatic continuation still shares its retry budget.
        await act(async () => intersect())
        assert.equal(requests.length, 6)
        assert.ok(buttonByText(container, 'Retry'))
        flipContinuation = false
        await actClick(buttonByText(container, 'Retry'))
      }
      await actClick(more(container))
      assert.deepEqual(cards(container), ['#2', '#1'])
      assert.deepEqual(cards(group(container, 'project:/work/a')), server === swapped ? ['#2'] : ['#1'])
      assert.deepEqual(cards(group(container, 'project:/work/b')), server === swapped ? ['#1'] : ['#2'])
      assert.ok(!more(container))
    }))
  } finally { vi.unstubAllGlobals() }
})

test('归档子命中跨过旧游标时，重读后每个命中仍有入口', async () => {
  const root = archived(1)[0]!
  const children = Array.from({ length: 5 }, (_, i) => conv({ id: i + 2, parentConversationId: root.id, title: 'Release child' }))
  const store = overviewStore({ conversations: [root, ...children], primaryTarget: { kind: 'overview', params: { bucket: 'archived', q: 'release' } } })
  let server = [root, ...children]
  const requests: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    const input = query(call)
    requests.push(input)
    return serverQuery(store, shortPage(input), server)
  } }, () => withQueryOverview(store, async ({ container }) => {
    assert.equal(cards(container).length, 4)
    assert.ok(!cards(container).includes('#2'))
    server = server.map(conv => conv.id === 2 ? { ...conv, status: 'error' } : conv)
    await actClick(more(container))
    assert.ok(requests[2]?.after && requests[2].rowsRevision)
    assert.equal(requests[2]?.rowsRevision, requests[1]?.rowsRevision)
    assert.notEqual(requests[4]?.rowsRevision, requests[2]?.rowsRevision)
    assert.equal(cards(container)[0], '#2')
    await actClick(more(container))
    assert.equal(new Set(cards(container)).size, 5)
    assert.ok(!more(container))
  }))
})

test.each(['Restore', 'Pin'] as const)('归档批选 %s 在变更后拒绝向冷根发送写入', async action => {
  const root = { ...archived(1)[0]!, title: 'Release root' }
  const child = conv({ id: 3, parentConversationId: root.id, title: 'Release child' })
  const store = overviewStore({ primaryTarget: { kind: 'overview', params: { bucket: 'archived', q: 'release' } } })
  let server = [root, child]
  let patches = 0
  const requests: ConversationTreeQuery[] = []
  await withFetchJson([
    { match: '/api/conversations/query', method: 'POST', respond: (call: RecordedFetchCall) => {
      const input = query(call)
      requests.push(input)
      return serverQuery(store, input, server)
    } },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: () => { patches++; return root } },
  ], () => withQueryOverview(store, async ({ container }) => {
    assert.deepEqual(cards(container), ['#1', '#3'])
    assert.equal(store.getConversationSummary(root.id), undefined)
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    const button = buttonByText(container, `${action} (1)`)
    assert.ok(button)
    server = [{ ...root, title: 'Renamed' }, child]
    await actClick(button)
    assert.equal(requests[2]?.groupsOnly, true)
    assert.equal(requests[2]?.rowsRevision, requests[1]?.rowsRevision)
    assert.equal(patches, 0)
    assert.deepEqual(cards(container), ['#3'])
    assert.match(store.getNotices().at(-1)?.title ?? '', /Archive results changed/)
  }))
})

test('批选补页里的冷根收到删除事件后拒绝较早的验真响应', async () => {
  const roots = archived(5)
  const bootId = 'sparse-boot'
  const store = overviewStore({ kernelBootId: bootId, primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  store.observeConversationSnapshot({ bootId, seq: 1, conversationCoverage: 'sparse' }, [])
  let server = roots
  let seq = 2
  let patches = 0
  const validating = deferred<void>()
  const release = deferred<void>()
  await withFetchJson([
    { match: '/api/conversations/query', method: 'POST', respond: async (call: RecordedFetchCall) => {
      const input = query(call)
      const result = { ...archiveQueryFixture(store, shortPage(input), server), seq }
      if (input.groupsOnly && input.rowsRevision) {
        validating.resolve()
        await release.promise
      }
      return result
    } },
    { match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: () => { patches++; return roots[0] } },
  ], () => withQueryOverview(store, async ({ container }) => {
    assert.ok(!cards(container).includes('#1'))
    await setOverviewBatchMode(container, true)
    await actClick(buttonByText(container, 'Select all'))
    await actClick(buttonByText(container, 'Restore (5)'))
    await validating.promise
    await act(async () => {
      server = roots.slice(1)
      store.observeConversationDeletion(1, ++seq)
      store.updateLive(prev => ({ ...prev, seq }))
      release.resolve()
    })
    assert.equal(patches, 0)
    assert.ok(buttonByText(container, 'Restore (0)')?.disabled)
    assert.match(store.getNotices().at(-1)?.title ?? '', /Archive results changed/)
  }))
})

test('冷归档根的单条删除确认显示 HTTP 返回的级联数量', async () => {
  const root = archived(1)[0]!
  const child = conv({ id: 2, parentConversationId: root.id })
  const store = overviewStore({ primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => archiveQueryFixture(store, query(call), [root, child]) },
    () => withQueryOverview(store, async ({ container }) => {
      await openDropdownTrigger(container.querySelector<HTMLButtonElement>('.overview-card-actions button')!)
      await overviewSettle()
      await actClick(dropdownMenuItems().find(item => item.textContent?.trim() === 'Delete')!)
      assert.match(deleteDialog().textContent ?? '', /Cascade deletes 1 derived sub-conversation/)
      assert.equal(store.getConversationSummary(root.id), undefined)
    }))
})

test.each(['all', 'archived'])('固定范围冷子命中打开工作台使用服务端根，已知父链优先（%s）', async bucket => {
  const fixture = groupDirectoryFixture()
  const [root, outside] = bucket === 'archived' ? archived(2) : [conv({ id: 1 }), conv({ id: 2 })]
  const middle = conv({ id: 4, parentConversationId: root!.id })
  const child = conv({ id: 3, parentConversationId: middle.id })
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a', ...(bucket === 'archived' && { bucket }), q: '#3' }
  const kernelBootId = 'sparse-boot'
  const store = overviewStore({ ...fixture, kernelBootId, primaryTarget: { kind: 'overview', params } })
  store.observeConversationSnapshot({ bootId: kernelBootId, seq: 1, conversationCoverage: 'sparse' }, [])
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => ({
    ...archiveQueryFixture(store, query(call), [root!, outside!, child, middle]), seq: 2,
  }) },
    () => withQueryOverview(store, async ({ container }) => {
      await waitForCondition(() => cards(container).includes('#3'))
      assert.deepEqual(cards(container), ['#3'])
      assert.equal(container.querySelector('.conversation-ancestor-path')?.textContent, `${root!.title} / ${middle.title}`)
      assert.equal(store.getConversationSummary(root!.id), undefined)
      assert.equal(store.getConversationSummary(child.id), undefined)
      const open = async () => {
        await openDropdownTrigger(container.querySelector<HTMLButtonElement>('.overview-card-actions button')!)
        await overviewSettle()
        await actClick(dropdownMenuItems().find(item => item.textContent?.includes('Open in workbench'))!)
        await waitForCondition(() => dropdownMenuItems().length === 0)
      }
      await open()
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 3 })
      await act(async () => {
        store.navActions.closeRightStage()
        store.updateLive(prev => ({ ...prev, conversations: [child] }))
      })
      await open()
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 3 })
      await act(async () => {
        store.navActions.closeRightStage()
        store.updateLive(prev => ({ ...prev, conversations: [root!, outside!, { ...child, parentConversationId: outside!.id }] }))
      })
      await open()
      assert.equal(store.getRightTarget(), null)
      assert.match(store.getNotices().at(-1)?.title ?? '', /scope changed/)
    }))
})

test('归档搜索输入和深链共用长度上限，截断保留完整字符', async () => {
  const root = archived(1)[0]!
  const store = overviewStore({ conversations: [root], primaryTarget: { kind: 'overview' } })
  const requests: ConversationTreeQuery[] = []
  const limit = CONVERSATION_TREE_MAX_QUERY_LENGTH
  const prefix = 'x'.repeat(limit - 1)
  patchOverviewSearchDebounceMs(0)
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    const input = query(call)
    requests.push(input)
    return archiveQueryFixture(store, input)
  } }, () => withQueryOverview(store, async ({ container }) => {
    await apply(store, `&sp.q=${encodeURIComponent(`${prefix}🙂extra`)}`)
    const input = container.querySelector<HTMLInputElement>('.overview-search-box input')!
    assert.equal(input.value, prefix)
    assert.equal(requests.find(request => request.bucket === 'archived')?.q, prefix)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived', q: prefix } })
    const expandingCase = 'İ'.repeat(limit)
    await actType(input, `${expandingCase}extra`)
    await waitForCondition(() => requests.at(-1)?.q === expandingCase)
    assert.equal(input.value, expandingCase)
    assert.ok(requests.every(request => (request.q?.length ?? 0) <= limit))
  }))
})
