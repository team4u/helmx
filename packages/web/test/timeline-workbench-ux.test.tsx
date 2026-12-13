import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ArtifactMetadata, ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import { type TimelineItem } from '../src/conversation/timeline-model.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { jsonResponse, makeConversation as makeBaseConv, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { resetSessionDocSubscriptions } from '../src/lib/session-docs.js'
import type { NormalizedComposerInsertPayload } from '../src/conversation/composer-insert-bridge.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const {
  clearPendingComposerInserts,
  registerComposerInsertTarget,
} = await import('../src/conversation/composer-insert-bridge.js')
const { HELMX_ARTIFACT_DRAG_MIME } = await import('../src/conversation/composer-drag-drop.js')

const e = React.createElement
const origCreateObjectUrl = URL.createObjectURL
const origRevokeObjectUrl = URL.revokeObjectURL
const mountedRoots: MountedDomRoot[] = []

describe('timeline-workbench-ux', () => {
  afterEach(() => {
    for (const m of mountedRoots.splice(0)) m.unmount()
    document.body.innerHTML = ''
    URL.createObjectURL = origCreateObjectUrl
    URL.revokeObjectURL = origRevokeObjectUrl
    localStorage.removeItem('helmx:locale')
    resetSessionDocSubscriptions()
    resetPluginClientCache()
  })

  function mountNode() {
    let cur: MountedDomRoot | undefined
    return {
      get host() {
        return cur!.host
      },
      render: async (store: HelmxExternalStore, node: React.ReactNode) => {
        const el = e(HostStoreProviders, { value: store }, node)
        if (cur === undefined) {
          cur = await mountDomRoot(el)
          mountedRoots.push(cur)
        } else {
          await cur.rerender(el)
        }
      },
    }
  }

  const makeConversation = (id: number, overrides: Partial<ConversationSummary> = {}) =>
    makeBaseConv(id, {
      title: `测试会话 ${id}`,
      cwd: '/root/code/helm',
      model: 'faux/model',
      thinkingLevel: 'medium',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
      ...overrides,
    })

  const makeArtifact = (
    id: string,
    kind: ArtifactMetadata['kind'],
    name: string,
    mimeType = 'text/plain',
    size = 128,
  ): ArtifactMetadata => ({
    id,
    conversationId: 1,
    kind,
    name,
    path: `artifacts/1/${name}`,
    mimeType,
    size,
    createdAt: 1_700_000_000_000,
  })

  const detailsMap = (convs: ConversationSummary[]) =>
    Object.fromEntries(convs.map((c) => [c.id, { ...c, entries: [] }]))

  const openPickerMenu = async (btn: HTMLButtonElement) => {
    await act(async () => {
      btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    return [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
  }

  const closePickerMenu = async (el: HTMLElement | null | undefined) => {
    await actKey(el, 'Escape')
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
  }

  function makeTimelineWithProcessTurns(prefix: string): TimelineItem[] {
    return [
      {
        kind: 'assistant',
        key: `${prefix}:turn:1`,
        entryIds: [`${prefix}:1`],
        live: false,
        segments: [
          {
            kind: 'step-group',
            key: `${prefix}:steps:1`,
            stepCount: 2,
            steps: [
              { kind: 'thinking', thinking: { key: `${prefix}:think:1`, text: `${prefix}-早期思考内容` } },
              { kind: 'tool', tool: { key: `${prefix}:tool:1`, callId: `${prefix}:call-1`, toolName: 'read_file', input: { path: 'README.md' }, status: 'done', isError: false, resultText: 'README' } },
            ],
          },
          { kind: 'text', key: `${prefix}:txt:1`, text: `${prefix} 第一轮答复` },
        ],
      },
      {
        kind: 'assistant',
        key: `${prefix}:turn:2`,
        entryIds: [`${prefix}:2`],
        live: false,
        segments: [
          {
            kind: 'step-group',
            key: `${prefix}:steps:2`,
            stepCount: 2,
            steps: [
              { kind: 'thinking', thinking: { key: `${prefix}:think:2`, text: `${prefix}-最新思考推理详情` } },
              { kind: 'tool', tool: { key: `${prefix}:tool:2`, callId: `${prefix}:call-2`, toolName: 'bash', input: { command: 'pnpm test' }, status: 'done', isError: false, resultText: 'pass' } },
            ],
          },
          { kind: 'text', key: `${prefix}:txt:2`, text: `${prefix} 最新一轮答复` },
        ],
      },
      {
        kind: 'assistant',
        key: `${prefix}:turn:3-plain`,
        entryIds: [`${prefix}:3`],
        live: false,
        segments: [{ kind: 'text', key: `${prefix}:txt:3`, text: `${prefix} 纯文本无过程步骤答复` }],
      },
    ]
  }

  test('ConversationTimeline Ctrl+O 仅作用于目标面板最新含过程回合且与手动点击不冲突', async () => {
    const convPrimary = makeConversation(1)
    const convSplit = makeConversation(2)
    const convDrawer = makeConversation(3)
    const drawerItems: TimelineItem[] = [
      {
        kind: 'assistant',
        key: 'drawer:turn:only-think',
        entryIds: ['drawer:1'],
        live: false,
        segments: [{
          kind: 'step-group',
          key: 'drawer:steps:1',
          stepCount: 1,
          steps: [{ kind: 'thinking', thinking: { key: 'drawer:think:1', text: '抽屉内单条思考' } }],
        }],
      },
    ]
    const store = makeTestStore({
      conversations: [convPrimary, convSplit, convDrawer],
      conversationDetails: detailsMap([convPrimary, convSplit, convDrawer]),
    })
    const ui = mountNode()
    await ui.render(
      store,
      e(
        'div',
        null,
        e(
          'div',
          { 'data-helmx-panel': 'primary', id: 'panel-primary' },
          e(
            ConversationTimeline,
            {
              conversation: convPrimary,
              detailEntries: [],
              timelineItems: makeTimelineWithProcessTurns('primary'),
              onRequestEdit: () => {},
            },
          ),
          e(
            'div',
            { className: 'conversation-drawer', id: 'panel-drawer' },
            e(
              ConversationTimeline,
              { conversation: convDrawer, detailEntries: [], timelineItems: drawerItems, onRequestEdit: () => {} },
            ),
          ),
        ),
        e(
          'div',
          { 'data-helmx-panel': 'split', id: 'panel-split' },
          e(
            ConversationTimeline,
            {
              conversation: convSplit,
              detailEntries: [],
              timelineItems: makeTimelineWithProcessTurns('split'),
              onRequestEdit: () => {},
            },
          ),
        ),
      ),
    )

    const primaryRoot = ui.host.querySelector('#panel-primary > .timeline-container')!
    const drawerRoot = ui.host.querySelector('#panel-drawer > .timeline-container')!
    const splitRoot = ui.host.querySelector('#panel-split > .timeline-container')!
    const primaryToggles = [...primaryRoot.querySelectorAll<HTMLButtonElement>('[data-process-toggle="root"]')]
    assert.equal(primaryToggles.length, 2)
    const primaryTurn1Toggle = primaryToggles[0]!
    const primaryTurn2Toggle =
      primaryRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="root"]')!
    const splitTurn2Toggle =
      splitRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="root"]')!
    const drawerToggle =
      drawerRoot.querySelector<HTMLButtonElement>('[data-latest-process-turn="true"] [data-process-toggle="root"]')!

    const fireCtrlO = (panel: 'primary' | 'split') =>
      act(async () => { window.dispatchEvent(new CustomEvent(
        'helmx:shortcut',
        { detail: { action: 'toggle-process-groups', panel } },
      )) })

    assert.deepEqual(
      [
        primaryTurn1Toggle,
        primaryTurn2Toggle,
        splitTurn2Toggle,
        drawerToggle,
      ].map((b) => b.getAttribute('aria-expanded')),
      ['false', 'false', 'false', 'false'],
    )

    await fireCtrlO('primary')
    assert.deepEqual(
      [
        primaryTurn1Toggle,
        primaryTurn2Toggle,
        splitTurn2Toggle,
        drawerToggle,
      ].map((b) => b.getAttribute('aria-expanded')),
      ['false', 'true', 'false', 'false'],
    )
    assert.match(primaryRoot.textContent ?? '', /primary-最新思考推理详情/)

    await fireCtrlO('primary')
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')

    await actClick(primaryTurn2Toggle)
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')
    await fireCtrlO('primary')
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')

    await actClick(primaryTurn2Toggle)
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')
    await actClick(primaryTurn2Toggle)
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')
    await fireCtrlO('primary')
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')

    await fireCtrlO('split')
    assert.equal(splitTurn2Toggle.getAttribute('aria-expanded'), 'true')
  })

  test('ConversationPane 顶栏类名、分屏隐藏容器、标题 Popover 与抽屉环境条及按钮顺序正确', async () => {
    const conv = makeConversation(
      42,
      { title: '端到端联调主会话', profileId: 'coder', nodeId: 'gpu-box-1', cwd: '/srv/app/repo', ownedBy: 'helmx' },
    )
    const baseStore = makeTestStore({
      profiles: [{ id: 'coder', name: 'Coder', tags: [] }],
      conversations: [conv],
      conversationDetails: detailsMap([conv]),
      conversationArtifacts: { 42: [makeArtifact('spill-only', 'spill', 'tool-out.txt')] },
    })

    const ui = mountNode()
    await ui.render(baseStore, e(ConversationPane, { conversationId: 42 }))
    assert.ok(ui.host.querySelector('button[aria-label^="New topic"]') !== null)

    const workbenchBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label="Workbench"]')!
    assert.equal(workbenchBtn.querySelector('.pane-action-label')?.textContent, 'Workbench')

    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
    const popover = document.body.querySelector('.pane-title-popover')!
    for (const pat of [/#42/, /gpu-box-1/, /\/srv\/app\/repo/, /helmx/]) assert.match(popover.textContent ?? '', pat)

    await actClick(workbenchBtn)
    assert.equal(baseStore.getRightOpen(), true)
    await actClick(workbenchBtn)
    assert.equal(baseStore.getRightOpen(), false)
    assert.equal(baseStore.zustand.getState().locationTargets.rightCollapsed, true)
    assert.ok(baseStore.getRightStage().tabs.length > 0)

    await ui.render(baseStore, e(ConversationPane, { conversationId: 42, isSplit: true, onPromoteToPrimary: () => {} }))
    assert.ok(ui.host.querySelector('.right-conv-surface-bar') === null)
    assert.ok(ui.host.querySelector('.split-close-btn') === null)

    const actionsContainer = ui.host.querySelector('.pane-actions')!
    const children = [...actionsContainer.children]
    const promoteIdx = children.findIndex((el) => el.classList.contains('right-stage-promote-btn') ||
      el.querySelector('.right-stage-promote-btn') !== null)
    const moreIdx = children.findIndex((el) => el.classList.contains('pane-more-menu'))
    assert.ok(promoteIdx >= 0 && moreIdx > promoteIdx)
    assert.ok([...actionsContainer.querySelectorAll('button[aria-label]')].every((btn) => btn.getAttribute('aria-label') !== 'Workbench'))
  })

  test('ConversationPane 子会话顶栏提供父会话回退入口并走统一导航', async () => {
    const parent = makeConversation(41, { title: '父任务' })
    const child = makeConversation(42, { title: '子任务', parentConversationId: 41 })
    const store = makeTestStore({ conversations: [parent, child], conversationDetails: detailsMap([child]) })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 42 }))
    const parentButton = ui.host.querySelector<HTMLButtonElement>('.pane-parent-link')!
    assert.ok(parentButton.textContent?.includes('父任务'))
    await actClick(parentButton)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  })

  test('ConversationPane 分叉会话顶栏提供源会话回跳按钮与标题浮层血统元信息', async () => {
    const source = makeConversation(41, { title: '原始探索' })
    const forked = makeConversation(42, { title: '分叉实验', forkedFrom: { conversationId: 41, entryId: 12 } })
    const store = makeTestStore({
      conversations: [source, forked],
      conversationDetails: detailsMap([forked]),
      primaryTarget: { kind: 'conversation', conversationId: 42 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 42 }))

    const forkBtn = ui.host.querySelector<HTMLButtonElement>('button.pane-fork-link')!
    assert.ok(forkBtn.querySelector('svg') !== null)
    assert.equal(forkBtn.textContent, 'Forked from 原始探索')
    assert.ok(ui.host.querySelector('.pane-fork-deleted') === null)

    await act(async () => { store.setLocale('zh-CN') })
    assert.equal(forkBtn.textContent, '分叉自 原始探索')

    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
    const popover = document.body.querySelector('.pane-title-popover')!
    assert.match(popover.textContent ?? '', /分叉自/)
    assert.match(popover.textContent ?? '', /#41 · 条目 #12/)

    await actClick(forkBtn)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  })

  test('ConversationPane 分叉源会话已删除时渲染不可点击静态标签并保留浮层已删除标记', async () => {
    const forked = makeConversation(43, { title: '孤立分叉', forkedFrom: { conversationId: 41, entryId: 9 } })
    const store = makeTestStore({
      conversations: [forked],
      conversationDetails: detailsMap([forked]),
      primaryTarget: { kind: 'conversation', conversationId: 43 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 43 }))

    assert.ok(ui.host.querySelector('button.pane-fork-link') === null)
    const deletedLabel = ui.host.querySelector<HTMLElement>('.pane-fork-deleted')!
    assert.equal(deletedLabel.tagName, 'SPAN')
    assert.ok(deletedLabel.querySelector('svg') !== null)
    assert.equal(deletedLabel.textContent, 'Forked from #41 (deleted)')

    await actClick(deletedLabel)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 43 })

    const titleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
    await actClick(titleBtn)
    const popover = document.body.querySelector('.pane-title-popover')!
    assert.match(popover.textContent ?? '', /#41 · entry #9 \(deleted\)/)

    await act(async () => { store.setLocale('zh-CN') })
    assert.equal(deletedLabel.textContent, '分叉自 #41（已删除）')
    assert.match(popover.textContent ?? '', /#41 · 条目 #9（已删除）/)
    await actClick(titleBtn)

    const forkedNoEntry = makeConversation(45, { title: '无锚点孤立分叉', forkedFrom: { conversationId: 41 } })
    const storeNoEntry = makeTestStore({
      conversations: [forkedNoEntry],
      conversationDetails: detailsMap([forkedNoEntry]),
      primaryTarget: { kind: 'conversation', conversationId: 45 },
    })
    await ui.render(storeNoEntry, e(ConversationPane, { key: 'conv-45', conversationId: 45 }))
    await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
    const popover2 = document.body.querySelector('.pane-title-popover')!
    assert.match(popover2.textContent ?? '', /#41 \(deleted\)/)
    assert.doesNotMatch(popover2.textContent ?? '', /entry #/)
  })

  test('ConversationPane 右侧舞台无条件隐藏顶栏返回芯片、血缘归入可点击标题浮层且主舞台保留返航', async () => {
    const allConvs = [
      makeConversation(1, { title: '根主会话' }),
      makeConversation(12, { title: '中间子代理', parentConversationId: 1 }),
      makeConversation(15, { title: '孙子代理', parentConversationId: 12 }),
      makeConversation(40, { title: '父会话' }),
      makeConversation(41, { title: '源会话' }),
      makeConversation(42, { title: '右屏分叉', forkedFrom: { conversationId: 41, entryId: 5 } }),
      makeConversation(47, { title: '孤立右屏分叉', forkedFrom: { conversationId: 999, entryId: 3 } }),
      makeConversation(46, { title: '直属子代理', parentConversationId: 41 }),
      makeConversation(
        44,
        { title: '子会话且带分叉源', parentConversationId: 40, forkedFrom: { conversationId: 41, entryId: 7 } },
      ),
    ]
    const convById = new Map(allConvs.map((c) => [c.id, c]))
    await withFetchStub(async (input) => {
      const m = /\/api\/conversations\/(\d+)/.exec(String(input))
      const found = m !== null ? convById.get(Number(m[1])) : undefined
      return jsonResponse(found !== undefined ? { ...found, entries: [] } : {})
    }, async () => {
      const store = makeTestStore({
        conversations: allConvs,
        conversationDetails: detailsMap(allConvs),
        primaryTarget: { kind: 'conversation', conversationId: 41 },
      })
      const ui = mountNode()

      await ui.render(store, e(ConversationPane, { conversationId: 46, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-parent-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const directParentBtn =
        document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link')!
      assert.match(directParentBtn.textContent ?? '', /#41 · 源会话/)
      await actClick(directParentBtn)
      assert.ok(document.body.querySelector('.pane-title-popover') === null)
      assert.equal(store.getRightStage().tabs.some((f) => f.kind === 'conversation' && f.conversationId === 41), false)

      await ui.render(store, e(ConversationPane, { conversationId: 42, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-fork-link') === null &&
        ui.host.querySelector('.pane-fork-deleted') === null)
      const forkTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      await actClick(forkTitleBtn)
      assert.match(document.body.querySelector('.pane-title-popover')?.textContent ?? '', /#41 · entry #5/)
      await actClick(forkTitleBtn)

      await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
      await ui.render(store, e(ConversationPane, { conversationId: 15, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-parent-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const grandParentLink =
        document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link')!
      assert.match(grandParentLink.textContent ?? '', /#12 · 中间子代理/)
      await actClick(grandParentLink)
      assert.ok(document.body.querySelector('.pane-title-popover') === null)
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 12 })

      await ui.render(store, e(ConversationPane, { conversationId: 42, isSplit: true }))
      assert.ok(ui.host.querySelector('.pane-fork-link') === null)
      await actClick(ui.host.querySelector<HTMLButtonElement>('.pane-title-btn'))
      const diffForkLink =
        document.body.querySelector<HTMLButtonElement>('.pane-title-popover button.pane-title-meta-link')!
      assert.match(diffForkLink.textContent ?? '', /#41 · entry #5/)
      await actClick(diffForkLink)
      assert.ok(document.body.querySelector('.pane-title-popover') === null)
      assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 41 })

      await ui.render(store, e(ConversationPane, { conversationId: 47, isSplit: true }))
      const deletedTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      await actClick(deletedTitleBtn)
      const deletedPopover = document.body.querySelector('.pane-title-popover')!
      assert.match(deletedPopover.textContent ?? '', /#999 · entry #3 \(deleted\)/)
      assert.ok(deletedPopover.querySelector('button.pane-title-meta-link') === null)
      await actClick(deletedTitleBtn)

      await ui.render(store, e(ConversationPane, { key: 'primary-fork', conversationId: 42 }))
      assert.ok(ui.host.querySelector('button.pane-fork-link') !== null)

      await ui.render(store, e(ConversationPane, { key: 'primary-child-forked', conversationId: 44 }))
      const primaryParentBtn = ui.host.querySelector<HTMLButtonElement>('.pane-parent-link')!
      assert.ok(primaryParentBtn !== null && ui.host.querySelector('.pane-fork-link') === null)
      const childTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      await actClick(childTitleBtn)
      const childPopover = document.body.querySelector('.pane-title-popover')!
      assert.match(childPopover.textContent ?? '', /#40 · 父会话/)
      assert.match(childPopover.textContent ?? '', /#41 · entry #7/)
      await actClick(childTitleBtn)
      await actClick(primaryParentBtn)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 40 })
    })
  })

  test('RightStage 通用防套娃不变量：全 5 类主目标正反向切换与窄屏/放大/桌面内联行为', () => {
    const origMatchMedia = window.matchMedia
    const origInnerWidth = window.innerWidth
    const setViewportWidth = (width: number): void => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
      window.matchMedia = ((query: string): MediaQueryList => {
        const minM = /\(min-width:\s*(\d+)px\)/.exec(query)
        const maxM = /\(max-width:\s*(\d+)px\)/.exec(query)
        const matches = minM !== null ? width >= Number(minM[1]) : maxM !== null ? width <= Number(maxM[1]) : false
        return {
          matches,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        } as MediaQueryList
      }) as typeof window.matchMedia
    }

    try {
      const mainConv = makeConversation(1, { title: '主会话' })
      const childConv = makeConversation(11, { title: '子会话', parentConversationId: 1 })
      const createStore = (primaryTarget: ResolvedTarget) =>
        makeTestStore({ conversations: [mainConv, childConv], primaryTarget })
      const onlyChild = [{ kind: 'conversation', conversationId: 11 }]

      const convTriggers: Array<(store: HelmxExternalStore) => void> = [
        (s) => s.actions.openRightConversation(1),
        (s) => s.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true }),
      ]
      for (const invoke of convTriggers) {
        setViewportWidth(768)
        const narrow = createStore({ kind: 'conversation', conversationId: 1 })
        narrow.actions.openRightConversation(11)
        assert.deepEqual(narrow.getRightStage().tabs, onlyChild)
        assert.equal(narrow.getRightOpen(), true)
        assert.equal(narrow.getNavSlice().focusedPanel, 'split')
        invoke(narrow)
        assert.deepEqual(narrow.getRightStage().tabs, onlyChild)
        assert.equal(narrow.getRightOpen(), false)
        assert.equal(narrow.zustand.getState().locationTargets.rightCollapsed, true)
        assert.equal(narrow.getRightMaximized(), false)
        assert.equal(narrow.getNavSlice().focusedPanel, 'primary')

        setViewportWidth(1280)
        const maxS = createStore({ kind: 'conversation', conversationId: 1 })
        maxS.actions.openRightConversation(11)
        maxS.actions.setRightMaximized(true)
        invoke(maxS)
        assert.deepEqual(maxS.getRightStage().tabs, onlyChild)
        assert.equal(maxS.getRightOpen(), false)
        assert.equal(maxS.zustand.getState().locationTargets.rightCollapsed, true)
        assert.equal(maxS.getRightMaximized(), false)
        assert.equal(maxS.getNavSlice().focusedPanel, 'primary')

        const inlineS = createStore({ kind: 'conversation', conversationId: 1 })
        inlineS.actions.openRightConversation(11)
        invoke(inlineS)
        assert.deepEqual(inlineS.getRightStage().tabs, onlyChild)
        assert.equal(inlineS.getRightOpen(), true)
        assert.equal(inlineS.zustand.getState().locationTargets.rightCollapsed, false)
        assert.equal(inlineS.getNavSlice().focusedPanel, 'primary')
      }

      setViewportWidth(1280)
      const noFocus = createStore({ kind: 'conversation', conversationId: 1 })
      noFocus.actions.openRightConversation(11)
      noFocus.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true, focus: false })
      assert.deepEqual(noFocus.getRightStage().tabs, onlyChild)
      assert.equal(noFocus.getRightOpen(), true)
      assert.equal(noFocus.getNavSlice().focusedPanel, 'split')

      const pluginsStore = createStore({ kind: 'plugins' })
      pluginsStore.actions.openRightConversation(11)
      pluginsStore.actions.openTarget({ kind: 'plugins' }, { split: true })
      assert.deepEqual(pluginsStore.getRightStage().tabs, onlyChild)
      assert.equal(pluginsStore.getNavSlice().focusedPanel, 'primary')
      pluginsStore.actions.openTarget({ kind: 'plugins', pluginId: 'builtin:changes' }, { split: true })
      assert.equal(pluginsStore.getRightStage().tabs.length, 2)
      pluginsStore.actions.openTarget({ kind: 'plugins', pluginId: 'builtin:changes' })
      assert.deepEqual(pluginsStore.getRightStage().tabs, onlyChild)

      setViewportWidth(768)
      const overviewStore = createStore({ kind: 'overview' })
      overviewStore.actions.openRightConversation(11)
      overviewStore.actions.openTarget({ kind: 'overview' }, { split: true })
      assert.deepEqual(overviewStore.getRightStage().tabs, onlyChild)
      assert.equal(overviewStore.getRightOpen(), false)
      assert.equal(overviewStore.getNavSlice().focusedPanel, 'primary')
      setViewportWidth(1280)
      overviewStore.actions.openTarget({ kind: 'overview', params: { bucket: 'running' } }, { split: true })
      assert.equal(overviewStore.getRightStage().tabs.length, 2)

      const noteA = {
        kind: 'screen' as const,
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { note: 'a.md' },
      }
      const noteB = {
        kind: 'screen' as const,
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { note: 'b.md' },
      }
      const screenStore = createStore(noteA)
      screenStore.actions.openRightConversation(11)
      screenStore.actions.openTarget(noteA, { split: true })
      assert.deepEqual(screenStore.getRightStage().tabs, onlyChild)
      assert.equal(screenStore.getNavSlice().focusedPanel, 'primary')
      screenStore.actions.openTarget(noteB, { split: true })
      assert.equal(screenStore.getRightStage().tabs.length, 2)
      screenStore.actions.openTarget(noteB)
      assert.deepEqual(screenStore.getRightStage().tabs, onlyChild)

      const agentStore = createStore({ kind: 'agent', profileId: 'coder' })
      agentStore.actions.openRightConversation(11)
      agentStore.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { split: true })
      assert.deepEqual(agentStore.getRightStage().tabs, onlyChild)
      assert.equal(agentStore.getNavSlice().focusedPanel, 'primary')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth })
      window.matchMedia = origMatchMedia
    }
  })

  test('ArtifactsTab 分离正式产物与 spill、支持预览下载与插件工作台', async () => {
    const registered = makeArtifact('art-reg', 'registered', 'summary-report.md', 'text/markdown', 2048)
    const uploaded = makeArtifact('art-up', 'upload', 'diagram.png', 'image/png', 4096)
    const spill1 = makeArtifact('art-spill-1', 'spill', 'bash-stdout-001.log', 'text/plain', 65_536)
    const spill2 = makeArtifact('art-spill-2', 'spill', 'bash-stdout-002.log', 'text/plain', 32_768)

    const fetchedUrls: string[] = []
    let failDownload = false
    URL.createObjectURL = (() => 'blob:mock-artifact-url') as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

    await withFetchStub(async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('/api/artifacts/') && !url.includes('inline=1') && failDownload) {
        return new Response('download err', { status: 500, statusText: 'Internal Server Error' })
      }
      if (url.includes('/api/artifacts/')) return new Response(
        new Blob(['hello-artifact'], { type: 'text/plain' }),
        { status: 200 },
      )
      return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
    }, async () => {
      const conv = makeConversation(1)
      const plugin = makePlugin({ id: 'builtin:workflow', name: '工作流', version: '1' })
      const wfPanel: PluginUiContribution = {
        pluginId: 'builtin:workflow',
        surface: 'workbench.panel',
        spec: {
          id: 'tasks',
          label: '任务图谱',
          icon: 'git-branch',
          order: 10,
          client: { module: 'index.tsx', export: 'TasksPanel' },
        },
      }
      const storeMixed = makeTestStore({
        conversations: [conv],
        plugins: [plugin],
        uiContributions: [wfPanel],
        workbenchOpen: true,
        workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [registered, uploaded, spill1, spill2] },
      })

      const ui = mountNode()
      await ui.render(
        storeMixed,
        e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
      )
      await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)

      assert.ok(ui.host.querySelector('.helmx-workbench-view .tabs-bar') === null)
      assert.ok(ui.host.querySelector('.right-stage-wb-header') === null)
      const tabTexts =
        [...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].map((el) => el.textContent?.trim())
      assert.ok(tabTexts.some((txt) => txt?.includes('Artifacts')) && !tabTexts.some((t) => /MEMORY/i.test(t ?? '')))

      assert.ok(ui.host.querySelector('.right-stage-tab-trailing .right-stage-collapse-btn') !== null)
      const pickerBtn =
        ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-wb-picker-btn')!
      assert.ok(pickerBtn.querySelector('.right-stage-wb-picker-label') === null &&
        pickerBtn.querySelector('svg.lucide-chevron-down') === null &&
          pickerBtn.querySelector('svg.lucide-layers') !== null)
      assert.equal(pickerBtn.getAttribute('aria-label'), 'Open in right panel')
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), null)
      assert.ok(ui.host.querySelector('.right-stage-tab-bar [role="tab"] svg.lucide-paperclip') !== null)

      const pickerItems = await openPickerMenu(pickerBtn)
      const artifactsPickerItem = pickerItems.find((el) => el.textContent?.includes('Artifacts'))!
      const wfPickerItem = pickerItems.find((el) => el.textContent?.includes('任务图谱'))!
      assert.equal(artifactsPickerItem.getAttribute('data-checked'), 'true')
      assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-icon svg.lucide-paperclip') !== null)
      assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-trailing .badge') !== null)
      assert.ok(wfPickerItem.querySelector('.helmx-dropdown-item-icon svg.lucide-git-branch') !== null)
      await closePickerMenu(artifactsPickerItem)

      const deliverables = ui.host.querySelector('[aria-label="Registered artifacts"]')!
      for (const pat of [
        /summary-report\.md/,
        /Registered artifact/,
        /diagram\.png/,
        /Uploaded attachment/,
      ]) assert.match(deliverables.textContent ?? '', pat)
      assert.doesNotMatch(deliverables.textContent ?? '', /bash-stdout-001\.log/)
      assert.ok(deliverables.querySelector('.helmx-list.helmx-list-compact') !== null)
      const mimes = [...deliverables.querySelectorAll('.artifact-mime')].map((el) => el.textContent ?? '')
      assert.ok(!mimes.includes('image/png') && !mimes.includes('text/markdown'))
      assert.ok(deliverables.querySelectorAll('.artifact-format').length >= 2)

      const spillToggle = ui.host.querySelector<HTMLButtonElement>('.artifact-spill-toggle')!
      assert.equal(spillToggle.getAttribute('aria-expanded'), 'false')
      assert.match(spillToggle.textContent ?? '', /Oversized tool output snapshot/)
      assert.match(spillToggle.textContent ?? '', /2/)
      assert.doesNotMatch(ui.host.textContent ?? '', /bash-stdout-001\.log/)

      await actClick(spillToggle)
      assert.equal(spillToggle.getAttribute('aria-expanded'), 'true')
      const spillList = ui.host.querySelector('.artifact-spill-list')!
      assert.match(spillList.textContent ?? '', /bash-stdout-001\.log/)
      assert.match(spillList.textContent ?? '', /bash-stdout-002\.log/)

      await actClick(spillList.querySelector<HTMLButtonElement>('button[aria-label="Preview bash-stdout-001.log"]'))
      assert.equal(storeMixed.getRightStage().previewKey, 'artifact:art-spill-1')
      assert.ok(storeMixed.getRightStage().tabs.some((f) => f.kind === 'artifact' && f.artifactId === 'art-spill-1'))

      failDownload = true
      const downloadRegBtn =
        ui.host.querySelector<HTMLButtonElement>('button[aria-label="Download summary-report.md"]')!
      await actClick(downloadRegBtn)
      await waitForCondition(() => storeMixed.getNotices().length === 1)
      assert.ok(fetchedUrls.includes('/api/artifacts/art-up/content?inline=1') &&
        fetchedUrls.includes('/api/artifacts/art-reg/content'))

      failDownload = false
      const beforeOk = fetchedUrls.length
      await actClick(downloadRegBtn)
      await waitForCondition(() => fetchedUrls.length > beforeOk)
      await flushMicrotasks()
      assert.equal(storeMixed.getNotices().length, 1)

      const conv2 = makeConversation(2)
      const spillOnlyStore = makeTestStore({
        conversations: [conv, conv2],
        workbenchOpen: true,
        workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [registered, uploaded, spill1, spill2], 2: [spill1] },
      })
      await ui.render(
        spillOnlyStore,
        e(RightStageShell, { activeConversationId: 2, inline: true, renderTargetPane: () => null }),
      )
      await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)
      assert.equal(ui.host.querySelector('.right-stage-tab-bar [role="tab"]')?.textContent?.trim(), 'Artifacts')
      assert.match(ui.host.textContent ?? '', /No registered artifacts or uploaded attachments yet/)
      assert.equal(ui.host.querySelector('.artifact-spill-toggle')?.getAttribute('aria-expanded'), 'false')
      const spillItems = await openPickerMenu(ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!)
      const spillArtifactsItem = spillItems.find((el) => el.textContent?.includes('Artifacts'))!
      assert.ok(spillArtifactsItem.querySelector('.badge') === null)
      await closePickerMenu(spillArtifactsItem)
      await flushMacrotask(0)

      const wfTabStore = makeTestStore({
        conversations: [conv],
        plugins: [plugin],
        uiContributions: [wfPanel],
        workbenchOpen: true,
        workbenchTab: 'plugin:builtin:workflow/tasks',
        conversationArtifacts: { 1: [registered, uploaded, spill1, spill2] },
      })
      seedPluginClientModule('builtin:workflow', 'index.tsx', {
        TasksPanel: ({ conversation }: { conversation?: { id?: number } }) =>
          e('div', null, `工作流任务树面板 #${conversation?.id ?? 0}`),
      })
      await ui.render(
        wfTabStore,
        e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
      )
      await waitForCondition(() => (ui.host.textContent ?? '').includes('工作流任务树面板 #1'))
      assert.ok(ui.host.querySelector('.right-stage-tab-bar [role="tab"] svg.lucide-git-branch') !== null)
      const wfPickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
      assert.equal(wfPickerBtn.getAttribute('data-badge-tone'), 'accent')
      const wfItems = await openPickerMenu(wfPickerBtn)
      const inactiveArtifacts = wfItems.find((el) => el.textContent?.includes('Artifacts'))!
      assert.equal(inactiveArtifacts.querySelector('.helmx-dropdown-item-trailing .badge')?.textContent?.trim(), '2')
      await closePickerMenu(inactiveArtifacts)
    })
  })

  test('WorkbenchDrawer supports en and zh-CN localization', async () => {
    const conv = makeConversation(1)
    const registered = makeArtifact('art-zh-reg', 'registered', 'report.md', 'text/markdown', 512)
    const storeZh = makeTestStore({
      locale: 'zh-CN',
      conversations: [conv],
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered] },
    })
    const ui = mountNode()
    await ui.render(
      storeZh,
      e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
    )
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)
    for (const sel of ['[aria-label="工作台面板"]', '[aria-label="收起右侧面板"]', '[aria-label="正式产物"]']) {
      assert.ok(ui.host.querySelector(sel) !== null)
    }
    assert.ok([...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('产物')))
    for (const pat of [/注册产物/, /预览/, /下载/]) assert.match(ui.host.textContent ?? '', pat)

    await act(async () => { storeZh.setLocale('en') })
    await ui.render(
      storeZh,
      e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
    )
    assert.ok(ui.host.querySelector('[aria-label="Workbench panel"]') !== null &&
      ui.host.querySelector('[aria-label="Collapse right panel"]') !== null)
    assert.ok([...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('Artifacts')))
    assert.match(ui.host.textContent ?? '', /Registered artifact/)
  })

  test('ConversationPane 加载失败分屏分支：显示错误与重试按钮，不重复渲染关闭分屏入口', () => {
    const html = renderToString(e(
      HostStoreProviders,
      { value: makeTestStore({ loadErrors: { 'conversation:42': '500 内部错误' } }) },
      e(ConversationPane, { conversationId: 42, isSplit: true }),
    ))
    assert.ok(html.includes('failed to load') && html.includes('500 内部错误') && html.includes('Retry') &&
      !html.includes('split-close-btn'))
  })

  test('ConversationPane 加载中分屏分支：直接展示加载态，不重复渲染关闭分屏入口', () => {
    const html = renderToString(e(
      HostStoreProviders,
      { value: makeTestStore({}) },
      e(ConversationPane, { conversationId: 42, isSplit: true }),
    ))
    assert.ok(html.includes('Loading conversation') && !html.includes('split-close-btn'))
  })

  test('ConversationPane 非分屏分支：早退不渲染分屏关闭按钮', () => {
    const html = renderToString(e(
      HostStoreProviders,
      { value: makeTestStore({}) },
      e(ConversationPane, { conversationId: 42 }),
    ))
    assert.ok(!html.includes('split-close-btn'))
  })

  test('动态工作台按 scope/order/public-doc badge 渲染，首帧前保留深链、确认不可用后回退首个页签', async () => {
    const requested = 'plugin:sample/queue'
    const selections: string[] = []
    const panels: PluginUiContribution[] = [
      {
        pluginId: 'sample',
        surface: 'workbench.panel',
        spec: {
          id: 'late',
          label: '后置面板',
          order: 30,
          json: { root: 'text', elements: { text: { type: 'Text', props: { text: '后置内容' } } } },
        },
      },
      {
        pluginId: 'sample',
        surface: 'workbench.panel',
        spec: {
          id: 'hidden',
          label: '其他档案',
          order: 0,
          scope: { profileIds: ['other'] },
          badge: { doc: 'hidden', countField: 'count' },
          json: {},
        },
      },
      {
        pluginId: 'sample',
        surface: 'workbench.panel',
        spec: {
          id: 'queue',
          label: '动态队列',
          order: 10,
          badge: { doc: 'stats', byConversationField: 'byConversation' },
          json: { root: 'text', elements: { text: { type: 'Text', props: { text: '队列内容' } } } },
        },
      },
    ]
    const docFetchUrls: string[] = []
    const conv = makeConversation(1, { profileId: 'coder' })

    await withFetchStub(async (input) => {
      const url = String(input)
      docFetchUrls.push(url)
      if (url === '/api/plugins/sample/docs/stats') return jsonResponse({
        key: 'stub',
        value: { byConversation: { '1': { count: 3, tone: 'warn', footerText: '3 项待处理' } } },
      })
      if (url.startsWith('/api/conversations/1') &&
        !url.includes('/input')) return jsonResponse({ ...conv, entries: [] })
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({
        sseConnected: false,
        workbenchOpen: true,
        workbenchTab: requested,
        plugins: [makePlugin({ id: 'sample', name: 'Sample' })],
      })
      const realSetTab = store.actions.setWorkbenchTab
      ;(store.actions as unknown as { setWorkbenchTab: (tab: string) => void }).setWorkbenchTab = (tab) => {
        selections.push(tab)
        realSetTab(tab)
      }
      const ui = mountNode()
      const rightEl = e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [])

      await act(async () => {
        store.setSseConnected(true)
        store.updateLive((prev) => ({ ...prev, conversations: [conv], uiContributions: panels }))
      })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [])
      await waitForCondition(() => (ui.host.textContent ?? '').includes('3 项待处理'))

      const items = await openPickerMenu(ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!)
      assert.deepEqual(
        items.map((el) => el.textContent?.trim()),
        ['动态队列3', 'Artifacts', '后置面板', 'Tasks overview', 'Search & open in right panel…'],
      )
      await closePickerMenu(items[0])
      assert.match(ui.host.textContent!, /3 项待处理/)
      assert.doesNotMatch(ui.host.textContent!, /其他档案/)
      assert.ok(!docFetchUrls.some((url) => url.includes('/docs/hidden')))

      await ui.render(store, e(ConversationPane, { conversationId: 1 }))
      const workbench = buttonByText(ui.host, 'Workbench')
      assert.match(workbench.textContent!, /3/)
      assert.doesNotMatch(workbench.textContent!, /103/)

      await act(async () => { realSetTab('plugin:sample/removed') })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [requested])
      assert.match(
        ui.host.querySelector('.right-stage-tab-bar [role="tab"][aria-selected="true"]')?.textContent ?? '',
        /动态队列/,
      )
      await act(async () => { store.updateLive((prev) => ({ ...prev, uiContributions: [] })) })
      await ui.render(store, rightEl)
      assert.deepEqual(selections, [requested, 'artifacts'])
      assert.doesNotMatch(ui.host.textContent!, /动态队列|3 项待处理/)
    })
  })

  test('RightStageShell 将 openRightWorkbench 的 params 透传给目标插件面板，并在再次聚焦或切页时更新/清理', async () => {
    const receivedParams: Array<Readonly<Record<string, unknown>> | undefined> = []
    seedPluginClientModule('sample', 'index.tsx', {
      FocusPanel: (props: { params?: Readonly<Record<string, unknown>> }) => {
        receivedParams.push(props.params)
        return e('div', { 'data-testid': 'focus-panel' }, String(props.params?.['runId'] ?? 'none'))
      },
    }, 'h1')
    const conv = makeConversation(1, { profileId: 'coder' })
    const store = makeTestStore({
      conversations: [conv],
      plugins: [makePlugin({ id: 'sample', name: 'Sample', clientHashes: { 'index.tsx': 'h1' } })],
      uiContributions: [{
        pluginId: 'sample',
        surface: 'workbench.panel',
        spec: { id: 'tasks', label: 'Tasks', order: 10, client: { module: 'index.tsx', export: 'FocusPanel' } },
      }],
    })
    store.actions.openRightWorkbench({ tab: 'plugin:sample/tasks', conversationId: 1, params: { runId: 'wf_first' } })
    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('[data-testid="focus-panel"]')?.textContent === 'wf_first')
    assert.deepEqual(receivedParams.at(-1), { runId: 'wf_first' })

    await act(async () => { store.actions.openRightWorkbench({
      tab: 'plugin:sample/tasks',
      conversationId: 1,
      params: { runId: 'wf_second' },
    }) })
    assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'wf_second')
    assert.deepEqual(receivedParams.at(-1), { runId: 'wf_second' })

    await act(async () => { store.actions.setWorkbenchTab('artifacts') })
    assert.equal(store.zustand.getState().workbench.workbenchParams, null)
    await act(async () => { store.actions.setWorkbenchTab('plugin:sample/tasks') })
    assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'none')
  })

  test('RightStageTabBar 紧凑切换器融合已打开标签（含子代理）与未打开工作台面板分段、还原真实图标并驱动 data-badge-tone', async () => {
    const conv1 = makeConversation(1, { title: '主会话' })
    const conv11 = makeConversation(11, { title: '子代理排查', parentConversationId: 1 })
    const registered = makeArtifact('art-compact-1', 'registered', 'report.md', 'text/markdown', 1024)
    const plugins = [
      makePlugin({ id: 'builtin:changes', name: '变更', version: '1' }),
      makePlugin({ id: 'builtin:workflow', name: '工作流', version: '1' }),
      makePlugin({ id: 'sample', name: 'Sample', version: '1' }),
    ]
    const panels: PluginUiContribution[] = [
      {
        pluginId: 'builtin:changes',
        surface: 'workbench.panel',
        spec: {
          id: 'changes',
          label: 'Changes',
          icon: 'file-diff',
          order: 10,
          badge: { doc: 'summary', byConversationField: 'byConversation' },
          json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Changes Body' } } } },
        },
      },
      {
        pluginId: 'builtin:workflow',
        surface: 'workbench.panel',
        spec: {
          id: 'tasks',
          label: 'Tasks',
          icon: 'git-branch',
          order: 30,
          badge: { doc: 'tasks', byConversationField: 'byConversation' },
          json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Tasks Body' } } } },
        },
      },
      {
        pluginId: 'sample',
        surface: 'workbench.panel',
        spec: {
          id: 'plain',
          label: 'Plain Panel',
          order: 40,
          json: { root: 't', elements: { t: { type: 'Text', props: { text: 'Plain Body' } } } },
        },
      },
    ]

    await withFetchStub(async (input) => {
      const url = decodeURIComponent(String(input))
      if (url === '/api/plugins/builtin:changes/docs/summary') return jsonResponse({
        key: 'summary',
        value: { byConversation: { '1': { count: 4, tone: 'warn' } } },
      })
      if (url === '/api/plugins/builtin:workflow/docs/tasks') return jsonResponse({
        key: 'tasks',
        value: { byConversation: { '1': { count: 2, tone: 'accent' } } },
      })
      if (url.startsWith('/api/conversations/11')) return jsonResponse({ ...conv11, entries: [] })
      if (url.startsWith('/api/conversations/1')) return jsonResponse({ ...conv1, entries: [] })
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({
        conversations: [conv1, conv11],
        conversationDetails: detailsMap([conv1, conv11]),
        plugins,
        uiContributions: panels,
        workbenchOpen: true,
        workbenchTab: 'artifacts',
        conversationArtifacts: { 1: [registered] },
      })
      store.actions.openRightConversation(11)
      store.actions.activateRightTab('wb:primary:artifacts')

      const ui = mountNode()
      await ui.render(
        store,
        e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
      )
      await waitForCondition(() => ui.host.querySelector('.right-stage-wb-picker-btn')?.getAttribute('data-badge-tone') === 'warn')
      const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
      assert.ok(pickerBtn.querySelector('.right-stage-wb-picker-label') === null &&
        pickerBtn.querySelector('svg.lucide-chevron-down') === null)
      assert.equal(pickerBtn.getAttribute('aria-label'), 'Open in right panel')
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'warn')

      await actClick(ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger'))
      const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      const openKeys =
        [...dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row[data-tab-key]')].map((el) => el
          .getAttribute('data-tab-key'))
      assert.ok(openKeys.includes('wb:primary:artifacts') && openKeys.includes('c:11'))
      assert.equal(dialog.querySelector('.helmx-tab-switcher-section-label')?.textContent?.trim(), 'Workbench')

      const sectionKeys =
        [...dialog.querySelectorAll<HTMLElement>(
          '.helmx-tab-switcher-row[data-section-item-key]'
        )].map((el) => el.getAttribute('data-section-item-key'))
      assert.deepEqual(
        sectionKeys,
        ['plugin:builtin:changes/changes', 'plugin:builtin:workflow/tasks', 'plugin:sample/plain'],
      )

      const changesRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:builtin:changes/changes"]')!
      assert.ok(changesRow.querySelector('svg.lucide-file-diff') !== null &&
        changesRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim() === '4')
      const tasksRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:builtin:workflow/tasks"]')!
      assert.ok(tasksRow.querySelector('svg.lucide-git-branch') !== null &&
        tasksRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim() === '2')
      const plainRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:sample/plain"]')!
      assert.ok(plainRow.querySelector('svg.lucide-layers') !== null &&
        plainRow.querySelector('.helmx-tab-switcher-trailing') === null)

      await actClick(changesRow.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item'))
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)
      assert.equal(store.getRightStage().activeKey, 'wb:primary:plugin:builtin:changes/changes')
      assert.ok(
        ui.host.querySelector('.right-stage-tab-bar [role="tab"][aria-selected="true"] svg.lucide-file-diff') !== null
      )
      assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'accent')
    })
  })

  test('RightStageTabBar 紧凑标签列表与桌面工作台面板菜单在 popstate、hashchange 或收起右舞台时自动关闭无残留', async () => {
    const conv1 = makeConversation(1, { title: '主会话' })
    const conv11 = makeConversation(11, { title: '子代理会话', parentConversationId: 1 })
    const store = makeTestStore({
      conversations: [conv1, conv11],
      conversationDetails: detailsMap([conv1, conv11]),
      workbenchOpen: true,
      workbenchTab: 'artifacts',
    })
    store.actions.openRightConversation(11)
    store.actions.activateRightTab('wb:primary:artifacts')

    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)

    const compactTrigger =
      ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-wb-picker-btn')!
    const dismissTriggers: Array<() => void> = [
      () => window.dispatchEvent(new Event('popstate')),
      () => window.dispatchEvent(new Event('hashchange')),
      () => store.actions.collapseRightStage(),
    ]

    for (const fire of dismissTriggers) {
      await actClick(compactTrigger)
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
      await act(async () => { fire() })
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)
    }
    await act(async () => { store.actions.expandRightStage() })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)

    for (const fire of dismissTriggers) {
      await openPickerMenu(pickerBtn)
      await act(async () => { fire() })
      await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
      await flushMacrotask(0)
    }
    await act(async () => { store.actions.expandRightStage() })
    assert.ok(document.querySelector('.pane-more-popover [role="menuitem"]') === null)
  })

  test('ArtifactsTab 分类筛选/搜索、关联回合跳转、引用回填/拖放与父子任务关联分组（含未授权跨会话回退）', async () => {
    clearPendingComposerInserts()
    const delivered: NormalizedComposerInsertPayload[] = []
    const unregister = registerComposerInsertTarget({
      conversationId: 1,
      panel: 'primary',
      isActive: () => true,
      apply: (payload) => delivered.push(payload),
    })
    try {
      const parentConv = makeConversation(1, { title: 'Root Conv' })
      const childConv = makeConversation(2, { title: 'Subtask Two', parentConversationId: 1 })
      const unrelatedConv = makeConversation(3, { title: 'Unrelated Conv' })
      const reg1 = makeArtifact('art-r1', 'registered', 'report-alpha.md', 'text/markdown', 100)
      const reg2 = makeArtifact('art-r2', 'registered', 'report-beta.md', 'text/markdown', 120)
      const reg3 = makeArtifact('art-r3', 'registered', 'notes.txt', 'text/plain', 80)
      const up1 = makeArtifact('art-u1', 'upload', 'input-spec.txt', 'text/plain', 50)
      const up2 = makeArtifact('art-u2', 'upload', 'patch.diff', 'text/plain', 60)
      const spill1 = makeArtifact('art-s1', 'spill', 'bash-log.txt', 'text/plain', 500)
      const childArt = { ...makeArtifact('art-child', 'registered', 'sub-result.md', 'text/markdown', 90), conversationId: 2 }

      const detail1 = {
        ...parentConv,
        entries: [
          {
            id: '10',
            createdAt: 1000,
            kind: 'helmx.input' as const,
            data: { text: 'analyze', attachments: [{ artifactId: 'art-u1', name: 'input-spec.txt' }] },
            model: [],
          },
          {
            id: '11',
            createdAt: 1001,
            kind: 'pi.assistant' as const,
            data: {},
            model: [{ role: 'assistant', content: [{ type: 'text', text: 'saved artifact://art-r1' }] }],
          },
        ],
      }

      const store = makeTestStore({
        conversations: [parentConv, childConv, unrelatedConv],
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversationDetails: { 1: detail1 },
        conversationArtifacts: { 1: [reg1, reg2, reg3, up1, up2, spill1], 2: [childArt] },
        workbenchOpen: true,
        workbenchTab: 'artifacts',
      })

      const ui = mountNode()
      await ui.render(
        store,
        e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }),
      )
      await waitForCondition(() => ui.host.querySelector('.workbench-artifacts-controls') !== null)

      // 搜索过滤 >= 6 项
      const searchInput = ui.host.querySelector<HTMLInputElement>('.workbench-artifacts-controls input')!
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(searchInput, 'alpha')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await waitForCondition(() => ui.host.querySelectorAll('[data-artifact-id]').length === 1)
      assert.ok(ui.host.querySelector('[data-artifact-id="art-r1"]') !== null)

      // 清空搜索后测试回合跳转与引用
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
        setter.call(searchInput, '')
        searchInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await waitForCondition(() => ui.host.querySelector('[data-artifact-id="art-u1"]') !== null)

      // 定位至产生/引用该产物的对话条目
      const rowReg1 = ui.host.querySelector<HTMLElement>('[data-artifact-id="art-r1"]')!
      assert.match(rowReg1.textContent ?? '', /Turn #1/)
      const locateBtn = rowReg1.querySelector<HTMLButtonElement>('button[aria-label="Locate in conversation"]')!
      await actClick(locateBtn)
      assert.deepEqual(store.zustand.getState().nav.highlightedEntry, { conversationId: 1, entryId: '10' })

      // 本会话授权产物点击引用附带附件；拖拽写入 MIME
      const refBtn = rowReg1.querySelector<HTMLButtonElement>('button[aria-label="Reference in composer"]')!
      await actClick(refBtn)
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0]!.attachments[0]?.artifactId, 'art-r1')

      const dragMap = new Map<string, string>()
      await act(async () => {
        const ev = new Event('dragstart', { bubbles: true, cancelable: true }) as unknown as DragEvent
        Object.defineProperty(ev, 'dataTransfer', {
          value: {
            effectAllowed: '',
            setData: (k: string, v: string) => dragMap.set(k, v),
          },
        })
        rowReg1.dispatchEvent(ev)
      })
      assert.match(dragMap.get(HELMX_ARTIFACT_DRAG_MIME) ?? '', /"artifactId":"art-r1"/)

      // 展开子任务关联产物分组：子任务产物对父会话未授权直接作为 attachments，回退为文本指针
      const relatedToggle = ui.host.querySelector<HTMLButtonElement>('.artifact-related-section .artifact-spill-toggle')!
      await actClick(relatedToggle)
      await waitForCondition(() => ui.host.querySelector('[data-artifact-id="art-child"]') !== null)
      const childRow = ui.host.querySelector<HTMLElement>('[data-artifact-id="art-child"]')!
      const childRefBtn = childRow.querySelector<HTMLButtonElement>('button[aria-label="Reference in composer"]')!
      await actClick(childRefBtn)
      assert.equal(delivered.length, 2)
      assert.equal(delivered[1]!.attachments.length, 0)
      assert.match(delivered[1]!.insertText ?? '', /artifact:art-child/)
    } finally {
      unregister()
      clearPendingComposerInserts()
    }
  })
})
