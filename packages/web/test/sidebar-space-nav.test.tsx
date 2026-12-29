import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { withLiveStore } from './helpers/live-store-harness.js'
import { resolveSidebarTabTarget } from '../src/shell/sidebar-model.js'
import { flushMacrotask } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { snapshotStream } from './helpers/shell-api.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import type { HelmxStoreValue, ResolvedTarget, SidebarSpace } from '../src/lib/types.js'

const CONV_1 = makeConversation({ id: 1, title: '深链会话', cwd: '/root/code/helm', model: 'test/model', completionSeq: 1, createdAt: 1, updatedAt: 1 })
const BASE_UI: PluginUiContribution[] = [
  { pluginId: 'test:nav', surface: 'sidebar.item', spec: { id: 'overview', label: '总览', icon: 'layout-grid', target: 'screen:test:nav/overview', order: 10 } },
  { pluginId: 'test:nav', surface: 'sidebar.item', spec: { id: 'detail', label: '详情', icon: 'list', target: 'screen:test:nav/detail', order: 20 } },
  { pluginId: 'test:nav', surface: 'screen', spec: { id: 'overview', label: '总览', icon: 'layout-grid' } },
  { pluginId: 'test:nav', surface: 'screen', spec: { id: 'detail', label: '详情', icon: 'list' } },
]

function describeTarget(t: ResolvedTarget): string {
  switch (t.kind) {
    case 'conversation': return `c/${t.conversationId}`
    case 'agent': return `a/${t.profileId}`
    case 'screen': return `views/${t.pluginId}/${t.screenId}`
    case 'assistant': return 'assistant'
    case 'overview': return 'overview'
    case 'profiles': return t.profileId ? `settings/profiles/${t.profileId}` : 'settings/profiles'
    case 'models': return t.providerId ? `settings/models/${t.providerId}` : 'settings/models'
    case 'skills': return t.skillId ? `settings/skills/${t.skillId}` : 'settings/skills'
    case 'nodes': return t.nodeId ? `settings/nodes/${t.nodeId}` : 'settings/nodes'
    case 'plugins': return t.pluginId ? `settings/plugins/${t.pluginId}` : 'settings/plugins'
  }
}

function navigation(store: () => HelmxStoreValue) {
  const settle = () => flushMacrotask(25)
  async function step(op: () => void) {
    await act(async () => op())
    await settle()
  }
  function snap() {
    const { hash } = window.location
    const params = new URLSearchParams(hash.split('?')[1] ?? '')
    assert.ok(params.get('sidebar') === null && params.get('sidebarSpace') === null, hash)
    return { target: describeTarget(store().primaryTarget), hash, historyLength: window.history.length }
  }
  return {
    snap, step,
    rail: (space: SidebarSpace) => step(() => store().openSpace(space)),
    openTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => step(() => store().openTarget(target, opts)),
    pinTab: (key: string) => act(async () => store().pinWorkspaceTab(key)),
    closeTab: (key: string) => step(() => store().closeWorkspaceTab(key)),
    openSidebarEntry: (target: ResolvedTarget) => step(() => {
      const { openTarget, workspaceTabs, groupedUi } = store()
      openTarget(resolveSidebarTabTarget(target, workspaceTabs, groupedUi.screens))
    }),
  }
}

async function withSpaceApp(hash: string, fn: (app: ReturnType<typeof navigation>) => Promise<void>, ui = BASE_UI, children?: ReactNode) {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', hash)
  await withFetchJson([
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    { match: '/api/events', respond: ({ signal }: RecordedFetchCall) => new Response(snapshotStream({ bootId: 'test-boot', conversations: [CONV_1], ui }, { signal })) },
    { match: '/api/profiles', respond: [{ id: 'assistant', name: 'Assistant' }] },
  ], () => withLiveStore(async ({ store }) => {
    await flushMacrotask(25)
    await fn(navigation(store))
  }, { children }), { fallback: [] })
}

test('浏览器后退交给有草稿的编辑弹窗处理，继续编辑保留原地址', async () => {
  const { ModalDialog } = await import('@helmx/ui')
  let requests = 0
  const editor = createElement(ModalDialog, { open: true, title: 'Edit', dirty: true, closeWatcher: false, onClose: () => { requests++ }, children: 'Draft' })
  await withSpaceApp('#/settings/profiles', async app => {
    await app.openTarget({ kind: 'profiles', profileId: 'assistant' })
    await app.step(() => window.history.back())
    assert.equal(requests, 1)
    assert.equal(app.snap().target, 'settings/profiles/assistant')
    assert.equal(app.snap().hash, '#/settings/profiles/assistant')
  }, BASE_UI, editor)
})

test('空间导航：深链恢复、固定标签跨空间 MRU 恢复、关闭不复活、预览槽隔离与浏览器前进/后退', async () => {
  await withSpaceApp('#/c/1', async (app) => {
    assert.ok(app.snap().target === 'c/1' && app.snap().hash === '#/c/1')
    await app.pinTab('c/1')

    let before = app.snap()
    await app.rail('settings')
    assert.ok(app.snap().target === 'settings/profiles' && app.snap().hash === '#/settings/profiles' && app.snap().historyLength === before.historyLength + 1)
    await app.pinTab('settings:profiles')

    before = app.snap()
    await app.rail('views')
    assert.ok(app.snap().target === 'views/test:nav/overview' && app.snap().hash === '#/views/test:nav/overview' && app.snap().historyLength === before.historyLength + 1)

    await app.rail('settings'); assert.equal(app.snap().target, 'settings/profiles')
    await app.rail('conversations'); assert.equal(app.snap().target, 'c/1')
    await app.step(() => window.history.back()); assert.ok(app.snap().hash === '#/settings/profiles' && app.snap().target === 'settings/profiles')
    await app.step(() => window.history.back()); assert.ok(app.snap().hash === '#/views/test:nav/overview' && app.snap().target === 'views/test:nav/overview')
    await app.step(() => window.history.forward()); assert.ok(app.snap().hash === '#/settings/profiles' && app.snap().target === 'settings/profiles')
  })

  await withSpaceApp('#/c/1', async (app) => {
    await app.pinTab('c/1')
    await app.openTarget({ kind: 'models' }, { tabMode: 'pinned' }); assert.equal(app.snap().hash, '#/settings/models')
    await app.rail('conversations'); assert.equal(app.snap().hash, '#/c/1')
    await app.openTarget({ kind: 'agent', profileId: 'assistant' }, { tabMode: 'pinned' })
    const draftHash = app.snap().hash
    assert.match(draftHash, /^#\/a\/assistant\?draft=[a-f0-9]{32}$/)
    await app.rail('settings'); assert.equal(app.snap().hash, '#/settings/models')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' }); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.rail('conversations'); assert.equal(app.snap().hash, draftHash)
    await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.rail('settings'); assert.equal(app.snap().hash, '#/settings/models')

    await app.closeTab('screen:test:nav/detail'); await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/overview')
    await app.closeTab('settings:models'); await app.rail('settings'); assert.equal(app.snap().hash, '#/settings/profiles')

    await app.closeTab('views:unused')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openTarget({ kind: 'overview' }, { tabMode: 'preview' }); assert.equal(app.snap().hash, '#/overview')
    await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'overview' }); assert.equal(app.snap().hash, '#/views/test:nav/overview')
    await app.closeTab('screen:test:nav/overview'); await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/overview')
  })
})

test('总览一级目的地 MRU 与 quickEntry 独立入口严格隔离（含冷启动深链）', async () => {
  await withSpaceApp('#/overview', async (app) => {
    assert.equal(app.snap().target, 'overview')
    const histBefore = app.snap().historyLength
    await app.rail('conversations')
    assert.ok(app.snap().target === 'overview' && app.snap().historyLength === histBefore)
    await app.pinTab('overview')
    await app.rail('settings'); assert.equal(app.snap().target, 'settings/profiles')
    await app.rail('conversations'); assert.equal(app.snap().target, 'overview')

    await app.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
    await app.rail('settings'); await app.rail('conversations'); assert.equal(app.snap().target, 'c/1')
    await app.openTarget({ kind: 'overview' })
    await app.rail('settings'); await app.rail('conversations'); assert.equal(app.snap().target, 'overview')

    await app.openTarget({ kind: 'conversation', conversationId: 1 })
    await app.step(() => {
      window.history.pushState(null, '', '#/overview')
      window.dispatchEvent(new Event('hashchange'))
    })
    assert.equal(app.snap().target, 'overview')
    await app.rail('settings'); await app.rail('conversations'); assert.equal(app.snap().target, 'overview')
  })

  const quickEntryUi: PluginUiContribution[] = [
    { pluginId: 'test:notes', surface: 'sidebar.item', spec: { id: 'notes-lib', label: '笔记库', icon: 'book-open', target: 'screen:test:notes/library', order: 5, quickEntry: true } },
    { pluginId: 'test:notes', surface: 'screen', spec: { id: 'library', label: '笔记库', icon: 'book-open' } },
    ...BASE_UI,
  ]
  const notesBase = { kind: 'screen' as const, pluginId: 'test:notes', screenId: 'library' }

  await withSpaceApp('#/c/1', async (app) => {
    await app.pinTab('c/1')
    await app.openTarget({ kind: 'screen', pluginId: 'test:nav', screenId: 'detail' }, { tabMode: 'pinned' })
    await app.openTarget({ ...notesBase, params: { path: 'inbox/a.md' } }, { tabMode: 'pinned' })
    assert.equal(app.snap().target, 'views/test:notes/library')
    await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openTarget({ ...notesBase, params: { folder: 'inbox', path: 'inbox/a.md' } }, { tabMode: 'pinned' })
    await app.rail('conversations'); assert.equal(app.snap().target, 'c/1')
    await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/detail')
    await app.openSidebarEntry(notesBase); assert.equal(app.snap().hash, '#/views/test:notes/library?sp.folder=inbox&sp.path=inbox%2Fa.md')
    await app.closeTab('screen:test:notes/library')
    await app.openSidebarEntry(notesBase); assert.equal(app.snap().hash, '#/views/test:notes/library')
  }, quickEntryUi)

  await withSpaceApp('#/views/test:notes/library?sp.path=inbox%2Fa.md', async (app) => {
    assert.equal(app.snap().target, 'views/test:notes/library')
    await app.rail('views'); assert.equal(app.snap().hash, '#/views/test:nav/overview')
    await app.openSidebarEntry(notesBase); assert.equal(app.snap().hash, '#/views/test:notes/library?sp.path=inbox%2Fa.md')
    await app.closeTab('screen:test:notes/library')
    await app.openSidebarEntry(notesBase); assert.equal(app.snap().hash, '#/views/test:notes/library')
  }, quickEntryUi)
})
