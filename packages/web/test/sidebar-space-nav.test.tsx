/**
 * Activity Rail 空间导航（方案 B：一级图标切换整个工作空间）——浏览器式交互历史测试
 * （真实 HelmxStoreProvider + happy-dom，真实 history push/back/forward）。
 *
 * 契约要点：
 * - Hash 只表达唯一主舞台目标，全程不出现 sidebar / sidebarSpace 查询参数（无双前缀形态）；
 * - 规范路径：`#/c/<id>`、`#/a/<profile>`、`#/views/<plugin>/<screen>`、
 *   `#/settings/profiles[/<id>]`、`#/settings/models[/<provider>]` 等设置中心同理；
 * - Rail 点击经 `store.openSpace(space)` 整体切换工作空间：只认当前打开的工作区标签 MRU，
 *   有匹配打开标签时精准恢复，无打开标签（显式关闭或未固定斜体预览被顶替）时落回默认页；
 *   views 无打开标签时落到首个可用 screen 侧栏项；settings 缺省 profiles；
 * - 浏览器后退 / 前进经真实 popstate 还原位置。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxExternalStore, useHelmxStore } from '../src/lib/store-context.js'
import { resolveSidebarTabTarget } from '../src/shell/sidebar-model.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import type { ResolvedTarget, SidebarSpace } from '../src/lib/types.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const e = React.createElement

// ---------------------------------------------------------------------------
// HTTP / SSE 桩：auth 已认证、SSE snapshot（含两条有序视图侧栏项）后挂起、资产接口空列表
// ---------------------------------------------------------------------------

// 会话 1：深链 #/c/1 的记忆回跳目标须仍在会话列表中（isSpaceTargetAvailable 校验）。
const CONV_1 = {
  id: 1,
  title: '深链会话',
  profileId: 'assistant',
  tags: [],
  cwd: '/root/code/helm',
  model: 'test/model',
  thinkingLevel: '',
  status: 'idle',
  stateChangeSeq: 1,
  completionSeq: 1,
  unread: false,
  pinned: false,
  pendingAskCount: 0,
  createdAt: 1,
  updatedAt: 1,
}

const snapshotPayload = {
  bootId: 'test-boot',
  seq: 1,
  conversations: [CONV_1],
  pendingAsks: [],
  plugins: [],
  ui: [
    // 视图空间可用项按 order 排序：overview（10）在前、detail（20）在后，
    // 未访问过 views 的 Rail 点击必须落到首个可用项 overview；
    // 同步贡献 screen 扩展面，保证记忆的 screen 目标仍被判定为可用。
    { pluginId: 'test:nav', surface: 'sidebar.item', spec: { id: 'overview', label: '总览', icon: 'layout-grid', target: 'screen:test:nav/overview', order: 10 } },
    { pluginId: 'test:nav', surface: 'sidebar.item', spec: { id: 'detail', label: '详情', icon: 'list', target: 'screen:test:nav/detail', order: 20 } },
    { pluginId: 'test:nav', surface: 'screen', spec: { id: 'overview', label: '总览', icon: 'layout-grid' } },
    { pluginId: 'test:nav', surface: 'screen', spec: { id: 'detail', label: '详情', icon: 'list' } },
  ],
}

function stubFetch(payload: typeof snapshotPayload = snapshotPayload): void {
  const originalFetch = globalThis.fetch
  const encoder = new TextEncoder()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') {
      return new Response(JSON.stringify({ configured: true, authenticated: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (path === '/api/events') {
      return new Response(hangingEventStream((send) => {
        send(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`))
      }, { signal: init?.signal }), { status: 200 })
    }
    // assistant 角色存在：agent 待命目标（#/a/assistant）的记忆回跳可用性校验依赖角色资产。
    if (path === '/api/profiles') {
      return new Response(JSON.stringify([{ id: 'assistant', name: 'Assistant' }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  ;(globalThis.fetch as unknown as { restore: () => void }).restore = () => {
    globalThis.fetch = originalFetch
  }
}

// ---------------------------------------------------------------------------
// 挂载辅助：位置探针（主屏目标 + 地址栏）与 Rail / openTarget 驱动函数
// ---------------------------------------------------------------------------

interface ProbeSnapshot {
  target: string
  hash: string
  historyLength: number
}

interface Mount {
  probe: () => ProbeSnapshot
  rail: (space: SidebarSpace) => void
  openTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  pinTab: (key: string) => void
  closeTab: (key: string) => void
  openSidebarEntry: (target: ResolvedTarget) => void
  settle: () => Promise<void>
  unmount: () => void
}

/** 主屏目标的紧凑描述（与规范路径同构，便于直接断言）。 */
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

/** 方案 B 铁律：任何时刻地址栏都不得出现 sidebar / sidebarSpace 查询参数。 */
function assertNoSidebarParam(hash: string): void {
  const query = hash.split('?')[1] ?? ''
  const params = new URLSearchParams(query)
  assert.equal(params.get('sidebar'), null, `地址栏不得携带 sidebar 参数：${hash}`)
  assert.equal(params.get('sidebarSpace'), null, `地址栏不得携带 sidebarSpace 参数：${hash}`)
}

function mountApp(): Mount {
  let captured: ProbeSnapshot = { target: '', hash: '', historyLength: 0 }
  let railFn: ((space: SidebarSpace) => void) | undefined
  let openTargetFn: ((target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void) | undefined
  let pinTabFn: ((key: string) => void) | undefined
  let closeTabFn: ((key: string) => void) | undefined
  let openSidebarEntryFn: ((target: ResolvedTarget) => void) | undefined

  function App(): React.ReactNode {
    const store = useHelmxStore()
    const externalStore = useHelmxExternalStore()
    captured = {
      target: describeTarget(store.primaryTarget),
      hash: '',
      historyLength: window.history.length,
    }
    railFn = (space) => store.openSpace(space)
    openTargetFn = (target, opts) => store.openTarget(target, opts)
    pinTabFn = (key) => store.pinWorkspaceTab(key)
    closeTabFn = (key) => store.closeWorkspaceTab(key)
    openSidebarEntryFn = (target) => {
      const resolved = resolveSidebarTabTarget(
        target,
        externalStore?.getWorkspaceTabs(),
        externalStore?.getGroupedUi().screens,
      )
      store.openTarget(resolved)
    }
    return e('div', { 'data-probe': 'root' })
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: Root | undefined
  act(() => {
    root = createRoot(host)
    root.render(e(HelmxStoreProvider, null, e(App)))
  })
  return {
    probe: () => ({ ...captured, hash: window.location.hash, historyLength: window.history.length }),
    rail: (space) => railFn!(space),
    openTarget: (target, opts) => openTargetFn!(target, opts),
    pinTab: (key) => pinTabFn!(key),
    closeTab: (key) => closeTabFn!(key),
    openSidebarEntry: (target) => openSidebarEntryFn!(target),
    settle: async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })
    },
    unmount: () => {
      act(() => root?.unmount())
      host.remove()
    },
  }
}

function resetLocation(hash: string): void {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', hash)
}

// ---------------------------------------------------------------------------

test('空间导航：深链恢复、固定标签跨空间切回精准恢复、后退/前进还原、地址栏始终无 sidebar 参数', async (t) => {
  stubFetch()
  t.onTestFinished(() => (globalThis.fetch as unknown as { restore: () => void }).restore())
  // 1) conversation 深链：刷新 / 复制链接直达，主屏恢复该会话；固定该标签以便跨空间保留
  resetLocation('#/c/1')
  const app = mountApp()
  const observed: string[] = []
  const snap = (): ProbeSnapshot => {
    const current = app.probe()
    observed.push(current.hash)
    assertNoSidebarParam(current.hash)
    return current
  }
  try {
    await app.settle()
    let current = snap()
    assert.equal(current.target, 'c/1', '深链恢复主屏会话')
    assert.equal(current.hash, '#/c/1')

    await act(async () => {
      app.pinTab('c/1')
    })

    // 2) 点击设置 Rail：无已打开设置标签时直达角色中心（settings 缺省目标）并 push 入栈
    let before = snap()
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    current = snap()
    assert.equal(current.target, 'settings/profiles', '设置 Rail 直达角色中心（settings 缺省目标）')
    assert.equal(current.hash, '#/settings/profiles')
    assert.equal(current.historyLength, before.historyLength + 1, 'Rail 切换必须 push 入栈')

    await act(async () => {
      app.pinTab('settings:profiles')
    })

    // 3) 从设置去 views：无打开视图标签，直达首个可用 screen 侧栏项
    before = snap()
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    current = snap()
    assert.equal(current.target, 'views/test:nav/overview', '未打开视图标签时 views 落到首个可用侧栏视图项')
    assert.equal(current.hash, '#/views/test:nav/overview')
    assert.equal(current.historyLength, before.historyLength + 1)

    // 4) 返回设置：恢复已固定的 settings 标签
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    current = snap()
    assert.equal(current.target, 'settings/profiles', '返回设置恢复已打开的 settings 标签')
    assert.equal(current.hash, '#/settings/profiles')

    // 5) 点击对话 Rail：从已固定的工作区标签 MRU 恢复此前停留的会话
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    current = snap()
    assert.equal(current.target, 'c/1', '对话空间从打开的标签恢复深链会话')
    assert.equal(current.hash, '#/c/1')

    // 6) 浏览器后退 / 前进：经真实 popstate 还原位置（空间随主屏目标一并还原）
    await act(async () => {
      window.history.back()
    })
    await app.settle()
    current = snap()
    assert.equal(current.hash, '#/settings/profiles')
    assert.equal(current.target, 'settings/profiles')

    await act(async () => {
      window.history.back()
    })
    await app.settle()
    current = snap()
    assert.equal(current.hash, '#/views/test:nav/overview')
    assert.equal(current.target, 'views/test:nav/overview')

    await act(async () => {
      window.history.forward()
    })
    await app.settle()
    current = snap()
    assert.equal(current.hash, '#/settings/profiles')
    assert.equal(current.target, 'settings/profiles')
  } finally {
    app.unmount()
  }
})

test('工作区标签 MRU 空间切换：固定标签跨空间精准恢复、显式关闭后不再复活、未固定预览被顶替后落回默认页', async (t) => {
  stubFetch()
  t.onTestFinished(() => (globalThis.fetch as unknown as { restore: () => void }).restore())
  resetLocation('#/c/1')
  const app = mountApp()
  const snap = (): ProbeSnapshot => {
    const current = app.probe()
    assertNoSidebarParam(current.hash)
    return current
  }
  try {
    await app.settle()
    assert.equal(snap().target, 'c/1')
    await act(async () => {
      app.pinTab('c/1')
    })

    // 1) 固定打开各空间目标：跨空间切换均按 WorkspaceTabs MRU 精准恢复
    await act(async () => {
      app.openTarget({ kind: 'models' }, { tabMode: 'pinned' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/settings/models')

    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(snap().hash, '#/c/1', '对话空间恢复已固定的会话标签')

    await act(async () => {
      app.openTarget({ kind: 'agent', profileId: 'assistant' }, { tabMode: 'pinned' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/a/assistant')

    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    assert.equal(snap().hash, '#/settings/models', '设置空间恢复已固定的模型中心')

    await act(async () => {
      app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/views/test:nav/detail')

    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(snap().hash, '#/a/assistant', '对话空间按 MRU 恢复最近激活的 agent 待命标签')
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(snap().hash, '#/views/test:nav/detail', '视图空间恢复已固定的 detail 屏')
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    assert.equal(snap().hash, '#/settings/models', '设置空间恢复已固定的模型中心')

    // 2) 显式关闭标签后不再复活：关闭 detail 与 models 后点 Rail 均落回干净默认页
    await act(async () => {
      app.closeTab('screen:test:nav/detail')
    })
    await app.settle()
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(snap().hash, '#/views/test:nav/overview', '显式关闭 detail 后点视图 Rail 落回默认 overview 而非复活 detail')

    await act(async () => {
      app.closeTab('settings:models')
    })
    await app.settle()
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    assert.equal(snap().hash, '#/settings/profiles', '显式关闭模型中心后点设置 Rail 落回默认 profiles')

    // 3) 视图单页默认进 views 同族预览：跨族打开 overview 工作预览不互顶；切至同族另一视图原地替换，关闭后点视图 Rail 落回默认 overview
    await act(async () => {
      app.closeTab('views:unused') // no-op safety
      app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/views/test:nav/detail')
    await act(async () => {
      app.openTarget({ kind: 'overview' }, { tabMode: 'preview' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/overview')
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(
      snap().hash,
      '#/views/test:nav/detail',
      'views 预览槽与工作预览槽分族隔离，切到 overview 后点视图 Rail 仍恢复 detail',
    )
    await act(async () => {
      app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'overview' })
    })
    await app.settle()
    assert.equal(snap().hash, '#/views/test:nav/overview', '同族单页视图原地替换未固定预览 detail')
    await act(async () => {
      app.closeTab('screen:test:nav/overview')
    })
    await app.settle()
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(
      snap().hash,
      '#/views/test:nav/overview',
      'detail 已被原地顶替且 overview 已关闭，再点视图 Rail 落回默认 overview',
    )
  } finally {
    app.unmount()
  }
})

test('总览属于对话空间一级目的地：固定总览标签跨空间切回精准恢复，同空间点「对话」原地保持不变', async (t) => {
  stubFetch()
  t.onTestFinished(() => (globalThis.fetch as unknown as { restore: () => void }).restore())
  // 1) 刷新直达 #/overview：同空间点「对话」为 no-op；固定后切去设置再点「对话」恢复 #/overview
  resetLocation('#/overview')
  const app = mountApp()
  try {
    await app.settle()
    assert.equal(app.probe().target, 'overview', 'boot 直达总览')
    const beforeSameSpaceClick = app.probe().historyLength
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'overview', '已在对话空间时再点「对话」保持总览不动')
    assert.equal(app.probe().historyLength, beforeSameSpaceClick, '同空间点击不额外 push 历史')

    await act(async () => {
      app.pinTab('overview')
    })
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    assert.equal(app.probe().target, 'settings/profiles', '切到设置空间')

    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'overview', '切去设置再回「对话」恢复已固定的 #/overview')

    // 2) 固定打开真实会话后，c/1 成为对话空间 MRU；再激活总览，overview 回到 MRU 首位
    await act(async () => {
      app.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
    })
    await app.settle()
    assert.equal(app.probe().target, 'c/1')
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'c/1', '离开会话后回「对话」按 MRU 恢复 c/1')

    await act(async () => {
      app.openTarget({ kind: 'overview' })
    })
    await app.settle()
    assert.equal(app.probe().target, 'overview', '激活已固定的总览标签')
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'overview', '激活总览后切空间再回「对话」按 MRU 恢复总览')

    // 3) hashchange 外部同步（浏览器前进/后退）激活已固定总览同样更新 MRU
    await act(async () => {
      app.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await app.settle()
    window.history.pushState(null, '', '#/overview')
    window.dispatchEvent(new Event('hashchange'))
    await app.settle()
    assert.equal(app.probe().target, 'overview', 'hashchange 同步进总览')
    await act(async () => {
      app.rail('settings')
    })
    await app.settle()
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'overview', '外部同步进已固定总览后跨空间返回恢复总览')
  } finally {
    app.unmount()
  }
})

test('quickEntry 独立入口与视图空间严格隔离：固定标签跨空间恢复，预览被顶替或关闭后落回干净基页', async (t) => {
  const quickEntrySnapshot = {
    ...snapshotPayload,
    ui: [
      // quickEntry order 故意排在最前（5），验证 views 默认落点与 MRU 均跳过 quickEntry
      { pluginId: 'test:notes', surface: 'sidebar.item', spec: { id: 'notes-lib', label: '笔记库', icon: 'book-open', target: 'screen:test:notes/library', order: 5, quickEntry: true } },
      { pluginId: 'test:notes', surface: 'screen', spec: { id: 'library', label: '笔记库', icon: 'book-open' } },
      ...snapshotPayload.ui,
    ],
  }
  stubFetch(quickEntrySnapshot)
  t.onTestFinished(() => (globalThis.fetch as unknown as { restore: () => void }).restore())

  // 1) 固定打开 detail，再固定打开 quickEntry（含 sp.path 参数）-> 点 views 仍恢复 detail，不互相污染
  resetLocation('#/c/1')
  const app = mountApp()
  try {
    await app.settle()
    await act(async () => {
      app.pinTab('c/1')
      app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' })
    })
    await app.settle()
    assert.equal(app.probe().hash, '#/views/test:nav/detail')

    await act(async () => {
      app.openTarget(
        {
          kind: 'screen',
          pluginId: 'test:notes',
          screenId: 'library',
          params: { path: 'inbox/a.md' },
        },
        { tabMode: 'pinned' },
      )
    })
    await app.settle()
    assert.equal(app.probe().target, 'views/test:notes/library')

    // 停留在携带参数的 quickEntry 时点「视图」Rail -> 直接离开笔记回到已固定的 detail
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(app.probe().hash, '#/views/test:nav/detail', '在 quickEntry 页点 views 切出笔记并恢复已打开视图')

    // 经 conversations 绕行再点 views -> views 依然按打开标签 MRU 恢复 detail
    await act(async () => {
      app.openTarget(
        {
          kind: 'screen',
          pluginId: 'test:notes',
          screenId: 'library',
          params: { folder: 'inbox', path: 'inbox/a.md' },
        },
        { tabMode: 'pinned' },
      )
    })
    await app.settle()
    await act(async () => {
      app.rail('conversations')
    })
    await app.settle()
    assert.equal(app.probe().target, 'c/1')
    await act(async () => {
      app.rail('views')
    })
    await app.settle()
    assert.equal(app.probe().hash, '#/views/test:nav/detail', 'quickEntry 未污染 views 空间标签选择')

    // 点 quickEntry 恢复仍在工作区标签中固定打开的笔记及 sp.* 参数
    await act(async () => {
      app.openSidebarEntry({ kind: 'screen', pluginId: 'test:notes', screenId: 'library' })
    })
    await app.settle()
    assert.equal(
      app.probe().hash,
      '#/views/test:notes/library?sp.folder=inbox&sp.path=inbox%2Fa.md',
      '点左侧 quickEntry 恢复仍固定打开的笔记标签及 sp.* 参数',
    )

    // 显式关闭该笔记标签后再点 quickEntry -> 落回干净基页而非复活已关闭笔记
    await act(async () => {
      app.closeTab('screen:test:notes/library')
    })
    await app.settle()
    await act(async () => {
      app.openSidebarEntry({ kind: 'screen', pluginId: 'test:notes', screenId: 'library' })
    })
    await app.settle()
    assert.equal(
      app.probe().hash,
      '#/views/test:notes/library',
      '显式关闭笔记标签后再点 quickEntry 落回干净基页',
    )
  } finally {
    app.unmount()
  }

  // 2) 冷启动深链直达 quickEntry 默认直接固定，点 views 切出后再点 quickEntry 仍保留 sp.path；显式关闭后落回干净基页
  resetLocation('#/views/test:notes/library?sp.path=inbox%2Fa.md')
  const coldApp = mountApp()
  try {
    await coldApp.settle()
    assert.equal(coldApp.probe().target, 'views/test:notes/library')
    await act(async () => {
      coldApp.rail('views')
    })
    await coldApp.settle()
    assert.equal(coldApp.probe().hash, '#/views/test:nav/overview', '冷启动 quickEntry 后点 views 干净回落到首个普通视图')

    await act(async () => {
      coldApp.openSidebarEntry({ kind: 'screen', pluginId: 'test:notes', screenId: 'library' })
    })
    await coldApp.settle()
    assert.equal(
      coldApp.probe().hash,
      '#/views/test:notes/library?sp.path=inbox%2Fa.md',
      '工作对象默认固定，切出再回 quickEntry 仍保留原 sp.path 参数',
    )
    await act(async () => {
      coldApp.closeTab('screen:test:notes/library')
    })
    await coldApp.settle()
    await act(async () => {
      coldApp.openSidebarEntry({ kind: 'screen', pluginId: 'test:notes', screenId: 'library' })
    })
    await coldApp.settle()
    assert.equal(
      coldApp.probe().hash,
      '#/views/test:notes/library',
      '显式关闭后再点 quickEntry 落回干净基页',
    )
  } finally {
    coldApp.unmount()
  }
})
