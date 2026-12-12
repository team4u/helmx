/**
 * Activity Rail 空间导航（方案 B：一级图标切换整个工作空间）——浏览器式交互历史测试
 * （真实 HelmxStoreProvider + happy-dom，真实 history push/back/forward）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxExternalStore, useHelmxStore } from '../src/lib/store-context.js'
import { resolveSidebarTabTarget } from '../src/shell/sidebar-model.js'
import { flushMacrotask, mountDomRoot } from './helpers/dom-harness.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import type { ResolvedTarget, SidebarSpace } from '../src/lib/types.js'

const e = React.createElement
const encoder = new TextEncoder()

const CONV_1 = makeConversation({ id: 1, title: '深链会话', cwd: '/root/code/helm', model: 'test/model', completionSeq: 1,
  createdAt: 1, updatedAt: 1 })
const BASE_UI: PluginUiContribution[] = [
  { pluginId: 'test:nav', surface: 'sidebar.item',
    spec: { id: 'overview', label: '总览', icon: 'layout-grid', target: 'screen:test:nav/overview', order: 10 } },
  { pluginId: 'test:nav', surface: 'sidebar.item',
    spec: { id: 'detail', label: '详情', icon: 'list', target: 'screen:test:nav/detail', order: 20 } },
  { pluginId: 'test:nav', surface: 'screen', spec: { id: 'overview', label: '总览', icon: 'layout-grid' } },
  { pluginId: 'test:nav', surface: 'screen', spec: { id: 'detail', label: '详情', icon: 'list' } },
]

function installNavFetch(ui: PluginUiContribution[] = BASE_UI) {
  return stubFetchJson(
    [
      { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
      {
        match: '/api/events',
        respond: ({ signal }: RecordedFetchCall) =>
          new Response(
            hangingEventStream(
              (send) => {
                send(encoder.encode(makeSnapshotFrame({ bootId: 'test-boot', seq: 1, conversations: [CONV_1], ui })))
              },
              { signal },
            ),
            { status: 200 },
          ),
      },
      { match: '/api/profiles', respond: [{ id: 'assistant', name: 'Assistant' }] },
    ],
    { fallback: [] },
  )
}

interface ProbeSnapshot { target: string; hash: string; historyLength: number }

function describeTarget(target: ResolvedTarget): string {
  switch (target.kind) {
    case 'conversation': return `c/${target.conversationId}`
    case 'agent': return `a/${target.profileId}`
    case 'screen': return `views/${target.pluginId}/${target.screenId}`
    case 'overview': return 'overview'
    case 'profiles': return target.profileId !== undefined ? `settings/profiles/${target.profileId}` : 'settings/profiles'
    case 'models': return target.providerId !== undefined ? `settings/models/${target.providerId}` : 'settings/models'
    case 'skills': return target.skillId !== undefined ? `settings/skills/${target.skillId}` : 'settings/skills'
    case 'nodes': return target.nodeId !== undefined ? `settings/nodes/${target.nodeId}` : 'settings/nodes'
    case 'plugins': return target.pluginId !== undefined ? `settings/plugins/${target.pluginId}` : 'settings/plugins'
  }
}

function assertNoSidebarParam(hash: string): void {
  const params = new URLSearchParams(hash.split('?')[1] ?? '')
  assert.equal(params.get('sidebar'), null, `地址栏不得携带 sidebar 参数：${hash}`)
  assert.equal(params.get('sidebarSpace'), null, `地址栏不得携带 sidebarSpace 参数：${hash}`)
}

async function withSpaceApp(
  hash: string,
  fn: (app: {
    snap: () => ProbeSnapshot
    step: (op: () => void) => Promise<void>
    rail: (space: SidebarSpace) => Promise<void>
    openTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => Promise<void>
    pinTab: (key: string) => Promise<void>
    closeTab: (key: string) => Promise<void>
    openSidebarEntry: (target: ResolvedTarget) => Promise<void>
    settle: () => Promise<void>
  }) => Promise<void>,
  ui: PluginUiContribution[] = BASE_UI,
): Promise<void> {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', hash)
  const fetchStub = installNavFetch(ui)

  let captured: ProbeSnapshot = { target: '', hash: '', historyLength: 0 }
  let railFn!: (space: SidebarSpace) => void
  let openTargetFn!: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  let pinTabFn!: (key: string) => void
  let closeTabFn!: (key: string) => void
  let openSidebarEntryFn!: (target: ResolvedTarget) => void

  function App(): React.ReactNode {
    const store = useHelmxStore()
    const externalStore = useHelmxExternalStore()
    captured = { target: describeTarget(store.primaryTarget), hash: '', historyLength: window.history.length }
    railFn = (space) => store.openSpace(space)
    openTargetFn = (target, opts) => store.openTarget(target, opts)
    pinTabFn = (key) => store.pinWorkspaceTab(key)
    closeTabFn = (key) => store.closeWorkspaceTab(key)
    openSidebarEntryFn = (target) => {
      store.openTarget(resolveSidebarTabTarget(target, externalStore?.getWorkspaceTabs(),
        externalStore?.getGroupedUi().screens))
    }
    return e('div', { 'data-probe': 'root' })
  }

  const mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(App)))
  const settle = () => flushMacrotask(25)
  const step = async (op: () => void) => {
    await act(async () => op())
    await settle()
  }
  const snap = (): ProbeSnapshot => {
    const cur = { ...captured, hash: window.location.hash, historyLength: window.history.length }
    assertNoSidebarParam(cur.hash)
    return cur
  }
  try {
    await settle()
    await fn({
      snap,
      step,
      rail: (space) => step(() => railFn(space)),
      openTarget: (target, opts) => step(() => openTargetFn(target, opts)),
      pinTab: (key) => act(async () => pinTabFn(key)),
      closeTab: (key) => step(() => closeTabFn(key)),
      openSidebarEntry: (target) => step(() => openSidebarEntryFn(target)),
      settle,
    })
  } finally {
    mounted.unmount()
    fetchStub.restore()
  }
}

test('空间导航：深链恢复、固定标签跨空间切回精准恢复、后退/前进还原、地址栏始终无 sidebar 参数', async () => {
  await withSpaceApp('#/c/1', async (app) => {
    assert.ok(app.snap().target === 'c/1' && app.snap().hash === '#/c/1')
    await app.pinTab('c/1')

    let before = app.snap()
    await app.rail('settings')
    assert.ok(app.snap().target === 'settings/profiles' && app.snap().hash === '#/settings/profiles')
    assert.equal(app.snap().historyLength, before.historyLength + 1)
    await app.pinTab('settings:profiles')

    before = app.snap()
    await app.rail('views')
    assert.ok(app.snap().target === 'views/test:nav/overview' && app.snap().hash === '#/views/test:nav/overview')
    assert.equal(app.snap().historyLength, before.historyLength + 1)

    await app.rail('settings')
    assert.equal(app.snap().target, 'settings/profiles')

    await app.rail('conversations')
    assert.equal(app.snap().target, 'c/1')

    await app.step(() => window.history.back())
    assert.ok(app.snap().hash === '#/settings/profiles' && app.snap().target === 'settings/profiles')

    await app.step(() => window.history.back())
    assert.ok(app.snap().hash === '#/views/test:nav/overview' && app.snap().target === 'views/test:nav/overview')

    await app.step(() => window.history.forward())
    assert.ok(app.snap().hash === '#/settings/profiles' && app.snap().target === 'settings/profiles')
  })
})

test('工作区标签 MRU 空间切换：固定标签跨空间精准恢复、显式关闭后不再复活、未固定预览被顶替后落回默认页', async () => {
  await withSpaceApp('#/c/1', async (app) => {
    assert.equal(app.snap().target, 'c/1')
    await app.pinTab('c/1')

    // 1) 固定打开各空间目标：跨空间切换按 WorkspaceTabs MRU 精准恢复
    await app.openTarget({ kind: 'models' }, { tabMode: 'pinned' })
    assert.equal(app.snap().hash, '#/settings/models')

    await app.rail('conversations')
    assert.equal(app.snap().hash, '#/c/1')

    await app.openTarget({ kind: 'agent', profileId: 'assistant' }, { tabMode: 'pinned' })
    assert.equal(app.snap().hash, '#/a/assistant')

    await app.rail('settings')
    assert.equal(app.snap().hash, '#/settings/models')

    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' })
    assert.equal(app.snap().hash, '#/views/test:nav/detail')

    await app.rail('conversations')
    assert.equal(app.snap().hash, '#/a/assistant')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.rail('settings')
    assert.equal(app.snap().hash, '#/settings/models')

    // 2) 显式关闭标签后不再复活
    await app.closeTab('screen:test:nav/detail')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/overview')

    await app.closeTab('settings:models')
    await app.rail('settings')
    assert.equal(app.snap().hash, '#/settings/profiles')

    // 3) views 预览槽与工作预览槽分族隔离；同族原地替换
    await app.closeTab('views:unused')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' })
    assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openTarget({ kind: 'overview' }, { tabMode: 'preview' })
    assert.equal(app.snap().hash, '#/overview')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'overview' })
    assert.equal(app.snap().hash, '#/views/test:nav/overview')
    await app.closeTab('screen:test:nav/overview')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/overview')
  })
})

test('总览属于对话空间一级目的地：固定总览标签跨空间切回精准恢复，同空间点「对话」原地保持不变', async () => {
  await withSpaceApp('#/overview', async (app) => {
    assert.equal(app.snap().target, 'overview')
    const histBefore = app.snap().historyLength
    await app.rail('conversations')
    assert.ok(app.snap().target === 'overview' && app.snap().historyLength === histBefore)

    await app.pinTab('overview')
    await app.rail('settings')
    assert.equal(app.snap().target, 'settings/profiles')
    await app.rail('conversations')
    assert.equal(app.snap().target, 'overview')

    // 2) c/1 与 overview 互切按 MRU 恢复
    await app.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
    assert.equal(app.snap().target, 'c/1')
    await app.rail('settings')
    await app.rail('conversations')
    assert.equal(app.snap().target, 'c/1')

    await app.openTarget({ kind: 'overview' })
    assert.equal(app.snap().target, 'overview')
    await app.rail('settings')
    await app.rail('conversations')
    assert.equal(app.snap().target, 'overview')

    // 3) hashchange 外部同步更新 MRU
    await app.openTarget({ kind: 'conversation', conversationId: 1 })
    window.history.pushState(null, '', '#/overview')
    window.dispatchEvent(new Event('hashchange'))
    await app.settle()
    assert.equal(app.snap().target, 'overview')
    await app.rail('settings')
    await app.rail('conversations')
    assert.equal(app.snap().target, 'overview')
  })
})

test('quickEntry 独立入口与视图空间严格隔离：固定标签跨空间恢复，预览被顶替或关闭后落回干净基页', async () => {
  const quickEntryUi: PluginUiContribution[] = [
    { pluginId: 'test:notes', surface: 'sidebar.item',
      spec: { id: 'notes-lib', label: '笔记库', icon: 'book-open', target: 'screen:test:notes/library', order: 5,
        quickEntry: true } },
    { pluginId: 'test:notes', surface: 'screen', spec: { id: 'library', label: '笔记库', icon: 'book-open' } },
    ...BASE_UI,
  ]
  const notesBase = { kind: 'screen' as const, pluginId: 'test:notes', screenId: 'library' }

  await withSpaceApp('#/c/1', async (app) => {
    await app.pinTab('c/1')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' })
    assert.equal(app.snap().hash, '#/views/test:nav/detail')

    await app.openTarget({ ...notesBase, params: { path: 'inbox/a.md' } }, { tabMode: 'pinned' })
    assert.equal(app.snap().target, 'views/test:notes/library')

    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/detail')

    await app.openTarget({ ...notesBase, params: { folder: 'inbox', path: 'inbox/a.md' } }, { tabMode: 'pinned' })
    await app.rail('conversations')
    assert.equal(app.snap().target, 'c/1')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/detail')

    await app.openSidebarEntry(notesBase)
    assert.equal(app.snap().hash, '#/views/test:notes/library?sp.folder=inbox&sp.path=inbox%2Fa.md')

    await app.closeTab('screen:test:notes/library')
    await app.openSidebarEntry(notesBase)
    assert.equal(app.snap().hash, '#/views/test:notes/library')
  }, quickEntryUi)

  // 2) 冷启动深链直达 quickEntry 默认直接固定
  await withSpaceApp('#/views/test:notes/library?sp.path=inbox%2Fa.md', async (app) => {
    assert.equal(app.snap().target, 'views/test:notes/library')
    await app.rail('views')
    assert.equal(app.snap().hash, '#/views/test:nav/overview')

    await app.openSidebarEntry(notesBase)
    assert.equal(app.snap().hash, '#/views/test:notes/library?sp.path=inbox%2Fa.md')

    await app.closeTab('screen:test:notes/library')
    await app.openSidebarEntry(notesBase)
    assert.equal(app.snap().hash, '#/views/test:notes/library')
  }, quickEntryUi)
})
