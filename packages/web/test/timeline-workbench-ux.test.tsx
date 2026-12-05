import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type { ArtifactMetadata, ConversationSummary, PluginSummary, PluginUiContribution } from '@helmx/protocol'
import { type TimelineItem } from '../src/conversation/timeline-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions, type ResolvedTarget } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { jsonResponse } from '@helmx/test-kit'
import { flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { seedPluginClientModule, resetPluginClientCache } from '../src/lib/plugin-client.js'
import { resetSessionDocSubscriptions } from '../src/lib/session-docs.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { RightStageContext } = await import('../src/ui/right-stage-context.js')

const e = React.createElement
const origFetch = globalThis.fetch
const origCreateObjectUrl = URL.createObjectURL
const origRevokeObjectUrl = URL.revokeObjectURL

const roots: Array<{ root: Root; host: HTMLElement }> = []
describe("timeline-workbench-ux", () => {


  afterEach(async () => {
    while (roots.length > 0) {
      const item = roots.pop()!
      await act(async () => {
        item.root.unmount()
      })
      item.host.remove()
    }
    document.body.innerHTML = ''
    globalThis.fetch = origFetch
    URL.createObjectURL = origCreateObjectUrl
    URL.revokeObjectURL = origRevokeObjectUrl
    resetSessionDocSubscriptions()
    resetPluginClientCache()
  }, { timeout: 60_000 })

  function mountNode() {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    roots.push({ root, host })
    return {
      host,
      render: async (store: HelmxExternalStore, node: React.ReactNode) => {
        await act(async () => {
          root.render(e(HostStoreProviders, { value: store }, node))
        })
      },
    }
  }

  function makeConversation(
    id: number,
    overrides: Partial<ConversationSummary> = {},
  ): ConversationSummary {
    return {
      id,
      title: `测试会话 ${id}`,
      profileId: 'assistant',
      tags: [],
      ownedBy: 'human',
      nodeId: 'local',
      cwd: '/root/code/helm',
      model: 'faux/model',
      thinkingLevel: 'medium',
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
      ...overrides,
    }
  }

  function makeArtifact(
    id: string,
    kind: ArtifactMetadata['kind'],
    name: string,
    mimeType = 'text/plain',
    size = 128,
  ): ArtifactMetadata {
    return {
      id,
      conversationId: 1,
      kind,
      name,
      path: `artifacts/1/${name}`,
      mimeType,
      size,
      createdAt: 1_700_000_000_000,
    }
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
              {
                kind: 'tool',
                tool: {
                  key: `${prefix}:tool:1`,
                  callId: `${prefix}:call-1`,
                  toolName: 'read_file',
                  input: { path: 'README.md' },
                  status: 'done',
                  isError: false,
                  resultText: 'README',
                },
              },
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
              {
                kind: 'tool',
                tool: {
                  key: `${prefix}:tool:2`,
                  callId: `${prefix}:call-2`,
                  toolName: 'bash',
                  input: { command: 'pnpm test' },
                  status: 'done',
                  isError: false,
                  resultText: 'pass',
                },
              },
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

  test('ConversationTimeline Ctrl+O 仅作用于目标面板最新含过程回合且与手动点击不冲突', { timeout: 60_000 }, async () => {
    const convPrimary = makeConversation(1)
    const convSplit = makeConversation(2)
    const convDrawer = makeConversation(3)
    const primaryItems = makeTimelineWithProcessTurns('primary')
    const splitItems = makeTimelineWithProcessTurns('split')
    const drawerItems: TimelineItem[] = [
      {
        kind: 'assistant',
        key: 'drawer:turn:only-think',
        entryIds: ['drawer:1'],
        live: false,
        segments: [
          {
            kind: 'step-group',
            key: 'drawer:steps:1',
            stepCount: 1,
            steps: [{ kind: 'thinking', thinking: { key: 'drawer:think:1', text: '抽屉内单条思考' } }],
          },
        ],
      },
    ]

    const store = makeTestStore({
      conversations: [convPrimary, convSplit, convDrawer],
      conversationDetails: {
        1: { ...convPrimary, entries: [] },
        2: { ...convSplit, entries: [] },
        3: { ...convDrawer, entries: [] },
      },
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
          e(ConversationTimeline, {
            conversation: convPrimary,
            detailEntries: [],
            timelineItems: primaryItems,
            onRequestEdit: () => {},
          }),
          e(
            'div',
            { className: 'conversation-drawer', id: 'panel-drawer' },
            e(ConversationTimeline, {
              conversation: convDrawer,
              detailEntries: [],
              timelineItems: drawerItems,
              onRequestEdit: () => {},
            }),
          ),
        ),
        e(
          'div',
          { 'data-helmx-panel': 'split', id: 'panel-split' },
          e(ConversationTimeline, {
            conversation: convSplit,
            detailEntries: [],
            timelineItems: splitItems,
            onRequestEdit: () => {},
          }),
        ),
      ),
    )

    const primaryRoot = ui.host.querySelector('#panel-primary > .timeline-container')!
    const drawerRoot = ui.host.querySelector('#panel-drawer > .timeline-container')!
    const splitRoot = ui.host.querySelector('#panel-split > .timeline-container')!
    const primaryToggles = [...primaryRoot.querySelectorAll<HTMLButtonElement>('[data-process-toggle="root"]')]
    assert.equal(primaryToggles.length, 2)
    const primaryTurn1Toggle = primaryToggles[0]!
    const primaryTurn2Toggle = primaryRoot.querySelector('[data-latest-process-turn="true"] [data-process-toggle="root"]') as HTMLButtonElement
    const splitTurn2Toggle = splitRoot.querySelector('[data-latest-process-turn="true"] [data-process-toggle="root"]') as HTMLButtonElement
    const drawerToggle = drawerRoot.querySelector('[data-latest-process-turn="true"] [data-process-toggle="root"]') as HTMLButtonElement

    assert.equal(primaryTurn1Toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(splitTurn2Toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(drawerToggle.getAttribute('aria-expanded'), 'false')

    // 按 Ctrl+O（primary 面板）：仅展开 primary 最新含过程回合（含思考详情）
    await act(async () => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'primary' } }))
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(primaryTurn1Toggle.getAttribute('aria-expanded'), 'false', '较早回合应保持折叠')
    assert.equal(splitTurn2Toggle.getAttribute('aria-expanded'), 'false', '分屏面板不应被误触')
    assert.equal(drawerToggle.getAttribute('aria-expanded'), 'false', '子会话抽屉不应响应 Ctrl+O')
    assert.match(primaryRoot.textContent ?? '', /primary-最新思考推理详情/)

    // 再次按 Ctrl+O（primary 面板）：折叠最新含过程回合
    await act(async () => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'primary' } }))
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')

    // 手动点击展开后，再按 Ctrl+O 应基于真实 DOM 展开态直接收起（不与手动状态打架）
    await act(async () => {
      primaryTurn2Toggle.click()
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')
    await act(async () => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'primary' } }))
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')

    // 手动点击折叠后，再按 Ctrl+O 应直接展开
    await act(async () => {
      primaryTurn2Toggle.click()
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')
    await act(async () => {
      primaryTurn2Toggle.click()
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'primary' } }))
    })
    assert.equal(primaryTurn2Toggle.getAttribute('aria-expanded'), 'true')

    // 单独对 split 面板发 Ctrl+O：只展开 split 面板
    await act(async () => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'split' } }))
    })
    assert.equal(splitTurn2Toggle.getAttribute('aria-expanded'), 'true')
  })

  test('ConversationPane 顶栏类名、分屏隐藏容器、标题 Popover 与抽屉环境条及按钮顺序正确', { timeout: 60_000 }, async () => {
    const conv = makeConversation(42, {
      title: '端到端联调主会话',
      profileId: 'coder',
      nodeId: 'gpu-box-1',
      cwd: '/srv/app/repo',
      ownedBy: 'helmx',
    })
    const baseStore = makeTestStore({
      profiles: [{ id: 'coder', name: 'Coder', tags: [] }],
      conversations: [conv],
      conversationDetails: { 42: { ...conv, entries: [] } },
      conversationArtifacts: {
        42: [makeArtifact('spill-only', 'spill', 'tool-out.txt')],
      },
    })

    const ui = mountNode()
    // 1) 主屏无分屏态：有 .pane-action-label、标题点击打开详情 Popover，工作台在仅有 spill 时仍可点击；
    //    且 ownedBy='helmx' 会话只要所属角色人类可选，顶栏同样开放「新话题」按钮
    await ui.render(baseStore, e(ConversationPane, { conversationId: 42 }))

    const newTopicBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label^="New topic"]')
    assert.ok(newTopicBtn !== null, 'ownedBy=helmx 会话所属角色为人类可选时，顶栏应允许新建话题')

    const workbenchBtn = ui.host.querySelector('button[aria-label="Workbench"]') as HTMLButtonElement | null
    assert.ok(workbenchBtn)
    assert.ok(workbenchBtn.querySelector('.pane-action-label'), '工作台文字须包裹 .pane-action-label')
    assert.equal(workbenchBtn.querySelector('.pane-action-label')?.textContent, 'Workbench')
    assert.ok(ui.host.querySelector('.pane-split-btn') === null, '主对话顶栏不再渲染冗余分屏切换按钮')

    const titleBtn = ui.host.querySelector('.pane-title-btn') as HTMLButtonElement | null
    assert.ok(titleBtn, '顶栏标题应可点击展开元信息 Popover')
    await act(async () => {
      titleBtn.click()
    })
    const popover = document.body.querySelector('.pane-title-popover')
    assert.ok(popover, '点击标题后应渲染 .pane-title-popover')
    assert.match(popover.textContent ?? '', /#42/)
    assert.match(popover.textContent ?? '', /gpu-box-1/)
    assert.match(popover.textContent ?? '', /\/srv\/app\/repo/)
    assert.match(popover.textContent ?? '', /helmx/)

    // 2) 主屏 [Workbench] 按钮支持无损展开/收起右侧舞台
    await act(async () => {
      workbenchBtn.click()
    })
    assert.equal(baseStore.getRightOpen(), true)
    await act(async () => {
      workbenchBtn.click()
    })
    assert.equal(baseStore.getRightOpen(), false)
    assert.equal(baseStore.getLocationTargetsSlice().rightCollapsed, true)
    assert.ok(baseStore.getRightStage().tabs.length > 0, '工作台收起应无损保留后台标签页')

    // 3) 统一右舞台会话态：零嵌套内联表面条、无冗余 [×]/工作台按钮，仅保留 [Move to main] 与更多菜单
    await ui.render(
      baseStore,
      e(ConversationPane, {
        conversationId: 42,
        isSplit: true,
        onPromoteToPrimary: () => {},
      }),
    )
    assert.ok(ui.host.querySelector('.right-conv-surface-bar') === null, '右舞台不再渲染内联表面页签条')
    assert.ok(ui.host.querySelector('.split-close-btn') === null, '右舞台会话顶栏不再重复渲染 [×] 关闭按钮')

    const actionsContainer = ui.host.querySelector('.pane-actions')
    assert.ok(actionsContainer)
    const children = [...actionsContainer.children]
    const promoteIdx = children.findIndex((el) => el.classList.contains('right-stage-promote-btn') || el.querySelector('.right-stage-promote-btn') !== null)
    const moreIdx = children.findIndex((el) => el.classList.contains('pane-more-menu'))
    assert.ok(promoteIdx >= 0 && moreIdx > promoteIdx)
    assert.ok(
      [...actionsContainer.querySelectorAll('button[aria-label]')].every((btn) => btn.getAttribute('aria-label') !== 'Workbench'),
      '右舞台会话顶栏不得重复渲染嵌套工作台按钮',
    )
  })

  test('ConversationPane 子会话顶栏提供父会话回退入口并走统一导航', { timeout: 60_000 }, async () => {
    const parent = makeConversation(41, { title: '父任务' })
    const child = makeConversation(42, { title: '子任务', parentConversationId: 41 })
    const store = makeTestStore({
      conversations: [parent, child],
      conversationDetails: { 42: { ...child, entries: [] } },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 42 }))
    const parentButton = ui.host.querySelector('.pane-parent-link') as HTMLButtonElement | null
    assert.ok(parentButton)
    assert.equal(parentButton.textContent?.includes('父任务'), true)
    await act(async () => {
      parentButton.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  })

  test('ConversationPane 分叉会话顶栏提供源会话回跳按钮与标题浮层血统元信息', { timeout: 60_000 }, async () => {
    const source = makeConversation(41, { title: '原始探索' })
    const forked = makeConversation(42, {
      title: '分叉实验',
      forkedFrom: { conversationId: 41, entryId: 12 },
    })
    const store = makeTestStore({
      conversations: [source, forked],
      conversationDetails: { 42: { ...forked, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 42 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 42 }))

    const forkBtn = ui.host.querySelector<HTMLButtonElement>('button.pane-fork-link')
    assert.ok(forkBtn !== null, '源会话存在时应渲染可点击的 .pane-fork-link 按钮')
    assert.ok(forkBtn.querySelector('svg') !== null, '分叉回跳按钮应包含 git-fork 矢量图标')
    assert.equal(forkBtn.textContent, 'Forked from 原始探索')
    assert.ok(ui.host.querySelector('.pane-fork-deleted') === null)

    // 切换中文 locale 即时反映双语文案
    await act(async () => {
      store.setLocale('zh-CN')
    })
    assert.equal(forkBtn.textContent, '分叉自 原始探索')

    // 打开标题浮层验证血统元信息（含 #conversationId 与 #entryId）
    const titleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(titleBtn !== null)
    await act(async () => {
      titleBtn.click()
    })
    const popover = document.body.querySelector('.pane-title-popover')
    assert.ok(popover !== null, '点击标题后应渲染 .pane-title-popover')
    assert.match(popover.textContent ?? '', /分叉自/)
    assert.match(popover.textContent ?? '', /#41 · 条目 #12/)

    // 点击顶栏分叉回跳按钮导航到源会话
    await act(async () => {
      forkBtn.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  })

  test('ConversationPane 分叉源会话已删除时渲染不可点击静态标签并保留浮层已删除标记', { timeout: 60_000 }, async () => {
    const forked = makeConversation(43, {
      title: '孤立分叉',
      forkedFrom: { conversationId: 41, entryId: 9 },
    })
    const store = makeTestStore({
      conversations: [forked],
      conversationDetails: { 43: { ...forked, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 43 },
    })
    const ui = mountNode()
    await ui.render(store, e(ConversationPane, { conversationId: 43 }))

    assert.ok(ui.host.querySelector('button.pane-fork-link') === null, '源会话已删除时不得渲染可点击链接按钮')
    const deletedLabel = ui.host.querySelector<HTMLElement>('.pane-fork-deleted')
    assert.ok(deletedLabel !== null, '源会话已删除时应渲染静态 .pane-fork-deleted 标签')
    assert.equal(deletedLabel.tagName, 'SPAN')
    assert.ok(deletedLabel.querySelector('svg') !== null)
    assert.equal(deletedLabel.textContent, 'Forked from #41 (deleted)')

    // 点击静态标签不得触发跳转（杜绝 404 死链）
    await act(async () => {
      deletedLabel.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 43 })

    // 标题浮层展示已删除标记与条目锚点
    const titleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(titleBtn !== null)
    await act(async () => {
      titleBtn.click()
    })
    const popover = document.body.querySelector('.pane-title-popover')
    assert.ok(popover !== null)
    assert.match(popover.textContent ?? '', /#41 · entry #9 \(deleted\)/)

    // 切换中文验证已删除静态标签
    await act(async () => {
      store.setLocale('zh-CN')
    })
    assert.equal(deletedLabel.textContent, '分叉自 #41（已删除）')
    assert.match(popover.textContent ?? '', /#41 · 条目 #9（已删除）/)
    await act(async () => {
      titleBtn.click()
    })

    // 无 entryId 的已删除分叉源：浮层不显示条目锚点
    const forkedNoEntry = makeConversation(45, {
      title: '无锚点孤立分叉',
      forkedFrom: { conversationId: 41 },
    })
    const storeNoEntry = makeTestStore({
      conversations: [forkedNoEntry],
      conversationDetails: { 45: { ...forkedNoEntry, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 45 },
    })
    await ui.render(storeNoEntry, e(ConversationPane, { key: 'conv-45', conversationId: 45 }))
    const titleBtn2 = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(titleBtn2 !== null)
    await act(async () => {
      titleBtn2.click()
    })
    const popover2 = document.body.querySelector('.pane-title-popover')
    assert.ok(popover2 !== null)
    assert.match(popover2.textContent ?? '', /#41 \(deleted\)/)
    assert.doesNotMatch(popover2.textContent ?? '', /entry #/)
  })

  test('ConversationPane 右侧舞台无条件隐藏顶栏返回芯片、血缘归入可点击标题浮层且主舞台保留返航', { timeout: 60_000 }, async () => {
    const rootMain = makeConversation(1, { title: '根主会话' })
    const midChild = makeConversation(12, { title: '中间子代理', parentConversationId: 1 })
    const grandChild = makeConversation(15, { title: '孙子代理', parentConversationId: 12 })
    const parent = makeConversation(40, { title: '父会话' })
    const source = makeConversation(41, { title: '源会话' })
    const forked = makeConversation(42, {
      title: '右屏分叉',
      forkedFrom: { conversationId: 41, entryId: 5 },
    })
    const forkedDeleted = makeConversation(47, {
      title: '孤立右屏分叉',
      forkedFrom: { conversationId: 999, entryId: 3 },
    })
    const directChild = makeConversation(46, {
      title: '直属子代理',
      parentConversationId: 41,
    })
    const childAndForked = makeConversation(44, {
      title: '子会话且带分叉源',
      parentConversationId: 40,
      forkedFrom: { conversationId: 41, entryId: 7 },
    })
    const allConvs = [rootMain, midChild, grandChild, parent, source, forked, forkedDeleted, directChild, childAndForked]
    const convById = new Map(allConvs.map((c) => [c.id, c]))
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      const match = /\/api\/conversations\/(\d+)/.exec(url)
      if (match !== null) {
        const conv = convById.get(Number(match[1]))
        if (conv !== undefined) return jsonResponse({ ...conv, entries: [] })
      }
      return jsonResponse({})
    }) as typeof fetch
    const store = makeTestStore({
      conversations: allConvs,
      conversationDetails: {
        1: { ...rootMain, entries: [] },
        12: { ...midChild, entries: [] },
        15: { ...grandChild, entries: [] },
        40: { ...parent, entries: [] },
        41: { ...source, entries: [] },
        42: { ...forked, entries: [] },
        44: { ...childAndForked, entries: [] },
        46: { ...directChild, entries: [] },
        47: { ...forkedDeleted, entries: [] },
      },
      primaryTarget: { kind: 'conversation', conversationId: 41 },
    })
    const ui = mountNode()

    // 1) 右侧舞台（isSplit=true）无论桌面内联（inline=true）还是窄屏浮层（inline=false），
    //    也无论父/源会话是否等于当前主会话，顶栏均无条件隐藏 .pane-parent-link 与 .pane-fork-link；
    //    血缘全部收敛进标题 Popover 且可点击跳转
    for (const inline of [true, false]) {
      await ui.render(
        store,
        e(
          RightStageContext.Provider,
          { value: { inline, maximized: false, tabCount: 1, onClose: () => {} } },
          e(ConversationPane, { key: `child-${String(inline)}`, conversationId: 46, isSplit: true }),
        ),
      )
      assert.ok(
        ui.host.querySelector('.pane-parent-link') === null,
        `右侧舞台（inline=${String(inline)}）顶栏应无条件隐藏 .pane-parent-link`,
      )
      const directTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
      assert.ok(directTitleBtn !== null)
      await act(async () => {
        directTitleBtn.click()
      })
      const directPopover = document.body.querySelector('.pane-title-popover')
      assert.ok(directPopover !== null)
      const directParentBtn = directPopover.querySelector<HTMLButtonElement>('button.pane-title-meta-link')
      assert.ok(directParentBtn !== null, '标题 Popover 应提供可点击的父会话血缘入口')
      assert.match(directParentBtn.textContent ?? '', /#41 · 源会话/)
      // 点击指向当前主会话 #41 的父会话入口：关闭 Popover 且绝不把 #41 套娃进右侧舞台
      await act(async () => {
        directParentBtn.click()
      })
      assert.ok(document.body.querySelector('.pane-title-popover') === null, '点击 Popover 血缘入口后应关闭浮层')
      assert.equal(
        store.getRightStage().tabs.some((f) => f.kind === 'conversation' && f.conversationId === 41),
        false,
        '命中主会话时底层不变量应阻止套娃进右侧舞台',
      )

      await ui.render(
        store,
        e(
          RightStageContext.Provider,
          { value: { inline, maximized: false, tabCount: 1, onClose: () => {} } },
          e(ConversationPane, { key: `fork-${String(inline)}`, conversationId: 42, isSplit: true }),
        ),
      )
      assert.ok(
        ui.host.querySelector('.pane-fork-link') === null,
        `右侧舞台（inline=${String(inline)}）顶栏应无条件隐藏 .pane-fork-link`,
      )
      assert.ok(ui.host.querySelector('.pane-fork-deleted') === null)
      const forkTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
      assert.ok(forkTitleBtn !== null)
      await act(async () => {
        forkTitleBtn.click()
      })
      const forkPopover = document.body.querySelector('.pane-title-popover')
      assert.ok(forkPopover !== null)
      assert.match(forkPopover.textContent ?? '', /#41 · entry #5/)
      await act(async () => {
        forkTitleBtn.click()
      })
    }

    // 2) 右侧舞台孙子代理（主 #1 -> 子 #12 -> 孙 #15）顶栏同样无条件隐藏 .pane-parent-link，
    //    标题 Popover 内点击父会话入口 #12 可在右侧舞台直接打开 #12
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: false, maximized: false, tabCount: 1, onClose: () => {} } },
        e(ConversationPane, { key: 'grandchild-overlay', conversationId: 15, isSplit: true }),
      ),
    )
    assert.ok(ui.host.querySelector('.pane-parent-link') === null, '右侧舞台孙子代理顶栏也应隐藏返回芯片')
    const grandTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(grandTitleBtn !== null)
    await act(async () => {
      grandTitleBtn.click()
    })
    const grandPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(grandPopover !== null)
    const grandParentLink = grandPopover.querySelector<HTMLButtonElement>('button.pane-title-meta-link')
    assert.ok(grandParentLink !== null)
    assert.match(grandParentLink.textContent ?? '', /#12 · 中间子代理/)
    await act(async () => {
      grandParentLink.click()
    })
    assert.ok(document.body.querySelector('.pane-title-popover') === null)
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 12 })

    // 3) 右侧舞台分叉会话（分叉源 #41 !== 当前主会话 #1）：顶栏隐藏分叉芯片，Popover 内点击分叉源在右侧打开 #41
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: true, maximized: false, tabCount: 1, onClose: () => {} } },
        e(ConversationPane, { key: 'fork-other-primary', conversationId: 42, isSplit: true }),
      ),
    )
    assert.ok(ui.host.querySelector('.pane-fork-link') === null, '右侧舞台分叉会话顶栏应无条件隐藏分叉芯片')
    const diffForkTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(diffForkTitleBtn !== null)
    await act(async () => {
      diffForkTitleBtn.click()
    })
    const diffForkPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(diffForkPopover !== null)
    const diffForkLink = diffForkPopover.querySelector<HTMLButtonElement>('button.pane-title-meta-link')
    assert.ok(diffForkLink !== null)
    assert.match(diffForkLink.textContent ?? '', /#41 · entry #5/)
    await act(async () => {
      diffForkLink.click()
    })
    assert.ok(document.body.querySelector('.pane-title-popover') === null)
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 41 })

    // 4) 分叉源已删除时：标题 Popover 中仍渲染纯文本而非可点击按钮
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: true, maximized: false, tabCount: 1, onClose: () => {} } },
        e(ConversationPane, { key: 'fork-deleted-split', conversationId: 47, isSplit: true }),
      ),
    )
    const deletedTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(deletedTitleBtn !== null)
    await act(async () => {
      deletedTitleBtn.click()
    })
    const deletedPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(deletedPopover !== null)
    assert.match(deletedPopover.textContent ?? '', /#999 · entry #3 \(deleted\)/)
    assert.ok(deletedPopover.querySelector('button.pane-title-meta-link') === null, '已删除分叉源不得渲染可点击按钮')
    await act(async () => {
      deletedTitleBtn.click()
    })

    // 5) 主舞台（!isSplit）仍照常显示 .pane-parent-link 与 .pane-fork-link，点击直接导航
    await ui.render(store, e(ConversationPane, { key: 'primary-fork', conversationId: 42 }))
    assert.ok(ui.host.querySelector('button.pane-fork-link') !== null, '主舞台分叉会话应保留顶栏分叉回跳芯片')

    await ui.render(store, e(ConversationPane, { key: 'primary-child-forked', conversationId: 44 }))
    const primaryParentBtn = ui.host.querySelector<HTMLButtonElement>('.pane-parent-link')
    assert.ok(primaryParentBtn !== null, '主舞台子会话应保留顶栏父会话回退芯片')
    assert.ok(ui.host.querySelector('.pane-fork-link') === null, '存在 parentConversationId 时顶栏不叠加分叉芯片')
    const childTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(childTitleBtn !== null)
    await act(async () => {
      childTitleBtn.click()
    })
    const childPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(childPopover !== null)
    assert.match(childPopover.textContent ?? '', /#40 · 父会话/)
    assert.match(childPopover.textContent ?? '', /#41 · entry #7/)
    await act(async () => {
      childTitleBtn.click()
    })
    await act(async () => {
      primaryParentBtn.click()
    })
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 40 })
  })

  test('RightStage 通用防套娃不变量：全 5 类主目标正反向切换与窄屏/放大/桌面内联行为', { timeout: 60_000 }, () => {
    const origMatchMedia = window.matchMedia
    const origInnerWidth = window.innerWidth
    const setViewportWidth = (width: number): void => {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: width,
      })
      window.matchMedia = ((query: string): MediaQueryList => {
        const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
        const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
        let matches = false
        if (minMatch !== null) matches = width >= Number(minMatch[1])
        else if (maxMatch !== null) matches = width <= Number(maxMatch[1])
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
        makeTestStore({
          conversations: [mainConv, childConv],
          primaryTarget,
        })

      // A. 会话主目标：openRightConversation 与 openTarget({ split: true }) 在三种视口/放大态下的行为
      const convTriggers: Array<{
        name: string
        invoke: (store: HelmxExternalStore, focus?: boolean) => void
      }> = [
        {
          name: 'openRightConversation(primaryId)',
          invoke: (store) => store.actions.openRightConversation(1),
        },
        {
          name: 'openTarget(primaryId, { split: true })',
          invoke: (store, focus) =>
            store.actions.openTarget(
              { kind: 'conversation', conversationId: 1 },
              focus === undefined ? { split: true } : { split: true, focus },
            ),
        },
      ]

      for (const trigger of convTriggers) {
        // 1) 窄屏浮层（< 1024px）：无损收起右侧舞台并聚焦 primary，保留已有工作台标签
        setViewportWidth(768)
        const narrowStore = createStore({ kind: 'conversation', conversationId: 1 })
        narrowStore.actions.openRightConversation(11)
        assert.deepEqual(narrowStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
        assert.equal(narrowStore.getRightOpen(), true)
        assert.equal(narrowStore.getNavSlice().focusedPanel, 'split')

        trigger.invoke(narrowStore)
        assert.deepEqual(
          narrowStore.getRightStage().tabs,
          [{ kind: 'conversation', conversationId: 11 }],
          `${trigger.name} 窄屏下绝不能向 rightStage.tabs 插入主会话`,
        )
        assert.equal(narrowStore.getRightOpen(), false)
        assert.equal(narrowStore.getLocationTargetsSlice().rightCollapsed, true)
        assert.equal(narrowStore.getRightMaximized(), false)
        assert.equal(narrowStore.getNavSlice().focusedPanel, 'primary')

        // 2) 桌面放大态（>= 1024px 且 rightMaximized=true）：无损收起右侧舞台、退出放大并聚焦 primary
        setViewportWidth(1280)
        const maxStore = createStore({ kind: 'conversation', conversationId: 1 })
        maxStore.actions.openRightConversation(11)
        maxStore.actions.setRightMaximized(true)

        trigger.invoke(maxStore)
        assert.deepEqual(maxStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
        assert.equal(maxStore.getRightOpen(), false)
        assert.equal(maxStore.getLocationTargetsSlice().rightCollapsed, true)
        assert.equal(maxStore.getRightMaximized(), false)
        assert.equal(maxStore.getNavSlice().focusedPanel, 'primary')

        // 3) 桌面内联非放大态（>= 1024px 且 rightMaximized=false）：保持分屏不收起，仅聚焦 primary
        setViewportWidth(1280)
        const inlineStore = createStore({ kind: 'conversation', conversationId: 1 })
        inlineStore.actions.openRightConversation(11)

        trigger.invoke(inlineStore)
        assert.deepEqual(inlineStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
        assert.equal(inlineStore.getRightOpen(), true)
        assert.equal(inlineStore.getLocationTargetsSlice().rightCollapsed, false)
        assert.equal(inlineStore.getNavSlice().focusedPanel, 'primary')
      }

      // 桌面内联非放大态下 focus: false 不抢焦点
      setViewportWidth(1280)
      const noFocusStore = createStore({ kind: 'conversation', conversationId: 1 })
      noFocusStore.actions.openRightConversation(11)
      noFocusStore.actions.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true, focus: false })
      assert.deepEqual(noFocusStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
      assert.equal(noFocusStore.getRightOpen(), true)
      assert.equal(noFocusStore.getNavSlice().focusedPanel, 'split')

      // B. 系统中心（plugins）：同目标拦截，异详情允许并排，反向切换主目标至同一详情时自动从右屏去重
      setViewportWidth(1280)
      const pluginsStore = createStore({ kind: 'plugins' })
      pluginsStore.actions.openRightConversation(11)
      pluginsStore.actions.openTarget({ kind: 'plugins' }, { split: true })
      assert.deepEqual(
        pluginsStore.getRightStage().tabs,
        [{ kind: 'conversation', conversationId: 11 }],
        '设置中心完全相同目标不得在右屏重复打开',
      )
      assert.equal(pluginsStore.getNavSlice().focusedPanel, 'primary')

      pluginsStore.actions.openTarget({ kind: 'plugins', pluginId: 'builtin:changes' }, { split: true })
      assert.equal(pluginsStore.getRightStage().tabs.length, 2, '同中心不同详情允许在右屏打开')
      // 反向切换：主屏切到同一 pluginId -> 同槽切换自动从右屏去重
      pluginsStore.actions.openTarget({ kind: 'plugins', pluginId: 'builtin:changes' })
      assert.deepEqual(
        pluginsStore.getRightStage().tabs,
        [{ kind: 'conversation', conversationId: 11 }],
        '主屏切到与右屏相同的中心详情时应自动去重',
      )

      // C. 总览（overview）：同目标在窄屏无损收起，异筛选参数允许并排
      setViewportWidth(768)
      const overviewStore = createStore({ kind: 'overview' })
      overviewStore.actions.openRightConversation(11)
      overviewStore.actions.openTarget({ kind: 'overview' }, { split: true })
      assert.deepEqual(overviewStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
      assert.equal(overviewStore.getRightOpen(), false)
      assert.equal(overviewStore.getNavSlice().focusedPanel, 'primary')

      setViewportWidth(1280)
      overviewStore.actions.openTarget({ kind: 'overview', params: { bucket: 'running' } }, { split: true })
      assert.equal(overviewStore.getRightStage().tabs.length, 2, '总览不同参数允许并排对比')

      // D. 插件多文档 Screen：同参数去重、异参数允许并排；待命页（agent）同理
      setViewportWidth(1280)
      const screenStore = createStore({
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { note: 'a.md' },
      })
      screenStore.actions.openRightConversation(11)
      screenStore.actions.openTarget(
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'a.md' } },
        { split: true },
      )
      assert.deepEqual(
        screenStore.getRightStage().tabs,
        [{ kind: 'conversation', conversationId: 11 }],
        '同一插件 Screen 完全相同参数不得左右重复',
      )
      assert.equal(screenStore.getNavSlice().focusedPanel, 'primary')

      screenStore.actions.openTarget(
        { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'b.md' } },
        { split: true },
      )
      assert.equal(screenStore.getRightStage().tabs.length, 2, '同一插件 Screen 不同文档参数允许左右对比')
      // 反向切换主屏到 b.md -> 右屏自动去重 b.md，仅保留 #11
      screenStore.actions.openTarget({
        kind: 'screen',
        pluginId: 'builtin:notes',
        screenId: 'library',
        params: { note: 'b.md' },
      })
      assert.deepEqual(screenStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])

      // E. 待命页（agent）：同目标去重
      const agentStore = createStore({ kind: 'agent', profileId: 'coder' })
      agentStore.actions.openRightConversation(11)
      agentStore.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { split: true })
      assert.deepEqual(agentStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
      assert.equal(agentStore.getNavSlice().focusedPanel, 'primary')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      })
      window.matchMedia = origMatchMedia
    }
  })

  test('ArtifactsTab 分离正式产物与 spill、支持预览下载与插件工作台', { timeout: 60_000 }, async () => {
    const registered = makeArtifact('art-reg', 'registered', 'summary-report.md', 'text/markdown', 2048)
    const uploaded = makeArtifact('art-up', 'upload', 'diagram.png', 'image/png', 4096)
    const spill1 = makeArtifact('art-spill-1', 'spill', 'bash-stdout-001.log', 'text/plain', 65_536)
    const spill2 = makeArtifact('art-spill-2', 'spill', 'bash-stdout-002.log', 'text/plain', 32_768)

    const fetchedUrls: string[] = []
    let failDownload = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.includes('/api/artifacts/') && !url.includes('inline=1') && failDownload) {
        return new Response('download err', { status: 500, statusText: 'Internal Server Error' })
      }
      if (url.includes('/api/artifacts/')) {
        return new Response(new Blob(['hello-artifact'], { type: 'text/plain' }), { status: 200 })
      }
      return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
    }) as typeof fetch

    URL.createObjectURL = (() => 'blob:mock-artifact-url') as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

    const conv = makeConversation(1)
    const plugin: PluginSummary = {
      id: 'builtin:workflow',
      name: '工作流',
      version: '1',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    }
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
    // 验证无 JS bundle 插件页签可直接走内置 json 渲染且支持按 runId/插件页签打开
    const storeMixed = makeTestStore({
      conversations: [conv],
      plugins: [plugin],
      uiContributions: [wfPanel],
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered, uploaded, spill1, spill2] },
    })

    const ui = mountNode()
    await ui.render(storeMixed, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)

    // 扁平化右侧舞台工作台：顶栏直接承载 TabStrip，不再嵌套 .tabs-bar 或旧版 .right-stage-wb-header
    assert.ok(ui.host.querySelector('.helmx-workbench-view .tabs-bar') === null, 'RightStageShell 下工作台面板应扁平化且无嵌套 tabs-bar')
    assert.ok(ui.host.querySelector('.right-stage-wb-header') === null)
    const tabTexts = [...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].map((el) => el.textContent?.trim())
    assert.ok(tabTexts.some((txt) => txt?.includes('Artifacts')), `预期右侧标签栏展示 Artifacts，实际: ${JSON.stringify(tabTexts)}`)
    assert.ok(!tabTexts.some((t) => /MEMORY/i.test(t ?? '')), '不添加 MEMORY.md 标签页')

    // 收起按钮统一归属右舞台标签栏尾部，工作台不再重复渲染关闭按钮
    const collapseBtn = ui.host.querySelector('.right-stage-tab-trailing .right-stage-collapse-btn')
    assert.ok(collapseBtn, '收起按钮应位于右侧标签栏尾部')
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-wb-picker-btn')
    assert.ok(pickerBtn !== null, '尾部应包含纯图标工作台面板选择器')
    assert.ok(pickerBtn!.querySelector('.right-stage-wb-picker-label') === null, '选择器应为纯图标按钮，不渲染文字标签')
    assert.ok(pickerBtn!.querySelector('svg.lucide-chevron-down') === null, '纯图标选择器不渲染冗余 chevron-down')
    assert.ok(pickerBtn!.querySelector('svg.lucide-layers') !== null, '纯图标选择器使用 layers 图标')
    assert.equal(pickerBtn!.getAttribute('aria-label'), 'Open workbench panel')
    assert.equal(pickerBtn!.getAttribute('data-badge-tone'), null, '仅有已打开面板存在计数时选择器不显示未打开角标圆点')
    // Artifacts 标签自身渲染 paperclip 图标
    const artifactsTabEl = ui.host.querySelector('.right-stage-tab-bar [role="tab"]')!
    assert.ok(artifactsTabEl.querySelector('svg.lucide-paperclip') !== null, 'Artifacts 标签应使用 paperclip 图标')
    await act(async () => {
      pickerBtn!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    const pickerItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    const artifactsPickerItem = pickerItems.find((el) => el.textContent?.includes('Artifacts'))
    const wfPickerItem = pickerItems.find((el) => el.textContent?.includes('任务图谱'))
    assert.ok(artifactsPickerItem !== undefined, '选择器应列出 Artifacts 面板')
    assert.equal(artifactsPickerItem.getAttribute('data-checked'), 'true', '已打开的面板项应带勾选标记')
    assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-icon svg.lucide-paperclip') !== null, 'Artifacts 菜单项应渲染 paperclip 图标')
    assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-trailing .badge') !== null, '选择器计数角标应放入 trailing 槽')
    assert.ok(wfPickerItem?.querySelector('.helmx-dropdown-item-icon svg.lucide-git-branch') !== null, '插件面板菜单项应使用 spec.icon（git-branch）')
    await act(async () => {
      artifactsPickerItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)

    // 正式产物区可见注册产物与上传附件，不含 spill 文件名
    const deliverablesSection = ui.host.querySelector('[aria-label="Registered artifacts"]')!
    assert.match(deliverablesSection.textContent ?? '', /summary-report\.md/)
    assert.match(deliverablesSection.textContent ?? '', /Registered artifact/)
    assert.match(deliverablesSection.textContent ?? '', /diagram\.png/)
    assert.match(deliverablesSection.textContent ?? '', /Uploaded attachment/)
    assert.doesNotMatch(deliverablesSection.textContent ?? '', /bash-stdout-001\.log/)

    // MIME 去重：格式标签已由 MIME 推导（image/png、text/markdown）时不重复渲染原始 MIME；
    // 扩展名推导（spill 的 text/plain 来自通用文本）保留必要格式信息。
    assert.ok(deliverablesSection.querySelector('.helmx-list.helmx-list-compact') !== null, '产物列表应使用 List(density="compact") 原语')
    const deliverableMimes = [...deliverablesSection.querySelectorAll('.artifact-mime')].map((el) => el.textContent ?? '')
    assert.ok(!deliverableMimes.includes('image/png'), 'image/png 不再重复展示')
    assert.ok(!deliverableMimes.includes('text/markdown'), 'text/markdown 不再重复展示')
    assert.ok(deliverablesSection.querySelectorAll('.artifact-format').length >= 2, '格式标签保留')

    // spill 区默认折叠且显示计数 2
    const spillToggle = ui.host.querySelector('.artifact-spill-toggle') as HTMLButtonElement
    assert.ok(spillToggle)
    assert.equal(spillToggle.getAttribute('aria-expanded'), 'false')
    assert.match(spillToggle.textContent ?? '', /Oversized tool output snapshot/)
    assert.match(spillToggle.textContent ?? '', /2/)
    assert.doesNotMatch(ui.host.textContent ?? '', /bash-stdout-001\.log/)

    // 展开 spill 区后可见完整条目并支持预览与下载
    await act(async () => {
      spillToggle.click()
    })
    assert.equal(spillToggle.getAttribute('aria-expanded'), 'true')
    const spillList = ui.host.querySelector('.artifact-spill-list')!
    assert.match(spillList.textContent ?? '', /bash-stdout-001\.log/)
    assert.match(spillList.textContent ?? '', /bash-stdout-002\.log/)

    const previewSpillBtn = spillList.querySelector('button[aria-label="Preview bash-stdout-001.log"]') as HTMLButtonElement
    await act(async () => {
      previewSpillBtn.click()
    })
    assert.deepEqual(storeMixed.getRightStage().previewKey, 'artifact:art-spill-1')
    assert.ok(
      storeMixed.getRightStage().tabs.some((frame) => frame.kind === 'artifact' && frame.artifactId === 'art-spill-1'),
      '桌面内联视口下点击产物预览应在右侧标签组打开斜体预览标签',
    )

    // 触发下载报错时推送错误通知而不崩溃，恢复正常后可触发下载请求
    failDownload = true
    const downloadRegBtn = ui.host.querySelector('button[aria-label="Download summary-report.md"]') as HTMLButtonElement
    await act(async () => {
      downloadRegBtn.click()
    })
    await waitForCondition(() => storeMixed.getNotices().length === 1)
    assert.equal(storeMixed.getNotices().length, 1)
    assert.ok(fetchedUrls.includes('/api/artifacts/art-up/content?inline=1'), '图片产物应懒加载缩略图')
    assert.ok(fetchedUrls.includes('/api/artifacts/art-reg/content'))

    failDownload = false
    const fetchesBeforeOk = fetchedUrls.length
    await act(async () => {
      downloadRegBtn.click()
    })
    await waitForCondition(() => fetchedUrls.length > fetchesBeforeOk)
    await flushMicrotasks()
    assert.equal(storeMixed.getNotices().length, 1, '下载成功不应新增错误通知')

    // 仅存在 spill（无正式产物）的另一会话（id=2）时：面板选择器不展示虚假交付计数徽章，
    // 交付区提示空态，且切换会话后 spill 折叠态自动重置为默认折叠
    const conv2 = makeConversation(2)
    const spillOnlyStore = makeTestStore({
      conversations: [conv, conv2],
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered, uploaded, spill1, spill2], 2: [spill1] },
    })
    await ui.render(spillOnlyStore, e(RightStageShell, { activeConversationId: 2, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)
    const spillOnlyTabBtn = ui.host.querySelector('.right-stage-tab-bar [role="tab"]')!
    assert.equal(spillOnlyTabBtn.textContent?.trim(), 'Artifacts')
    assert.match(ui.host.textContent ?? '', /No registered artifacts or uploaded attachments yet/)
    assert.equal(ui.host.querySelector('.artifact-spill-toggle')?.getAttribute('aria-expanded'), 'false')
    const spillPickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
    await act(async () => {
      spillPickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    const spillPickerItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    const spillArtifactsItem = spillPickerItems.find((el) => el.textContent?.includes('Artifacts'))
    assert.ok(spillArtifactsItem !== undefined)
    assert.ok(spillArtifactsItem.querySelector('.badge') === null, '仅 spill 时产物选择器不得显示计数徽章')
    await act(async () => {
      spillArtifactsItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // 验证指定插件工作台页签（workflow tasks 等）可正常渲染，且在非 artifacts 页签下“产物”计数仍唯一清晰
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
    await ui.render(wfTabStore, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => (ui.host.textContent ?? '').includes('工作流任务树面板 #1'))
    const wfTabEl = ui.host.querySelector('.right-stage-tab-bar [role="tab"]')!
    assert.ok(wfTabEl.querySelector('svg.lucide-git-branch') !== null, '插件工作台标签应渲染 spec.icon（git-branch）')
    const wfPickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
    assert.equal(wfPickerBtn.getAttribute('data-badge-tone'), 'accent', '未打开的 Artifacts 含正式产物计数时选择器呈现 accent 状态点')
    await act(async () => {
      wfPickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    const wfPickerItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    const inactiveArtifactsItem = wfPickerItems.find((el) => el.textContent?.includes('Artifacts'))
    assert.equal(
      inactiveArtifactsItem?.querySelector('.helmx-dropdown-item-trailing .badge')?.textContent?.trim(),
      '2',
      '切换至其他页签时产物计数亦不可重复',
    )
    await act(async () => {
      inactiveArtifactsItem?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
  })

  test('WorkbenchDrawer supports en and zh-CN localization', { timeout: 60_000 }, async () => {
    const conv = makeConversation(1)
    const registered: ArtifactMetadata = {
      id: 'art-zh-reg',
      conversationId: 1,
      kind: 'registered',
      name: 'report.md',
      path: '/tmp/report.md',
      mimeType: 'text/markdown',
      size: 512,
      createdAt: 1_700_000_000_000,
    }
    const storeZh = makeTestStore({
      locale: 'zh-CN',
      conversations: [conv],
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered] },
    })
    const ui = mountNode()
    await ui.render(storeZh, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)
    assert.ok(ui.host.querySelector('[aria-label="工作台面板"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="收起右侧面板"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="正式产物"]') !== null)
    assert.ok(
      [...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('产物')),
    )
    assert.match(ui.host.textContent ?? '', /注册产物/)
    assert.match(ui.host.textContent ?? '', /预览/)
    assert.match(ui.host.textContent ?? '', /下载/)

    await act(async () => {
      storeZh.setLocale('en')
    })
    await ui.render(storeZh, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.ok(ui.host.querySelector('[aria-label="Workbench panel"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="Collapse right panel"]') !== null)
    assert.ok(
      [...ui.host.querySelectorAll('.right-stage-tab-bar [role="tab"]')].some((el) => el.textContent?.includes('Artifacts')),
    )
    assert.match(ui.host.textContent ?? '', /Registered artifact/)
    localStorage.removeItem('helmx:locale')
  })

  test('ConversationPane 加载失败分屏分支：显示错误与重试按钮，不重复渲染关闭分屏入口', { timeout: 60_000 }, () => {
    const store = makeTestStore({
      loadErrors: { 'conversation:42': '500 内部错误' },
    })
    const html = renderToString(
      e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 42, isSplit: true })),
    )
    assert.ok(html.includes('failed to load'), '分屏加载失败应显示错误')
    assert.ok(html.includes('500 内部错误'))
    assert.ok(html.includes('Retry'))
    assert.ok(!html.includes('split-close-btn'), '分屏收起/关闭统一归属右舞台标签栏')
  })

  test('ConversationPane 加载中分屏分支：直接展示加载态，不重复渲染关闭分屏入口', { timeout: 60_000 }, () => {
    const store = makeTestStore({})
    const html = renderToString(
      e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 42, isSplit: true })),
    )
    assert.ok(html.includes('Loading conversation'), '应显示加载中态')
    assert.ok(!html.includes('split-close-btn'))
  })

  test('ConversationPane 非分屏分支：早退不渲染分屏关闭按钮', { timeout: 60_000 }, () => {
    const store = makeTestStore({})
    const html = renderToString(
      e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 42 })),
    )
    assert.ok(!html.includes('split-close-btn'))
  })

  test('动态工作台按 scope/order/public-doc badge 渲染，首帧前保留深链、确认不可用后回退首个页签', { timeout: 60_000 }, async () => {
    const requested = 'plugin:sample/queue'
    const selections: string[] = []
    const panels: PluginUiContribution[] = [
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'late', label: '后置面板', order: 30, json: { root: 'text', elements: { text: { type: 'Text', props: { text: '后置内容' } } } } } },
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'hidden', label: '其他档案', order: 0, scope: { profileIds: ['other'] }, badge: { doc: 'hidden', countField: 'count' }, json: {} } },
      { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'queue', label: '动态队列', order: 10, badge: { doc: 'stats', byConversationField: 'byConversation' }, json: { root: 'text', elements: { text: { type: 'Text', props: { text: '队列内容' } } } } } },
    ]
    // 单一真实 store：SSE/面板/页签状态经同步 setter 推进；角标文档经真实
    // ensurePluginDoc 拉取（拦截 URL 断言不可见面板不加载）。
    const originalFetch = globalThis.fetch
    const docFetchUrls: string[] = []
    const convForDetail = makeConversation(1, { profileId: 'coder' })
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      docFetchUrls.push(url)
      if (url === '/api/plugins/sample/docs/stats') {
        return jsonResponse({ key: 'stub', value: { byConversation: { '1': { count: 3, tone: 'warn', footerText: '3 项待处理' } } } })
      }
      if (url.startsWith('/api/conversations/1') && !url.includes('/input')) {
        return jsonResponse({ ...convForDetail, entries: [] })
      }
      return jsonResponse({})
    }) as typeof fetch
    const store = makeTestStore({
      sseConnected: false,
      workbenchOpen: true,
      workbenchTab: requested,
      plugins: [{ id: 'sample', name: 'Sample', version: '1.0.0', enabled: true, hooks: [], actions: [], tools: [] }],
    })
    const setTab = store.actions.setWorkbenchTab
    const realSetTab: (tab: string) => void = (tab) => setTab(tab)
    ;(store.actions as unknown as { setWorkbenchTab: (tab: string) => void }).setWorkbenchTab = (tab) => {
      selections.push(tab)
      realSetTab(tab)
    }
    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.deepEqual(selections, [], '初始快照前不能覆盖请求的合法深链')
    const conv = makeConversation(1, { profileId: 'coder' })
    await act(async () => {
      store.setSseConnected(true)
      store.updateLive((prev) => ({ ...prev, conversations: [conv], uiContributions: panels }))
    })
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.deepEqual(selections, [], '快照到达后有效深链仍然有效')
    await waitForCondition(() => (ui.host.textContent ?? '').includes('3 项待处理'))
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
    await act(async () => {
      pickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    const pickerLabels = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].map((el) => el.textContent?.trim())
    assert.deepEqual(pickerLabels, ['动态队列3', 'Artifacts', '后置面板'])
    await act(async () => {
      document.querySelector<HTMLElement>('.pane-more-popover [role="menuitem"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    assert.match(ui.host.textContent!, /3 项待处理/)
    assert.doesNotMatch(ui.host.textContent!, /其他档案/)
    assert.ok(!docFetchUrls.some((url) => url.includes('/docs/hidden')), '不可见面板不应加载角标文档')

    await ui.render(store, e(ConversationPane, { conversationId: 1 }))
    const workbench = [...ui.host.querySelectorAll('button')].find((button) => button.textContent?.includes('Workbench'))
    assert.ok(workbench !== undefined)
    assert.match(workbench.textContent!, /3/)
    assert.doesNotMatch(workbench.textContent!, /103/, '顶栏必须与右舞台使用同一 scope')

    await act(async () => {
      realSetTab('plugin:sample/removed')
    })
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.deepEqual(selections, [requested], '不可用页签应回退排序后的首个可用页签，而非硬编码 artifacts')
    assert.match(ui.host.querySelector('.right-stage-tab-bar [role="tab"][aria-selected="true"]')?.textContent ?? '', /动态队列/)
    await act(async () => {
      store.updateLive((prev) => ({ ...prev, uiContributions: [] }))
    })
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.deepEqual(selections, [requested, 'artifacts'])
    assert.doesNotMatch(ui.host.textContent!, /动态队列|3 项待处理/)
    globalThis.fetch = originalFetch
  })

  test('RightStageShell 将 openRightWorkbench 的 params 透传给目标插件面板，并在再次聚焦或切页时更新/清理', { timeout: 60_000 }, async () => {
    const receivedParams: Array<Readonly<Record<string, unknown>> | undefined> = []
    function FocusPanel(props: { conversation?: ConversationSummary; params?: Readonly<Record<string, unknown>> }) {
      receivedParams.push(props.params)
      return e('div', { 'data-testid': 'focus-panel' }, String(props.params?.['runId'] ?? 'none'))
    }
    seedPluginClientModule('sample', 'index.tsx', { FocusPanel }, 'h1')

    const conv = makeConversation(1, { profileId: 'coder' })
    const store = makeTestStore({
      conversations: [conv],
      plugins: [{ id: 'sample', name: 'Sample', version: '1.0.0', enabled: true, hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'h1' } }],
      uiContributions: [
        {
          pluginId: 'sample',
          surface: 'workbench.panel',
          spec: { id: 'tasks', label: 'Tasks', order: 10, client: { module: 'index.tsx', export: 'FocusPanel' } },
        },
      ],
    })

    store.actions.openRightWorkbench({ tab: 'plugin:sample/tasks', conversationId: 1, params: { runId: 'wf_first' } })
    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('[data-testid="focus-panel"]')?.textContent === 'wf_first')
    assert.deepEqual(receivedParams.at(-1), { runId: 'wf_first' })

    // 同一面板再次聚焦新 runId：keep-alive 挂载中的面板实时收到新 params
    await act(async () => {
      store.actions.openRightWorkbench({ tab: 'plugin:sample/tasks', conversationId: 1, params: { runId: 'wf_second' } })
    })
    assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'wf_second')
    assert.deepEqual(receivedParams.at(-1), { runId: 'wf_second' })

    // 手动切换页签后再切回：旧聚焦参数已被清空
    await act(async () => {
      store.actions.setWorkbenchTab('artifacts')
    })
    assert.equal(store.getWorkbenchSlice().workbenchParams, null)
    await act(async () => {
      store.actions.setWorkbenchTab('plugin:sample/tasks')
    })
    assert.equal(ui.host.querySelector('[data-testid="focus-panel"]')?.textContent, 'none')
  })

  test('RightStageTabBar 紧凑切换器融合已打开标签（含子代理）与未打开工作台面板分段、还原真实图标并驱动 data-badge-tone', { timeout: 60_000 }, async () => {
    const conv1 = makeConversation(1, { title: '主会话' })
    const conv11 = makeConversation(11, { title: '子代理排查', parentConversationId: 1 })
    const registered = makeArtifact('art-compact-1', 'registered', 'report.md', 'text/markdown', 1024)

    const plugins: PluginSummary[] = [
      { id: 'builtin:changes', name: '变更', version: '1', enabled: true, hooks: [], actions: [], tools: [] },
      { id: 'builtin:workflow', name: '工作流', version: '1', enabled: true, hooks: [], actions: [], tools: [] },
      { id: 'sample', name: 'Sample', version: '1', enabled: true, hooks: [], actions: [], tools: [] },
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

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = decodeURIComponent(String(input))
      if (url === '/api/plugins/builtin:changes/docs/summary') {
        return jsonResponse({ key: 'summary', value: { byConversation: { '1': { count: 4, tone: 'warn' } } } })
      }
      if (url === '/api/plugins/builtin:workflow/docs/tasks') {
        return jsonResponse({ key: 'tasks', value: { byConversation: { '1': { count: 2, tone: 'accent' } } } })
      }
      if (url.startsWith('/api/conversations/11')) {
        return jsonResponse({ ...conv11, entries: [] })
      }
      if (url.startsWith('/api/conversations/1')) {
        return jsonResponse({ ...conv1, entries: [] })
      }
      return jsonResponse({})
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv1, conv11],
      conversationDetails: {
        1: { ...conv1, entries: [] },
        11: { ...conv11, entries: [] },
      },
      plugins,
      uiContributions: panels,
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered] },
    })
    store.actions.openRightConversation(11)
    store.actions.activateRightTab('wb:primary:artifacts')

    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))

    // 等待未打开面板的 warn 角标 doc 加载完成 -> .right-stage-wb-picker-btn 呈现 data-badge-tone="warn"
    await waitForCondition(
      () => ui.host.querySelector('.right-stage-wb-picker-btn')?.getAttribute('data-badge-tone') === 'warn',
    )
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')!
    assert.ok(pickerBtn.querySelector('.right-stage-wb-picker-label') === null)
    assert.ok(pickerBtn.querySelector('svg.lucide-chevron-down') === null)
    assert.equal(pickerBtn.getAttribute('aria-label'), 'Open workbench panel')
    assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'warn')

    // 点击紧凑触发器打开 TabSwitcherDialog：同时展示已打开标签（Artifacts + #11 子代理）与未打开的工作台面板分段
    const compactTrigger = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!
    assert.ok(compactTrigger !== null)
    await act(async () => {
      compactTrigger.click()
    })

    const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null, '点击紧凑触发器应打开 TabSwitcherDialog')

    const openKeys = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row[data-tab-key]')).map(
      (el) => el.getAttribute('data-tab-key'),
    )
    assert.ok(openKeys.includes('wb:primary:artifacts'), '主列表包含已打开的 Artifacts 标签')
    assert.ok(openKeys.includes('c:11'), '主列表包含已打开的子代理会话标签')

    const sectionLabel = dialog.querySelector('.helmx-tab-switcher-section-label')?.textContent?.trim()
    assert.equal(sectionLabel, 'Workbench')

    const sectionRows = Array.from(dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row[data-section-item-key]'))
    const sectionKeys = sectionRows.map((el) => el.getAttribute('data-section-item-key'))
    assert.deepEqual(
      sectionKeys,
      ['plugin:builtin:changes/changes', 'plugin:builtin:workflow/tasks', 'plugin:sample/plain'],
      '次级分段仅列出未打开的工作台面板，绝不重复列出已打开的 Artifacts',
    )

    // 验证次级分段各条目真实图标与角标
    const changesRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:builtin:changes/changes"]')!
    assert.ok(changesRow.querySelector('svg.lucide-file-diff') !== null, 'Changes 面板使用 file-diff 图标')
    assert.equal(changesRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim(), '4')

    const tasksRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:builtin:workflow/tasks"]')!
    assert.ok(tasksRow.querySelector('svg.lucide-git-branch') !== null, 'Tasks 面板使用 git-branch 图标')
    assert.equal(tasksRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim(), '2')

    const plainRow = dialog.querySelector<HTMLElement>('[data-section-item-key="plugin:sample/plain"]')!
    assert.ok(plainRow.querySelector('svg.lucide-layers') !== null, '未声明 spec.icon 的面板回退 layers 图标')
    assert.ok(plainRow.querySelector('.helmx-tab-switcher-trailing') === null, '无计数面板不渲染空 trailing')

    // 点击未打开的 Changes 面板 -> 在右侧舞台打开并关闭切换器；剩余未打开面板最高色调降为 accent（Tasks=2）
    await act(async () => {
      changesRow.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item')!.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, '选择未打开面板后切换器应关闭')
    assert.equal(store.getRightStage().activeKey, 'wb:primary:plugin:builtin:changes/changes')
    const activeTabEl = ui.host.querySelector('.right-stage-tab-bar [role="tab"][aria-selected="true"]')!
    assert.ok(activeTabEl.querySelector('svg.lucide-file-diff') !== null, '新打开的 Changes 标签页使用 file-diff 图标')
    assert.equal(pickerBtn.getAttribute('data-badge-tone'), 'accent', '打开 warn 面板后，未打开的 accent 面板驱动 data-badge-tone="accent"')
  })

  test('RightStageTabBar 紧凑标签列表与桌面工作台面板菜单在 popstate、hashchange 或收起右舞台时自动关闭无残留', { timeout: 60_000 }, async () => {
    const conv1 = makeConversation(1, { title: '主会话' })
    const conv11 = makeConversation(11, { title: '子代理会话', parentConversationId: 1 })
    const store = makeTestStore({
      conversations: [conv1, conv11],
      conversationDetails: {
        1: { ...conv1, entries: [] },
        11: { ...conv11, entries: [] },
      },
      workbenchOpen: true,
      workbenchTab: 'artifacts',
    })
    store.actions.openRightConversation(11)
    store.actions.activateRightTab('wb:primary:artifacts')

    const ui = mountNode()
    await ui.render(store, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    await waitForCondition(() => ui.host.querySelector('.right-stage-tab-bar') !== null)

    const compactTrigger = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-compact-trigger')!
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-wb-picker-btn')!
    assert.ok(compactTrigger !== null)
    assert.ok(pickerBtn !== null)

    // 1. 紧凑标签列表：popstate / hashchange / collapseRightStage 均自动关闭且不悬空残留
    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, '紧凑标签列表应在 popstate 时关闭')

    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, '紧凑标签列表应在 hashchange 时关闭')

    await act(async () => {
      compactTrigger.click()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await act(async () => {
      store.actions.collapseRightStage()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, '收起内联右侧舞台应同步关闭紧凑标签列表')

    // 重新展开右舞台：弹层不会复活
    await act(async () => {
      store.actions.expandRightStage()
    })
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null, '重新展开右侧舞台不应复活旧标签列表')

    // 2. 桌面工作台面板菜单：popstate / hashchange / collapseRightStage 均自动关闭且不悬空残留
    await act(async () => {
      pickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('popstate'))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await act(async () => {
      pickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    await act(async () => {
      window.dispatchEvent(new Event('hashchange'))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await act(async () => {
      pickerBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    await act(async () => {
      store.actions.collapseRightStage()
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') === null)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    await act(async () => {
      store.actions.expandRightStage()
    })
    assert.ok(document.querySelector('.pane-more-popover [role="menuitem"]') === null, '重新展开右侧舞台不应复活旧工作台面板菜单')
  })
})
