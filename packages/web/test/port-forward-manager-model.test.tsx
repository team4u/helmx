/**
 * `builtin:port-forward` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { NodeInfo, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { PluginClientContext } from '@helmx/plugin-client'
import type { PortForwardManagerModel, PortForwardManagerScreenProps } from '../../plugins/src/port-forward/client/usePortForwardManagerModel.ts'
import type { SynthesizedPortForwardRow } from '../../plugins/src/port-forward/client/models.ts'
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

interface Scope {
  readonly params: Record<string, string>
  readonly patches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }>
  setParams: PortForwardManagerScreenProps['setParams']
}
interface LoadedModules {
  usePortForwardManagerModel: (props: PortForwardManagerScreenProps) => PortForwardManagerModel
  PortForwardRuleList: (p: Record<string, unknown>) => React.ReactElement
  PortForwardRuleDrawer: (p: Record<string, unknown>) => React.ReactElement
}

let loaded: LoadedModules
let rawListModule: Record<string, unknown>
let rawFormModule: Record<string, unknown>
let rawModelModule: Record<string, unknown>

const SAMPLE_NODES: NodeInfo[] = [
  { id: 'local', kind: 'local', online: true, hostname: 'hub-host' },
  { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box' },
  { id: 'gpu-off', kind: 'byom', online: false, hostname: 'offline-box' },
]
const rule = (id: string, name: string, nodeId: string, listenPort: number, targetPort: number, enabled: boolean, ts: number) =>
  ({ id, name, nodeId, listenHost: '127.0.0.1', listenPort, targetHost: '127.0.0.1', targetPort, enabled, createdAt: ts, updatedAt: ts })
const SAMPLE_RULES = { items: [rule('r-working', 'vllm-api', 'gpu-1', 18000, 8000, true, 1000), rule('r-error', 'broken-port', 'local', 19000, 9000, true, 1003), rule('r-stopped', 'paused-metrics', 'gpu-off', 19100, 9100, false, 1004)] }
const SAMPLE_RUNTIME = {
  byId: {
    'r-working': { listenerState: 'listening', activeConnections: 2, totalConnections: 5 },
    'r-error': { listenerState: 'error', activeConnections: 0, totalConnections: 0, lastError: 'EADDRINUSE: already in use' },
    'r-stopped': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
  },
}

const makeSpyCtx = (callAction?: (actionId: string, input: unknown) => Promise<unknown> | unknown) =>
  makeSpyHost({
    pluginId: 'builtin:port-forward', theme: 'dark',
    callAction: async (actionId, input) => {
      if (callAction) return callAction(actionId, input)
      if (actionId === 'create') return { item: { id: 'new-1', name: 'created-rule' } }
      if (actionId === 'pause_runtime') return { stoppedListeners: 3, closedConnections: 2 }
      if (actionId === 'stop_all') return { stopped: 4 }
      return {}
    },
  })

function makeScope(initial: Record<string, string> = {}): Scope {
  let params = { ...initial }
  const patches: Scope['patches'] = []
  return {
    get params() { return { ...params } },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
      params = next
    },
  }
}

async function withModel<T>(
  ctx: PluginClientContextType,
  fn: (m: { readonly model: PortForwardManagerModel; scope: Scope; rerender: () => Promise<void> }) => Promise<T> | T,
  initialParams: Record<string, string> = {},
): Promise<T> {
  const scope = makeScope(initialParams)
  let latest!: PortForwardManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.usePortForwardManagerModel({ pluginId: 'builtin:port-forward', screenId: 'main', isSplit: false, params: s.params, setParams: s.setParams })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  return withMountedRoot(tree(), async ({ rerender }) => {
    await flushMacrotask(0)
    return fn({ get model() { return latest }, scope, rerender: async () => { await rerender(tree()); await flushMacrotask(0) } })
  })
}

const withElement = <T,>(ctx: PluginClientContextType, element: React.ReactElement, fn: (host: HTMLElement) => T | Promise<T>) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => { await flushMacrotask(0); return fn(host) })
const click = async (el: Element | null | undefined) => { await actClick(el); await flushMacrotask(0) }
const runAndFlush = async (fn: () => void | Promise<void>) => { await act(async () => { await fn() }); await flushMacrotask(0) }
const stubSample = (allowPublicBind?: boolean) =>
  setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES, ...(allowPublicBind !== undefined ? { config: { allowPublicBind } } : {}) })

const baseListProps = (overrides: Record<string, unknown> = {}) => ({
  rows: [] as SynthesizedPortForwardRow[], hasRules: false, nodes: SAMPLE_NODES, editingId: undefined, busy: false, pendingKey: undefined,
  onResetFilters: () => assert.fail('unexpected reset'), onToggle: () => assert.fail('unexpected toggle'),
  onRequestDelete: () => assert.fail('unexpected delete'), onSelect: () => assert.fail('unexpected select'), ...overrides,
})
const baseDrawerProps = (overrides: Record<string, unknown> = {}) => ({
  open: true, inline: true, creating: false, editingRule: undefined, editingRow: undefined,
  draft: { name: '', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '', targetHost: '127.0.0.1', targetPort: '', enabled: true },
  onDraftChange: () => assert.fail('unexpected draft change'), formError: null, actionError: undefined, allowPublicBind: true,
  nodes: SAMPLE_NODES, canSave: false, busy: false, saving: false,
  onRequestDelete: () => assert.fail('unexpected delete'), onClose: () => assert.fail('unexpected close'), onSubmit: () => assert.fail('unexpected submit'),
  ...overrides,
})

describe('port-forward-manager-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod, formMod] = await Promise.all([
      importBuiltinClientModule('builtin:port-forward', 'usePortForwardManagerModel.ts'),
      importBuiltinClientModule('builtin:port-forward', 'list.tsx'),
      importBuiltinClientModule('builtin:port-forward', 'form.tsx'),
    ])
    rawModelModule = modelMod; rawListModule = listMod; rawFormModule = formMod
    loaded = {
      usePortForwardManagerModel: modelMod['usePortForwardManagerModel'] as LoadedModules['usePortForwardManagerModel'],
      PortForwardRuleList: listMod['PortForwardRuleList'] as LoadedModules['PortForwardRuleList'],
      PortForwardRuleDrawer: formMod['PortForwardRuleDrawer'] as LoadedModules['PortForwardRuleDrawer'],
    }
  })

  test('Fast Refresh export contract, loading gate, row synthesis/counts, filters & resetFilters', async () => {
    const keys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual([keys(rawModelModule), keys(rawListModule), keys(rawFormModule)], [['usePortForwardManagerModel'], ['PortForwardRuleList'], ['PortForwardRuleDrawer']])
    assert.ok(typeof loaded.usePortForwardManagerModel === 'function' && typeof loaded.PortForwardRuleList === 'function' && typeof loaded.PortForwardRuleDrawer === 'function')

    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })
    await withModel(ctx, ({ model }) => assert.ok(model.loading && model.rows.length === 0))

    stubSample(false)
    await withModel(ctx, async (h) => {
      assert.deepEqual([h.model.loading, h.model.allowPublicBind, h.model.nodeFilter], [false, false, 'gpu-1'])
      assert.deepEqual(h.model.rows.map((r) => r.id), ['r-working', 'r-error', 'r-stopped'])
      assert.deepEqual(h.model.counts, { all: 3, active: 1, stopped: 1, error: 1, activeConnections: 2, enabled: 2 })
      assert.deepEqual(h.model.filteredRows.map((r) => r.id), ['r-working'])

      act(() => h.model.setStatusFilter('error'))
      assert.equal(h.model.filteredRows.length, 0)
      act(() => h.model.setQuery('vllm'))
      assert.equal(h.model.filteredRows.length, 0)

      act(() => h.model.resetFilters())
      assert.deepEqual(h.scope.patches, [{ patch: { node: undefined }, options: undefined }])
      await h.rerender()
      assert.deepEqual([h.model.query, h.model.statusFilter, h.model.nodeFilter, h.model.filteredRows.length], ['', 'all', '', 3])

      act(() => h.model.setStatusFilter('error'))
      assert.deepEqual(h.model.filteredRows.map((r) => r.id), ['r-error'])
      act(() => h.model.setQuery('vllm'))
      assert.equal(h.model.filteredRows.length, 0)
      act(() => h.model.resetFilters())
      assert.equal(h.scope.patches.length, 1)
      await h.rerender()
      assert.equal(h.model.filteredRows.length, 3)

      act(() => h.model.clearNodeFilter())
      assert.deepEqual(h.scope.patches.at(-1), { patch: { node: undefined }, options: undefined })
    }, { node: 'gpu-1' })
  })

  test('model: drawer routing, draft hydration, validation-gated create/update submit', async () => {
    const ctx = makeSpyCtx()
    stubSample(true)
    await withModel(ctx, async (h) => {
      assert.deepEqual([h.model.drawerOpen, h.model.canSave], [false, false])
      act(() => h.model.openCreateDrawer())
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
      assert.equal(h.model.draft.nodeId, 'gpu-1')
      await h.rerender()
      assert.deepEqual([h.model.creating, h.model.drawerOpen, h.model.editingRule, h.model.editingRow, h.model.canSave], [true, true, undefined, undefined, true])

      act(() => h.model.openEditDrawer('r-error'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: 'r-error', create: undefined }, options: undefined })
      await h.rerender()
      assert.deepEqual([h.model.creating, h.model.editingId, h.model.editingRule?.id, h.model.editingRow?.lastError, h.model.draftDirty, h.model.canSave], [false, 'r-error', 'r-error', 'EADDRINUSE: already in use', false, false])
      assert.deepEqual(h.model.draft, { name: 'broken-port', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '19000', targetHost: '127.0.0.1', targetPort: '9000', enabled: true })

      act(() => h.model.patchDraft({ name: 'broken-port-updated' }))
      assert.deepEqual([h.model.draftDirty, h.model.canSave], [true, true])

      act(() => h.model.closeDrawer())
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
      await h.rerender()
      assert.deepEqual([h.model.drawerOpen, h.model.formError, ctx.actionCalls.length], [false, null, 0])
    }, { node: 'gpu-1' })

    stubSample(false)
    await withModel(ctx, async (h) => {
      act(() => h.model.patchDraft({ listenHost: '0.0.0.0', listenPort: '18888', targetPort: '8888' }))
      await runAndFlush(() => h.model.submitDraft())
      assert.ok(ctx.actionCalls.length === 0 && /allowPublicBind = false/.test(h.model.formError ?? ''))

      act(() => h.model.patchDraft({ listenHost: '127.0.0.1', listenPort: 'abc' }))
      await runAndFlush(() => h.model.submitDraft())
      assert.ok(ctx.actionCalls.length === 0 && /Listen port must be an integer/.test(h.model.formError ?? ''))

      act(() => h.model.patchDraft({ listenPort: '18888' }))
      await runAndFlush(() => h.model.submitDraft())
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'create', input: { nodeId: 'gpu-1', listenHost: '127.0.0.1', listenPort: 18888, targetHost: '127.0.0.1', targetPort: 8888, enabled: true } }])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Created mapping "created-rule"', 'info']])
      assert.equal(h.model.formError, null)
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    }, { node: 'gpu-1', create: '1' })

    await withModel(ctx, async (h) => {
      act(() => h.model.patchDraft({ name: 'broken-port-updated' }))
      await runAndFlush(() => h.model.submitDraft())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'update', input: { id: 'r-error', name: 'broken-port-updated', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 19000, targetHost: '127.0.0.1', targetPort: 9000, enabled: true } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Updated mapping "broken-port"')
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    }, { edit: 'r-error' })
  })

  test('model: toggle/delete/bulk pending mutex and closed drawer drops staged delete', async () => {
    const stopGate = deferred<void>()
    const ctx = makeSpyCtx((id) => id === 'stop' ? stopGate.promise : id === 'pause_runtime' ? { stoppedListeners: 3, closedConnections: 2 } : id === 'stop_all' ? { stopped: 4 } : {})
    stubSample(true)
    await withModel(ctx, async (h) => {
      const working = h.model.rows.find((r) => r.id === 'r-working')!
      const errorRow = h.model.rows.find((r) => r.id === 'r-error')!

      await runAndFlush(() => h.model.toggleRule(working, false))
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'stop', input: { id: 'r-working' } }])
      assert.deepEqual([h.model.actions.pending, h.model.actions.pendingKey, h.model.canSave, ctx.notifyCalls.length], [true, 'toggle:r-working', false, 0])
      await runAndFlush(() => stopGate.resolve())
      assert.deepEqual([h.model.actions.pending, h.model.actions.pendingKey], [false, undefined])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Stopped mapping "vllm-api"', 'info']])

      await runAndFlush(() => h.model.toggleRule(working, true))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'start', input: { id: 'r-working' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Started mapping "vllm-api"')

      act(() => h.model.requestBulkConfirm('pause'))
      assert.equal(h.model.pendingBulkConfirm, 'pause')
      await runAndFlush(() => h.model.confirmBulk())
      assert.deepEqual([h.model.pendingBulkConfirm, ctx.actionCalls.at(-1)], [null, { actionId: 'pause_runtime', input: {} }])
      assert.match(ctx.notifyCalls.at(-1)?.message ?? '', /Paused 3 listener\(s\) and closed 2 connection\(s\)/)

      act(() => h.model.requestBulkConfirm('stop_all'))
      await runAndFlush(() => h.model.confirmBulk())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'stop_all', input: {} })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Stopped 4 port-forward rule(s)')

      act(() => h.model.requestDelete(errorRow))
      assert.equal(h.model.pendingDelete?.id, 'r-error')
      await runAndFlush(() => h.model.confirmDelete())
      assert.deepEqual([h.model.pendingDelete, ctx.actionCalls.at(-1), ctx.notifyCalls.at(-1)?.message], [null, { actionId: 'delete', input: { id: 'r-error' } }, 'Deleted mapping "broken-port"'])
      assert.deepEqual(h.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    }, { edit: 'r-error' })

    await withModel(makeSpyCtx(), async (h) => {
      act(() => h.model.requestDelete(h.model.editingRow!))
      assert.equal(h.model.pendingDelete?.id, 'r-error')
      act(() => h.scope.setParams({ edit: undefined }))
      await h.rerender()
      assert.deepEqual([h.model.drawerOpen, h.model.pendingDelete], [false, null])
    }, { edit: 'r-error' })
  })

  test('PortForwardRuleList & PortForwardRuleDrawer: states, callbacks, busy gating, public-bind, shortcuts & footer', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })

    await withElement(ctx, e(loaded.PortForwardRuleList, baseListProps()), (host) => {
      assert.ok(/No port-forward rules yet/.test(host.textContent ?? '') && host.querySelectorAll('[data-rule-id]').length === 0)
      assert.equal([...host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Reset filters')), false)
    })

    let resets = 0
    await withElement(ctx, e(loaded.PortForwardRuleList, baseListProps({ hasRules: true, onResetFilters: () => { resets += 1 } })), async (host) => {
      assert.match(host.textContent ?? '', /No rules match the current search/)
      await click(buttonByText(host, 'Reset filters'))
      assert.equal(resets, 1)
    })

    stubSample()
    let rows!: SynthesizedPortForwardRow[]
    let editingRule!: PortForwardManagerModel['editingRule']
    let editingRow!: PortForwardManagerModel['editingRow']
    await withModel(ctx, ({ model }) => { rows = model.rows; editingRule = model.editingRule; editingRow = model.editingRow }, { edit: 'r-error' })
    assert.ok(rows.length === 3 && editingRule && editingRow)

    const [toggles, deletes, selects]: [Array<[string, boolean]>, string[], string[]] = [[], [], []]
    await withElement(ctx, e(loaded.PortForwardRuleList, baseListProps({
      rows, hasRules: true, editingId: 'r-error',
      onToggle: (r: SynthesizedPortForwardRow, next: boolean) => toggles.push([r.id, next]),
      onRequestDelete: (r: SynthesizedPortForwardRow) => deletes.push(r.id),
      onSelect: (id: string) => selects.push(id),
    })), async (host) => {
      assert.ok(host.querySelectorAll('[data-rule-id]').length === 3 && host.querySelector('[data-rule-id="r-error"].is-selected'))
      for (const re of [/EADDRINUSE: already in use/, /gpu-off/, /Offline/]) assert.match(host.textContent ?? '', re)
      await click(host.querySelectorAll('[role="switch"]')[0])
      await click(host.querySelectorAll('button[aria-label="Delete"]')[1])
      await click(host.querySelectorAll('.helmx-list-row-trigger')[2])
      assert.deepEqual([toggles, deletes, selects], [[['r-working', false]], ['r-error'], ['r-stopped']])
    })

    await withElement(ctx, e(loaded.PortForwardRuleList, baseListProps({ rows, hasRules: true, busy: true, pendingKey: 'delete:r-working' })), (host) => {
      const controls = host.querySelectorAll<HTMLButtonElement>('[role="switch"], button[aria-label="Delete"]')
      assert.equal(controls.length, 6)
      for (const c of controls) assert.equal(c.disabled, true)
    })

    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })
    await withElement(ctx, e(loaded.PortForwardRuleDrawer, baseDrawerProps()), (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.match(drawer.textContent ?? '', /may have been deleted or has not finished loading/)
      assert.deepEqual([...drawer.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()).filter(Boolean), ['Cancel'])
    })

    const drafts: Array<Record<string, unknown>> = []
    const events: string[] = []
    await withElement(ctx, e(loaded.PortForwardRuleDrawer, baseDrawerProps({
      creating: true,
      draft: { name: '', nodeId: 'gpu-1', listenHost: '0.0.0.0', listenPort: '18000', targetHost: '127.0.0.1', targetPort: '8000', enabled: true },
      onDraftChange: (p: Record<string, unknown>) => drafts.push(p), actionError: 'boom', allowPublicBind: false, nodes: undefined,
      onRequestDelete: () => events.push('delete'), onClose: () => events.push('close'), onSubmit: () => events.push('submit'),
    })), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'New port-forward rule')
      for (const re of [/boom/, /Non-loopback bind exposes target service/, /allowPublicBind = false/]) assert.match(drawer.textContent ?? '', re)
      const sel = mustQuery<HTMLButtonElement>(drawer, '.helmx-select-trigger')
      assert.ok(sel.disabled && sel.textContent?.trim() === 'gpu-1' && buttonByText(drawer, 'Create').disabled)
      const nameInput = mustQuery<HTMLInputElement>(drawer, 'input')
      await actKey(nameInput, 'Enter', { metaKey: true })
      assert.deepEqual(events, [])
      await actType(nameInput, 'gpu-api')
      assert.deepEqual(drafts, [{ name: 'gpu-api' }])
      assert.equal([...drawer.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Delete'), false)
      await click(buttonByText(drawer, 'Cancel'))
      assert.deepEqual(events, ['close'])
    })

    const editEvents: string[] = []
    await withElement(ctx, e(loaded.PortForwardRuleDrawer, baseDrawerProps({
      editingRule, editingRow,
      draft: { name: 'broken-port-updated', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '19000', targetHost: '127.0.0.1', targetPort: '9000', enabled: true },
      canSave: true, onRequestDelete: () => editEvents.push('delete'), onClose: () => editEvents.push('close'), onSubmit: () => editEvents.push('submit'),
    })), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(drawer.querySelector('.primary-drawer-title')?.textContent === 'broken-port' && /r-error/.test(drawer.querySelector('.primary-drawer-id')?.textContent ?? '') && drawer.querySelector('.kv-grid') && /EADDRINUSE: already in use/.test(drawer.textContent ?? ''))
      const saveBtn = buttonByText(drawer, 'Save')
      assert.ok(!saveBtn.disabled && saveBtn.getAttribute('aria-busy') === null)
      await actKey(drawer.querySelector('input'), 'Enter', { ctrlKey: true })
      await click(buttonByText(drawer, 'Delete'))
      await click(buttonByText(drawer, 'Cancel'))
      assert.deepEqual(editEvents, ['submit', 'delete', 'close'])
    })
  })
})
