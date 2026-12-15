/**
 * `builtin:port-forward` compiled client TSX interactive DOM tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { NodeDetailSlotProps, NodeInfo, PluginClientContext as PluginClientContextType, ScreenProps } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushAct, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let C: {
  PortForwardManagerScreen: (p: Partial<ScreenProps> & { inlineDrawer?: boolean }) => React.ReactElement
  NodePortForwardsSection: (p: NodeDetailSlotProps) => React.ReactElement
  PortForwardSettingsPanel: () => React.ReactElement
}

const SAMPLE_NODES: NodeInfo[] = [
  { id: 'local', kind: 'local', online: true, hostname: 'hub-host' },
  { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box' },
  { id: 'gpu-off', kind: 'byom', online: false, hostname: 'offline-box' },
]
const pfRule = (id: string, name: string, nodeId: string, listenPort: number, targetPort: number, enabled: boolean, ts: number) =>
  ({ id, name, nodeId, listenHost: '127.0.0.1', listenPort, targetHost: '127.0.0.1', targetPort, enabled, createdAt: ts, updatedAt: ts })
const SAMPLE_RULES = {
  items: [
    pfRule('r-working', 'vllm-api', 'gpu-1', 18000, 8000, true, 1000),
    pfRule('r-listening', 'local-redis', 'local', 16379, 6379, true, 1001),
    pfRule('r-waiting', 'offline-db', 'gpu-off', 15432, 5432, true, 1002),
    pfRule('r-error', 'broken-port', 'local', 19000, 9000, true, 1003),
    pfRule('r-stopped', 'paused-metrics', 'deleted-node', 19100, 9100, false, 1004),
  ],
}
const SAMPLE_RUNTIME = {
  byId: {
    'r-working': { listenerState: 'listening', activeConnections: 2, totalConnections: 5 },
    'r-listening': { listenerState: 'listening', activeConnections: 0, totalConnections: 1 },
    'r-waiting': { listenerState: 'listening', activeConnections: 0, totalConnections: 0 },
    'r-error': { listenerState: 'error', activeConnections: 0, totalConnections: 0, lastError: 'EADDRINUSE: already in use' },
    'r-stopped': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
  },
}

const makeSpyCtx = (locale: HelmxLocale = 'en') =>
  makeSpyHost({
    pluginId: 'builtin:port-forward', theme: 'dark', locale,
    callAction: async (actionId, input) => {
      if (actionId === 'create') return { item: { id: 'new-1', name: (input as { name?: string })?.name ?? 'created-rule' } }
      if (actionId === 'pause_runtime') return { stoppedListeners: 3, closedConnections: 2 }
      if (actionId === 'stop_all') return { stopped: 4 }
      return {}
    },
  })

const withCtx = <T,>(ctx: PluginClientContextType, element: React.ReactElement, fn: (host: HTMLElement) => T | Promise<T>) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => { await flushAct(1); return fn(host) })

const screenEl = (extra: Partial<ScreenProps> & { inlineDrawer?: boolean } = {}) =>
  e(C.PortForwardManagerScreen, { pluginId: 'builtin:port-forward', screenId: 'main', isSplit: false, params: {}, setParams: () => {}, inlineDrawer: true, ...extra })

describe('port-forward-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [managerMod, slotMod, settingsMod] = await Promise.all([
      importBuiltinClientModule('builtin:port-forward', 'manager.tsx'),
      importBuiltinClientModule('builtin:port-forward', 'node-slot.tsx'),
      importBuiltinClientModule('builtin:port-forward', 'settings.tsx'),
    ])
    C = {
      PortForwardManagerScreen: managerMod['PortForwardManagerScreen'] as typeof C.PortForwardManagerScreen,
      NodePortForwardsSection: slotMod['NodePortForwardsSection'] as typeof C.NodePortForwardsSection,
      PortForwardSettingsPanel: settingsMod['PortForwardSettingsPanel'] as typeof C.PortForwardSettingsPanel,
    }
  })

  test('manager screen: loading, single-CTA empty state, no subtitle, no stage kv-grid, zero Emoji', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })
    await withCtx(spy, screenEl(), (host) => {
      assert.ok(/Loading port-forward rules/i.test(host.textContent ?? '') && !host.querySelector('.screen-subtitle') && !EMOJI_RE.test(host.textContent ?? ''))
    })

    setBuiltinClientStub({ docs: { rules: { items: [] }, runtime: { byId: {} } }, hostNodes: SAMPLE_NODES })
    await withCtx(spy, screenEl(), (host) => {
      assert.ok(/No port-forward rules yet/i.test(host.textContent ?? '') && !host.querySelector('.screen-subtitle') && host.querySelectorAll('.kv-grid').length === 0)
      assert.equal([...host.querySelectorAll('button')].filter((b) => /New mapping/i.test(b.textContent ?? '')).length, 1)
      assert.ok(host.querySelector('.screen-header .stack-row button') && !host.querySelector('.screen-toolbar .btn-primary') && host.querySelectorAll('.empty-state button').length === 0 && !host.querySelector('button[aria-label="More actions"]') && !EMOJI_RE.test(host.textContent ?? ''))
    })
  })

  test('manager screen: roster rows, StatusLight tones, tabs, search/reset, toggle, bulk menu & delete', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES, config: { allowPublicBind: false } })

    const paramPatches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
    let screenParams: Record<string, string> = {}
    const buildTree = () => e(PluginClientContext.Provider, { value: spy }, screenEl({
      params: screenParams,
      setParams: (patch, options) => {
        paramPatches.push({ patch, options })
        const next = { ...screenParams }
        for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
        screenParams = next
      },
    }))

    await withMountedRoot(buildTree(), async ({ host, rerender }) => {
      const renderPF = () => rerender(buildTree())
      const text = host.textContent ?? ''
      assert.ok(!EMOJI_RE.test(text) && !host.querySelector('.screen-subtitle') && host.querySelectorAll('.kv-grid').length === 0)
      for (const re of [/vllm-api/, /EADDRINUSE: already in use/, /2 active/]) assert.match(text, re)
      assert.equal(host.querySelectorAll('.helmx-list-row[data-rule-id]').length, 5)
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['working', 'done', 'blocked', 'failed', 'idle'])

      const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      assert.deepEqual(tabs.map((tab) => tab.textContent?.replace(/\s+/g, '')), ['All5', 'Listening3', 'Stopped1', 'Error1'])
      await actClick(tabs.find((t) => t.textContent?.includes('Error')))
      assert.ok(host.querySelectorAll('.helmx-list-row[data-rule-id]').length === 1 && /broken-port/.test(host.querySelector('.helmx-list-row[data-rule-id]')?.textContent ?? ''))

      await actClick(tabs.find((t) => t.textContent?.includes('All')))
      const searchInput = mustQuery<HTMLInputElement>(host, '.search-box-toolbar input')
      await actType(searchInput, 'zzz-no-match')
      assert.equal(host.querySelectorAll('.helmx-list-row[data-rule-id]').length, 0)
      await actClick(buttonByText(host, 'Reset filters'))
      assert.equal(host.querySelectorAll('.helmx-list-row[data-rule-id]').length, 5)

      await actType(searchInput, '18000')
      assert.ok(host.querySelectorAll('.helmx-list-row[data-rule-id]').length === 1 && /vllm-api/.test(host.querySelector('.helmx-list-row[data-rule-id]')?.textContent ?? ''))

      await actClick(host.querySelector('.helmx-list-row [role="switch"]'))
      assert.deepEqual(spy.actionCalls[0], { actionId: 'stop', input: { id: 'r-working' } })
      assert.equal(paramPatches.length, 0)

      const moreTrigger = mustQuery<HTMLButtonElement>(host, 'button[aria-label="More actions"]')
      await act(async () => { moreTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
      await actClick([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Pause & disconnect all')))
      await actClick(buttonByText(mustQuery(host, '[role="alertdialog"]'), 'Pause & disconnect all'))
      assert.deepEqual(spy.actionCalls[1], { actionId: 'pause_runtime', input: {} })

      await actClick(host.querySelector('.helmx-list-row-trigger'))
      assert.deepEqual(paramPatches.at(-1), { patch: { edit: 'r-working', create: undefined }, options: { push: true } })
      await renderPF()
      await actClick(host.querySelector('button[aria-label="Close"]'))
      assert.deepEqual(paramPatches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
      await renderPF()

      await actClick(buttonByText(host, 'New mapping'))
      assert.deepEqual(paramPatches.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
      await renderPF()
      await actClick(buttonByText(host, 'Cancel'))
      await renderPF()

      const deleteBtn = mustQuery<HTMLButtonElement>(host, 'button[aria-label="Delete"]')
      await actClick(deleteBtn)
      await actClick(buttonByText(mustQuery(host, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(spy.actionCalls.length, 2)

      await actClick(deleteBtn)
      await actClick(host.querySelector('[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(spy.actionCalls[2], { actionId: 'delete', input: { id: 'r-working' } })
    })
  })

  test('drawer form: runtime KvGrid, nodes loading, unknown node, non-loopback block, create & edit submit', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: undefined, config: { allowPublicBind: false } })
    await withCtx(spy, screenEl({ params: { edit: 'r-error' } }), (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(!drawer.querySelector('.primary-drawer-icon-wrap') && drawer.querySelector('.primary-drawer-title')?.textContent === 'broken-port' && /r-error/.test(drawer.querySelector('.primary-drawer-id')?.textContent ?? ''))
      assert.ok(buttonByText(drawer, 'Save').disabled && drawer.querySelector('.kv-grid') && /EADDRINUSE: already in use/.test(drawer.textContent ?? '') && drawer.querySelector<HTMLButtonElement>('.helmx-select-trigger')?.disabled)
    })

    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES, config: { allowPublicBind: false } })
    await withCtx(spy, screenEl({ params: { edit: 'r-stopped' } }), (host) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '.helmx-select-trigger')
      assert.ok(!trigger.disabled && /deleted-node \(Unknown\)/.test(trigger.textContent ?? ''))
    })

    const paramPatches: Array<Record<string, string | undefined>> = []
    await withCtx(spy, screenEl({ params: { node: 'gpu-1', create: '1' }, setParams: (p) => paramPatches.push(p) }), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(!drawer.querySelector('.primary-drawer-icon-wrap') && !drawer.querySelector('.primary-drawer-id') && !drawer.querySelector('.kv-grid'))
      const listenHost = mustQuery<HTMLInputElement>(drawer, 'input[placeholder="127.0.0.1"]')
      await actType(listenHost, '0.0.0.0')
      await actType(mustQuery<HTMLInputElement>(drawer, 'input[placeholder="8080"]'), '18888')
      await actType(mustQuery<HTMLInputElement>(drawer, 'input[placeholder="3000"]'), '8888')
      assert.match(drawer.textContent ?? '', /Non-loopback bind exposes target service/i)

      const createBtn = buttonByText(drawer, 'Create')
      await actClick(createBtn)
      assert.ok(spy.actionCalls.length === 0 && /allowPublicBind = false/.test(drawer.textContent ?? ''))

      await actType(listenHost, '127.0.0.1')
      await actClick(createBtn)
      assert.deepEqual(spy.actionCalls, [{ actionId: 'create', input: { nodeId: 'gpu-1', listenHost: '127.0.0.1', listenPort: 18888, targetHost: '127.0.0.1', targetPort: 8888, enabled: true } }])
      assert.deepEqual(paramPatches.at(-1), { create: undefined, edit: undefined })
    })

    const editSpy = makeSpyCtx()
    await withCtx(editSpy, screenEl({ params: { edit: 'r-error' } }), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      const saveBtn = buttonByText(drawer, 'Save')
      const nameInput = mustQuery<HTMLInputElement>(drawer, 'input')
      assert.equal(saveBtn.disabled, true)
      await actKey(nameInput, 'Enter', { ctrlKey: true })
      assert.equal(editSpy.actionCalls.length, 0)
      await actType(nameInput, 'broken-port-updated')
      assert.equal(saveBtn.disabled, false)
      await actKey(nameInput, 'Enter', { metaKey: true })
      assert.deepEqual(editSpy.actionCalls, [{ actionId: 'update', input: { id: 'r-error', name: 'broken-port-updated', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 19000, targetHost: '127.0.0.1', targetPort: 9000, enabled: true } }])
    })
  })

  test('NodePortForwardsSection and PortForwardSettingsPanel: filtering and deep-link navigation', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES, config: { allowPublicBind: true } })
    await withCtx(spy, e(C.NodePortForwardsSection, { nodeId: 'gpu-1', isLocal: false, isOnline: true, isNew: false }), async (host) => {
      assert.ok(/vllm-api/.test(host.textContent ?? '') && !(host.textContent ?? '').includes('local-redis'))
      await actClick(buttonByText(host, 'New mapping'))
      await actClick(buttonByText(host, 'Manage all'))
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['screen:builtin:port-forward/main?node=gpu-1&create=1', 'screen:builtin:port-forward/main?node=gpu-1'])
    })

    const settingsSpy = makeSpyCtx()
    await withCtx(settingsSpy, e(C.PortForwardSettingsPanel), async (host) => {
      assert.ok(/Allowed/.test(host.textContent ?? '') && /5/.test(host.textContent ?? ''))
      await actClick(buttonByText(host, 'Open port forwarding'))
      assert.deepEqual(settingsSpy.openScreenCalls.map((c) => c.target), ['screen:builtin:port-forward/main'])
    })
  })
})
