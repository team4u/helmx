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
import { groupUiContributions } from '../src/lib/types.js'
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
const { WorkbenchView } = await import('../src/conversation/WorkbenchView.js')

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
    // 1) 主屏无分屏态：有 .pane-action-label、.pane-split-btn、标题点击打开详情 Popover，工作台在仅有 spill 时仍可点击；
    //    且 ownedBy='helmx' 会话只要所属角色人类可选，顶栏同样开放「新话题」按钮
    await ui.render(baseStore, e(ConversationPane, { conversationId: 42 }))

    const newTopicBtn = ui.host.querySelector<HTMLButtonElement>('button[aria-label^="New topic"]')
    assert.ok(newTopicBtn !== null, 'ownedBy=helmx 会话所属角色为人类可选时，顶栏应允许新建话题')

    const workbenchBtn = ui.host.querySelector('button[aria-label="Workbench"]') as HTMLButtonElement | null
    assert.ok(workbenchBtn)
    assert.ok(workbenchBtn.querySelector('.pane-action-label'), '工作台文字须包裹 .pane-action-label')
    assert.equal(workbenchBtn.querySelector('.pane-action-label')?.textContent, 'Workbench')

    const splitWrapper = ui.host.querySelector('.pane-split-btn')
    assert.ok(splitWrapper, '非分屏态应由 .pane-split-btn 包裹分屏触发按钮')
    assert.ok(splitWrapper.querySelector('button[aria-label*="split"]'))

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

    // 2) 分屏激活态：分屏关闭按钮不被 .pane-split-btn 隐藏
    await act(async () => {
      baseStore.actions.openTarget({ kind: 'conversation', conversationId: 99 }, { split: true })
    })
    await ui.render(
      baseStore,
      e(ConversationPane, { conversationId: 42 }),
    )
    assert.ok(ui.host.querySelector('.pane-split-btn') === null, '已激活分屏时关闭分屏按钮不受 .pane-split-btn 隐藏')

    // 3) 统一右舞台会话态：展示内联表面页签条，且 [Move to main] -> 更多菜单 -> [×] 关闭按钮严格依次排列，无嵌套工作台按钮
    await ui.render(
      baseStore,
      e(ConversationPane, {
        conversationId: 42,
        isSplit: true,
        activeSurfaceTab: 'chat',
        onSurfaceTabChange: () => {},
        onPromoteToPrimary: () => {},
        onCloseSplit: () => {},
      }),
    )
    const surfaceBar = ui.host.querySelector('.right-conv-surface-bar')
    assert.ok(surfaceBar, '右舞台多表面模式必须渲染内联表面页签条')

    const actionsContainer = ui.host.querySelector('.pane-actions')
    assert.ok(actionsContainer)
    const children = [...actionsContainer.children]
    const promoteIdx = children.findIndex((el) => el.classList.contains('right-stage-promote-btn') || el.querySelector('.right-stage-promote-btn') !== null)
    const moreIdx = children.findIndex((el) => el.classList.contains('pane-more-menu'))
    const closeIdx = children.findIndex((el) => el.classList.contains('split-close-btn') || el.querySelector('.split-close-btn') !== null)
    assert.ok(promoteIdx >= 0 && moreIdx > promoteIdx && closeIdx === children.length - 1, '右舞台会话 [×] 必须严格固定在最右侧')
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

  test('ConversationPane 右分屏去重与子会话顶栏互斥但标题浮层保留分叉血统', { timeout: 60_000 }, async () => {
    const parent = makeConversation(40, { title: '父会话' })
    const source = makeConversation(41, { title: '源会话' })
    const forked = makeConversation(42, {
      title: '右屏分叉',
      forkedFrom: { conversationId: 41, entryId: 5 },
    })
    const childAndForked = makeConversation(44, {
      title: '子会话且带分叉源',
      parentConversationId: 40,
      forkedFrom: { conversationId: 41, entryId: 7 },
    })
    const store = makeTestStore({
      conversations: [parent, source, forked, childAndForked],
      conversationDetails: {
        42: { ...forked, entries: [] },
        44: { ...childAndForked, entries: [] },
      },
      primaryTarget: { kind: 'conversation', conversationId: 41 },
    })
    const ui = mountNode()

    // 1) 右屏内联分屏且左主屏就是源会话 #41 -> 顶栏隐藏分叉回跳芯片，但浮层仍展示血统
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: true, maximized: false, tabCount: 1, onClose: () => {} } },
        e(ConversationPane, { conversationId: 42, isSplit: true, onCloseSplit: () => {} }),
      ),
    )
    assert.ok(ui.host.querySelector('.pane-fork-link') === null, '右内联分屏与左主屏匹配源会话时应隐藏顶栏分叉芯片')
    assert.ok(ui.host.querySelector('.pane-fork-deleted') === null)
    const splitTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(splitTitleBtn !== null)
    await act(async () => {
      splitTitleBtn.click()
    })
    const splitPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(splitPopover !== null)
    assert.match(splitPopover.textContent ?? '', /#41 · entry #5/)
    // 关闭浮层
    await act(async () => {
      splitTitleBtn.click()
    })

    // 2) 右屏内联分屏但左主屏为其他会话 #99 -> 显示分叉芯片，点击在右屏打开源会话 #41
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 99 })
    })
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: true, maximized: false, tabCount: 1, onClose: () => {} } },
        e(ConversationPane, { conversationId: 42, isSplit: true, onCloseSplit: () => {} }),
      ),
    )
    const splitDiffForkBtn = ui.host.querySelector<HTMLButtonElement>('button.pane-fork-link')
    assert.ok(splitDiffForkBtn !== null, '左主屏与分叉源不同时应展示分叉回跳芯片')
    await act(async () => {
      splitDiffForkBtn.click()
    })
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 41 })

    // 恢复左主屏为源会话 #41
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 41 })
    })

    // 4) 右屏浮层模式（inline=false）左主屏为源会话 #41：点击分叉按钮触发 onCloseSplit，不在右屏重复打开 #41
    let closeSplitCount = 0
    await ui.render(
      store,
      e(
        RightStageContext.Provider,
        { value: { inline: false, maximized: false, tabCount: 1, onClose: () => { closeSplitCount += 1 } } },
        e(ConversationPane, {
          conversationId: 42,
          isSplit: true,
          onCloseSplit: () => { closeSplitCount += 1 },
        }),
      ),
    )
    const overlayForkBtn = ui.host.querySelector<HTMLButtonElement>('button.pane-fork-link')
    assert.ok(overlayForkBtn !== null, '非内联右屏模式应保留源会话回跳按钮')
    await act(async () => {
      overlayForkBtn.click()
    })
    assert.equal(closeSplitCount, 1, '源会话已在主屏打开时应关闭右屏回到主屏，避免右屏重复打开源会话')

    // 5) 同时具有 parentConversationId 与 forkedFrom：顶栏仅显示父会话回退，不显示分叉芯片；浮层仍展示分叉血统
    await ui.render(store, e(ConversationPane, { conversationId: 44 }))
    assert.ok(ui.host.querySelector('.pane-parent-link') !== null, '子会话顶栏应展示父会话链接')
    assert.ok(ui.host.querySelector('.pane-fork-link') === null, '存在 parentConversationId 时顶栏不叠加分叉芯片')
    const childTitleBtn = ui.host.querySelector<HTMLButtonElement>('.pane-title-btn')
    assert.ok(childTitleBtn !== null)
    await act(async () => {
      childTitleBtn.click()
    })
    const childPopover = document.body.querySelector('.pane-title-popover')
    assert.ok(childPopover !== null)
    assert.match(childPopover.textContent ?? '', /#41 · entry #7/)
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
    await waitForCondition(() => ui.host.querySelector('[data-right-stage-tabstrip]') !== null)

    // 扁平化右侧舞台工作台：顶栏直接承载 TabStrip，不再嵌套 .tabs-bar 或旧版 .right-stage-wb-header
    assert.ok(ui.host.querySelector('.helmx-workbench-view .tabs-bar') === null, 'RightStageShell 下工作台面板应扁平化且无嵌套 tabs-bar')
    assert.ok(ui.host.querySelector('.right-stage-wb-header') === null)
    const tabTexts = [...ui.host.querySelectorAll('[data-right-stage-tabstrip] [role="tab"]')].map((el) => el.textContent?.trim())
    assert.ok(tabTexts.some((txt) => txt?.includes('Artifacts')), `预期右侧标签栏展示 Artifacts，实际: ${JSON.stringify(tabTexts)}`)
    assert.ok(!tabTexts.some((t) => /MEMORY/i.test(t ?? '')), '不添加 MEMORY.md 标签页')

    // 关闭按钮统一归属右舞台标签栏尾部，工作台不再重复渲染关闭按钮
    const closeBtn = ui.host.querySelector('.right-stage-tab-trailing .right-stage-close-btn')
    assert.ok(closeBtn, '关闭按钮 [×] 应位于右侧标签栏尾部')
    const pickerBtn = ui.host.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-wb-picker-btn')
    assert.ok(pickerBtn !== null, '尾部应包含 [+] 工作台面板选择器')
    assert.ok(ui.host.querySelector('.workbench-tabs-scroll .workbench-close-btn') === null)
    await act(async () => {
      pickerBtn!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => document.querySelector('.pane-more-popover [role="menuitem"]') !== null)
    const pickerItems = [...document.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')]
    const artifactsPickerItem = pickerItems.find((el) => el.textContent?.includes('Artifacts'))
    assert.ok(artifactsPickerItem !== undefined, '[+] 选择器应列出 Artifacts 面板')
    assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-icon') !== null, '[+] 选择器菜单项应使用 DropdownMenuItem icon 槽')
    assert.ok(artifactsPickerItem.querySelector('.helmx-dropdown-item-trailing .badge') !== null, '[+] 选择器计数角标应放入 trailing 槽')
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

    // 仅存在 spill（无正式产物）的另一会话（id=2）时：页签不展示虚假交付计数徽章，
    // 交付区提示空态，且切换会话后 spill 折叠态自动重置为默认折叠
    const conv2 = makeConversation(2)
    const spillOnlyStore = makeTestStore({
      conversations: [conv, conv2],
      workbenchOpen: true,
      workbenchTab: 'artifacts',
      conversationArtifacts: { 1: [registered, uploaded, spill1, spill2], 2: [spill1] },
    })
    await ui.render(spillOnlyStore, e(WorkbenchView, { conversationId: 2 }))
    const spillOnlyTabBtn = ui.host.querySelector('.tab-btn')!
    assert.equal(spillOnlyTabBtn.textContent?.trim(), 'Artifacts')
    assert.match(ui.host.textContent ?? '', /No registered artifacts or uploaded attachments yet/)
    assert.equal(ui.host.querySelector('.artifact-spill-toggle')?.getAttribute('aria-expanded'), 'false')

    // 验证指定插件工作台页签（workflow tasks 等）可正常渲染，且在非 artifacts 页签下“产物”页签计数仍唯一清晰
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
    await ui.render(wfTabStore, e(WorkbenchView, { conversationId: 1 }))
    assert.match(ui.host.textContent ?? '', /工作流任务树面板 #1/)
    const inactiveArtifactsTab = [...ui.host.querySelectorAll('.tab-btn')].find((el) => el.textContent?.includes('Artifacts'))
    assert.equal(inactiveArtifactsTab?.textContent?.trim(), 'Artifacts2', '切换至其他页签时产物计数亦不可重复')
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
    await waitForCondition(() => ui.host.querySelector('[data-right-stage-tabstrip]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="工作台面板"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="关闭右侧面板"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="正式产物"]') !== null)
    assert.ok(
      [...ui.host.querySelectorAll('[data-right-stage-tabstrip] [role="tab"]')].some((el) => el.textContent?.includes('产物')),
    )
    assert.match(ui.host.textContent ?? '', /注册产物/)
    assert.match(ui.host.textContent ?? '', /预览/)
    assert.match(ui.host.textContent ?? '', /下载/)

    await act(async () => {
      storeZh.setLocale('en')
    })
    await ui.render(storeZh, e(RightStageShell, { activeConversationId: 1, inline: true, renderTargetPane: () => null }))
    assert.ok(ui.host.querySelector('[aria-label="Workbench panel"]') !== null)
    assert.ok(ui.host.querySelector('[aria-label="Close right panel"]') !== null)
    assert.ok(
      [...ui.host.querySelectorAll('[data-right-stage-tabstrip] [role="tab"]')].some((el) => el.textContent?.includes('Artifacts')),
    )
    assert.match(ui.host.textContent ?? '', /Registered artifact/)
    localStorage.removeItem('helmx:locale')
  })

  test('ConversationPane 加载失败分屏分支：错误 + 重试 + 关闭分屏入口共存', { timeout: 60_000 }, () => {
    const store = makeTestStore({
      loadErrors: { 'conversation:42': '500 内部错误' },
    })
    const html = renderToString(
      e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 42, isSplit: true, onCloseSplit: () => {} })),
    )
    assert.ok(html.includes('failed to load'), '分屏加载失败应显示错误')
    assert.ok(html.includes('500 内部错误'))
    assert.ok(html.includes('Retry'))
    assert.ok(html.includes('split-close-btn'), '加载失败分屏分支必须有显式关闭入口')
    assert.ok(html.includes('Close split view'))
  })

  test('ConversationPane 加载中分屏分支：仍有显式关闭分屏入口', { timeout: 60_000 }, () => {
    const store = makeTestStore({})
    const html = renderToString(
      e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: 42, isSplit: true, onCloseSplit: () => {} })),
    )
    assert.ok(html.includes('Loading conversation'), '应显示加载中态')
    assert.ok(html.includes('split-close-btn'), '加载中分屏分支必须有显式关闭入口')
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
    const docs: Array<[string, string]> = []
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
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))
    assert.deepEqual(selections, [], '初始快照前不能覆盖请求的合法深链')
    const conv = makeConversation(1, { profileId: 'coder' })
    await act(async () => {
      store.setSseConnected(true)
      store.updateLive((prev) => ({ ...prev, conversations: [conv], uiContributions: panels }))
    })
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))
    assert.deepEqual(selections, [], '快照到达后有效深链仍然有效')
    await waitForCondition(() => (ui.host.querySelector('.tab-btn')?.textContent ?? '').includes('动态队列3'))
    const labels = [...ui.host.querySelectorAll('.tab-btn')].map((button) => button.textContent)
    assert.deepEqual(labels, ['动态队列3', 'Artifacts', '后置面板'])
    assert.match(ui.host.textContent!, /3 项待处理/)
    assert.doesNotMatch(ui.host.textContent!, /其他档案/)
    assert.ok(!docFetchUrls.some((url) => url.includes('/docs/hidden')), '不可见面板不应加载角标文档')

    await ui.render(store, e(ConversationPane, { conversationId: 1 }))
    const workbench = [...ui.host.querySelectorAll('button')].find((button) => button.textContent?.includes('Workbench'))
    assert.ok(workbench !== undefined)
    assert.match(workbench.textContent!, /3/)
    assert.doesNotMatch(workbench.textContent!, /103/, '顶栏必须与抽屉使用同一 scope')

    realSetTab('plugin:sample/removed')
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))
    assert.deepEqual(selections, [requested], '不可用页签应回退排序后的首个可用页签，而非硬编码 artifacts')
    assert.match(ui.host.querySelector('.tab-btn-active')?.textContent ?? '', /动态队列/)
    store.updateLive((prev) => ({ ...prev, uiContributions: [] }))
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))
    assert.deepEqual(selections, [requested, 'artifacts'])
    assert.doesNotMatch(ui.host.textContent!, /动态队列|3 项待处理/)
    globalThis.fetch = originalFetch
  })

  test('WorkbenchView 将 openRightWorkbench 的 params 透传给目标插件面板，并在再次聚焦或切页时更新/清理', { timeout: 60_000 }, async () => {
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
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))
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

  test('WorkbenchView 横向页签超出容器宽度时同步 data-overflow-left / data-overflow-right', { timeout: 60_000 }, async () => {
    const conv = makeConversation(1, { profileId: 'coder' })
    const store = makeTestStore({
      conversations: [conv],
      plugins: [{ id: 'sample', name: 'Sample', version: '1.0.0', enabled: true, hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'h1' } }],
      uiContributions: [1, 2, 3, 4].map((idx) => ({
        pluginId: 'sample',
        surface: 'workbench.panel' as const,
        spec: { id: `tab-${idx}`, label: `Tab ${idx}`, order: idx * 10, client: { module: 'index.tsx', export: 'FocusPanel' } },
      })),
    })

    store.actions.openRightWorkbench({ tab: 'artifacts', conversationId: 1 })
    const ui = mountNode()
    await ui.render(store, e(WorkbenchView, { conversationId: 1 }))

    const scrollEl = ui.host.querySelector<HTMLElement>('.workbench-tabs-scroll')
    assert.ok(scrollEl !== null)
    Object.defineProperty(scrollEl, 'clientWidth', { value: 180, configurable: true })
    Object.defineProperty(scrollEl, 'scrollWidth', { value: 420, configurable: true })
    Object.defineProperty(scrollEl, 'scrollLeft', { value: 0, writable: true, configurable: true })

    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    assert.equal(scrollEl.getAttribute('data-overflow-left'), null)
    assert.equal(scrollEl.getAttribute('data-overflow-right'), 'true')

    await act(async () => {
      scrollEl.scrollLeft = 100
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    assert.equal(scrollEl.getAttribute('data-overflow-left'), 'true')
    assert.equal(scrollEl.getAttribute('data-overflow-right'), 'true')

    await act(async () => {
      scrollEl.scrollLeft = 240
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    assert.equal(scrollEl.getAttribute('data-overflow-left'), 'true')
    assert.equal(scrollEl.getAttribute('data-overflow-right'), null)
  })
})
