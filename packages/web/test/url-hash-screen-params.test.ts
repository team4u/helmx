import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { DetailDrawer } from '@helmx/ui'
import { ScreenParamsContext, useScreenDrawer } from '@helmx/plugin-client'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import type { HelmxStoreValue } from '../src/lib/types.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { hangingEventStream } from './helpers/sse-stream.js'

ensureHappyDom()
const e = React.createElement

let snapshotDelayMs = 0
let resolveSnapshotSent: (() => void) | undefined
let snapshotSentPromise = Promise.resolve()
const armSnapshotSent = (): void => {
  snapshotSentPromise = new Promise<void>((r) => { resolveSnapshotSent = r })
}
const flushSettle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await new Promise<void>((r) => setTimeout(r, 0))
    await new Promise<void>((r) => setTimeout(r, 0))
  })
}
const resetLocation = (hash: string): void => { window.history.replaceState(null, '', hash) }

const snapshotPayload = {
  bootId: 'test-boot', seq: 1, conversations: [], pendingAsks: [],
  plugins: [{ id: 'test:nav', name: '导航测试', enabled: true, hooks: [], actions: [], tools: [] }],
  ui: [{ pluginId: 'test:nav', surface: 'screen', spec: { id: 'board', label: '看板', icon: 'panel-right' } }],
}

function makeEventStream(signal?: AbortSignal | null): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return hangingEventStream(async (send) => {
    if (snapshotDelayMs > 0) await new Promise((r) => setTimeout(r, snapshotDelayMs))
    send(enc.encode(`event: snapshot\ndata: ${JSON.stringify(snapshotPayload)}\n\n`))
    resolveSnapshotSent?.(); resolveSnapshotSent = undefined
  }, { signal })
}

const withNavFetch = <T,>(fn: () => Promise<T>): Promise<T> =>
  withFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path === '/api/events') return new Response(makeEventStream(init?.signal), { status: 200 })
    await Promise.resolve()
    return jsonOk([])
  }, fn)

interface ProbeSnapshot {
  primaryTarget: HelmxStoreValue['primaryTarget']
  rightTarget: HelmxStoreValue['rightTarget']
  hash: string
  historyLength: number
}
interface ScreenPropsCapture {
  pluginId: string; screenId: string; isSplit: boolean; params: Record<string, string>
  setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
}

async function mountApp() {
  let captured: ProbeSnapshot = { primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: null, hash: '', historyLength: 0 }
  let primaryProps: ScreenPropsCapture | undefined
  let splitProps: ScreenPropsCapture | undefined
  let openTargetFn: ((target: string | HelmxStoreValue['primaryTarget'], opts?: { split?: boolean }) => void) | undefined
  let setParamsFn: ((patch: Record<string, string | undefined>, opts?: { push?: boolean }) => void) | undefined

  const makeScreenProbe = (isSplit: boolean) => function ScreenProbe() {
    const store = useHelmxStore()
    const target = isSplit ? store.rightTarget : store.primaryTarget
    const matched = target !== null && target.kind === 'screen' && target.pluginId === 'test:nav' && target.screenId === 'board'
    const params = matched && target.params !== undefined ? target.params : {}
    const props: ScreenPropsCapture = {
      pluginId: 'test:nav', screenId: 'board', isSplit, params,
      setParams: (patch, options) => store.setScreenParams(patch, { split: isSplit, push: options?.push }),
    }
    if (isSplit) splitProps = props
    else primaryProps = props
    return e('div', { 'data-screen-probe': isSplit ? 'split' : 'primary' }, `${isSplit} ${JSON.stringify(params)}`)
  }

  function App() {
    const store = useHelmxStore()
    captured = { primaryTarget: store.primaryTarget, rightTarget: store.rightTarget, hash: '', historyLength: window.history.length }
    openTargetFn = (target, opts) => store.openTarget(target as never, opts)
    setParamsFn = (patch, opts) => store.setScreenParams(patch, { push: opts?.push })
    return e(React.Fragment, null, e(makeScreenProbe(false)), e(makeScreenProbe(true)))
  }

  const mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(App)))
  return {
    probe: (): ProbeSnapshot => ({ ...captured, hash: window.location.hash, historyLength: window.history.length }),
    primaryScreen: () => primaryProps,
    splitScreen: () => splitProps,
    openTarget: (target: string | HelmxStoreValue['primaryTarget'], opts?: { split?: boolean }) => openTargetFn!(target, opts),
    setParams: (patch: Record<string, string | undefined>, opts?: { push?: boolean }) => setParamsFn!(patch, opts),
    settle: flushSettle,
    unmount: mounted.unmount,
  }
}

test('深链恢复 + setParams replace/push + 主分屏双开隔离 + openTarget 非法键拒绝', async () => {
  await withNavFetch(async () => {
    // 1. 刷新深链恢复（异步 snapshot 延迟不抹深链）
    snapshotDelayMs = 12
    armSnapshotSent()
    resetLocation('#/views/test:nav/board?sp.tab=runs&sp.q=%E4%B8%AD%E6%96%87&right=views/test:nav/board&ssp.tab=logs')
    let app = await mountApp()
    try {
      await snapshotSentPromise
      await app.settle()
      const snap = app.probe()
      assert.deepEqual(snap.primaryTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'runs', q: '中文' } })
      assert.deepEqual(snap.rightTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'logs' } })
      assert.equal(snap.hash, '#/views/test:nav/board?sp.q=%E4%B8%AD%E6%96%87&sp.tab=runs&right=views%2Ftest%3Anav%2Fboard&ssp.tab=logs')
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'runs', q: '中文' })
      assert.deepEqual(app.splitScreen()!.params, { tab: 'logs' })
      assert.ok(!app.primaryScreen()!.isSplit && app.splitScreen()!.isSplit)
    } finally { app.unmount() }

    // 2. setParams 默认 replace + { push: true } 后退/前进 + 主/分屏独立
    snapshotDelayMs = 0
    resetLocation('#/views/test:nav/board?sp.tab=runs&right=views/test:nav/board&ssp.tab=logs')
    app = await mountApp()
    try {
      await app.settle()
      const before = app.probe()
      await act(async () => { app.primaryScreen()!.setParams({ tab: 'graph' }) })
      await app.settle()
      assert.equal(app.probe().historyLength, before.historyLength)
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'graph' })
      assert.deepEqual(app.splitScreen()!.params, { tab: 'logs' })
      let q = new URLSearchParams(app.probe().hash.slice(app.probe().hash.indexOf('?') + 1))
      assert.ok(q.get('sp.tab') === 'graph' && q.get('ssp.tab') === 'logs')

      await act(async () => { app.splitScreen()!.setParams({ tab: undefined }) })
      await app.settle()
      assert.deepEqual(app.splitScreen()!.params, {})
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'graph' })
      q = new URLSearchParams(app.probe().hash.slice(app.probe().hash.indexOf('?') + 1))
      assert.ok(q.get('sp.tab') === 'graph' && q.get('ssp.tab') === null)

      const beforePush = app.probe().historyLength
      await act(async () => { app.primaryScreen()!.setParams({ runId: 'wf_1' }, { push: true }) })
      await app.settle()
      assert.equal(app.probe().historyLength, beforePush + 1)
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'graph', runId: 'wf_1' })

      await act(async () => { window.history.back() })
      await app.settle()
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'graph' })

      await act(async () => { window.history.forward() })
      await app.settle()
      assert.deepEqual(app.primaryScreen()!.params, { tab: 'graph', runId: 'wf_1' })
    } finally { app.unmount() }

    // 3. openTarget 字符串直携参数 + 后退 + 非法键拒绝
    resetLocation('#/c/1')
    app = await mountApp()
    try {
      await app.settle()
      const before = app.probe().historyLength
      await act(async () => { app.openTarget('screen:test:nav/board?tab=logs&runId=wf_9') })
      await app.settle()
      assert.equal(app.probe().historyLength, before + 1)
      assert.deepEqual(app.probe().primaryTarget, { kind: 'screen', pluginId: 'test:nav', screenId: 'board', params: { tab: 'logs', runId: 'wf_9' } })
      assert.equal(new URLSearchParams(app.probe().hash.slice(app.probe().hash.indexOf('?') + 1)).get('sp.runId'), 'wf_9')

      await act(async () => { window.history.back() })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'conversation', conversationId: 1 })

      await act(async () => { app.primaryScreen()!.setParams({ 'bad key!': 'v' }) })
      await app.settle()
      await act(async () => { app.openTarget('screen:test:nav/board') })
      await app.settle()
      await act(async () => { app.primaryScreen()!.setParams({ 'bad key!': 'v', ok_key: '1' }) })
      await app.settle()
      assert.deepEqual(app.primaryScreen()!.params, { ok_key: '1' })
    } finally { app.unmount() }
  })
})

test('overview sp.* 筛选参数与 skills 节点选择参数的历史栈与还原', async () => {
  await withNavFetch(async () => {
    snapshotDelayMs = 0

    // Overview sp.*
    resetLocation('#/overview')
    let app = await mountApp()
    try {
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'overview' })
      const before = app.probe().historyLength
      await act(async () => { app.setParams({ bucket: 'running', profile: 'coder' }) })
      await app.settle()
      assert.equal(app.probe().historyLength, before)
      assert.deepEqual(app.probe().primaryTarget, { kind: 'overview', params: { bucket: 'running', profile: 'coder' } })
      assert.equal(app.probe().hash, '#/overview?sp.bucket=running&sp.profile=coder')

      await act(async () => { app.setParams({ profile: undefined }) })
      await app.settle()
      assert.equal(window.location.hash, '#/overview?sp.bucket=running')

      await act(async () => { app.openTarget('conversation:1') })
      await app.settle()
      assert.equal(app.probe().historyLength, before + 1)

      await act(async () => { window.history.back() })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'overview', params: { bucket: 'running' } })

      await act(async () => { window.history.forward() })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'conversation', conversationId: 1 })

      await act(async () => { app.openTarget({ kind: 'overview' }) })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'overview' })
      assert.equal(window.location.hash, '#/overview')
    } finally { app.unmount() }

    // Skills node query param
    resetLocation('#/settings/skills?node=remote-1')
    app = await mountApp()
    try {
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'skills', nodeId: 'remote-1' })
      const before = app.probe().historyLength

      await act(async () => { app.openTarget({ kind: 'skills', nodeId: 'code2' }) })
      await app.settle()
      assert.ok(app.probe().historyLength === before + 1 && app.probe().hash === '#/settings/skills?node=code2')

      await act(async () => { app.openTarget({ kind: 'skills' }) })
      await app.settle()
      assert.ok(window.history.length === before + 2 && window.location.hash === '#/settings/skills')

      await act(async () => { app.openTarget({ kind: 'skills', skillId: 'deploy-runbook', nodeId: 'remote-1' }) })
      await app.settle()
      assert.equal(app.probe().hash, '#/settings/skills/deploy-runbook?node=remote-1')
      assert.deepEqual(app.probe().primaryTarget, { kind: 'skills', skillId: 'deploy-runbook', nodeId: 'remote-1' })
      assert.equal(app.probe().historyLength, before + 3)

      await act(async () => { app.openTarget({ kind: 'skills', nodeId: 'remote-1' }) })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'skills', nodeId: 'remote-1' })

      await act(async () => { window.history.back() })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'skills' })

      await act(async () => { window.history.forward() })
      await app.settle()
      assert.deepEqual(app.probe().primaryTarget, { kind: 'skills', nodeId: 'remote-1' })
    } finally { app.unmount() }
  })
})

test('useScreenDrawer 端到端真实 history：后退关抽屉、开关无幽灵帧、深链关闭安全', async () => {
  await withNavFetch(async () => {
    snapshotDelayMs = 0
    let drawerHandle: ReturnType<typeof useScreenDrawer> | undefined
    let openTargetFn: ((target: string, opts?: { split?: boolean }) => void) | undefined
    let capturedPrimary: HelmxStoreValue['primaryTarget'] = { kind: 'conversation', conversationId: 1 }

    function BoardWithDrawer(): React.ReactNode {
      const store = useHelmxStore()
      capturedPrimary = store.primaryTarget
      openTargetFn = (target, opts) => store.openTarget(target, opts)
      const target = store.primaryTarget
      const isBoard = target.kind === 'screen' && target.pluginId === 'test:nav' && target.screenId === 'board'
      const params = isBoard && target.params !== undefined ? target.params : {}
      const Inner = (): React.ReactNode => {
        const drawer = useScreenDrawer({ param: 'edit', createParam: 'create' })
        drawerHandle = drawer
        return e(DetailDrawer, {
          ...drawer.drawerProps, inline: true,
          title: drawer.creating ? 'New' : (drawer.itemId ?? 'Empty'),
          children: e('div', { 'data-drawer-item': drawer.itemId ?? (drawer.creating ? 'new' : '') }, 'body'),
        })
      }
      if (!isBoard) return e('div', { 'data-view': target.kind })
      return e(ScreenParamsContext.Provider, {
        value: { isSplit: false, params, setParams: (patch, options) => store.setScreenParams(patch, { split: false, push: options?.push }) },
      }, e(Inner))
    }

    resetLocation('#/c/1')
    const mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(BoardWithDrawer)))
    try {
      await flushSettle()
      await act(async () => { openTargetFn!('screen:test:nav/board') })
      await flushSettle()
      assert.equal(window.location.hash, '#/views/test:nav/board')

      const lenOnBoard = window.history.length
      await act(async () => { drawerHandle!.openItem('tier-a') })
      await flushSettle()
      assert.equal(window.history.length, lenOnBoard + 1)
      assert.equal(drawerHandle!.open, true)
      assert.equal(window.location.hash, '#/views/test:nav/board?sp.edit=tier-a')

      await act(async () => { drawerHandle!.openItem('tier-b') })
      await flushSettle()
      assert.equal(window.history.length, lenOnBoard + 1)
      assert.equal(drawerHandle!.itemId, 'tier-b')
      assert.equal(window.location.hash, '#/views/test:nav/board?sp.edit=tier-b')

      await act(async () => { window.history.back() })
      await flushSettle()
      assert.equal(window.location.hash, '#/views/test:nav/board')
      assert.equal(drawerHandle!.open, false)
      assert.equal(capturedPrimary.kind, 'screen')

      await act(async () => { window.history.back() })
      await flushSettle()
      assert.equal(window.location.hash, '#/c/1')

      // Scenario 2: symmetric close leaves zero ghost history entries
      await act(async () => { openTargetFn!('screen:test:nav/board') }); await flushSettle()
      await act(async () => { drawerHandle!.openItem('tier-a') }); await flushSettle()
      await act(async () => { drawerHandle!.close() }); await flushSettle()
      assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')

      await act(async () => { drawerHandle!.openCreate() }); await flushSettle()
      assert.equal(drawerHandle!.creating, true)
      await act(async () => { drawerHandle!.close() }); await flushSettle()
      assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')

      await act(async () => { window.history.back() }); await flushSettle()
      assert.equal(window.location.hash, '#/c/1')
    } finally { mounted.unmount() }

    // Scenario 3: deep-link direct open -> close safely uses replaceState
    resetLocation('#/views/test:nav/board?sp.edit=tier-a')
    const deep = await mountDomRoot(e(HelmxStoreProvider, null, e(BoardWithDrawer)))
    try {
      await flushSettle()
      assert.equal(drawerHandle!.open, true)
      assert.equal(drawerHandle!.itemId, 'tier-a')
      await act(async () => { drawerHandle!.close() }); await flushSettle()
      assert.ok(!drawerHandle!.open && window.location.hash === '#/views/test:nav/board')
    } finally { deep.unmount() }
  })
})

test('三大中心新建模式抽屉：打开 push、后退关抽屉不卡死', async () => {
  await withNavFetch(async () => {
    snapshotDelayMs = 0
    let openTargetFn: ((target: Record<string, unknown>) => void) | undefined
    function CentersHost(): React.ReactNode {
      const store = useHelmxStore()
      openTargetFn = (target) => store.openTarget(target as never)
      if (store.primaryTarget.kind === 'profiles') return e(ProfileCenter, { inlineDrawer: true })
      if (store.primaryTarget.kind === 'nodes') return e(NodeCenter, { inlineDrawer: true })
      if (store.primaryTarget.kind === 'models') return e(ModelCenter, { inlineDrawer: true })
      return e('div', null, 'other')
    }

    resetLocation('#/c/1')
    const { host, unmount } = await mountDomRoot(e(HelmxStoreProvider, null, e(CentersHost)))
    try {
      await flushSettle()
      for (const spec of [
        { kind: 'profiles', newBtnText: 'New profile', expectedHash: '#/settings/profiles/new', listHash: '#/settings/profiles' },
        { kind: 'nodes', newBtnText: 'Connect node', expectedHash: '#/settings/nodes/new', listHash: '#/settings/nodes' },
        { kind: 'models', newBtnText: 'Add custom gateway', expectedHash: '#/settings/models/new', listHash: '#/settings/models' },
      ]) {
        await act(async () => { openTargetFn!({ kind: spec.kind }) }); await flushSettle()
        assert.ok(window.location.hash === spec.listHash && host.querySelector('.primary-drawer-content') === null)

        const addBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(spec.newBtnText))
        assert.ok(addBtn !== undefined, `expected "${spec.newBtnText}" in ${spec.kind}`)
        await act(async () => { addBtn.click() }); await flushSettle()
        assert.ok(window.location.hash === spec.expectedHash && host.querySelector('.primary-drawer-content') !== null)

        await act(async () => { window.history.back() }); await flushSettle()
        assert.ok(window.location.hash === spec.listHash && host.querySelector('.primary-drawer-content') === null)
      }
    } finally { unmount() }
  })
})
