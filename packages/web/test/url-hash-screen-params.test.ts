import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { ModalDialog } from '@helmx/ui'
import { ScreenParamsContext, useScreenDialog } from '@helmx/plugin-client'
import { withLiveStore } from './helpers/live-store-harness.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import type { HelmxStoreValue, ResolvedTarget } from '../src/lib/types.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { ensureHappyDom, waitForCondition, flushMacrotask, resetHappyDom } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { controlledEventStream, eventStreamResponse } from './helpers/sse-stream.js'

ensureHappyDom()
afterEach(resetHappyDom)
const e = React.createElement

const snapshotPayload = {
  bootId: 'test-boot', seq: 1, conversations: [], pendingAsks: [],
  plugins: [{ id: 'test:nav', name: '导航测试', enabled: true, hooks: [], actions: [], tools: [] }],
  ui: [{ pluginId: 'test:nav', surface: 'screen', spec: { id: 'board', label: '看板', icon: 'panel-right' } }],
}

async function navigate(action: () => void) {
  await act(async () => { action() })
  await flushMacrotask()
  await flushMacrotask()
}

async function withPage(
  hash: string,
  run: (current: () => HelmxStoreValue, host: HTMLElement) => Promise<void>,
  children?: React.ReactNode,
) {
  window.history.replaceState(null, '', hash)
  let events: ReturnType<typeof controlledEventStream> | undefined
  await withFetchStub(async (input, init) => {
    if (String(input) === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (String(input) === '/api/events') {
      events = controlledEventStream(init?.signal)
      return eventStreamResponse(events.stream)
    }
    return jsonOk([])
  }, () => withLiveStore(async ({ store, host }) => {
    // Let the provider process the deep link before the plugin catalog arrives.
    await waitForCondition(() => !!events)
    await navigate(() => events!.send(`event: snapshot\ndata: ${JSON.stringify(snapshotPayload)}\n\n`))
    await waitForCondition(() => store().sseConnected)
    await run(store, host)
  }, { children }))
}

function board(store: HelmxStoreValue, isSplit = false) {
  const target = isSplit ? store.rightTarget : store.primaryTarget
  const matched = target?.kind === 'screen' && target.pluginId === 'test:nav' && target.screenId === 'board'
  return {
    isSplit, params: (matched && target.params) || {},
    setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) =>
      store.setScreenParams(patch, { split: isSplit, push: options?.push }),
  }
}

const query = () => new URLSearchParams(window.location.hash.split('?')[1])

test('深链恢复 + setParams replace/push + 主分屏双开隔离 + openTarget 非法键拒绝', async () => {
  // 1. 刷新深链恢复（异步 snapshot 延迟不抹深链）
  await withPage('#/views/test:nav/board?sp.tab=runs&sp.q=%E4%B8%AD%E6%96%87&right=views/test:nav/board&ssp.tab=logs', async (current) => {
    const snap = current()
    assert.deepEqual(snap.primaryTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'runs', q: '中文' } })
    assert.deepEqual(snap.rightTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'logs' } })
    assert.equal(window.location.hash, '#/views/test:nav/board?sp.q=%E4%B8%AD%E6%96%87&sp.tab=runs&right=views%2Ftest%3Anav%2Fboard&ssp.tab=logs')
    assert.deepEqual(board(current()).params, { tab: 'runs', q: '中文' })
    assert.deepEqual(board(current(), true).params, { tab: 'logs' })
    assert.ok(!board(current()).isSplit && board(current(), true).isSplit)
  })

  // 2. setParams 默认 replace + { push: true } 后退/前进 + 主/分屏独立
  await withPage('#/views/test:nav/board?sp.tab=runs&right=views/test:nav/board&ssp.tab=logs', async (current) => {
    const before = window.history.length
    const graph = { tab: 'graph' }
    const run = { ...graph, runId: 'wf_1' }
    for (const [action, main, split, pushes] of [
      [() => board(current()).setParams(graph), graph, 'logs', 0],
      [() => board(current(), true).setParams({ tab: undefined }), graph, null, 0],
      [() => board(current()).setParams({ runId: 'wf_1' }, { push: true }), run, null, 1],
      [() => window.history.back(), graph, null, 1],
      [() => window.history.forward(), run, null, 1],
    ] as const) {
      await navigate(action)
      assert.equal(window.history.length, before + pushes)
      assert.deepEqual(board(current()).params, main)
      assert.deepEqual(board(current(), true).params, split ? { tab: split } : {})
      assert.deepEqual([query().get('sp.tab'), query().get('ssp.tab')], ['graph', split])
    }
  })

  // 3. openTarget 字符串直携参数 + 后退 + 非法键拒绝
  await withPage('#/c/1', async (current) => {
    const before = window.history.length
    await navigate(() => current().openTarget('screen:test:nav/board?tab=logs&runId=wf_9'))
    assert.equal(window.history.length, before + 1)
    assert.deepEqual(current().primaryTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'logs', runId: 'wf_9' } })
    assert.equal(query().get('sp.runId'), 'wf_9')

    await navigate(() => window.history.back())
    assert.deepEqual(current().primaryTarget, { kind: 'conversation', conversationId: 1 })

    await navigate(() => board(current()).setParams({ 'bad key!': 'v' }))
    await navigate(() => current().openTarget('screen:test:nav/board'))
    await navigate(() => board(current()).setParams({ 'bad key!': 'v', ok_key: '1' }))
    assert.deepEqual(board(current()).params, { ok_key: '1' })
  })
})

test('overview sp.* 筛选参数与 skills 节点选择参数的历史栈与还原', async () => {

  const overview = { kind: 'overview' } as const
  const running = { ...overview, params: { bucket: 'running' } }
  const skills = { kind: 'skills' } as const
  const remote = { ...skills, nodeId: 'remote-1' }
  const detail = { ...remote, skillId: 'deploy-runbook' }
  const route = (current: () => HelmxStoreValue) => {
    const before = window.history.length
    return async (action: () => void, target: ResolvedTarget, hash: string, pushes?: number) => {
      await navigate(action)
      assert.deepEqual(current().primaryTarget, target)
      assert.equal(window.location.hash, hash)
      if (pushes !== undefined) assert.equal(window.history.length, before + pushes)
    }
  }
  await withPage('#/overview', async current => {
    assert.deepEqual(current().primaryTarget, overview)
    const step = route(current)
    const filters = { bucket: 'running', profile: 'coder' }
    const conversation = { kind: 'conversation', conversationId: 1 } as const
    await step(() => current().setScreenParams(filters), { ...overview, params: filters }, '#/overview?sp.bucket=running&sp.profile=coder', 0)
    await step(() => current().setScreenParams({ profile: undefined }), running, '#/overview?sp.bucket=running', 0)
    await step(() => current().openTarget('conversation:1'), conversation, '#/c/1', 1)
    await step(() => window.history.back(), running, '#/overview?sp.bucket=running')
    await step(() => window.history.forward(), conversation, '#/c/1')
    await step(() => current().openTarget(overview), overview, '#/overview')
  })

  await withPage('#/settings/skills?node=remote-1', async current => {
    assert.deepEqual(current().primaryTarget, remote)
    const step = route(current)
    const code = { ...skills, nodeId: 'code2' }
    await step(() => current().openTarget(code), code, '#/settings/skills?node=code2', 1)
    await step(() => current().openTarget(skills), skills, '#/settings/skills', 2)
    await step(() => current().openTarget(detail), detail, '#/settings/skills/deploy-runbook?node=remote-1', 3)
    await step(() => current().openTarget(remote), remote, '#/settings/skills?node=remote-1')
    await step(() => window.history.back(), skills, '#/settings/skills')
    await step(() => window.history.forward(), remote, '#/settings/skills?node=remote-1')
  })
})

test('useScreenDialog 端到端真实 history：后退关抽屉、开关无幽灵帧、深链关闭安全', async () => {
  let drawerHandle: ReturnType<typeof useScreenDialog> | undefined

  function BoardWithDrawer(): React.ReactNode {
    const store = useHelmxStore()
    const target = store.primaryTarget
    const isBoard = target.kind === 'screen' && target.pluginId === 'test:nav' && target.screenId === 'board'
    const Inner = (): React.ReactNode => {
      const drawer = useScreenDialog({ param: 'edit', createParam: 'create' })
      drawerHandle = drawer
      return e(ModalDialog, {
        ...drawer.dialogProps, inline: true,
        title: drawer.creating ? 'New' : (drawer.itemId ?? 'Empty'),
        children: e('div', { 'data-drawer-item': drawer.itemId ?? (drawer.creating ? 'new' : '') }, 'body'),
      })
    }
    if (!isBoard) return e('div', { 'data-view': target.kind })
    return e(ScreenParamsContext.Provider, { value: board(store) }, e(Inner))
  }

  await withPage('#/c/1', async (current) => {
    await navigate(() => current().openTarget('screen:test:nav/board'))
    assert.equal(window.location.hash, '#/views/test:nav/board')

    const lenOnBoard = window.history.length
    for (const id of ['tier-a', 'tier-b']) {
      await navigate(() => drawerHandle!.openItem(id))
      assert.equal(window.history.length, lenOnBoard + 1)
      assert.equal(drawerHandle!.open, true)
      assert.equal(drawerHandle!.itemId, id)
      assert.equal(window.location.hash, `#/views/test:nav/board?sp.edit=${id}`)
    }

    await navigate(() => window.history.back())
    assert.equal(window.location.hash, '#/views/test:nav/board')
    assert.equal(drawerHandle!.open, false)
    assert.equal(current().primaryTarget.kind, 'screen')

    await navigate(() => window.history.back())
    assert.equal(window.location.hash, '#/c/1')

    // Scenario 2: symmetric close leaves zero ghost history entries
    await navigate(() => current().openTarget('screen:test:nav/board'))
    await navigate(() => drawerHandle!.openItem('tier-a'))
    await navigate(() => drawerHandle!.close())
    assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')

    await navigate(() => drawerHandle!.openCreate())
    assert.equal(drawerHandle!.creating, true)
    await navigate(() => drawerHandle!.close())
    assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')

    await navigate(() => window.history.back())
    assert.equal(window.location.hash, '#/c/1')
  }, e(BoardWithDrawer))

  // Scenario 3: deep-link direct open -> close safely uses replaceState
  await withPage('#/views/test:nav/board?sp.edit=tier-a', async () => {
    assert.equal(drawerHandle!.open, true)
    assert.equal(drawerHandle!.itemId, 'tier-a')
    await navigate(() => drawerHandle!.close())
    assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')
  }, e(BoardWithDrawer))
})

test('三大中心新建模式抽屉：打开 push、后退关抽屉不卡死', async () => {
  function CentersHost(): React.ReactNode {
    const store = useHelmxStore()
    if (store.primaryTarget.kind === 'profiles') return e(ProfileCenter, { inlineDialog: true })
    if (store.primaryTarget.kind === 'nodes') return e(NodeCenter, { inlineDialog: true })
    if (store.primaryTarget.kind === 'models') return e(ModelCenter, { inlineDialog: true })
    return e('div', null, 'other')
  }

  await withPage('#/c/1', async (current, host) => {
    for (const spec of [
      { kind: 'profiles', newBtnText: 'New profile', expectedHash: '#/settings/profiles/new', listHash: '#/settings/profiles' },
      { kind: 'nodes', newBtnText: 'Connect node', expectedHash: '#/settings/nodes/new', listHash: '#/settings/nodes' },
      { kind: 'models', newBtnText: 'Add custom gateway', expectedHash: '#/settings/models/new', listHash: '#/settings/models' },
    ] as const) {
      await navigate(() => current().openTarget({ kind: spec.kind }))
      assert.equal(window.location.hash, spec.listHash)
      assert.ok(host.querySelector('.helmx-modal') === null)

      const addBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(spec.newBtnText))
      assert.ok(addBtn !== undefined, `expected "${spec.newBtnText}" in ${spec.kind}`)
      await navigate(() => addBtn.click())
      assert.equal(window.location.hash, spec.expectedHash)
      assert.ok(host.querySelector('.helmx-modal') !== null)

      await navigate(() => window.history.back())
      assert.equal(window.location.hash, spec.listHash)
      assert.ok(host.querySelector('.helmx-modal') === null)
    }
  }, e(CentersHost))
})
