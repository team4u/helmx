/**
 * 会话总览（#/overview）批量操作、卡片菜单动作、新话题下拉、搜索防抖、分节折叠与 CAS/内联审批交互测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { resolveTopicDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { OVERVIEW_BATCH_PATCH_CONCURRENCY, clearErrorBatchNotice, markConversationsRead, resolveErrorJumpTarget, resolveUnreadFinalResultTarget } from '../src/overview/overview-actions-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { patchOverviewSearchDebounceMs, resetOverviewSearchDebounceMs } from '../src/overview/overview-timing.js'
import { actClick, actKey, actType, buttonByText, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeAsk, makeConversationDetail } from './helpers/fixtures.js'
import { batchScenarioStore, cardById, closeOverviewPreview, conv, disposeOverviewTestEnv, dropdownMenuItems, groupDirectoryFixture, installConversationMutationStub, openDropdownTrigger, openOverviewFilters, overviewPreview, overviewScenarioStore, overviewSettle, overviewStore, runAct, setOverviewBatchMode, withArchiveOverview, withOverview } from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

const batchBarBtn = (scope: ParentNode, match: string | RegExp) => {
  const bar = scope.querySelector('.overview-batch-bar')
  return bar ? buttonByText(bar, match) : undefined
}
const enterBatchSelectAll = async (c: HTMLElement) => {
  await setOverviewBatchMode(c, true)
  await actClick(batchBarBtn(c, 'Select all')!)
}
async function withBatchScenario(fn: (container: HTMLElement, store: ReturnType<typeof batchScenarioStore>, stub: ReturnType<typeof installConversationMutationStub>) => Promise<void>) {
  const stub = installConversationMutationStub()
  try {
    const store = batchScenarioStore()
    await withOverview(store, ({ container }) => fn(container, store, stub))
  } finally { stub.restore() }
}

test('静默执行和活跃子会话保留旧未读，批量已读仅提交当前已完成的根', async () => {
  const running = { status: 'working' as const, quiet: true as const, runStartedAt: Date.now() - 20_000, doing: 'Private step' }
  const conversations = [
    conv({ id: 1, ...running, unread: true }),
    conv({ id: 2, status: 'done', unread: true }), conv({ id: 20, parentConversationId: 2, ...running }),
    conv({ id: 3, status: 'done', unread: true, stateChangeSeq: 23 }),
    conv({ id: 4, status: 'done', unread: true }), conv({ id: 40, parentConversationId: 4, status: 'blocked' }),
  ]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview' },
    conversationLives: { 1: { conversationId: 1, text: 'Private response', thinking: '', tools: [], updatedAt: Date.now() } } })
  await withFetchJson({ 'PATCH /api/conversations/3': () => ({ ...store.getConversationSummary(3), unread: false }) }, async stub => {
    await withOverview(store, async ({ container }) => {
      for (const id of [1, 2]) {
        const card = cardById(container, id)!
        assert.ok(card.querySelector('.status-dot-working') && card.querySelector('.overview-card-sub-time'))
        assert.ok(!card.querySelector('.conv-activity-line, .overview-card-progress-slot, .overview-unread-mark-btn'))
        assert.doesNotMatch(card.textContent!, /Private/)
      }
      assert.ok(cardById(container, 4)?.querySelector('.status-dot-blocked'))
      assert.equal(container.querySelectorAll('.overview-unread-mark-btn').length, 1)
      assert.equal(container.querySelector('.overview-mark-all-read-btn')?.textContent, 'Mark all read (1)')
      await enterBatchSelectAll(container)
      await actClick(batchBarBtn(container, 'Mark selected read (1)'))
      assert.deepEqual(stub.calls.map(call => [call.pathname, call.json]), [['/api/conversations/3', { unread: false, expectedStateSeq: 23 }]])
      await runAct(() => store.updateLive(state => ({ ...state, conversations: state.conversations.map(c =>
        c.id === 1 ? { ...c, status: 'done', stateChangeSeq: c.stateChangeSeq + 1 } : c.id === 20 ? { ...c, status: 'idle' } : c) })))
      for (const id of [1, 2]) assert.ok(cardById(container, id)?.querySelector('.overview-unread-mark-btn'))
    })
  })
})

test('ConversationOverview 批量模式：文本选区守卫、选卡/退出、批量归档、批量删除确认与筛选边界裁切', async () => {
  const store = batchScenarioStore()
  await withOverview(store, async ({ container }) => {
    assert.ok(container.querySelector('.overview-batch-bar') === null && container.querySelector('[data-overview-action="batch"]') === null)
    assert.equal(container.querySelector('.overview-automation-partition .overview-card-id')?.textContent, '#4')
    assert.ok(container.querySelector('.overview-section:not(.overview-automation-partition) .overview-card'))
    const card = cardById(container, 1)!
    const range = document.createRange()
    range.selectNodeContents(card.querySelector('.overview-card-title')!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    try {
      await actClick(card)
      assert.ok(!overviewPreview())
    } finally { selection.removeAllRanges() }
    await setOverviewBatchMode(container, true)
    assert.ok(container.querySelector('.overview-automation-partition'))

    const batchBar = container.querySelector('.overview-batch-bar')!
    const screenContainer = container.querySelector('.screen-host-body[data-screen-host="true"] .screen-container')!
    const batchWrap = screenContainer.querySelector(':scope > .overview-batch-bar-wrap')!
    assert.ok(screenContainer.querySelector(':scope > .overview-sections, :scope > .overview-grid') !== null && container.querySelector('.overview-scroll') === null && batchBar.parentElement === batchWrap)

    const cards = [...container.querySelectorAll<HTMLElement>('.overview-card')]
    assert.ok(cards.length === 3 && cards.every((c) => c.querySelector('.overview-card-batch-check') !== null))
    const checkDisabled = (id: number) => cardById(container, id)?.querySelector<HTMLInputElement>('[role="checkbox"], input[type="checkbox"]')?.disabled
    assert.deepEqual([checkDisabled(1), checkDisabled(4)], [false, false])

    await actClick(cardById(container, 1)!)
    assert.ok(cardById(container, 1)?.classList.contains('is-selected') && store.getNavSlice().activeModal === null)
    await actClick(cardById(container, 1)!)
    assert.equal(cardById(container, 1)?.classList.contains('is-selected'), false)

    await actClick(cardById(container, 4))
    assert.ok(cardById(container, 4)?.classList.contains('is-selected') && !overviewPreview())

    await actClick(batchBarBtn(container, 'Exit')!)
    assert.ok(container.querySelector('.overview-batch-bar') === null && container.querySelector('.overview-card-batch-check') === null)
    await actClick(cardById(container, 1)!)
    assert.equal(overviewPreview()?.querySelector('.text-muted.mono')?.textContent, '#1')
    assert.equal(store.getPrimaryTarget().kind, 'overview')
    await closeOverviewPreview()
    await runAct(() => store.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } }))
    assert.ok(!container.querySelector('.overview-automation-partition') && container.querySelector('.overview-empty')?.textContent?.includes('No conversations match'))
  })

  await withBatchScenario(async (container, store, stub) => {
    await enterBatchSelectAll(container)
    for (const id of [1, 2, 4]) assert.ok(cardById(container, id)?.classList.contains('is-selected'))
    assert.ok(container.textContent?.includes('3 selected'))
    await actClick(batchBarBtn(container, 'Archive (2)')!)
    await overviewSettle()
    assert.deepEqual(stub.patches.map((p) => p.id).sort(), [1, 2])
    assert.ok(stub.patches.every((p) => p.tags?.includes(ARCHIVED_TAG)) && store.getNotices().some((n) => n.title === 'Archived 2 conversations') && container.querySelector('.overview-batch-bar') === null)
  })

  await withBatchScenario(async (container, store, stub) => {
    await enterBatchSelectAll(container)
    const deleteBtn = batchBarBtn(container, /^Delete/)!
    await actClick(deleteBtn); await overviewSettle()
    const dialog = document.querySelector('[role="alertdialog"]')!
    assert.ok(dialog.textContent?.includes('Delete 3 selected conversations?'))
    await actClick(buttonByText(dialog, 'Cancel')!); await overviewSettle()
    assert.deepEqual([stub.deletes, stub.bulkDeletes], [[], []])

    await actClick(deleteBtn); await overviewSettle()
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^Delete$/)!); await overviewSettle()
    assert.deepEqual([stub.bulkDeletes, stub.deletes], [[[1, 2, 4]], []])
    assert.ok(store.getNotices().some((n) => n.level === 'success' && n.title === 'Deleted 3 conversations') && container.querySelector('.overview-batch-bar') === null)
  })

  await withBatchScenario(async (container, store, stub) => {
    await enterBatchSelectAll(container)
    await actClick(batchBarBtn(container, 'Delete (3)')!)
    assert.ok(document.querySelector('[role="alertdialog"]') !== null)
    await runAct(() => store.actions.setScreenParams({ profile: 'coder' }, {})); await overviewSettle()
    assert.ok(container.textContent?.includes('1 selected') && document.querySelector('[role="alertdialog"]') === null && cardById(container, 2)?.classList.contains('is-selected'))
    const archiveBtn = batchBarBtn(container, /^Archive/)!
    assert.equal(archiveBtn.textContent, 'Archive (1)')
    await actClick(archiveBtn); await overviewSettle()
    assert.deepEqual(stub.patches.map((p) => p.id), [2])
  })
})

test('总览卡片菜单置顶后独立显示，取消置顶后回到进行中', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [
    conv({ id: 1, status: 'working' }), conv({ id: 2, status: 'done', unread: true }),
  ] })
  await withFetchJson({ 'PATCH /api/conversations/1': ({ json }: RecordedFetchCall) => {
    const updated = { ...store.getConversationSummary(1)!, pinned: (json as { pinned: boolean }).pinned }
    store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? updated : c) }))
    return updated
  } }, () => withOverview(store, async ({ container }) => {
    for (const [action, groups] of [['Pin', ['pinned', 'bucket:unread_done']], ['Unpin', ['bucket:unread_done', 'bucket:running']]] as const) {
      await openDropdownTrigger(cardById(container, 1)!.querySelector<HTMLButtonElement>('.overview-card-actions button[aria-haspopup="menu"]')!)
      await actClick(dropdownMenuItems().find(item => item.textContent?.trim() === action)!)
      await overviewSettle()
      assert.deepEqual([...container.querySelectorAll('[data-group-key]')].map(el => el.getAttribute('data-group-key')), groups)
      assert.equal(container.querySelectorAll('.overview-card').length, 2)
      assert.equal(cardById(container, 1)?.closest('[data-group-key]')?.getAttribute('data-group-key'), action === 'Pin' ? 'pinned' : 'bucket:running')
    }
  }))
})

test('总览跨分组 Shift 选中卡片、标题与复选框，批量置顶与已读按根会话版本提交', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview', params: { source: 'all' } }, conversations: [
    conv({ id: 1, status: 'done', unread: true, stateChangeSeq: 11 }),
    conv({ id: 2, stateChangeSeq: 12 }), conv({ id: 3, pinned: true, stateChangeSeq: 13 }),
    conv({ id: 4, ownedBy: 'helmx', status: 'working' }), conv({ id: 5, ownedBy: 'helmx' }),
  ] })
  await withFetchJson([{ match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: ({ pathname, json }: RecordedFetchCall) => {
    const id = Number(pathname.split('/').at(-1))
    const current = store.getConversationSummary(id)!
    const { expectedStateSeq, ...patch } = json as { expectedStateSeq: number; pinned?: boolean; unread?: boolean }
    assert.equal(expectedStateSeq, current.stateChangeSeq)
    const updated = { ...current, ...patch, stateChangeSeq: current.stateChangeSeq + 1 }
    store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === id ? updated : c) }))
    return updated
  } }], stub => withOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    const group = () => container.querySelector('[data-group-key="bucket:idle"] .overview-group-batch-check')!
    await actClick(group())
    assert.equal(group().getAttribute('aria-label'), 'Deselect group Idle')
    assert.ok(batchBarBtn(container, 'Archive (1)'))
    await actClick(group())
    assert.ok(container.textContent?.includes('0 selected'))
    await actClick(cardById(container, 3))
    await actClick(cardById(container, 2)!.querySelector('.overview-card-open'), { shiftKey: true })
    assert.ok(container.textContent?.includes('3 selected'))
    await actClick(cardById(container, 5)!.querySelector('[role="checkbox"]'), { shiftKey: true })
    assert.ok(container.textContent?.includes('4 selected') && !cardById(container, 4)?.classList.contains('is-selected'))
    await actClick(batchBarBtn(container, 'Pin (2)'))
    assert.deepEqual(stub.calls.map(call => call.json), [{ pinned: true, expectedStateSeq: 11 }, { pinned: true, expectedStateSeq: 12 }])
    assert.equal(container.querySelectorAll('.overview-card-pin').length, 3)
    assert.ok(!container.querySelector('.overview-batch-bar'))
    await enterBatchSelectAll(container)
    await actClick(batchBarBtn(container, 'Mark selected read (1)'))
    assert.deepEqual(stub.calls[2]?.json, { unread: false, expectedStateSeq: 12 })
    assert.ok(!store.getConversationSummary(1)?.unread)
    await enterBatchSelectAll(container)
    await actClick(batchBarBtn(container, 'Unpin (3)'))
    assert.equal(container.querySelectorAll('.overview-card-pin').length, 0)
    assert.equal(stub.calls.length, 6)
    assert.ok(stub.calls.slice(3).every(call => (call.json as { pinned: boolean }).pinned === false))
  }))
})

test.each([
  { verb: '标为已读', failureOnly: false, title: '部分会话标为已读失败', level: 'warning' },
  { verb: '标为已读', failureOnly: true, title: '标为已读失败', level: 'error' },
  { verb: '置顶', failureOnly: false, title: '部分会话置顶状态更新失败', level: 'warning' },
])('总览批量$verb 保留失败选择并报告一次实际结果（全部失败 $failureOnly）', async ({ verb, failureOnly, title, level }) => {
  const store = overviewStore({ locale: 'zh-CN', primaryTarget: { kind: 'overview' }, conversations: [conv({ id: 1, status: 'done', unread: true }), conv({ id: 2, status: 'done', unread: true })] })
  await withFetchJson([{ match: /^\/api\/conversations\/(1|2)$/, method: 'PATCH', respond: ({ pathname }: RecordedFetchCall) =>
    failureOnly || pathname.endsWith('/2') ? jsonOk({ error: { code: 'conflict', message: '会话已更新' } }, 409) : conv({ id: 1 }),
  }], () => withOverview(store, async ({ container }) => {
    await setOverviewBatchMode(container, true)
    await actClick(batchBarBtn(container, '全选'))
    await actClick(batchBarBtn(container, `${verb} (2)`))
    assert.deepEqual(store.getNotices().map(n => [n.level, n.title]), [[level, title]])
    assert.match(store.getNotices()[0]!.body ?? '', /会话已更新/)
    assert.ok(cardById(container, 2)?.classList.contains('is-selected'))
  }))
})

test('部分取消置顶失败只保留失败项，重试不会把成功项重新置顶', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview' }, conversations: [1, 2].map(id => conv({ id, pinned: true })) })
  const requests: number[] = []
  await withFetchJson([{ match: /^\/api\/conversations\/\d+$/, method: 'PATCH', respond: ({ pathname, json }: RecordedFetchCall) => {
    const id = Number(pathname.split('/').at(-1))
    requests.push(id)
    assert.equal((json as { pinned: boolean }).pinned, false)
    if (id === 1 && requests.length <= 2) return jsonOk({ error: { code: 'conflict', message: 'Busy' } }, 409)
    store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === id ? { ...c, pinned: false } : c) }))
    return store.getConversationSummary(id)
  } }], () => withOverview(store, async ({ container }) => {
    await enterBatchSelectAll(container)
    await actClick(batchBarBtn(container, 'Unpin (2)'))
    assert.ok(!cardById(container, 2)?.classList.contains('is-selected'))
    await actClick(batchBarBtn(container, 'Unpin (1)'))
    assert.deepEqual(requests, [2, 1, 1])
  }))
})

test.each([false, true])('项目分组全部已读携带该分组和页面范围（固定范围 %s）', async fixed => {
  const fixture = groupDirectoryFixture()
  const group = 'groups:demo:teams/roster'
  const linkedScope = `${group}/a`
  const scope = fixed ? 'groups:demo:areas/roster/a' : undefined
  const team = fixture.uiContributions[0]!
  const area = { ...team, pluginId: 'demo:areas', spec: { ...team.spec, target: 'screen:demo:areas/list' } }
  const store = overviewStore({
    plugins: [...fixture.plugins, { ...fixture.plugins[0]!, id: area.pluginId }], uiContributions: [...fixture.uiContributions, area],
    pluginDocs: { ...fixture.pluginDocs, 'demo:areas/roster': fixture.pluginDocs['demo:teams/roster'] },
    conversations: [conv({ id: 1, status: 'done', unread: true }), conv({ id: 2, status: 'done', unread: true })],
    primaryTarget: { kind: 'overview', params: { group, ...(scope && { fixed: '1', scope }) } },
  })
  const writes: unknown[] = []
  await withFetchJson({ 'PATCH /api/conversations/1': ({ json }: RecordedFetchCall) => {
    writes.push(json)
    return { ...store.getConversationSummary(1), unread: false }
  } }, () => withOverview(store, async ({ container }) => {
    const mark = container.querySelector<HTMLButtonElement>(`[data-group-key="${linkedScope}"] .overview-mark-all-read-btn`)
    assert.ok(mark)
    await actClick(mark)
    assert.deepEqual(writes, [{ unread: false, expectedStateSeq: store.getConversationSummary(1)?.stateChangeSeq,
      expectedScope: scope ? [scope, linkedScope] : linkedScope }])
  }))
})

test('批量删除在下一批发出前复核最新目录', async () => {
  const scope = 'groups:demo:teams/roster/a'
  const fixture = groupDirectoryFixture()
  const conversations = Array.from({ length: 1001 }, (_, i) => conv({ id: i + 1, tags: [ARCHIVED_TAG] }))
  const directory = { ...fixture.pluginDocs['demo:teams/roster'],
    byConversation: Object.fromEntries(conversations.map(c => [c.id, 'a'])) }
  const store = overviewStore({ ...fixture, conversations, pluginDocs: { 'demo:teams/roster': directory },
    primaryTarget: { kind: 'overview', params: { scope, fixed: '1', bucket: 'archived' } } })
  const sent: number[] = []
  await withArchiveOverview(store, async ({ container }) => {
    await enterBatchSelectAll(container)
    await actClick(batchBarBtn(container, /^Delete/))
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^Delete$/))
    await overviewSettle()
    assert.equal(sent.length, 1000)
    assert.ok(!sent.includes(1))
    assert.match(store.getNotices().at(-1)?.body ?? '', /Not sent \(1\).*scope/s)
  }, ({ json }) => {
    const { ids, expectedScope } = json as { ids: number[]; expectedScope: string }
    assert.equal(expectedScope, scope)
    sent.push(...ids)
    store.updateLive(prev => ({ ...prev, pluginDocs: { 'demo:teams/roster': {
      ...directory, revision: directory.revision + 1, byConversation: { ...directory.byConversation, 1: 'b' },
    } } }))
    return { deleted: ids, failures: [] }
  })
})

test('归档全选覆盖未加载页，确认时断线或恢复使确认失效，滞后 SSE 由逐批服务端条件保护', async () => {
  const conversations = Array.from({ length: 1002 }, (_, i) => conv({ id: i + 1, tags: [ARCHIVED_TAG] }))
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview', params: { bucket: 'archived' } } })
  const requests: Array<{ ids: number[]; expectedArchived?: boolean }> = []
  await withArchiveOverview(store, async ({ container }) => {
    await enterBatchSelectAll(container)
    const dialog = () => document.querySelector('[role="alertdialog"]')
    const request = () => actClick(batchBarBtn(container, /^Delete/)!)
    await request()
    assert.ok(dialog()?.textContent?.includes('Delete 1002 selected conversations?'))
    await runAct(() => store.setSseConnected(false))
    assert.ok(batchBarBtn(container, /^Delete/)!.disabled)
    assert.ok(dialog() === null)
    await request()
    assert.ok(dialog() === null)
    await runAct(() => store.setSseConnected(true))
    assert.ok(dialog() === null)
    await request()
    assert.ok(dialog() !== null)
    await runAct(() => store.updateLive(prev => ({ ...prev, conversations: [conv({ id: 1 }), ...conversations.slice(1)] })))
    assert.ok(dialog() === null)
    assert.equal(requests.length, 0)
    assert.ok(batchBarBtn(container, /^Delete/)!.disabled)
    await actClick(batchBarBtn(container, 'Select all'))
    await request()
    assert.ok(dialog()?.textContent?.includes('Delete 1001 selected conversations?'))
    await actClick(buttonByText(dialog()!, /^Delete$/)!)
    await overviewSettle()
    assert.deepEqual(requests.map(r => [r.ids.length, r.expectedArchived]), [[1000, true], [1, true]])
    assert.deepEqual(requests.flatMap(r => r.ids), conversations.slice(1).reverse().map(c => c.id))
    const notice = store.getNotices().at(-1)
    assert.equal(notice?.level, 'warning')
    assert.match(notice?.body ?? '', /1000 succeeded, 1 failed.*archive_state_conflict/s)
  }, ({ json }) => {
    const body = json as typeof requests[number]
    requests.push(body)
    const failures = body.ids.includes(2) ? [{ id: 2, code: 'archive_state_conflict', message: 'restored' }] : []
    return { deleted: body.ids.filter(id => id !== 2), failures }
  })
})

test('ConversationOverview 卡片菜单、归档分栏、新话题入口与分节折叠搜索', async () => {
  const menuSel = '.overview-card-actions button[aria-haspopup="menu"]'
  await withBatchScenario(async (container, _store, stub) => {
    assert.ok(cardById(container, 4)!.querySelector<HTMLButtonElement>(menuSel) !== null)
    await openDropdownTrigger(cardById(container, 1)!.querySelector<HTMLButtonElement>(menuSel)!); await overviewSettle()
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.ok(items.some((i) => i.textContent?.trim() === 'Delete'))
    await actClick(items.find((i) => i.textContent?.trim() === 'Archive')!); await overviewSettle()
    assert.deepEqual(stub.patches.map((p) => p.id), [1])
    assert.ok(stub.patches[0]?.tags?.includes(ARCHIVED_TAG))
  })

  const autoStore = overviewStore({
    conversations: [conv({ id: 7, title: '应用会话', ownedBy: 'helmx', tags: ['app'], status: 'working', createdAt: 9000 }), conv({ id: 8, title: '已完成定时运行', ownedBy: 'helmx', tags: ['trigger', 'cron:daily'], status: 'done', createdAt: 8000 })],
    primaryTarget: { kind: 'overview', params: { source: 'automated' } },
  })
  await withOverview(autoStore, async ({ container }) => {
    const cards = [...container.querySelectorAll<HTMLElement>('.overview-card')]
    await openDropdownTrigger(cards[0]!.querySelector<HTMLButtonElement>(menuSel)!)
    const activeItems = dropdownMenuItems()
    assert.ok(activeItems.length === 1 && activeItems[0]!.textContent?.includes('Open in workbench') && document.querySelectorAll('[role="separator"]').length === 0)
    await actClick(activeItems[0]!)
    assert.equal(autoStore.getPrimaryTarget().kind, 'overview')
    assert.deepEqual(autoStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 7 }])

    await runAct(() => autoStore.actions.closeRightStage())
    await waitForCondition(() => autoStore.getRightStage().tabs.length === 0 && document.querySelectorAll('.helmx-dropdown-content').length === 0)
    await flushMacrotask(0)
    await openDropdownTrigger(cards[1]!.querySelector<HTMLButtonElement>(menuSel)!)
    await waitForCondition(() => dropdownMenuItems().some((el) => el.textContent?.trim() === 'Delete'))
  })

  // 新话题：单角色直达、多角色下拉带 @node、无角色不渲染
  const singleStore = overviewStore({ profiles: [{ id: 'coder', name: '编码专员' }], conversations: [conv({ id: 2, profileId: 'coder', status: 'working' })], primaryTarget: { kind: 'overview' } })
  await withOverview(singleStore, async ({ container }) => {
    const btn = container.querySelector<HTMLButtonElement>('.overview-newtopic-btn')!
    assert.ok(btn.getAttribute('aria-haspopup') === null && container.textContent?.includes('New topic'))
    await actClick(btn)
    assert.deepEqual(singleStore.getNavSlice().primaryTarget, resolveTopicDraft({ kind: 'agent', profileId: 'coder' }))
  })

  const multiStore = overviewStore({
    profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }],
    conversations: [conv({ id: 1, profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }), conv({ id: 2, profileId: 'coder', nodeId: 'lx', createdAt: 8000, updatedAt: 8000 })],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(multiStore, async ({ container }) => {
    const trigger = container.querySelector<HTMLButtonElement>('.new-topic-profile-trigger')!
    assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog')
    await actClick(trigger)
    const picker = document.querySelector('.profile-picker-popover')!
    const items = picker.querySelectorAll('[role="option"]')
    assert.ok(items.length === 2 && items[0]!.textContent?.includes('个人助理') && items[1]!.textContent?.includes('编码专员') && !items[1]!.textContent?.includes('@lx'))
    const search = picker.querySelector<HTMLInputElement>('input')!
    await actType(search, 'coder')
    assert.equal(picker.querySelectorAll('[role="option"]').length, 1)
    await actKey(search, 'Enter')
    assert.deepEqual(multiStore.getNavSlice().primaryTarget, resolveTopicDraft({ kind: 'agent', profileId: 'coder' }))
  })

  await withOverview(overviewStore({ profiles: [{ id: 'disabled-agent', name: '停用插件角色', managedByPlugin: 'ext:off' }], plugins: [{ id: 'ext:off', name: 'Off', version: '1.0.0', enabled: false, hooks: [], actions: [], tools: [] }], conversations: [conv({ id: 4, ownedBy: 'helmx' })], primaryTarget: { kind: 'overview' } }), ({ container }) => {
    assert.ok(container.querySelector('.overview-newtopic-btn') === null)
  })

  // 归档 Tab 条件出现
  const archTabStore = overviewStore({ conversations: [conv({ id: 1, title: '进行中任务', profileId: 'coder', status: 'working', createdAt: 9000 })], primaryTarget: { kind: 'overview' } })
  await withArchiveOverview(archTabStore, async ({ container }) => {
    assert.ok(!container.textContent?.includes('Archived') && container.querySelector('.overview-card-peek-btn') === null && container.querySelectorAll('.overview-card-actions button').length === 1)

    await runAct(() => archTabStore.updateLive((prev) => ({ ...prev, conversations: [...prev.conversations, conv({ id: 77, title: '已归档历史项目', tags: [ARCHIVED_TAG], createdAt: 5000 })] })))
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    await actClick([...container.querySelectorAll<HTMLButtonElement>('.overview-toolbar [role="tab"]')].find((b) => b.textContent?.includes('Archived'))!)
    assert.deepEqual(archTabStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('已归档历史项目'))
  })

  // 搜索防抖 + 分节折叠与批量/搜索联动
  patchOverviewSearchDebounceMs(5)
  try {
    const searchStore = overviewScenarioStore()
    await withOverview(searchStore, async ({ container }) => {
      assert.ok(container.querySelector('.primary-center-topbar') === null && container.querySelector('.pane-topbar .pane-actions .overview-newtopic-btn[aria-label="New topic"]') !== null && container.querySelector('.screen-toolbar-bar .screen-toolbar.overview-toolbar [role="tablist"]') !== null)
      assert.ok(container.querySelector('.screen-toolbar-bar .overview-toolbar-entries .overview-filter-trigger') !== null && container.querySelector('.screen-toolbar-bar .overview-filter-select') === null && container.querySelector('.overview-batch-toggle') === null && container.querySelector('[aria-label="Group by"]') === null)
      const filterPopover = await openOverviewFilters(container)
      assert.deepEqual([...filterPopover.querySelectorAll<HTMLElement>('.overview-filter-select .helmx-select-trigger')].map((el) => el.getAttribute('aria-label')), ['Filter by agent'])
      await actKey(filterPopover, 'Escape'); await overviewSettle()
      assert.ok(document.body.querySelector('.overview-filter-popover') === null)
      const input = container.querySelector<HTMLInputElement>('.screen-toolbar-bar .screen-toolbar-actions .search-box-toolbar.search-box-sm.overview-search-box input')!
      assert.equal(input.getAttribute('aria-label'), 'Search overview by title or summary')

      await actType(input, '调研')
      await waitForCondition(() => container.querySelectorAll('.overview-card').length === 1 && container.textContent?.includes('Matches (1)') === true)
      await waitForCondition(() => { const t = searchStore.getNavSlice().primaryTarget; return t.kind === 'overview' && t.params?.q === '调研' })
      await actClick(container.querySelector<HTMLButtonElement>('.overview-search-box .search-box-clear')!)
      assert.deepEqual(searchStore.getNavSlice().primaryTarget, { kind: 'overview' })
      assert.equal(container.querySelectorAll('.overview-card').length, 3)

      const idleToggle = () => container.querySelector<HTMLButtonElement>('[data-group-key="bucket:idle"] .screen-section-toggle')!
      assert.equal(idleToggle().getAttribute('aria-expanded'), 'true')
      await actClick(idleToggle())
      assert.ok(idleToggle().getAttribute('aria-expanded') === 'false' && container.querySelectorAll('.overview-card').length === 2)
      await enterBatchSelectAll(container)
      assert.ok(container.textContent?.includes('2 selected'))
      await actClick(idleToggle()); await actClick(cardById(container, 3)!)
      assert.ok(container.textContent?.includes('3 selected'))
      await actClick(idleToggle())
      assert.ok(container.textContent?.includes('2 selected'))

      await actType(input, '安静')
      await waitForCondition(() => container.querySelectorAll('.overview-card').length === 1)
      assert.equal(idleToggle().getAttribute('aria-expanded'), 'true')
      await actClick(container.querySelector<HTMLButtonElement>('.overview-search-box .search-box-clear')!)
      assert.ok(idleToggle().getAttribute('aria-expanded') === 'false' && container.querySelectorAll('.overview-card').length === 2)
    })
  } finally { resetOverviewSearchDebounceMs() }
})

test('搜索命中的子会话可单独处理错误与审批，批选不能作用于未命中的根', async () => {
  await withFetchJson([
    { match: '/api/conversations/2', method: 'PATCH', respond: () => ({ id: 2, status: 'idle' }) },
  ], async stub => {
    const store = overviewStore({ primaryTarget: { kind: 'overview', params: { q: 'HTTP' } }, conversations: [
      conv({ id: 1, title: 'Review' }),
      conv({ id: 2, parentConversationId: 1, title: 'Service', status: 'error', lastError: 'HTTP 502', lastEntryId: 57, stateChangeSeq: 9 }),
      conv({ id: 3, parentConversationId: 1, title: 'Review deployment', status: 'blocked', pendingAskCount: 1 }),
      conv({ id: 4, parentConversationId: 1, title: 'Other', status: 'error', lastError: 'Unrelated' }),
    ], pendingAsks: [makeAsk({ id: 'deploy', conversationId: 3, kind: 'approval', title: 'Approve deployment?', inputSchema: { type: 'object', additionalProperties: false, properties: { approve: { type: 'boolean', title: 'Decision' } }, required: ['approve'] }, initialValues: {}, expectedStateSeq: 12 })] })
    await withOverview(store, async ({ container }) => {
      assert.equal(container.querySelectorAll('.overview-card').length, 1)
      assert.ok(!container.querySelector('.ask-reminder'))
      assert.match(cardById(container, 2)!.textContent!, /HTTP 502/)
      await setOverviewBatchMode(container, true)
      assert.ok(!container.querySelector('.overview-card-batch-check, .overview-error-clear-btn'))
      await actKey(container.querySelector('.overview-search-box input'), 'Enter')
      assert.equal(store.getPrimaryTarget().kind, 'overview')
      await setOverviewBatchMode(container, false)
      await actClick(container.querySelector('.overview-error-clear-btn'))
      await overviewSettle()
      assert.deepEqual(stub.calls.map(c => [c.pathname, c.json]), [['/api/conversations/2', { clearError: true, expectedStateSeq: 9 }]])
      await actClick(container.querySelector('.overview-error-jump-btn'))
      assert.equal(overviewPreview()?.querySelector('.text-muted.mono')?.textContent, '#2')
      assert.equal(store.getPrimaryTarget().kind, 'overview')
      await closeOverviewPreview()
      await runAct(() => store.actions.openTarget({ kind: 'overview', params: { q: 'Review' } }))
      assert.equal(container.querySelectorAll('.ask-reminder').length, 1)
      assert.ok(!container.querySelector('.overview-error-clear-btn'))
      await actClick(buttonByText(cardById(container, 3)!, /Approve deployment/))
      assert.equal(overviewPreview()?.querySelector('.text-muted.mono')?.textContent, '#3')
      assert.equal(store.getPrimaryTarget().kind, 'overview')
      assert.ok(!stub.calls.some(c => c.method === 'POST'))
    })
  }, { fallback: [] })
})

test('总览只展示请求摘要，展开后的第二项定位到对应子会话的具体请求', async () => {
  const child = conv({ id: 11, parentConversationId: 1, status: 'blocked', pendingAskCount: 2 })
  const store = overviewStore({
    conversations: [conv({ id: 1, title: '主任务' }), child],
    conversationDetails: { 11: makeConversationDetail(child) },
    pendingAsks: [makeAsk({ id: 'first', conversationId: 11, title: 'Approve deployment?', createdAt: 100 }),
      makeAsk({ id: 'second', conversationId: 11, kind: 'question', title: 'Which site?', inputSchema: { type: 'object', properties: { site: { type: 'string' } } }, createdAt: 200 })],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    const card = cardById(container, 1)!
    assert.match(card.textContent!, /Approve deployment.*#11/)
    assert.doesNotMatch(card.textContent!, /Which site|Waiting for you/)
    assert.ok(!card.querySelector('form, input, textarea'))
    await actClick(buttonByText(card, /more pending/))
    await actClick(buttonByText(card, /Which site/))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
    assert.match(overviewPreview()?.querySelector('.ask-dock-panel:not([hidden])')?.textContent ?? '', /Which site\?/)
    assert.equal(store.getState().live.pendingAsks.length, 2)
  })
})

test('ConversationOverview：错误消除/未读批量已读、CAS 冲突保护', async () => {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  await withFetchJson([{
    match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
    respond: (call: RecordedFetchCall) => {
      const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])
      patches.push({ id, body: (call.json ?? {}) as Record<string, unknown> })
      return id === 41 ? jsonOk({ error: { code: 'state_seq_conflict', message: 'newer error arrived' } }, 409) : { id, status: 'idle', unread: false }
    },
  }], async () => {
    const errStore = overviewStore({ conversations: [conv({ id: 1, createdAt: 9000 }), conv({ id: 12, parentConversationId: 1, status: 'error', lastError: 'tool exited 2', lastEntryId: 55, stateChangeSeq: 9, createdAt: 9100, updatedAt: 9200 })], primaryTarget: { kind: 'overview' } })
    await withOverview(errStore, async ({ container }) => {
      const card = cardById(container, 1)!
      await actClick(card.querySelector<HTMLButtonElement>('.overview-error-clear-btn')!); await overviewSettle()
      assert.deepEqual(patches.at(-1), { id: 12, body: { clearError: true, expectedStateSeq: 9 } })
      const jump = card.querySelector<HTMLButtonElement>('.overview-error-jump-btn')!
      assert.ok(jump.textContent?.includes('#12'))
      await actClick(jump)
      assert.equal(overviewPreview()?.querySelector('.text-muted.mono')?.textContent, '#12')
      assert.deepEqual(errStore.getPrimaryTarget(), { kind: 'overview' })
    })

    patches.length = 0
    const unreadStore = overviewStore({ conversations: [conv({ id: 10, status: 'done', unread: true, lastEntryId: 108, stateChangeSeq: 4, createdAt: 9000 }), conv({ id: 11, status: 'done', unread: true, lastEntryId: 204, stateChangeSeq: 7, createdAt: 8000 })], primaryTarget: { kind: 'overview' } })
    await withOverview(unreadStore, async ({ container }) => {
      const markAll = container.querySelector<HTMLButtonElement>('.overview-mark-all-read-btn')!
      assert.ok(markAll.textContent?.includes('Mark all read (2)'))
      await actClick(markAll); await overviewSettle()
      assert.deepEqual(patches.sort((a, b) => a.id - b.id), [{ id: 10, body: { unread: false, expectedStateSeq: 4 } }, { id: 11, body: { unread: false, expectedStateSeq: 7 } }])
      assert.ok(unreadStore.getNotices().some((n) => n.level === 'success' && n.title === 'Marked 2 conversations as read'))
      await actClick(cardById(container, 10)!.querySelector<HTMLButtonElement>('.overview-unread-jump-btn')!)
      assert.equal(overviewPreview()?.querySelector('.text-muted.mono')?.textContent, '#10')
      assert.deepEqual(unreadStore.getPrimaryTarget(), { kind: 'overview' })
    })

    patches.length = 0
    const staleStore = overviewStore({ conversations: [conv({ id: 41, title: '旧错误', status: 'error', lastError: 'old error', stateChangeSeq: 9 })], primaryTarget: { kind: 'overview' } })
    await withOverview(staleStore, async ({ container }) => {
      const clearBtn = cardById(container, 41)!.querySelector<HTMLButtonElement>('.overview-error-clear-btn')!
      await runAct(() => {
        staleStore.updateLive((s) => ({ ...s, conversations: [conv({ id: 41, title: '旧错误', status: 'error', lastError: 'new unseen error', stateChangeSeq: 15 })] }))
        clearBtn.click()
      })
      await overviewSettle()
      assert.deepEqual(patches, [{ id: 41, body: { clearError: true, expectedStateSeq: 9 } }])
      assert.ok(staleStore.getNotices().some((n) => n.level === 'error' && (n.body ?? '').includes('newer error arrived')))
    })
  }, { fallback: [] })

  // 并发上限与非助手尾文案
  let inFlight = 0; let maxInFlight = 0
  await withFetchJson([{
    match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
    respond: async (call: RecordedFetchCall) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise<void>((r) => setTimeout(r, 2)); inFlight--; return { id: Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1]), unread: false, status: 'idle' } },
  }], async () => {
    const out = await markConversationsRead(Array.from({ length: 15 }, (_, i) => conv({ id: i + 1, status: 'done', unread: true, stateChangeSeq: i + 1 })))
    assert.ok(out.attempted === 15 && out.fulfilled === 15 && maxInFlight <= OVERVIEW_BATCH_PATCH_CONCURRENCY && maxInFlight > 1)
  }, { fallback: [] })

  assert.deepEqual(resolveErrorJumpTarget({ id: 21, lastEntryId: 40 }, { entries: [{ id: 40, kind: 'helmx.input' }] }), { conversationId: 21 })
  assert.deepEqual(resolveUnreadFinalResultTarget({ id: 22, lastEntryId: 52, status: 'done' }, { entries: [{ id: 50, kind: 'helmx.input' }, { id: 51, kind: 'pi.assistant' }, { id: 52, kind: 'pi.compaction' }] }), { conversationId: 22, highlightEntryId: 51, hasAssistantResult: true })
  assert.deepEqual(resolveUnreadFinalResultTarget({ id: 23, lastEntryId: 60, status: 'done' }, { entries: [{ id: 58, kind: 'pi.assistant' }, { id: 59, kind: 'pi.reset' }, { id: 60, kind: 'pi.compaction' }] }), { conversationId: 23, highlightEntryId: 60, hasAssistantResult: false })

  const compactStore = overviewStore({ conversations: [conv({ id: 23, title: '重置后未读', status: 'done', unread: true, lastEntryId: 60 })], primaryTarget: { kind: 'overview' } })
  compactStore.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, 23: { ...conv({ id: 23, status: 'done', unread: true, lastEntryId: 60 }), entries: [{ id: 60, kind: 'pi.compaction' }] } } }))
  await withOverview(compactStore, ({ container }) => { assert.equal(cardById(container, 23)!.querySelector<HTMLButtonElement>('.overview-unread-jump-btn')!.textContent, 'Open latest update') })

  assert.deepEqual((() => { const n = clearErrorBatchNotice({ fulfilled: 2, rejected: 0 }, createWebTranslator('en')); return [n.level, n.title] })(), ['success', 'Dismissed 2 errors'])
})

test('a historical detail window cannot become the destination of a more recent unread completion', () => {
  const result = resolveUnreadFinalResultTarget({ id: 7, status: 'done', lastEntryId: 57 }, { entries: [{ id: 12, kind: 'pi.assistant' }] })
  assert.equal(result.highlightEntryId, 57)
})
