import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, createElement, useLayoutEffect } from 'react'
import { afterEach, test, vi } from 'vitest'
import { CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { parseOverviewFilterParams } from '../src/overview/overview-model.js'
import { OVERVIEW_HOT_ROW_BUDGET } from '../src/overview/overview-window.js'
import { usePagedOverview } from '../src/overview/use-paged-overview.js'
import { actClick, actEvent, actKey, buttonByText, makeRect, waitForCondition } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { archiveQueryFixture, conv, disposeOverviewTestEnv, groupDirectoryFixture, overviewStore, setOverviewBatchMode, withQueryOverview } from './helpers/overview-harness.js'

// Each profile fills the hot window, so loading the second evicts the first.
const TOTAL = 2 * OVERVIEW_HOT_ROW_BUDGET
const pages = TOTAL / CONVERSATION_TREE_DEFAULT_LIMIT
const t = createWebTranslator('en')

afterEach(disposeOverviewTestEnv)

test('项目归档总览跨角色翻页只保留有界卡片，回读和批选不影响计数', async () => {
  const bucket = 'archived'
  const scope = 'groups:demo:teams/roster/a'
  const fixture = groupDirectoryFixture()
  let roots = Array.from({ length: TOTAL }, (_, index) => conv({ id: index + 1,
    profileId: index % 2 ? 'assistant' : 'coder', tags: [ARCHIVED_TAG],
    title: `Cold #${index + 1}`, quiet: true, status: 'working', unread: true,
  }))
  const store = overviewStore({ ...fixture, conversations: [], pluginDocs: {
    'demo:teams/roster': { ...fixture.pluginDocs['demo:teams/roster'], byConversation: Object.fromEntries(roots.map(root => [root.id, 'a'])) },
  } })
  const input: Parameters<typeof usePagedOverview>[0] = {
    filters: parseOverviewFilterParams({ bucket, group: 'profile' }), enabled: true, scope,
    active: true, collapsed: new Set(), locale: 'en', t, profiles: store.getProfilesSlice().profiles,
    background: new Map(), viewed: new Set(),
  }
  let current: ReturnType<typeof usePagedOverview>
  let peak = 0
  function Probe() {
    const model = usePagedOverview(input)
    useLayoutEffect(() => { current = model; peak = Math.max(peak, model.cards.length) })
    return null
  }
  const requests: ConversationTreeQuery[] = []
  const visited = new Set<string>()
  const { withStoreRoot } = await import('./helpers/host-store.js')
  await withFetchJson({ 'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
    const query = json as ConversationTreeQuery
    assert.equal(query.scope, scope)
    requests.push(query)
    const reply = archiveQueryFixture(store, query, roots)
    if (reply.page) visited.add(`${reply.page.groupKey}:${reply.page.startIndex}`)
    return reply
  } }, () => withStoreRoot(store, createElement(Probe), async () => {
    assert.equal(current.counts[bucket], TOTAL)
    for (let page = 0; current.hasMore && page < pages; page++) {
      const group = current.sections.find(section => section.key === current.nextKey)!
      const slot = group.slots.at(-1)
      await act(async () => {
        if (slot?.id !== undefined) {
          const position = { groupKey: slot.groupKey, index: slot.index, id: slot.id }
          current.onWindowChange({ visible: [position], pinned: [], anchor: { ...position, offset: 10 } })
        }
        current.load()
      })
      assert.equal(current.counts[bucket], TOTAL)
    }
    assert.equal(current.hasMore, false)
    assert.equal(current.loadedCount, TOTAL)
    assert.equal(peak, OVERVIEW_HOT_ROW_BUDGET)
    assert.equal(visited.size, pages)
    assert.equal(store.getConversationWorkingSet().length, 0)
    const slot = current.sections[0]!.slots[CONVERSATION_TREE_DEFAULT_LIMIT + 1]!
    assert.equal(slot.card, undefined)
    assert.ok(slot.id !== undefined)
    const position = { groupKey: slot.groupKey, index: slot.index, id: slot.id }
    await act(async () => current.onWindowChange({ visible: [position], pinned: [], anchor: { ...position, offset: 10 } }))
    assert.equal(current.sections[0]!.slots[slot.index]?.card?.root.id, slot.id)
    assert.ok(requests.at(-1)?.after)
    assert.equal(current.loadedCount, TOTAL)
    assert.equal(peak, OVERVIEW_HOT_ROW_BUDGET)
    assert.equal(store.getConversationSummary(slot.id), undefined)

    const group = current.sections[0]!
    const evicted = group.slots[2 * CONVERSATION_TREE_DEFAULT_LIMIT + 1]!
    assert.ok(!evicted.card)
    const loaded = current.selection.groups.get(group.key)!.roots
    assert.ok(!loaded.some(row => row.root.id === evicted.id))
    assert.partialDeepStrictEqual(loaded[0]?.root, { status: 'working', unread: true, quiet: true })
    const signal = new AbortController().signal
    const start = requests.length
    const choices = await current.selection.readRemaining([group.key], signal)
    const selected = choices.get(group.key)!.find(item => item.root.id === evicted.id)!
    assert.ok(selected)
    assert.ok(requests.slice(start).every(query => query.selectionOnly))
    assert.ok(requests.slice(start).some(query => query.after))
    assert.equal(current.sections[0]!.slots[evicted.index]?.card, undefined)
    // A second confirmation in a split view must not join a preflight started before the rename.
    const before = requests.length
    const earlier = current.selection.verifySelection(signal, [selected])
    roots = roots.map(root => root.id === selected.root.id ? { ...root, title: 'Updated cold root', stateChangeSeq: root.stateChangeSeq + 1 } : root)
    const later = current.selection.verifySelection(signal, [selected])
    await Promise.all([earlier, assert.rejects(later, { code: 'conversation_query_rows_changed' })])
    assert.equal(requests.length - before, 2)
  }))
})

function simulateOverviewLayout() {
  const style = document.createElement('style')
  style.textContent = '.screen-host-body { overflow-y: auto; }'
  document.head.append(style)
  const scroller = (node: HTMLElement) => node.closest<HTMLElement>('.screen-host-body')
  const originalRect = HTMLElement.prototype.getBoundingClientRect
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(450)
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat(this.querySelector<HTMLElement>('.helmx-virtual-rows')?.style.height ?? '450')
  })
  const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    const heading = this.querySelector('.overview-section') ? 42 : 0
    return heading + (this.querySelector('[data-section="bucket:running"]') || this.querySelector('[data-group-key="bucket:running"]') ? 145 : 90)
  })
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.overview-sections, .helmx-virtual-rows')) return makeRect({ width: 400, top: -(scroller(this)?.scrollTop ?? 0) })
    if (this.matches('.screen-host-body')) return makeRect({ width: 400, height: 450 })
    return originalRect.call(this)
  })
  return () => { height.mockRestore(); scrollHeight.mockRestore(); rowHeight.mockRestore(); rect.mockRestore(); style.remove() }
}

test('回读冷页保持高度和焦点，跨回收页批选，状态更新与重新分组恢复会话锚点', async () => {
  const count = 450
  let server = Array.from({ length: count }, (_, index) => conv({ id: index + 1, profileId: 'assistant' }))
  const store = overviewStore({ conversations: [], primaryTarget: { kind: 'overview' } })
  const requests: ConversationTreeQuery[] = []
  const restoreLayout = simulateOverviewLayout()
  let intersect: () => void
  let renameOnRead = false
  vi.stubGlobal('IntersectionObserver', class {
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) { intersect = () => notify([{ isIntersecting: true }]) }
    observe() {}
    disconnect() {}
  })
  try {
    await withFetchJson({
      'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
        const input = json as ConversationTreeQuery
        requests.push(input)
        if (renameOnRead && !input.groupsOnly) {
          renameOnRead = false
          server = server.map(root => root.id === 450 ? { ...root, title: 'Renamed during keyboard navigation', stateChangeSeq: root.stateChangeSeq + 1 } : root)
        }
        return archiveQueryFixture(store, input, server)
      },
    }, () => withQueryOverview(store, async ({ container }) => {
      const scroller = container.querySelector<HTMLElement>('.screen-host-body')!
      const queryCard = (id: number) => container.querySelector<HTMLButtonElement>(`[data-conversation-id="${id}"] .overview-card-open`)
      const cardOffset = (id: number) => Number.parseFloat(queryCard(id)!.closest<HTMLElement>('[data-virtual-index]')!.style.top)
      const scroll = async (top: number) => {
        scroller.scrollTop = top
        await actEvent(scroller, new Event('scroll'))
      }
      for (let page = 1; page < 9; page++) {
        await act(async () => intersect())
        await scroll(Math.max(0, scroller.scrollHeight - 450))
        if (page === 2) await act(async () => queryCard(303)!.focus({ preventScroll: true }))
      }
      assert.doesNotMatch(container.textContent ?? '', /Load more conversations/)
      assert.match(container.querySelector('.screen-subtitle')?.textContent ?? '', /450 conversation groups/)
      assert.equal(requests.filter(query => !query.groupsOnly).length, 9)
      assert.ok(queryCard(1) && !queryCard(350))

      await setOverviewBatchMode(container, true)
      await act(async () => queryCard(1)!.focus())
      const previous = requests.length
      renameOnRead = true
      await actKey(document.activeElement, 'Home')
      await waitForCondition(() => document.activeElement === queryCard(450))
      assert.ok(requests.slice(previous).some(query => query.groupsOnly))
      assert.match(queryCard(450)!.textContent!, /Renamed during keyboard navigation/)
      await actClick(queryCard(450))
      assert.match(container.querySelector('.overview-batch-bar')?.textContent ?? '', /1 selected/)
      await actKey(document.activeElement, 'End')
      await waitForCondition(() => document.activeElement === queryCard(1))
      await actClick(queryCard(1), { shiftKey: true })
      assert.match(container.querySelector('.overview-batch-bar')?.textContent ?? '', /^450 selected/)
      await scroll(0)
      const groupToggle = () => container.querySelector('.overview-group-batch-check')
      await waitForCondition(() => !!groupToggle())
      if (groupToggle()?.getAttribute('aria-pressed') !== 'true') await actClick(groupToggle())
      await waitForCondition(() => groupToggle()?.getAttribute('aria-pressed') === 'true')
      await actClick(groupToggle())
      assert.match(container.querySelector('.overview-batch-bar')?.textContent ?? '', /^0 selected/)
      await actClick(groupToggle())
      assert.match(container.querySelector('.overview-batch-bar')?.textContent ?? '', /^450 selected/)
      await actClick(buttonByText(container, 'Exit'))

      const anchorId = 150
      await scroll(27_000 + 42 + 17)
      await waitForCondition(() => !!queryCard(anchorId))
      assert.equal(scroller.scrollTop - cardOffset(anchorId), 17)
      const beforeUpdate = requests.length
      await act(async () => {
        server = server.map(root => root.id === 450 ? { ...root, status: 'working', stateChangeSeq: root.stateChangeSeq + 1 } : root)
        store.updateLive(live => ({ ...live, seq: live.seq + 1, conversations: [server.at(-1)!] }))
      })
      assert.ok(requests.slice(beforeUpdate).some(query => query.anchorRowId === anchorId))
      await waitForCondition(() => !!queryCard(anchorId) && scroller.scrollTop - cardOffset(anchorId) === 17)
      assert.match(container.querySelector('.screen-subtitle')?.textContent ?? '', /450 conversation groups/)

      const beforeRegroup = requests.length
      await act(async () => store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.group=profile')))
      assert.ok(requests.slice(beforeRegroup).some(query => query.groupBy === 'profile' && query.anchorRowId === anchorId),
        JSON.stringify(requests.slice(beforeRegroup).map(({ groupKey, groupBy, anchorRowId }) => ({ groupKey, groupBy, anchorRowId }))))
      await waitForCondition(() => !!queryCard(anchorId) && scroller.scrollTop - cardOffset(anchorId) === 17)
      const higher = scroller.scrollTop - 27 * 90
      const beforeRead = requests.length
      await scroll(higher)
      assert.ok(requests.slice(beforeRead).some(query => query.before))
      assert.equal(scroller.scrollTop, higher)
      assert.ok(queryCard(177))

    }))
  } finally {
    restoreLayout()
    vi.unstubAllGlobals()
  }
})
