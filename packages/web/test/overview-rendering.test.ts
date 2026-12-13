/**
 * 会话总览（#/overview 一级看板与治理大盘）渲染、筛选、分组、导航与计时展示测试（纯模型单测见 overview-model.test.ts）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { OVERVIEW_DESCENDANT_LIMIT } from '../src/overview/overview-model.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { actClick, actKey, flushMacrotask, withMountedRoot } from './helpers/dom-harness.js'
import {
  cardById,
  conv,
  disposeOverviewTestEnv,
  mountOverview,
  openDropdownTrigger,
  overviewScenarioStore,
  overviewSettle,
  overviewStore,
  withOverview,
} from './helpers/overview-harness.js'
import { HelmxExternalStoreContext } from './helpers/store.js'

const e = React.createElement

const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { OVERVIEW_CARD_META_SLOT } = await import('@helmx/protocol/browser')
const { Sidebar } = await import('../src/shell/Sidebar.js')

afterEach(disposeOverviewTestEnv)

const segTab = (scope: ParentNode, match: string, startsWith = false) =>
  [...scope.querySelectorAll<HTMLElement>('.segmented-control-btn')].find((btn) =>
    startsWith ? btn.textContent?.startsWith(match) : btn.textContent?.includes(match),
  )

const sectionGroupKeys = (scope: ParentNode) =>
  [...scope.querySelectorAll<HTMLElement>('.overview-section')].map((el) => el.getAttribute('data-group-key'))

test('ConversationOverview card light matches the sidebar row verdict: idle root with background in-flight renders the hollow ring', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 5, title: '后台在跑', profileId: 'coder', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 51, parentConversationId: 5, title: '后台子代理', status: 'working', createdAt: 9100, updatedAt: 9200 }),
    ],
    primaryTarget: { kind: 'overview' },
    uiContributions: [
      {
        pluginId: 'builtin:workflow',
        surface: 'workbench.panel' as const,
        spec: {
          id: 'runs',
          label: { en: 'Runs' },
          badge: { doc: 'run-badges', byConversationField: 'byConversation' },
        },
      },
    ],
    pluginDocs: {
      'builtin:workflow/run-badges': { byConversation: { '5': { count: 1, tone: 'accent', footerText: '1 Running' } } },
    },
  })
  await withOverview(store, ({ container }) => {
    const card = container.querySelector<HTMLElement>('.overview-card')
    assert.ok(card !== null, 'the tree card renders')
    assert.ok(
      card.querySelector('.overview-card-head-meta .overview-card-status-slot .status-dot-background') !== null,
      'idle root + tree background in-flight renders the hollow ring in trailing status slot',
    )
    assert.ok(card.querySelector('.overview-card-open .status-dot') === null)
    assert.ok(card.querySelector('.overview-card-head .status-dot-working') === null)
    const chip = card.querySelector('.overview-chip')
    assert.ok(chip !== null && chip.querySelector('.status-dot-working') !== null)
    assert.equal(chip.children[0]?.classList.contains('overview-chip-label'), true)
    assert.equal(chip.children[chip.children.length - 1]?.classList.contains('helmx-status-light'), true)
  })
})

test('ConversationOverview renders the card grid with honest facts and directly opens conversations in the main view', async () => {
  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    const cards = container.querySelectorAll('.overview-card')
    assert.equal(cards.length, 3, 'attention trees first, quiet tree last (all filter)')
    assert.ok(cards[0]!.textContent?.includes('出错的重构'), 'the needs-attention tree leads')
    assert.ok(cards[0]!.querySelector('.overview-card-head .status-dot') === null)
    assert.ok(cards[0]!.querySelector('.overview-chip .status-dot-blocked') !== null)
    assert.ok(cards[0]!.textContent?.includes('待审批子任务'))
    const attentionReason = cards[0]!.querySelector('.overview-card-attention')
    assert.equal(attentionReason?.textContent, 'Waiting for you')
    assert.equal(cards[0]!.querySelector('.overview-card-open')?.getAttribute('aria-describedby'), attentionReason?.id)
    assert.ok(cards[1]!.querySelector('.overview-card-head .status-dot-working') !== null)
    assert.ok(cards[1]!.textContent?.includes('正在检索文档'))
    assert.ok(container.textContent?.includes('3 conversation groups'))

    await actClick(cards[0] as HTMLElement)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 11 })
    assert.ok(store.getNavSlice().activeModal === null)

    const chip = container.querySelector<HTMLButtonElement>('.overview-chip')
    assert.ok(chip !== null)
    await actClick(chip)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 11 })
    assert.ok(store.getNavSlice().activeModal === null)

    // 回到总览主屏后再从卡片菜单触发「在右侧打开」
    await act(async () => {
      store.actions.openTarget({ kind: 'overview' })
    })

    const menuTrigger = cards[
      0]!.querySelector<HTMLButtonElement>('.overview-card-actions button[aria-haspopup="menu"]')
    assert.ok(menuTrigger !== null)
    const findOpenRight = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes('Open in right panel'),
      )

    await openDropdownTrigger(menuTrigger)
    const splitItem = findOpenRight()
    assert.ok(splitItem !== undefined)
    assert.ok(document.querySelectorAll('[role="separator"]').length > 0)
    await actClick(splitItem)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])

    await act(async () => {
      await flushMacrotask(0)
    })
    await openDropdownTrigger(menuTrigger)
    const splitItemAgain = findOpenRight()
    assert.ok(splitItemAgain !== undefined)
    await actClick(splitItemAgain)
    assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 11 })
  })
})

test('ConversationOverview clears the unread completion light and bucket count immediately when the conversation becomes viewed', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 8, status: 'done', unread: true }),
      conv({ id: 9, status: 'done', unread: false }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    assert.ok(cardById(container, 8)?.querySelector('.status-dot-done') !== null)
    assert.ok(cardById(container, 9)?.querySelector('.status-dot-done') === null)
    assert.ok(segTab(container, 'Unread')?.textContent?.includes('1'))
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 8 }, { split: true })
    })
    assert.ok(cardById(container, 8)?.querySelector('.status-dot-done') === null)
    assert.ok(segTab(container, 'Unread')?.textContent?.includes('0'))
  })
})

test('ConversationOverview bucket filter narrows the grid (segmented control) and rides the URL hash model', async () => {
  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    assert.equal(container.querySelectorAll('.overview-card').length, 3)
    const labels = [...container.querySelectorAll('.segmented-control-btn')].map((b) => b.textContent?.trim() ?? '')
    assert.ok(labels.length >= 4)
    for (const [idx, prefix] of ['All', 'Needs attention', 'Unread', 'Running'].entries()) {
      assert.equal(labels[idx]?.startsWith(prefix), true)
    }

    const runningTab = segTab(container, 'Running')
    assert.ok(runningTab !== undefined)
    await actClick(runningTab)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('在跑的调研'))
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview', params: { bucket: 'running' } })

    await actClick(segTab(container, 'All', true)!)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' })
    assert.equal(container.querySelectorAll('.overview-card').length, 3)

    await actClick(runningTab)
    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview'))
    })
    assert.equal(container.querySelectorAll('.overview-card').length, 3)
    assert.equal(store.getNavSlice().primaryTarget.kind, 'overview')
  })
})

test('ConversationOverview restores filter state from a deep-linked #/overview?sp.* location and repairs invalid params', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '出错的重构', profileId: 'assistant', status: 'error', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 3, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'overview', params: { profile: 'coder' } },
  })
  await withOverview(store, async ({ container }) => {
    assert.equal(container.querySelectorAll('.overview-card').length, 2)
    assert.ok(container.textContent?.includes('2 of 3 conversation groups'))
    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.bucket=bogus&sp.q=%E8%B0%83%E7%A0%94'))
    })
    await overviewSettle()
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview', params: { q: '调研' } })
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('在跑的调研'))
  })
})

test('ConversationOverview source filter: hidden when no automated trees exist; default view separates automated runs and banners automated failures', async () => {
  const regularOnly = overviewStore({
    conversations: [
      conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 3, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(regularOnly, ({ container }) => {
    assert.ok(container.querySelector('[aria-label="Filter by source"]') === null)
    assert.ok(container.querySelector('.overview-automated-banner') === null)
  })

  const mixed = overviewStore({
    conversations: [
      conv({ id: 10, title: '人类主线对话', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, title: 'Cron · morning', profileId: 'assistant', ownedBy: 'helmx',
        tags: ['trigger', 'cron:morning'], status: 'done', unread: true, createdAt: 9500, updatedAt: 9500 }),
      conv({ id: 12, title: 'Cron · broken', profileId: 'assistant', ownedBy: 'helmx', tags: ['trigger', 'cron:broken'],
        status: 'error', lastError: 'network timeout', createdAt: 9600, updatedAt: 9600 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(mixed, async ({ container }) => {
    const sourceTrigger = container.querySelector<HTMLElement>('[aria-label="Filter by source"]')
    assert.ok(sourceTrigger !== null)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('人类主线对话'))

    const viewBtn = container.querySelector<HTMLButtonElement>(
      '.overview-automated-banner .overview-automated-banner-btn')
    assert.ok(viewBtn !== null)
    await actClick(viewBtn)
    assert.deepEqual(mixed.getNavSlice().primaryTarget, {
      kind: 'overview',
      params: { source: 'automated', bucket: 'needs_attention' },
    })
    assert.match(sourceTrigger.textContent ?? '', /Automated \(2\)/)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.overview-card')?.textContent?.includes('Cron · broken'))
    assert.ok(container.querySelector('.overview-automated-banner') === null)
  })

  // zh-CN locale: automated count renders as 自动化会话 (2); when 0 automated cards (deep-linked), omits count
  const zhAutomated = overviewStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 10, title: '人类主线对话', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 11, title: 'Cron · morning', profileId: 'assistant', ownedBy: 'helmx', status: 'done', createdAt: 9500,
        updatedAt: 9500 }),
      conv({ id: 12, title: 'Cron · night', profileId: 'assistant', ownedBy: 'helmx', status: 'idle', createdAt: 9600,
        updatedAt: 9600 }),
    ],
    primaryTarget: { kind: 'overview', params: { source: 'automated' } },
  })
  await withOverview(zhAutomated, ({ container }) => {
    const trigger = container.querySelector<HTMLElement>('[aria-label="按来源筛选"]')
    assert.ok(trigger !== null)
    assert.match(trigger.textContent ?? '', /自动化会话 \(2\)/)
  })

  const zeroDeepLink = overviewStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 10, title: '人类主线对话', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    ],
    primaryTarget: { kind: 'overview', params: { source: 'automated' } },
  })
  await withOverview(zeroDeepLink, ({ container }) => {
    assert.equal(container.querySelector<HTMLElement>('[aria-label="按来源筛选"]')?.textContent?.trim(), '自动化会话')
  })
})

test('ConversationOverview card meta slot: contributions render with tree props; no contribution leaves zero residue', async () => {
  const received: Array<Record<string, unknown>> = []
  seedPluginClientModule('demo-desk', 'overview-meta.tsx', {
    AppOverviewCardMeta: (props: Record<string, unknown>) => {
      received.push(props)
      const root = props['rootConversation'] as { id: number }
      return e(
        'button',
        {
          type: 'button',
          className: 'app-overview-pill-stub',
          onClick: (event: React.SyntheticEvent) => event.stopPropagation(),
        },
        `A-1 @${root.id}`,
      )
    },
  })
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '应用会话', profileId: 'assistant', tags: ['app'], status: 'working', createdAt: 9000,
        updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 1, title: '子代理', status: 'idle', createdAt: 9100, updatedAt: 9100 }),
      conv({ id: 2, title: '常规会话', profileId: 'coder', status: 'idle', createdAt: 8000, updatedAt: 8000 }),
    ],
    plugins: [
      { id: 'demo-desk', name: 'Apps', version: '0.0.0', enabled: true, hooks: [], actions: [], tools: [],
        clientHashes: { 'overview-meta.tsx': 'seeded' } },
    ],
    primaryTarget: { kind: 'overview' },
    uiContributions: [
      {
        pluginId: 'demo-desk',
        surface: 'plugin.slot' as const,
        spec: {
          id: 'overview-card-meta',
          target: OVERVIEW_CARD_META_SLOT,
          scope: { tags: ['app'] },
          client: { module: 'overview-meta.tsx', export: 'AppOverviewCardMeta' },
        },
      },
    ],
  })
  await withOverview(store, async ({ container }) => {
    const findByText = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('.overview-card')].find((c) => c.textContent?.includes(text))
    assert.ok(findByText('常规会话')?.querySelector('.overview-card-meta-slot') === null)

    const appCard = findByText('应用会话')
    const pill = appCard?.querySelector<HTMLElement>('.overview-card-meta-slot .app-overview-pill-stub') ?? null
    assert.ok(pill !== null)
    assert.ok(pill.textContent?.includes('A-1 @1'))
    const last = received.at(-1)!
    assert.equal((last['rootConversation'] as { id: number }).id, 1)
    assert.deepEqual(last['memberIds'], [1, 11])

    await actClick(pill)
    assert.equal(store.getNavSlice().activeModal, null)

    await act(async () => {
      store.updateLive((state) => ({ ...state, uiContributions: [] }))
    })
    assert.ok(appCard?.querySelector('.overview-card-meta-slot') === null)
  })
})

test('Sidebar overview & rail dot contract: no topbar overview button, archived footer entry opens #/overview?sp.bucket=archived, and rail icon shows numberless status dot across spaces or when collapsed', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 50, title: '当前查看', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
      conv({ id: 60, title: '已归档历史', profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 6000, updatedAt: 6000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
  await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)), async ({ container }) => {
    for (const sel of ['.rail-overview-btn', '.sidebar-overview-entry', '.sidebar-overview-open-btn',
      '.overview-count-badge']) {
      assert.ok(container.querySelector(sel) === null, `${sel} is removed`)
    }

    const archivedBtn = container.querySelector<HTMLButtonElement>('.sidebar-view-archived-btn')
    assert.ok(archivedBtn !== null && archivedBtn.textContent?.includes('Archived conversations (1)'))
    await actClick(archivedBtn)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })

    const convSpaceBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Conversations space"]')
    assert.ok(convSpaceBtn?.classList.contains('rail-btn-active'))
    assert.ok(convSpaceBtn?.querySelector('.rail-space-dot') === null)

    await act(async () => {
      store.actions.pinWorkspaceTab('overview')
      store.actions.openSpace('settings')
    })
    assert.equal(store.getPrimaryTarget().kind, 'profiles')
    const convRailInSettings = container.querySelector<HTMLButtonElement>('.rail-space-btn')
    const railDot = convRailInSettings?.querySelector<HTMLElement>(
      '.helmx-status-light.rail-space-dot[data-tone="working"]')
    assert.ok(railDot !== null && railDot !== undefined && railDot.textContent === '' &&
      railDot.getAttribute('aria-hidden') === 'true')
    assert.equal(convRailInSettings?.getAttribute('aria-label')?.includes('1 running'), true)

    await act(async () => {
      store.actions.openSpace('conversations')
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
    assert.ok(container.querySelector('.rail-space-dot') === null)

    await act(async () => {
      store.actions.setSidebarCollapsed(true)
    })
    const collapsedDot = container.querySelector<HTMLElement>(
      '.helmx-status-light.rail-space-dot.rail-space-dot-collapsed-only[data-tone="working"]',
    )
    assert.ok(collapsedDot !== null && collapsedDot.textContent === '' &&
      collapsedDot.getAttribute('aria-hidden') === 'true')
  })

  const quiet = overviewStore({
    conversations: [conv({ id: 50, title: '安静', profileId: 'coder' })],
    primaryTarget: { kind: 'profiles' },
  })
  const html = renderToString(e(HelmxExternalStoreContext.Provider, { value: quiet }, e(Sidebar)))
  for (const token of ['rail-overview-btn', 'sidebar-overview-open-btn', 'rail-space-dot']) {
    assert.ok(!html.includes(token))
  }
})

test('ConversationOverview archived view: archived is a lifecycle/filter bucket, so no section header ever lights a status light for it', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '在跑的调研', profileId: 'coder', status: 'working', createdAt: 9000 }),
      conv({ id: 60, title: '已归档历史', profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 6000, updatedAt: 6000 }),
    ],
    primaryTarget: { kind: 'overview', params: { bucket: 'archived' } },
  })
  await withOverview(store, async ({ container }) => {
    assert.ok(container.querySelector('.overview-card') !== null)
    assert.equal(container.querySelectorAll('.overview-section').length, 0)
    assert.equal(container.querySelectorAll('.overview-sections .screen-section-head .helmx-status-light').length, 0)

    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.bucket=archived&sp.group=profile'))
    })
    await overviewSettle()
    const keys = sectionGroupKeys(container)
    assert.ok(keys.length > 0 && keys.every((k) => k?.startsWith('profile:') === true))
    assert.equal(container.querySelectorAll('.overview-sections .screen-section-head .helmx-status-light').length, 0)
  })
})

test('ConversationOverview data-ready gate: loading state before the first snapshot, honest empty only when truly synced', async () => {
  const loading = overviewStore({
    conversations: [],
    profilesLoaded: false,
    assetsLoaded: false,
    sseConnected: false,
    primaryTarget: { kind: 'overview' },
  })
  const mounted = await mountOverview(loading)
  try {
    assert.ok(mounted.container.textContent?.includes('Loading conversations'))
    assert.ok(!mounted.container.textContent?.includes('No conversations yet'))

    const empty = overviewStore({ conversations: [], primaryTarget: { kind: 'overview' } })
    await mounted.rerender(e(HostStoreProviders, { value: empty }, e(ConversationOverview)))
    assert.ok(mounted.container.textContent?.includes('No conversations yet'))
    assert.ok(!mounted.container.textContent?.includes('Loading conversations'))

    const stale = overviewScenarioStore()
    await mounted.rerender(e(HostStoreProviders, { value: stale }, e(ConversationOverview)))
    assert.ok(mounted.container.querySelectorAll('.overview-card').length > 0)
  } finally {
    mounted.unmount()
  }
})

test('ConversationOverview empty semantics: filtered no-match offers clear filters; a truly empty system stays distinct', async () => {
  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    await act(async () => {
      store.actions.setScreenParams({ q: '不存在的词' }, {})
    })
    await overviewSettle()
    assert.equal(container.querySelectorAll('.overview-card').length, 0)
    assert.ok(container.textContent?.includes('No conversations match'))
    assert.ok(!container.textContent?.includes('No conversations yet'))
    const clearBtn = container.querySelector<HTMLButtonElement>('.overview-clear-filters')
    assert.equal(clearBtn?.textContent, 'Clear filters')
    await actClick(clearBtn!)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' })
    assert.equal(container.querySelectorAll('.overview-card').length, 3)
  })
})

test('ConversationOverview +N more is a real entry: expanding reveals the remaining descendants in the same deterministic order', async () => {
  const conversations = [
    conv({ id: 1, title: '多子代理任务', profileId: 'assistant', status: 'working', createdAt: 9000, updatedAt: 9000 }),
    ...Array.from({ length: 7 }, (_, i) =>
      conv({ id: 11 + i, parentConversationId: 1, title: `子任务 ${i + 1}`, status: 'idle', createdAt: 9100 + i }),
    ),
  ]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview' } })
  await withOverview(store, async ({ container }) => {
    const chipLabels = () =>
      [...container.querySelectorAll(
        '.overview-chip')].map((c) => c.querySelector('.overview-chip-label')?.textContent ?? '')
    const collapsedLabels = chipLabels()
    assert.equal(collapsedLabels.length, OVERVIEW_DESCENDANT_LIMIT)

    const more = container.querySelector<HTMLButtonElement>('.overview-chip-more')
    assert.ok(more !== null && more.tagName === 'BUTTON')
    assert.equal(more.getAttribute('aria-expanded'), 'false')
    assert.equal(more.textContent, '+2 more')
    await actClick(more)

    const expandedLabels = chipLabels()
    assert.equal(expandedLabels.length, 7)
    assert.deepEqual(expandedLabels.slice(0, OVERVIEW_DESCENDANT_LIMIT), collapsedLabels)
    const collapse = container.querySelector<HTMLButtonElement>('.overview-chip-more')
    assert.equal(collapse?.getAttribute('aria-expanded'), 'true')
    assert.equal(collapse?.textContent, 'Show less')
    const navTarget = store.getNavSlice().primaryTarget
    assert.ok(navTarget.kind === 'overview' && navTarget.params === undefined)

    await actClick(collapse!)
    assert.equal(container.querySelectorAll('.overview-chip').length, OVERVIEW_DESCENDANT_LIMIT)
  })
})

test('ConversationOverview card semantics: #id sits left of title, status light trails like sidebar rows, keyboard focus works, and batch mode preserves status slot', async () => {
  const store = overviewScenarioStore()
  await withOverview(store, async ({ container }) => {
    const cards = [...container.querySelectorAll('.overview-card')]
    assert.equal(cards.length, 3)
    const workingCard = cards.find((el) => el.textContent?.includes('在跑的调研'))!
    const idleCard = cards.find((el) => el.textContent?.includes('安静会话'))!
    assert.ok(workingCard !== undefined && idleCard !== undefined)

    const open = workingCard.querySelector<HTMLButtonElement>('.overview-card-open')!
    assert.ok(open !== null && open.tagName === 'BUTTON')
    assert.equal(workingCard.querySelectorAll('button button').length, 0)
    assert.ok(open.querySelector('.nav-status-slot, .status-dot') === null)
    assert.equal(open.children.length, 2)
    assert.equal(open.children[0]?.classList.contains('overview-card-id'), true)
    assert.equal(open.children[0]?.textContent, '#2')
    assert.equal(open.children[1]?.classList.contains('overview-card-title'), true)
    assert.equal(open.children[1]?.textContent, '在跑的调研')

    const workingMeta = workingCard.querySelector('.overview-card-head-meta')
    const workingLight = workingMeta?.querySelector(
      '.overview-card-status-slot .helmx-status-light-working[role="status"][aria-label]')
    assert.ok(workingLight !== null && workingLight !== undefined)
    assert.ok(workingLight.querySelector('.status-dot-working') !== null)
    assert.ok((workingLight.getAttribute('aria-label') ?? '').length > 0)
    assert.equal(workingMeta?.classList.contains('overview-card-head-meta-actions-only'), false)
    assert.ok(workingCard.querySelector('.overview-card-peek-btn') === null)

    const idleMeta = idleCard.querySelector('.overview-card-head-meta')
    assert.ok(idleMeta !== null && idleMeta.querySelector('.overview-card-status-slot') === null)
    assert.equal(idleMeta.classList.contains('overview-card-head-meta-actions-only'), true)

    assert.equal(open.getAttribute('aria-pressed'), null)
    assert.equal(open.disabled, false)
    open.focus()
    assert.ok(document.activeElement === open)
    await actClick(open)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 2 })

    await actClick(container.querySelector<HTMLButtonElement>('.overview-batch-toggle')!)
    const batchWorking = cardById(container, 2)
    const batchIdle = cardById(container, 3)
    assert.ok(batchWorking?.querySelector('.overview-card-actions') === null)
    assert.ok(batchWorking?.querySelector(
      '.overview-card-head-meta .overview-card-status-slot .status-dot-working') !== null)
    assert.ok(batchIdle?.querySelector('.overview-card-head-meta') === null)

    const batchOpen = container.querySelector<HTMLButtonElement>('.overview-card-open')!
    assert.equal(batchOpen.getAttribute('aria-pressed'), 'false')
    await actClick(batchOpen)
    assert.equal(container.querySelector<HTMLElement>('.overview-card')?.classList.contains('is-selected'), true)
    assert.equal(container.querySelector<HTMLButtonElement>('.overview-card-open')?.getAttribute('aria-pressed'),
      'true')
  })
})

test('ConversationOverview compact meta line: profile, remote node and summary share one row', async () => {
  const store = overviewStore({
    conversations: [
      conv({
        id: 9,
        title: '远端调研',
        profileId: 'coder',
        nodeId: 'remote-1',
        status: 'working',
        doing: 'researching docs',
        createdAt: 9000,
        updatedAt: 9000,
      }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, ({ container }) => {
    const sub = container.querySelector<HTMLElement>('.overview-card .overview-card-sub')
    assert.ok(sub !== null)
    for (const piece of ['编码专员', '@remote-1', 'researching docs']) {
      assert.ok(sub.textContent?.includes(piece))
    }
    assert.ok(container.querySelector('.overview-card-node') === null)
    assert.equal(sub.querySelectorAll('.overview-card-sub > *').length, 5)
  })
})

test('ConversationOverview split instance navigates conversations into the same split pane', async () => {
  const store = overviewStore({
    profiles: [{ id: 'assistant', name: '个人助理' }],
    conversations: [conv({ id: 1, title: '出错的重构', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 })],
    primaryTarget: { kind: 'conversation', conversationId: 99 },
    rightTarget: { kind: 'overview' },
  })
  await withOverview(
    store,
    async ({ container }) => {
      const card = container.querySelector<HTMLElement>('.overview-card')!
      assert.ok(card !== null)
      const newTopicBtn = container.querySelector<HTMLButtonElement>('.overview-newtopic-btn')!
      await actClick(card)
      assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 1 })
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 99 })
      await actClick(newTopicBtn)
      assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'agent', profileId: 'assistant' })
    },
    true,
  )
})

test('ConversationOverview quiet cards collapse descendants by default into a single summary pill and expand in-card', async () => {
  const conversations = [
    conv({ id: 1, title: '已完成重构', profileId: 'assistant', status: 'idle', createdAt: 9000, updatedAt: 9000 }),
    ...Array.from({ length: 7 }, (_, i) =>
      conv({ id: 11 + i, parentConversationId: 1, title: `静默子任务 ${i + 1}`, status: 'idle', createdAt: 9100 + i }),
    ),
    conv({ id: 2, title: '单子会话树', profileId: 'assistant', status: 'idle', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 21, parentConversationId: 2, title: '唯一子任务', status: 'idle', createdAt: 8100 }),
  ]
  const store = overviewStore({ conversations, primaryTarget: { kind: 'overview' } })
  await withOverview(store, async ({ container }) => {
    const multiCard = cardById(container, 1)!
    const singleCard = cardById(container, 2)!
    assert.equal(multiCard.querySelectorAll('.overview-chip').length, 0)
    const toggle = () => multiCard.querySelector<HTMLButtonElement>('.overview-chip-more')!
    assert.equal(toggle().getAttribute('aria-expanded'), 'false')
    assert.equal(toggle().textContent, '7 sub-conversations')
    assert.equal(singleCard.querySelector('.overview-chip-more')?.textContent, '1 sub-conversation')

    await actClick(toggle())
    assert.equal(multiCard.querySelectorAll('.overview-chip').length, 7)
    assert.equal(toggle().textContent, 'Show less')
    assert.equal(toggle().getAttribute('aria-expanded'), 'true')

    await actClick(toggle())
    assert.equal(multiCard.querySelectorAll('.overview-chip').length, 0)
    assert.equal(toggle().textContent, '7 sub-conversations')
  })
})

test('ConversationOverview grouped stage renders non-empty status sections, flattens single-bucket view, and supports Group by via sp.group', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '出错的重构', profileId: 'assistant', status: 'blocked', createdAt: 9000 }),
      conv({ id: 2, title: '远端调研', profileId: 'coder', nodeId: 'remote-1', status: 'working', createdAt: 8000 }),
      conv({ id: 3, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 7000 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    const sections = [...container.querySelectorAll<HTMLElement>('.overview-section')]
    assert.deepEqual(sectionGroupKeys(container), ['bucket:needs_attention', 'bucket:running', 'bucket:quiet'])
    assert.ok(sections[0]!.textContent?.includes('Needs attention'))
    assert.ok(sections[1]!.textContent?.includes('Running'))
    assert.ok(sections[2]!.textContent?.includes('Idle'))
    assert.deepEqual(
      sections.map(
        (s) => s.querySelector('.screen-section-head .helmx-status-light')?.getAttribute('data-tone') ?? null),
      ['blocked', 'working', 'idle'],
    )
    for (const light of container.querySelectorAll('.overview-sections .screen-section-head .helmx-status-light')) {
      assert.equal(light.classList.contains('helmx-status-light-sm'), true)
      assert.equal(light.getAttribute('aria-hidden'), 'true')
    }

    const runningTab = segTab(container, 'Running')!
    await actClick(runningTab)
    assert.equal(container.querySelectorAll('.overview-section').length, 0)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)

    await actClick(segTab(container, 'All', true)!)
    await actClick(container.querySelector<HTMLElement>('[aria-label="Group by"]')!)
    const byAgentOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('By agent'),
    )
    assert.ok(byAgentOption !== undefined)
    await actKey(byAgentOption, 'Enter')
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview', params: { group: 'profile' } })
    assert.ok(container.textContent?.includes('3 conversation groups'))
    assert.deepEqual(sectionGroupKeys(container), ['profile:assistant', 'profile:coder'])

    await actClick(runningTab)
    assert.deepEqual(sectionGroupKeys(container), ['profile:coder'])

    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.group=node'))
    })
    await overviewSettle()
    assert.deepEqual(sectionGroupKeys(container), ['node:local', 'node:remote-1'])

    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.group=bogus'))
    })
    await overviewSettle()
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' })
  })
})

test('ConversationOverview DOM: renders live waiting/running stopwatches, settled totals, active chip stopwatches, and uses 0 timers when quiet / 1 shared timer when active', async () => {
  const { resetServerClock } = await import('../src/lib/server-clock.js')
  resetServerClock()
  const origSetInterval = globalThis.setInterval
  let intervalCount = 0
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalCount += 1
    return origSetInterval(...args)
  }) as typeof setInterval

  try {
    const quietStore = overviewStore({
      locale: 'zh-CN',
      conversations: [
        conv({
          id: 4,
          title: '已完成卡片',
          status: 'done',
          unread: true,
          runDurationMs: 125_000,
          createdAt: new Date(2026, 10, 10, 14, 0, 0).getTime(),
          updatedAt: new Date(2026, 10, 10, 14, 5, 0).getTime(),
        }),
        conv({ id: 5, title: '纯安静卡片', status: 'idle', runDurationMs: 0, createdAt: 5000, updatedAt: 5000 }),
        conv({ id: 51, parentConversationId: 5, title: '安静子会话', status: 'idle', createdAt: 5100 }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(quietStore, ({ container }) => {
      assert.equal(intervalCount, 0, 'all-quiet/done overview allocates 0 interval timers')
      const doneTime = cardById(container, 4)?.querySelector<HTMLElement>('.overview-card-sub-time') ?? null
      assert.ok(doneTime !== null)
      const updated = cardById(container, 4)?.querySelector('time')
      assert.equal(updated?.getAttribute('aria-label'), '更新于 2026-11-10 14:05:00')
      assert.match(updated?.textContent ?? '', /14:05$/)
      assert.equal(doneTime.textContent, '累计 2m5s')
      assert.match(doneTime.getAttribute('title') ?? '', /创建于 2026-11-10 14:00:00/)
      assert.match(doneTime.getAttribute('title') ?? '', /更新于 2026-11-10 14:05:00/)
      assert.ok(cardById(container, 5)?.querySelector('.overview-card-sub-time') === null)
    })

    const now = Date.now()
    const activeStore = overviewStore({
      locale: 'zh-CN',
      conversations: [
        conv({ id: 1, title: '等审批根', status: 'idle', createdAt: 9000 }),
        conv({ id: 11, parentConversationId: 1, title: '待批子代理', status: 'blocked', pendingAskCount: 1,
          pendingAskSince: now - 18_400, createdAt: 9100 }),
        conv({ id: 2, title: '运行根', status: 'working', runStartedAt: now - 65_400, createdAt: 8000 }),
        conv({ id: 21, parentConversationId: 2, title: '在跑子代理', status: 'working', runStartedAt: now - 12_400,
          createdAt: 8100 }),
        conv({ id: 22, parentConversationId: 2, title: '已完成子代理', status: 'done', runDurationMs: 9000,
          createdAt: 8050 }),
      ],
      primaryTarget: { kind: 'overview' },
    })
    await withOverview(activeStore, ({ container }) => {
      assert.equal(intervalCount, 1, 'multiple active cards and chips share exactly one setInterval')
      const waitingCard = cardById(container, 1)!
      assert.match(waitingCard.querySelector('.overview-card-sub-time-warn')?.textContent ?? '', /已等待 18s/)
      assert.match(waitingCard.querySelector('.overview-chip .overview-chip-elapsed-warn')?.textContent ?? '', /18s/)

      const runningCard = cardById(container, 2)!
      assert.match(runningCard.querySelector('.overview-card-sub-time')?.textContent ?? '', /1m05s/)
      const chips = [...runningCard.querySelectorAll<HTMLElement>('.overview-chip')]
      const workingChip = chips.find((el) => (el.textContent ?? '').includes('在跑子代理'))!
      const quietChip = chips.find((el) => (el.textContent ?? '').includes('已完成子代理'))!
      assert.match(workingChip.querySelector('.overview-chip-elapsed')?.textContent ?? '', /12s/)
      assert.ok(quietChip.querySelector('.overview-chip-elapsed') === null)
    })
  } finally {
    globalThis.setInterval = origSetInterval
    resetServerClock()
  }
})

test('ConversationOverview keyboard: cross-section grid navigation and ArrowRight/ArrowLeft trailing card menu (triggerTabIndex=-1)', async () => {
  const store = overviewStore({
    conversations: [
      conv({ id: 1, title: '需处理卡片', status: 'blocked', createdAt: 9000 }),
      conv({ id: 2, title: '运行中卡片', status: 'working', createdAt: 8000 }),
      conv({ id: 3, title: '空闲卡片', status: 'idle', createdAt: 7000 }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    const cards = [1, 2, 3].map((id) => cardById(container, id)!)
    const openBtns = cards.map((c) => c.querySelector<HTMLButtonElement>('.overview-card-open')!)
    const menuBtns = cards.map((c) => c.querySelector<HTMLButtonElement>('.overview-card-actions button')!)

    openBtns.forEach((btn, idx) => {
      btn.getBoundingClientRect = () =>
        ({
          left: 0,
          top: idx * 120,
          width: 300,
          height: 80,
          right: 300,
          bottom: idx * 120 + 80,
          x: 0,
          y: idx * 120,
          toJSON: () => ({}),
        }) as DOMRect
    })

    for (const menuBtn of menuBtns) {
      assert.equal(menuBtn.tabIndex, -1, 'overview card ... menu must be out of Tab order')
    }

    openBtns[0]!.focus()
    await actKey(openBtns[0]!, 'ArrowDown')
    assert.ok(document.activeElement === openBtns[1])

    await actKey(openBtns[1]!, 'End')
    assert.ok(document.activeElement === openBtns[2])

    await actKey(openBtns[2]!, 'ArrowRight')
    assert.ok(document.activeElement === menuBtns[2])

    await actKey(menuBtns[2]!, 'ArrowLeft')
    assert.ok(document.activeElement === openBtns[2])
  })
})

test('ConversationOverview renders project filter, Group by project, long-task duration hint, and background automation partition', async () => {
  const now = Date.now()
  const store = overviewStore({
    locale: 'zh-CN',
    conversations: [
      conv({
        id: 1,
        title: '长耗时构建任务',
        profileId: 'coder',
        cwd: '/workspace/alpha',
        status: 'working',
        runStartedAt: now - 135_000,
        runDurationMs: 25_000,
        createdAt: 9000,
      }),
      conv({
        id: 2,
        title: 'Beta 项目空闲',
        profileId: 'assistant',
        cwd: '/workspace/beta',
        pinned: true,
        status: 'idle',
        createdAt: 8000,
      }),
      conv({
        id: 3,
        title: 'Cron · nightly',
        profileId: 'coder',
        ownedBy: 'helmx',
        tags: ['trigger', 'cron:nightly'],
        status: 'error',
        lastError: 'worker timeout',
        lastEntryId: 77,
        createdAt: 9500,
      }),
    ],
    primaryTarget: { kind: 'overview' },
  })
  await withOverview(store, async ({ container }) => {
    // 1) Long-task duration hint
    const longCard = cardById(container, 1)!
    const longTime = longCard.querySelector<HTMLElement>('.overview-card-sub-time-long')
    assert.ok(longTime !== null && longTime.getAttribute('data-long') === 'true')
    assert.match(longTime.textContent ?? '', /已运行 2m15s/)
    assert.match(longTime.getAttribute('title') ?? '', /此前累计 25\.0s/)
    assert.match(longTime.getAttribute('title') ?? '', /长耗时任务/)

    // 2) Pinned badge on pinned card
    assert.ok(cardById(container, 2)?.querySelector('.overview-card-pin') !== null)

    // 3) Default human source hides background automation list (keeps banner jump prompt)
    assert.equal(container.querySelectorAll('.overview-card').length, 2)
    assert.ok(container.querySelector('.overview-automation-partition') === null)
    assert.ok(container.querySelector('.overview-automated-banner') !== null)

    // 4) Switching to source=all shows deduplicated human cards + background automation partition matching header count
    await act(async () => {
      store.actions.openTarget({ kind: 'overview', params: { source: 'all' } })
    })
    assert.equal(container.querySelectorAll('.overview-card').length, 3)
    assert.ok(container.querySelector('.screen-subtitle')?.textContent?.includes('3 / 3 个会话组'))
    const autoSection = container.querySelector<HTMLElement>('.overview-automation-partition')
    assert.ok(autoSection !== null && autoSection.textContent?.includes('后台自动化'))
    assert.equal(autoSection.querySelectorAll('.overview-card').length, 1)
    assert.ok(autoSection.textContent?.includes('Cron · nightly'))
    const autoJump = autoSection.querySelector<HTMLButtonElement>('.overview-error-jump-btn')
    assert.ok(autoJump !== null)
    await actClick(autoJump)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 3 })
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 3, entryId: '77' })

    // 5) Dedicated source=automated preserves the full automated card list without partition duplication
    await act(async () => {
      store.actions.openTarget({ kind: 'overview', params: { source: 'automated' } })
    })
    assert.ok(container.querySelector('.overview-automation-partition') === null)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(cardById(container, 3) !== undefined)

    // 6) source=all + bucket=needs_attention with only automated match shows partition without empty state
    await act(async () => {
      store.actions.openTarget({ kind: 'overview', params: { source: 'all', bucket: 'needs_attention' } })
    })
    assert.ok(container.querySelector('.overview-empty') === null)
    assert.ok(container.querySelector('.overview-automation-partition') !== null)
    assert.equal(container.querySelectorAll('.overview-card').length, 1)
    assert.ok(container.querySelector('.screen-subtitle')?.textContent?.includes('1 / 3 个会话组'))

    // 7) Default human source + bucket=needs_attention shows empty filtered state and keeps banner jump
    await act(async () => {
      store.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } })
    })
    assert.ok(container.querySelector('.overview-empty') !== null)
    assert.ok(container.querySelector('.overview-automation-partition') === null)
    assert.ok(container.querySelector('.overview-automated-banner') !== null)

    // Back to overview and filter by project via card tag + Group by project under source=all
    await act(async () => {
      store.actions.openTarget({ kind: 'overview' })
    })
    const projectTag = cardById(container, 2)?.querySelector<HTMLButtonElement>('.overview-card-project')
    assert.ok(projectTag !== undefined && projectTag !== null && projectTag.textContent?.includes('beta'))
    await actClick(projectTag)
    assert.deepEqual(store.getNavSlice().primaryTarget, {
      kind: 'overview',
      params: { project: '/workspace/beta' },
    })
    assert.equal(container.querySelectorAll('.overview-card').length, 1)

    await act(async () => {
      store.navActions.applyExternalLocation(parseLocationHash('#/overview?sp.source=all&sp.group=project'))
    })
    await overviewSettle()
    assert.deepEqual(sectionGroupKeys(container), [
      'project:/workspace/alpha',
      'project:/workspace/beta',
      'partition:automated',
    ])
  })
})
