/**
 * 会话总览（#/overview）批量操作、卡片菜单动作、新话题下拉、搜索防抖与分节折叠交互测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act } from 'react'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  OVERVIEW_BATCH_PATCH_CONCURRENCY,
  clearErrorBatchNotice,
  markConversationsRead,
  resolveErrorJumpTarget,
  resolveUnreadFinalResultTarget,
} from '../src/overview/overview-actions-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { patchOverviewSearchDebounceMs, resetOverviewSearchDebounceMs } from '../src/overview/overview-timing.js'
import { actClick, actType, buttonByText, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeAsk } from './helpers/fixtures.js'
import {
  batchScenarioStore,
  cardById,
  conv,
  disposeOverviewTestEnv,
  dropdownMenuItems,
  installConversationMutationStub,
  openDropdownTrigger,
  overviewScenarioStore,
  overviewSettle,
  overviewStore,
  withOverview,
} from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

const batchBarBtn = (scope: ParentNode, match: string | RegExp) => {
  const bar = scope.querySelector('.overview-batch-bar')
  return bar ? buttonByText(bar, match) : undefined
}

async function enterBatchSelectAll(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector<HTMLButtonElement>('.overview-batch-toggle')
  assert.ok(toggle !== null)
  await actClick(toggle)
  const selectAll = batchBarBtn(container, 'Select all')
  assert.ok(selectAll !== undefined)
  await actClick(selectAll)
}

test('ConversationOverview batch mode: card click toggles selection, helmx roots stay protected, exit clears', async () => {
  const store = batchScenarioStore()
  await withOverview(store, async ({ container }) => {
    const toggle = container.querySelector<HTMLButtonElement>('.overview-batch-toggle')
    assert.ok(toggle !== null, 'the toolbar renders the batch toggle')
    assert.ok(container.querySelector('.overview-batch-bar') === null, 'no batch bar before entering batch mode')
    await actClick(toggle)

    const batchBar = container.querySelector('.overview-batch-bar')
    assert.ok(batchBar !== null, 'entering batch mode renders the batch bar')
    const scrollContainer = container.querySelector('.screen-host-body[data-screen-host="true"]')
    const screenContainer = scrollContainer?.querySelector('.screen-container') ?? null
    const batchWrap = screenContainer?.querySelector(':scope > .overview-batch-bar-wrap') ?? null
    const stage = screenContainer?.querySelector(':scope > .overview-sections, :scope > .overview-grid') ?? null
    assert.ok(
      scrollContainer !== null && screenContainer !== null && batchWrap !== null && stage !== null,
      'batch bar and card stage share the unified Screen scroll container',
    )
    assert.ok(container.querySelector('.overview-scroll') === null, 'retired double-scroll .overview-scroll is gone')
    assert.ok(batchBar.parentElement === batchWrap, 'batch bar sits inside .overview-batch-bar-wrap')

    const cards = [...container.querySelectorAll<HTMLElement>('.overview-card')]
    assert.equal(cards.length, 3)
    for (const card of cards) {
      assert.ok(card.querySelector('.overview-card-batch-check') !== null, 'every card carries a batch checkbox')
    }
    const checkDisabled = (id: number) =>
      cardById(container, id)?.querySelector<HTMLInputElement>('[role="checkbox"], input[type="checkbox"]')?.disabled
    assert.equal(checkDisabled(1), false)
    assert.equal(checkDisabled(4), false, 'the idle helmx root is bulk-selectable (bulk delete only)')

    await actClick(cardById(container, 1)!)
    assert.ok(cardById(container, 1)?.classList.contains('is-selected'), 'clicking the card selects it')
    assert.equal(store.getNavSlice().activeModal, null, 'batch clicks never open the conversation drawer')
    await actClick(cardById(container, 1)!)
    assert.equal(cardById(container, 1)?.classList.contains('is-selected'), false, 'clicking again deselects')

    const selectAll = batchBarBtn(container, 'Select all')
    assert.ok(selectAll !== undefined)
    await actClick(selectAll)
    for (const id of [1, 2, 4]) assert.ok(cardById(container, id)?.classList.contains('is-selected'))
    assert.ok(container.textContent?.includes('3 selected'), 'the bar states the honest selection count')

    const exit = batchBarBtn(container, 'Exit')
    assert.ok(exit !== undefined)
    await actClick(exit)
    assert.ok(container.querySelector('.overview-batch-bar') === null, 'exit removes the batch bar')
    assert.ok(container.querySelector('.overview-card-batch-check') === null, 'checkboxes disappear with batch mode')

    await actClick(cardById(container, 1)!)
    assert.deepEqual(
      store.getNavSlice().primaryTarget,
      { kind: 'conversation', conversationId: 1 },
      'normal mode restores the direct main-view navigation',
    )
    assert.ok(store.getNavSlice().activeModal === null, 'normal mode never opens the drawer')
  })
})

test('ConversationOverview batch archive PATCHes every selected root and exits batch mode', async () => {
  const stub = installConversationMutationStub()
  try {
    const store = batchScenarioStore()
    await withOverview(store, async ({ container }) => {
      await enterBatchSelectAll(container)
      const archiveBtn = batchBarBtn(container, 'Archive (2)')
      assert.ok(archiveBtn !== undefined, 'the archive button reflects the selection count')
      await actClick(archiveBtn)
      await overviewSettle()

      assert.deepEqual(
        stub.patches.map((p) => p.id).sort(),
        [1, 2],
        'batch archive PATCHes exactly the selected human roots',
      )
      for (const patch of stub.patches) {
        assert.ok(patch.tags?.includes(ARCHIVED_TAG), `archive PATCH for #${patch.id} appends the host archive tag`)
      }
      assert.ok(store.getNotices().some((n) => n.title === 'Bulk Archive completed'))
      assert.ok(container.querySelector('.overview-batch-bar') === null, 'a successful batch archive exits batch mode')
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview batch delete requires confirmation and DELETEs each selected root', async () => {
  const stub = installConversationMutationStub()
  try {
    const store = batchScenarioStore()
    await withOverview(store, async ({ container }) => {
      await enterBatchSelectAll(container)
      const deleteBtn = batchBarBtn(container, /^Delete/)
      assert.ok(deleteBtn !== undefined)

      await actClick(deleteBtn)
      await overviewSettle()
      const dialog = document.querySelector('[role="alertdialog"]')
      assert.ok(dialog !== null, 'batch delete opens a confirmation dialog first')
      assert.ok(dialog.textContent?.includes('Delete 3 selected conversations?'))

      await actClick(buttonByText(dialog, 'Cancel')!)
      await overviewSettle()
      assert.deepEqual(stub.deletes, [], 'cancelling the dialog issues no deletes')
      assert.deepEqual(stub.bulkDeletes, [], 'cancelling the dialog issues no bulk delete')

      await actClick(deleteBtn)
      await overviewSettle()
      const confirm = buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete conversation')
      assert.ok(confirm !== undefined)
      await actClick(confirm)
      await overviewSettle()

      assert.deepEqual(stub.bulkDeletes, [[1, 2, 4]], 'confirming sends exactly one bulk-delete request')
      assert.deepEqual(stub.deletes, [], 'the bulk flow never falls back to per-conversation DELETEs')
      assert.ok(store.getNotices().some((n) => n.title === 'Bulk delete completed'))
      assert.ok(container.querySelector('.overview-batch-bar') === null, 'a successful batch delete exits batch mode')
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview card actions menu: archive and delete for human roots, view-only for helmx roots', async () => {
  const stub = installConversationMutationStub()
  try {
    const store = batchScenarioStore()
    await withOverview(store, async ({ container }) => {
      const menuSel = '.overview-card-actions button[aria-haspopup="menu"]'
      const humanTrigger = cardById(container, 1)?.querySelector<HTMLButtonElement>(menuSel) ?? null
      const helmxTrigger = cardById(container, 4)?.querySelector<HTMLButtonElement>(menuSel) ?? null
      assert.ok(humanTrigger !== null, 'the human root card renders the "..." menu trigger')
      assert.ok(helmxTrigger !== null, 'the helmx root card still renders the "..." menu (view-only actions)')

      await openDropdownTrigger(humanTrigger)
      await overviewSettle()
      const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.ok(items.some((i) => i.textContent?.includes('Archive conversation')), 'card menu offers archive')
      assert.ok(items.some((i) => i.textContent?.includes('Delete conversation')), 'card menu offers delete')

      const archiveItem = items.find((i) => i.textContent?.includes('Archive conversation'))
      await actClick(archiveItem!)
      await overviewSettle()
      assert.deepEqual(stub.patches.map((p) => p.id), [1], 'archiving from card menu PATCHes that root')
      assert.ok(stub.patches[0]?.tags?.includes(ARCHIVED_TAG))
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview search box narrows by title/summary and rides the q route param with a clear button', async () => {
  patchOverviewSearchDebounceMs(5)
  try {
    const store = overviewScenarioStore()
    await withOverview(store, async ({ container }) => {
      assert.ok(container.querySelector('.primary-center-topbar') === null, 'uses unified <Screen topbar>')
      assert.ok(container.querySelector(
        '.pane-topbar .pane-actions .overview-newtopic-btn.btn-primary.btn-sm') !== null)
      assert.ok(
        container.querySelector(
          '.screen-toolbar-bar .screen-toolbar.overview-toolbar .helmx-tabs-segmented.helmx-tabs-sm') !== null,
      )
      assert.ok(container.querySelector('.screen-toolbar-bar .overview-filter-select.helmx-select-sm') !== null)
      const searchBox = container.querySelector(
        '.screen-toolbar-bar .screen-toolbar-actions .search-box-toolbar.search-box-sm.overview-search-box',
      )
      assert.ok(searchBox !== null, 'search box uses toolbar sm variant on the right side of ScreenToolbar')

      const input = searchBox.querySelector<HTMLInputElement>('input')
      assert.ok(input !== null, 'the toolbar renders the search input')
      assert.equal(input.getAttribute('aria-label'), 'Search overview by title or summary')
      assert.equal(container.querySelectorAll('.overview-card').length, 3)

      await actType(input, '调研')
      assert.equal(container.querySelectorAll('.overview-card').length, 1, 'the query narrows the grid')
      assert.ok(container.querySelector('.overview-card')?.textContent?.includes('在跑的调研'))
      assert.ok(container.textContent?.includes('1 of 3 conversation groups'))

      await waitForCondition(() => {
        const target = store.getNavSlice().primaryTarget
        return target.kind === 'overview' && target.params?.q === '调研'
      })
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview', params: { q: '调研' } })

      const clear = container.querySelector<HTMLButtonElement>('.overview-search-box .search-box-clear')
      assert.ok(clear !== null, 'a non-empty query renders the clear button')
      await actClick(clear)
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' }, 'clearing deletes the q param')
      assert.equal(container.querySelectorAll('.overview-card').length, 3, 'the grid restores')
    })
  } finally {
    resetOverviewSearchDebounceMs()
  }
})

test('ConversationOverview batch boundary: selection stays within the visible selectable cards as filters change', async () => {
  const stub = installConversationMutationStub()
  try {
    const store = batchScenarioStore()
    await withOverview(store, async ({ container }) => {
      await enterBatchSelectAll(container)
      assert.ok(container.textContent?.includes('3 selected'))

      const deleteBtn = batchBarBtn(container, 'Delete (3)')
      assert.ok(deleteBtn !== undefined)
      await actClick(deleteBtn)
      assert.ok(document.querySelector('[role="alertdialog"]') !== null)

      await act(async () => {
        store.actions.setScreenParams({ profile: 'coder' }, {})
      })
      await overviewSettle()
      assert.ok(container.textContent?.includes('1 selected'), 'hidden selections drop out immediately')
      assert.ok(document.querySelector('[role="alertdialog"]') === null, 'old confirmation closes on scope change')
      assert.deepEqual(stub.deletes, [])
      assert.equal(cardById(container, 2)?.classList.contains('is-selected'), true)

      const archiveBtn = batchBarBtn(container, /^Archive/)
      assert.equal(archiveBtn?.textContent, 'Archive (1)', 'action labels reflect effective selection')
      await actClick(archiveBtn!)
      await overviewSettle()
      assert.deepEqual(stub.patches.map((p) => p.id), [2], 'batch archive only touches visible selected card')
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview new topic: the only creatable agent gets a direct standby button', async () => {
  const store = overviewStore({
    profiles: [{ id: 'coder', name: '编码专员' }],
    conversations: [conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000,
      updatedAt: 8000 })],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    const btn = container.querySelector<HTMLButtonElement>('.overview-newtopic-btn')
    assert.ok(btn !== null, 'a single creatable agent renders the direct new-topic button')
    assert.equal(btn.getAttribute('aria-haspopup'), null, 'a single candidate never opens a dropdown')
    assert.ok(container.textContent?.includes('New topic'))
    await actClick(btn)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'agent', profileId: 'coder' })
  })
})

test('ConversationOverview new topic: multiple agents open a dropdown with the latest-active agent first and @node suffixes', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '最近的助手会话', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '远端编码会话', profileId: 'coder', nodeId: 'lx', createdAt: 8000, updatedAt: 8000 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    const trigger = container.querySelector<HTMLButtonElement>('.overview-newtopic-btn')
    assert.ok(trigger !== null, 'multiple creatable agents render the new-topic dropdown trigger')
    assert.equal(trigger.getAttribute('aria-haspopup'), 'menu')
    await openDropdownTrigger(trigger)
    const items = dropdownMenuItems()
    assert.equal(items.length, 2, 'the dropdown lists every creatable agent')
    assert.ok(items[0]!.textContent?.includes('个人助理'), 'the latest-active root owner leads the list')
    assert.ok(items[1]!.textContent?.includes('编码专员') && items[1]!.textContent?.includes('@lx'))
    await actClick(items[1]!)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'agent', profileId: 'coder' })
  })
})

test('ConversationOverview new topic: no creatable agent renders no button', async () => {
  const store = overviewStore({
    profiles: [{ id: 'disabled-agent', name: '停用插件角色', managedByPlugin: 'ext:off' }],
    plugins: [{ id: 'ext:off', name: 'Off', version: '1.0.0', enabled: false, hooks: [], actions: [], tools: [] }],
    conversations: [conv({ id: 4, title: 'helmx 会话根', ownedBy: 'helmx', createdAt: 6000, updatedAt: 6000 })],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, ({ container }) => {
    assert.ok(container.querySelector('.overview-newtopic-btn') === null, 'no creatable agent: zero residue')
  })
})

test('ConversationOverview protected card keeps the view-only menu actions (peek + right split); settled automated card allows deletion', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 7, title: '应用会话', profileId: 'assistant', ownedBy: 'helmx', tags: ['app'], status: 'working',
        createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 8, title: '已完成定时运行', profileId: 'assistant', ownedBy: 'helmx', tags: ['trigger', 'cron:daily'],
        status: 'done', createdAt: 8000, updatedAt: 8000 }),
    ],
    primaryTarget: { kind: 'overview', params: { source: 'automated' } },
  })
  await withOverview(store, async ({ container }) => {
    const cards = [...container.querySelectorAll<HTMLElement>('.overview-card')]
    assert.equal(cards.length, 2)
    const menuTrigger = cards[
      0]!.querySelector<HTMLButtonElement>('.overview-card-actions button[aria-haspopup="menu"]')
    assert.ok(menuTrigger !== null, 'active automated card renders its actions menu')
    await openDropdownTrigger(menuTrigger)
    const items = dropdownMenuItems()
    assert.equal(items.length, 1, 'active automated card menu carries single read-only view action')
    assert.ok(items[0]!.textContent?.includes('Open in right panel'))
    assert.equal(document.querySelectorAll('[role="separator"]').length, 0)
    await actClick(items[0]!)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 7 }])

    await act(async () => {
      store.actions.closeRightStage()
    })
    await waitForCondition(() => store.getRightStage().tabs.length === 0)
    await waitForCondition(() => document.querySelectorAll('.helmx-dropdown-content').length === 0)
    await flushMacrotask(0)
    const settledTrigger = cards[
      1]!.querySelector<HTMLButtonElement>('.overview-card-actions button[aria-haspopup="menu"]')
    assert.ok(settledTrigger !== null)
    await openDropdownTrigger(settledTrigger)
    await waitForCondition(() => dropdownMenuItems().some((el) => el.textContent?.includes('Delete')))
    assert.ok(dropdownMenuItems().some((el) => el.textContent?.includes('Delete')))
  })
})

test('ConversationOverview section collapse hides cards, excludes them from batch selection, and auto-expands during search', async () => {
  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    const quietToggle = () =>
      container.querySelector<HTMLButtonElement>('[data-group-key="bucket:quiet"] .screen-section-toggle')
    assert.ok(quietToggle() !== null)
    assert.equal(quietToggle()!.getAttribute('aria-expanded'), 'true')
    assert.equal(container.querySelectorAll('.overview-card').length, 3)

    await actClick(quietToggle()!)
    assert.equal(quietToggle()?.getAttribute('aria-expanded'), 'false')
    assert.equal(container.querySelectorAll('.overview-card').length, 2, 'collapsed section hides its cards')

    await enterBatchSelectAll(container)
    assert.ok(container.textContent?.includes('2 selected'), 'select-all only picks visible cards')

    await actClick(quietToggle()!)
    await actClick(cardById(container, 3)!)
    assert.ok(container.textContent?.includes('3 selected'))
    await actClick(quietToggle()!)
    assert.ok(container.textContent?.includes('2 selected'), 'collapsing drops hidden cards from selection')

    const input = container.querySelector<HTMLInputElement>('.overview-search-box input')
    assert.ok(input !== null)
    await actType(input, '安静')
    assert.equal(container.querySelectorAll('.overview-card').length, 1, 'search expands matching section')
    assert.equal(quietToggle()?.getAttribute('aria-expanded'), 'true')

    await actClick(container.querySelector<HTMLButtonElement>('.overview-search-box .search-box-clear')!)
    assert.equal(quietToggle()?.getAttribute('aria-expanded'), 'false', 'clearing restores collapse preference')
    assert.equal(container.querySelectorAll('.overview-card').length, 2)
  })
})

test('ConversationOverview archived tab & unified card menu: archived tab appears conditionally, no standalone peek button, and menu peek opens drawer', async () => {
  const store = overviewStore({
    conversations: [conv({ id: 1, title: '进行中任务', profileId: 'coder', status: 'working', createdAt: 9000,
      updatedAt: 9000 })],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    assert.ok(!container.textContent?.includes('Archived'), 'Archived segment absent with zero archived conversations')
    assert.ok(container.querySelector('.overview-card-peek-btn') === null, 'no standalone drawer-peek button')
    assert.equal(container.querySelectorAll('.overview-card-actions button').length, 1)

    const menuTrigger = container.querySelector<HTMLButtonElement>(
      '.overview-card-actions button[aria-haspopup="menu"]')
    assert.ok(menuTrigger !== null)
    await openDropdownTrigger(menuTrigger)
    const openRightItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('Open in right panel'),
    )
    assert.ok(openRightItem !== undefined, 'open in right panel lives inside the unified menu')
    await actClick(openRightItem)
    assert.equal(store.getPrimaryTarget().kind, 'overview', 'open in right panel keeps user on overview')
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 1 }])

    await act(async () => {
      store.updateLive((prev) => ({
        ...prev,
        conversations: [
          ...prev.conversations,
          conv({ id: 77, title: '已归档历史项目', profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 5000,
            updatedAt: 5000 }),
        ],
      }))
    })
    assert.equal(container.querySelectorAll('.overview-card').length, 1, 'All tab excludes archived conversations')
    const archivedTabBtn = [...container.querySelectorAll<HTMLButtonElement>('.segmented-control-btn')].find((b) =>
      b.textContent?.includes('Archived'),
    )
    assert.ok(archivedTabBtn !== undefined, 'Archived tab surfaces when archived conversations exist')
    await actClick(archivedTabBtn)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('已归档历史项目'))
  })
})

test('ConversationOverview inline AskCard approval: submits with expectedStateSeq CAS without hijacking search focus', async () => {
  const stub = stubFetchJson(
    [
      {
        match: '/api/asks/ask-ov-1/answer',
        method: 'POST',
        respond: () => jsonOk({ ok: true }),
      },
    ],
    { fallback: [] },
  )
  try {
    const store = overviewStore({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'idle', createdAt: 9000 }),
        conv({
          id: 11,
          parentConversationId: 1,
          title: '待批子任务',
          status: 'blocked',
          pendingAskCount: 1,
          createdAt: 9100,
        }),
      ],
      pendingAsks: [
        makeAsk({
          id: 'ask-ov-1',
          conversationId: 11,
          kind: 'approval',
          title: 'Approve deployment?',
          fields: [{ name: 'approve', label: 'Decision', type: 'confirm', required: true }],
          expectedStateSeq: 12,
          createdAt: 100,
        }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(store, async ({ container }) => {
      const card = cardById(container, 1)!
      const askForm = card.querySelector<HTMLFormElement>('form.ask-dock.ask-dock--compact')
      assert.ok(askForm !== null, 'pending ask renders inline compact AskCard inside overview card')
      assert.ok(document.activeElement === null || document.activeElement === document.body, 'embedded AskCard never steals initial focus')
      assert.equal(askForm.querySelector('.ask-dock-source-btn')?.textContent, 'From #11')

      await actClick(buttonByText(askForm.querySelector('.ask-dock-confirm-actions')!, 'Approve'))
      await overviewSettle()
      assert.equal(stub.calls.length, 1)
      assert.equal(stub.calls[0]?.url, '/api/asks/ask-ov-1/answer')
      assert.deepEqual(stub.calls[0]?.json, { answers: { approve: 'true' }, expectedStateSeq: 12 })
      assert.equal(store.getPrimaryTarget().kind, 'overview', 'approving inline keeps user in overview')
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview error actions: jump to child error entry and dismiss error via clearError PATCH with CAS expectedStateSeq', async () => {
  const patches: Array<{ id: number; clearError?: boolean; expectedStateSeq?: number }> = []
  const stub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: (call: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])
          const body = (call.json ?? {}) as { clearError?: boolean; expectedStateSeq?: number }
          patches.push({
            id,
            clearError: body.clearError,
            ...(body.expectedStateSeq !== undefined ? { expectedStateSeq: body.expectedStateSeq } : {}),
          })
          return { id, status: 'idle', ...(body.clearError ? { lastError: undefined } : {}) }
        },
      },
    ],
    { fallback: [] },
  )
  try {
    const store = overviewStore({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'idle', createdAt: 9000 }),
        conv({
          id: 12,
          parentConversationId: 1,
          title: '失败子任务',
          status: 'error',
          lastError: 'tool exited 2',
          lastEntryId: 55,
          stateChangeSeq: 9,
          createdAt: 9100,
          updatedAt: 9200,
        }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(store, async ({ container }) => {
      const card = cardById(container, 1)!
      const dismissBtn = card.querySelector<HTMLButtonElement>('.overview-error-clear-btn')
      assert.ok(dismissBtn !== null)
      await actClick(dismissBtn)
      await overviewSettle()
      assert.deepEqual(patches, [{ id: 12, clearError: true, expectedStateSeq: 9 }])

      const jumpBtn = card.querySelector<HTMLButtonElement>('.overview-error-jump-btn')
      assert.ok(jumpBtn !== null && jumpBtn.textContent?.includes('#12'))
      await actClick(jumpBtn)
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 12 })
      assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 12, entryId: '55' })
    })
  } finally {
    stub.restore()
  }
})

test('ConversationOverview unread actions: view final result highlights lastEntryId and batch mark-all-read PATCHes with CAS expectedStateSeq', async () => {
  const patches: Array<{ id: number; unread?: boolean; expectedStateSeq?: number }> = []
  const stub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: (call: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])
          const body = (call.json ?? {}) as { unread?: boolean; expectedStateSeq?: number }
          patches.push({
            id,
            unread: body.unread,
            ...(body.expectedStateSeq !== undefined ? { expectedStateSeq: body.expectedStateSeq } : {}),
          })
          return { id, unread: body.unread ?? false, status: 'idle' }
        },
      },
    ],
    { fallback: [] },
  )
  try {
    const store = overviewStore({
      conversations: [
        conv({ id: 10, title: '未读结果 A', status: 'done', unread: true, lastEntryId: 108, stateChangeSeq: 4, createdAt: 9000 }),
        conv({ id: 11, title: '未读结果 B', status: 'done', unread: true, lastEntryId: 204, stateChangeSeq: 7, createdAt: 8000 }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(store, async ({ container }) => {
      const markAllBtn = container.querySelector<HTMLButtonElement>('.overview-mark-all-read-btn')
      assert.ok(markAllBtn !== null && markAllBtn.textContent?.includes('Mark all read (2)'))
      await actClick(markAllBtn)
      await overviewSettle()
      assert.deepEqual(
        patches.sort((a, b) => a.id - b.id),
        [
          { id: 10, unread: false, expectedStateSeq: 4 },
          { id: 11, unread: false, expectedStateSeq: 7 },
        ],
      )
      assert.ok(store.getNotices().some((n) => n.title === 'Marked as read'))

      const viewResultBtn = cardById(container, 10)?.querySelector<HTMLButtonElement>('.overview-unread-jump-btn')
      assert.ok(viewResultBtn !== null)
      await actClick(viewResultBtn)
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 10 })
      assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 10, entryId: '108' })
    })
  } finally {
    stub.restore()
  }
})

test('markConversationsRead bounds concurrent PATCH requests and resolveErrorJumpTarget / resolveUnreadFinalResultTarget avoid mislabeling non-assistant tails', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const stub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: async (call: RecordedFetchCall) => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise<void>((resolve) => setTimeout(resolve, 2))
          inFlight -= 1
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])
          return { id, unread: false, status: 'idle' }
        },
      },
    ],
    { fallback: [] },
  )
  try {
    const manyUnread = Array.from({ length: 15 }, (_, idx) =>
      conv({ id: idx + 1, status: 'done', unread: true, stateChangeSeq: idx + 1 }),
    )
    const outcome = await markConversationsRead(manyUnread)
    assert.equal(outcome.attempted, 15)
    assert.equal(outcome.fulfilled, 15)
    assert.ok(maxInFlight <= OVERVIEW_BATCH_PATCH_CONCURRENCY && maxInFlight > 1)
  } finally {
    stub.restore()
  }

  // Error jump omits highlightEntryId when cached detail tail is only human input (lands on TurnErrorNotice).
  const errTarget = resolveErrorJumpTarget(
    { id: 21, lastEntryId: 40 },
    { entries: [{ id: '40', kind: 'helmx.input' }] },
  )
  assert.deepEqual(errTarget, { conversationId: 21 })

  // Unread result skips trailing compaction divider to highlight the active assistant entry when present.
  const compactedUnread = resolveUnreadFinalResultTarget(
    { id: 22, lastEntryId: 52, status: 'done' },
    {
      entries: [
        { id: '50', kind: 'helmx.input' },
        { id: '51', kind: 'pi.assistant' },
        { id: '52', kind: 'pi.compaction' },
      ],
    },
  )
  assert.deepEqual(compactedUnread, { conversationId: 22, highlightEntryId: '51', hasAssistantResult: true })

  // Non-assistant tail after reset is never labeled as a final assistant result.
  const resetOnlyUnread = resolveUnreadFinalResultTarget(
    { id: 23, lastEntryId: 60, status: 'done' },
    {
      entries: [
        { id: '58', kind: 'pi.assistant' },
        { id: '59', kind: 'pi.reset' },
        { id: '60', kind: 'pi.compaction' },
      ],
    },
  )
  assert.deepEqual(resetOnlyUnread, { conversationId: 23, highlightEntryId: '60', hasAssistantResult: false })

  // Render an unread card whose cached detail ends on a reset/compaction entry -> shows honest copy.
  const store = overviewStore({
    conversations: [conv({ id: 23, title: '重置后未读', status: 'done', unread: true, lastEntryId: 60 })],
    primaryTarget: { kind: 'overview' },
  })
  store.updateLive((s) => ({
    ...s,
    conversationDetails: {
      ...s.conversationDetails,
      23: {
        ...conv({ id: 23, title: '重置后未读', status: 'done', unread: true, lastEntryId: 60 }),
        entries: [{ id: '60', kind: 'pi.compaction' }],
      },
    },
  }))
  await withOverview(store, async ({ container }) => {
    const jumpBtn = cardById(container, 23)?.querySelector<HTMLButtonElement>('.overview-unread-jump-btn')
    assert.ok(jumpBtn !== undefined && jumpBtn !== null)
    assert.equal(jumpBtn.textContent, 'Open latest update')
  })

  // clearErrorBatchNotice distinguishes full success from partial/full failure.
  const enT = createWebTranslator('en')
  const okErrNotice = clearErrorBatchNotice({ attempted: 2, fulfilled: 2, rejected: 0 }, enT)
  assert.equal(okErrNotice.level, 'info')
  assert.equal(okErrNotice.title, 'Dismissed errors')

  // Guard surface click when text is selected inside a card, and show automation partition only in source=all (hidden in batch/empty/human).
  const mixedStore = overviewStore({
    conversations: [
      conv({ id: 1, title: '人类任务', status: 'idle', createdAt: 9000 }),
      conv({ id: 30, title: 'Cron · nightly', ownedBy: 'helmx', status: 'done', createdAt: 9500 }),
    ],
    primaryTarget: { kind: 'overview', params: { source: 'all' } },
  })
  await withOverview(mixedStore, async ({ container }) => {
    const autoPartition = container.querySelector('.overview-automation-partition')
    assert.ok(autoPartition !== null)
    assert.equal(autoPartition.querySelectorAll('.overview-card').length, 1)
    assert.equal(
      container.querySelectorAll('.overview-section:not(.overview-automation-partition) .overview-card').length,
      1,
      'automated card is deduplicated out of upper human sections in source=all',
    )
    const card = cardById(container, 1)!
    const titleEl = card.querySelector('.overview-card-title')!
    const textNode = titleEl.firstChild!
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 2)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    await actClick(card)
    assert.equal(mixedStore.getNavSlice().primaryTarget.kind, 'overview', 'text selection on card prevents accidental navigation')
    sel.removeAllRanges()

    const toggle = container.querySelector<HTMLButtonElement>('.overview-batch-toggle')!
    await actClick(toggle)
    assert.ok(container.querySelector('.overview-automation-partition') !== null, 'batch mode keeps automated cards selectable inside partition')
    await actClick(cardById(container, 30)!)
    assert.equal(mixedStore.getNavSlice().primaryTarget.kind, 'overview', 'clicking automated partition card in batch mode stays in batch selection')
    await actClick(toggle)

    await act(async () => {
      mixedStore.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } })
    })
    assert.ok(container.querySelector('.overview-automation-partition') === null, 'empty filtered state hides automation partition')
    const emptyEl = container.querySelector('.overview-empty')
    assert.ok(emptyEl !== null && (emptyEl.textContent ?? '').includes('No conversations match'))
  })

  // CAS uses the user-rendered snapshot rather than silently reading a newer background stateChangeSeq.
  const casBodies: Array<Record<string, unknown>> = []
  const casStub = stubFetchJson(
    [
      {
        match: '/api/conversations/41',
        method: 'PATCH',
        respond: (call: RecordedFetchCall) => {
          casBodies.push((call.json ?? {}) as Record<string, unknown>)
          return jsonOk({ error: { code: 'state_seq_conflict', message: 'newer error arrived' } }, 409)
        },
      },
    ],
    { fallback: [] },
  )
  try {
    const staleStore = overviewStore({
      conversations: [
        conv({ id: 41, title: '旧错误', status: 'error', lastError: 'old error', stateChangeSeq: 9 }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(staleStore, async ({ container }) => {
      const clearBtn = cardById(container, 41)?.querySelector<HTMLButtonElement>('.overview-error-clear-btn')
      assert.ok(clearBtn !== undefined && clearBtn !== null)
      await act(async () => {
        // Simulate SSE bumping stateChangeSeq to 15 with an unseen error before React commits the click handler update.
        staleStore.updateLive((s) => ({
          ...s,
          conversations: [
            conv({ id: 41, title: '旧错误', status: 'error', lastError: 'new unseen error', stateChangeSeq: 15 }),
          ],
        }))
        clearBtn.click()
      })
      await overviewSettle()
      assert.deepEqual(casBodies, [{ clearError: true, expectedStateSeq: 9 }])
      assert.ok(staleStore.getNotices().some((n) => n.level === 'error' && (n.body ?? '').includes('newer error arrived')))
    })
  } finally {
    casStub.restore()
  }
})
