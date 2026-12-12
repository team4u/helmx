/**
 * `builtin:port-forward` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `usePortForwardManagerModel`: loading/行合成/状态计数/过滤与重置/drawer 路由与草稿/校验门控提交/动作互斥；
 * - `PortForwardRuleList` / `PortForwardRuleDrawer`: 空态与筛选空态/回调与 busy 禁用/未找到/公网告警/快捷键；
 * - 模块导出契约（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { NodeInfo, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { PluginClientContext } from '@helmx/plugin-client'
import type {
  PortForwardManagerModel,
  PortForwardManagerScreenProps,
} from '../../plugins/src/port-forward/client/usePortForwardManagerModel.ts'
import type { SynthesizedPortForwardRow } from '../../plugins/src/port-forward/client/models.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  withMountedRoot,
} from './helpers/dom-harness.js'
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

const rule = (
  id: string,
  name: string,
  nodeId: string,
  listenPort: number,
  targetPort: number,
  enabled: boolean,
  ts: number,
) => ({
  id,
  name,
  nodeId,
  listenHost: '127.0.0.1',
  listenPort,
  targetHost: '127.0.0.1',
  targetPort,
  enabled,
  createdAt: ts,
  updatedAt: ts,
})

const SAMPLE_RULES = {
  items: [
    rule('r-working', 'vllm-api', 'gpu-1', 18000, 8000, true, 1000),
    rule('r-error', 'broken-port', 'local', 19000, 9000, true, 1003),
    rule('r-stopped', 'paused-metrics', 'gpu-off', 19100, 9100, false, 1004),
  ],
}

const SAMPLE_RUNTIME = {
  byId: {
    'r-working': { listenerState: 'listening', activeConnections: 2, totalConnections: 5 },
    'r-error': {
      listenerState: 'error',
      activeConnections: 0,
      totalConnections: 0,
      lastError: 'EADDRINUSE: already in use',
    },
    'r-stopped': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
  },
}

const makeSpyCtx = (callAction?: (actionId: string, input: unknown) => Promise<unknown> | unknown) =>
  makeSpyHost({
    pluginId: 'builtin:port-forward',
    theme: 'dark',
    callAction: async (actionId, input) => {
      if (callAction !== undefined) return callAction(actionId, input)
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
    get params() {
      return { ...params }
    },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k]
        else next[k] = v
      }
      params = next
    },
  }
}

async function mountModel(ctx: PluginClientContextType, initialParams: Record<string, string> = {}) {
  const scope = makeScope(initialParams)
  let latest!: PortForwardManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.usePortForwardManagerModel({
      pluginId: 'builtin:port-forward',
      screenId: 'main',
      isSplit: false,
      params: s.params,
      setParams: s.setParams,
    })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  const mounted = await mountDomRoot(tree())
  await flushMacrotask(0)
  return {
    get model() {
      return latest
    },
    scope,
    rerender: async () => {
      await mounted.rerender(tree())
      await flushMacrotask(0)
    },
    unmount: mounted.unmount,
  }
}

const withElement = <T,>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (host: HTMLElement) => T | Promise<T>,
) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => {
    await flushMacrotask(0)
    return fn(host)
  })

const click = async (el: Element | null | undefined) => {
  await actClick(el)
  await flushMacrotask(0)
}

const requireBtn = (scope: ParentNode, text: string): HTMLButtonElement => {
  const btn = buttonByText(scope, text)
  assert.ok(btn !== undefined, `应存在文案为「${text}」的按钮`)
  return btn
}

const stubSample = (allowPublicBind?: boolean) =>
  setBuiltinClientStub({
    docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME },
    hostNodes: SAMPLE_NODES,
    ...(allowPublicBind !== undefined ? { config: { allowPublicBind } } : {}),
  })

const baseListProps = (overrides: Record<string, unknown> = {}) => ({
  rows: [] as SynthesizedPortForwardRow[],
  hasRules: false,
  nodes: SAMPLE_NODES,
  editingId: undefined,
  busy: false,
  pendingKey: undefined,
  onResetFilters: () => assert.fail('unexpected reset'),
  onToggle: () => assert.fail('unexpected toggle'),
  onRequestDelete: () => assert.fail('unexpected delete'),
  onSelect: () => assert.fail('unexpected select'),
  ...overrides,
})

const baseDrawerProps = (overrides: Record<string, unknown> = {}) => ({
  open: true,
  inline: true,
  creating: false,
  editingRule: undefined,
  editingRow: undefined,
  draft: {
    name: '',
    nodeId: 'local',
    listenHost: '127.0.0.1',
    listenPort: '',
    targetHost: '127.0.0.1',
    targetPort: '',
    enabled: true,
  },
  onDraftChange: () => assert.fail('unexpected draft change'),
  formError: null,
  actionError: undefined,
  allowPublicBind: true,
  nodes: SAMPLE_NODES,
  canSave: false,
  busy: false,
  saving: false,
  onRequestDelete: () => assert.fail('unexpected delete'),
  onClose: () => assert.fail('unexpected close'),
  onSubmit: () => assert.fail('unexpected submit'),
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
    rawModelModule = modelMod
    rawListModule = listMod
    rawFormModule = formMod
    loaded = {
      usePortForwardManagerModel: modelMod['usePortForwardManagerModel'] as LoadedModules['usePortForwardManagerModel'],
      PortForwardRuleList: listMod['PortForwardRuleList'] as LoadedModules['PortForwardRuleList'],
      PortForwardRuleDrawer: formMod['PortForwardRuleDrawer'] as LoadedModules['PortForwardRuleDrawer'],
    }
  })

  test('split modules export only the hook / PascalCase components (Fast Refresh contract)', () => {
    const keys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(keys(rawModelModule), ['usePortForwardManagerModel'])
    assert.deepEqual(keys(rawListModule), ['PortForwardRuleList'])
    assert.deepEqual(keys(rawFormModule), ['PortForwardRuleDrawer'])
    assert.equal(typeof loaded.usePortForwardManagerModel, 'function')
    assert.equal(typeof loaded.PortForwardRuleList, 'function')
    assert.equal(typeof loaded.PortForwardRuleDrawer, 'function')
  })

  test('model: loading gate, row synthesis + counts, filters and resetFilters clears URL node param', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })
    const loading = await mountModel(ctx)
    try {
      assert.equal(loading.model.loading, true)
      assert.deepEqual(loading.model.rows, [])
    } finally {
      loading.unmount()
    }

    stubSample(false)
    const mounted = await mountModel(ctx, { node: 'gpu-1' })
    try {
      const m = mounted.model
      assert.equal(m.loading, false)
      assert.equal(m.allowPublicBind, false)
      assert.deepEqual(m.rows.map((r) => r.id), ['r-working', 'r-error', 'r-stopped'])
      assert.deepEqual(m.counts, { all: 3, active: 1, stopped: 1, error: 1, activeConnections: 2, enabled: 2 })
      assert.equal(m.nodeFilter, 'gpu-1')
      assert.deepEqual(m.filteredRows.map((r) => r.id), ['r-working'])

      act(() => m.setStatusFilter('error'))
      assert.equal(mounted.model.filteredRows.length, 0)
      act(() => m.setQuery('vllm'))
      assert.equal(mounted.model.filteredRows.length, 0)

      act(() => m.resetFilters())
      assert.deepEqual(mounted.scope.patches, [{ patch: { node: undefined }, options: undefined }])
      await mounted.rerender()
      assert.equal(mounted.model.query, '')
      assert.equal(mounted.model.statusFilter, 'all')
      assert.equal(mounted.model.nodeFilter, '')
      assert.equal(mounted.model.filteredRows.length, 3)

      act(() => m.setStatusFilter('error'))
      assert.deepEqual(mounted.model.filteredRows.map((r) => r.id), ['r-error'])
      act(() => m.setQuery('vllm'))
      assert.equal(mounted.model.filteredRows.length, 0)
      act(() => mounted.model.resetFilters())
      assert.equal(mounted.scope.patches.length, 1, 'no node param → reset stays local')
      await mounted.rerender()
      assert.equal(mounted.model.filteredRows.length, 3)

      act(() => mounted.model.clearNodeFilter())
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { node: undefined }, options: undefined })
    } finally {
      mounted.unmount()
    }
  })

  test('model: drawer routing push/replace/close and create/edit draft hydration', async () => {
    const ctx = makeSpyCtx()
    stubSample(true)
    const mounted = await mountModel(ctx, { node: 'gpu-1' })
    try {
      let m = mounted.model
      assert.equal(m.drawerOpen, false)
      assert.equal(m.canSave, false, 'closed drawer never allows save')

      act(() => m.openCreateDrawer())
      assert.deepEqual(mounted.scope.patches.at(-1), {
        patch: { edit: undefined, create: '1' },
        options: { push: true },
      })
      assert.equal(mounted.model.draft.nodeId, 'gpu-1')
      await mounted.rerender()
      m = mounted.model
      assert.equal(m.creating, true)
      assert.equal(m.drawerOpen, true)
      assert.equal(m.editingRule, undefined)
      assert.equal(m.editingRow, undefined)
      assert.equal(m.canSave, true, 'create mode is always saveable while idle')

      act(() => m.openEditDrawer('r-error'))
      assert.deepEqual(mounted.scope.patches.at(-1), {
        patch: { edit: 'r-error', create: undefined },
        options: undefined,
      })
      await mounted.rerender()
      m = mounted.model
      assert.equal(m.creating, false)
      assert.equal(m.editingId, 'r-error')
      assert.equal(m.editingRule?.id, 'r-error')
      assert.equal(m.editingRow?.lastError, 'EADDRINUSE: already in use')
      assert.deepEqual(m.draft, {
        name: 'broken-port',
        nodeId: 'local',
        listenHost: '127.0.0.1',
        listenPort: '19000',
        targetHost: '127.0.0.1',
        targetPort: '9000',
        enabled: true,
      })
      assert.equal(m.draftDirty, false)
      assert.equal(m.canSave, false, 'edit Save stays disabled until dirty')

      act(() => m.patchDraft({ name: 'broken-port-updated' }))
      assert.equal(mounted.model.draftDirty, true)
      assert.equal(mounted.model.canSave, true)

      act(() => m.closeDrawer())
      assert.deepEqual(mounted.scope.patches.at(-1), {
        patch: { edit: undefined, create: undefined },
        options: undefined,
      })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false)
      assert.equal(mounted.model.formError, null)
      assert.equal(ctx.actionCalls.length, 0)
    } finally {
      mounted.unmount()
    }
  })

  test('model: submitDraft is validation-gated then creates / updates with notice + drawer close', async () => {
    const ctx = makeSpyCtx()
    stubSample(false)
    const creating = await mountModel(ctx, { node: 'gpu-1', create: '1' })
    try {
      assert.equal(creating.model.creating, true)
      const submit = async () => {
        await act(async () => {
          await creating.model.submitDraft()
        })
        await flushMacrotask(0)
      }

      act(() => creating.model.patchDraft({ listenHost: '0.0.0.0', listenPort: '18888', targetPort: '8888' }))
      await submit()
      assert.equal(ctx.actionCalls.length, 0, 'non-loopback bind must block before any action')
      assert.match(creating.model.formError ?? '', /allowPublicBind = false/)

      act(() => creating.model.patchDraft({ listenHost: '127.0.0.1', listenPort: 'abc' }))
      await submit()
      assert.equal(ctx.actionCalls.length, 0)
      assert.match(creating.model.formError ?? '', /Listen port must be an integer/)

      act(() => creating.model.patchDraft({ listenPort: '18888' }))
      await submit()
      assert.deepEqual(ctx.actionCalls, [
        {
          actionId: 'create',
          input: {
            nodeId: 'gpu-1',
            listenHost: '127.0.0.1',
            listenPort: 18888,
            targetHost: '127.0.0.1',
            targetPort: 8888,
            enabled: true,
          },
        },
      ])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [
        ['Created mapping "created-rule"', 'info'],
      ])
      assert.equal(creating.model.formError, null)
      assert.deepEqual(creating.scope.patches.at(-1), {
        patch: { edit: undefined, create: undefined },
        options: undefined,
      })
    } finally {
      creating.unmount()
    }

    const editing = await mountModel(ctx, { edit: 'r-error' })
    try {
      act(() => editing.model.patchDraft({ name: 'broken-port-updated' }))
      await act(async () => {
        await editing.model.submitDraft()
      })
      await flushMacrotask(0)
      assert.deepEqual(ctx.actionCalls.at(-1), {
        actionId: 'update',
        input: {
          id: 'r-error',
          name: 'broken-port-updated',
          nodeId: 'local',
          listenHost: '127.0.0.1',
          listenPort: 19000,
          targetHost: '127.0.0.1',
          targetPort: 9000,
          enabled: true,
        },
      })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Updated mapping "broken-port"')
      assert.deepEqual(editing.scope.patches.at(-1), {
        patch: { edit: undefined, create: undefined },
        options: undefined,
      })
    } finally {
      editing.unmount()
    }
  })

  test('model: toggle/delete/bulk actions share pending mutex and closed drawer drops staged delete', async () => {
    const stopGate = deferred<void>()
    const ctx = makeSpyCtx((actionId) =>
      actionId === 'stop'
        ? stopGate.promise
        : actionId === 'pause_runtime'
          ? { stoppedListeners: 3, closedConnections: 2 }
          : actionId === 'stop_all'
            ? { stopped: 4 }
            : {},
    )
    stubSample(true)
    const mounted = await mountModel(ctx, { edit: 'r-error' })
    const runAndFlush = async (fn: () => void) => {
      await act(async () => {
        fn()
      })
      await flushMacrotask(0)
    }
    try {
      const working = mounted.model.rows.find((r) => r.id === 'r-working')
      const errorRow = mounted.model.rows.find((r) => r.id === 'r-error')
      assert.ok(working !== undefined && errorRow !== undefined)

      await runAndFlush(() => mounted.model.toggleRule(working, false))
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'stop', input: { id: 'r-working' } }])
      assert.equal(mounted.model.actions.pending, true)
      assert.equal(mounted.model.actions.pendingKey, 'toggle:r-working')
      assert.equal(mounted.model.canSave, false)
      assert.equal(ctx.notifyCalls.length, 0)
      await runAndFlush(() => stopGate.resolve())
      assert.equal(mounted.model.actions.pending, false)
      assert.equal(mounted.model.actions.pendingKey, undefined)
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [
        ['Stopped mapping "vllm-api"', 'info'],
      ])

      await runAndFlush(() => mounted.model.toggleRule(working, true))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'start', input: { id: 'r-working' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Started mapping "vllm-api"')

      act(() => mounted.model.requestBulkConfirm('pause'))
      assert.equal(mounted.model.pendingBulkConfirm, 'pause')
      await runAndFlush(() => mounted.model.confirmBulk())
      assert.equal(mounted.model.pendingBulkConfirm, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'pause_runtime', input: {} })
      assert.match(ctx.notifyCalls.at(-1)?.message ?? '', /Paused 3 listener\(s\) and closed 2 connection\(s\)/)

      act(() => mounted.model.requestBulkConfirm('stop_all'))
      await runAndFlush(() => mounted.model.confirmBulk())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'stop_all', input: {} })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Stopped 4 port-forward rule(s)')

      act(() => mounted.model.requestDelete(errorRow))
      assert.equal(mounted.model.pendingDelete?.id, 'r-error')
      await runAndFlush(() => mounted.model.confirmDelete())
      assert.equal(mounted.model.pendingDelete, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'delete', input: { id: 'r-error' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted mapping "broken-port"')
      assert.deepEqual(mounted.scope.patches.at(-1), {
        patch: { edit: undefined, create: undefined },
        options: undefined,
      })
    } finally {
      mounted.unmount()
    }

    const stale = await mountModel(makeSpyCtx(), { edit: 'r-error' })
    try {
      const row = stale.model.editingRow
      assert.ok(row !== undefined)
      act(() => stale.model.requestDelete(row))
      assert.equal(stale.model.pendingDelete?.id, 'r-error')
      act(() => stale.scope.setParams({ edit: undefined }))
      await stale.rerender()
      assert.equal(stale.model.drawerOpen, false)
      assert.equal(stale.model.pendingDelete, null)
    } finally {
      stale.unmount()
    }
  })

  test('PortForwardRuleList: empty / filter-empty states and row callbacks with busy gating', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })

    await withElement(ctx, e(loaded.PortForwardRuleList, baseListProps()), (host) => {
      assert.match(host.textContent ?? '', /No port-forward rules yet/)
      assert.equal(host.querySelectorAll('[data-rule-id]').length, 0)
      assert.equal(
        [...host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Reset filters')),
        false,
        'prominent empty state has no reset action',
      )
    })

    let resets = 0
    await withElement(
      ctx,
      e(loaded.PortForwardRuleList, baseListProps({ hasRules: true, onResetFilters: () => { resets += 1 } })),
      async (host) => {
        assert.match(host.textContent ?? '', /No rules match the current search/)
        await click(requireBtn(host, 'Reset filters'))
        assert.equal(resets, 1)
      },
    )

    stubSample()
    const source = await mountModel(ctx)
    const rows = source.model.rows
    source.unmount()
    assert.equal(rows.length, 3)

    const toggles: Array<[string, boolean]> = []
    const deletes: string[] = []
    const selects: string[] = []
    await withElement(
      ctx,
      e(
        loaded.PortForwardRuleList,
        baseListProps({
          rows,
          hasRules: true,
          editingId: 'r-error',
          onToggle: (row: SynthesizedPortForwardRow, next: boolean) => toggles.push([row.id, next]),
          onRequestDelete: (row: SynthesizedPortForwardRow) => deletes.push(row.id),
          onSelect: (id: string) => selects.push(id),
        }),
      ),
      async (host) => {
        assert.equal(host.querySelectorAll('[data-rule-id]').length, 3)
        assert.ok(host.querySelector('[data-rule-id="r-error"].is-selected') !== null)
        assert.match(host.textContent ?? '', /EADDRINUSE: already in use/)
        assert.match(host.textContent ?? '', /gpu-off/)
        assert.match(host.textContent ?? '', /Offline/)

        const switches = host.querySelectorAll<HTMLButtonElement>('[role="switch"]')
        assert.equal(switches.length, 3)
        await click(switches[0])
        assert.deepEqual(toggles, [['r-working', false]])

        const deleteButtons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete"]')
        assert.equal(deleteButtons.length, 3)
        await click(deleteButtons[1])
        assert.deepEqual(deletes, ['r-error'])

        const triggers = host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
        assert.equal(triggers.length, 3)
        await click(triggers[2])
        assert.deepEqual(selects, ['r-stopped'])
      },
    )

    await withElement(
      ctx,
      e(
        loaded.PortForwardRuleList,
        baseListProps({ rows, hasRules: true, busy: true, pendingKey: 'delete:r-working' }),
      ),
      (host) => {
        const controls = host.querySelectorAll<HTMLButtonElement>('[role="switch"], button[aria-label="Delete"]')
        assert.equal(controls.length, 6)
        for (const control of controls) assert.equal(control.disabled, true, 'busy disables every row control')
      },
    )
  })

  test('PortForwardRuleDrawer: not-found, create/edit titles, public-bind, nodes loading, shortcuts & footer', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })

    await withElement(ctx, e(loaded.PortForwardRuleDrawer, baseDrawerProps()), (host) => {
      const drawer = host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.match(drawer.textContent ?? '', /may have been deleted or has not finished loading/)
      const labels = [...drawer.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()).filter(Boolean)
      assert.deepEqual(labels, ['Cancel'], 'not-found drawer footer only offers Cancel')
    })

    const drafts: Array<Record<string, unknown>> = []
    const events: string[] = []
    await withElement(
      ctx,
      e(
        loaded.PortForwardRuleDrawer,
        baseDrawerProps({
          creating: true,
          draft: {
            name: '',
            nodeId: 'gpu-1',
            listenHost: '0.0.0.0',
            listenPort: '18000',
            targetHost: '127.0.0.1',
            targetPort: '8000',
            enabled: true,
          },
          onDraftChange: (patch: Record<string, unknown>) => drafts.push(patch),
          actionError: 'boom',
          allowPublicBind: false,
          nodes: undefined,
          onRequestDelete: () => events.push('delete'),
          onClose: () => events.push('close'),
          onSubmit: () => events.push('submit'),
        }),
      ),
      async (host) => {
        const drawer = host.querySelector('[role="dialog"]')
        assert.ok(drawer !== null)
        assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'New port-forward rule')
        assert.match(drawer.textContent ?? '', /boom/)
        assert.match(drawer.textContent ?? '', /Non-loopback bind exposes target service/)
        assert.match(drawer.textContent ?? '', /allowPublicBind = false/)
        const selectTrigger = drawer.querySelector<HTMLButtonElement>('.helmx-select-trigger')
        assert.ok(selectTrigger !== null)
        assert.equal(selectTrigger.disabled, true, 'Select disabled while nodes === undefined')
        assert.equal(selectTrigger.textContent?.trim(), 'gpu-1')

        assert.equal(requireBtn(drawer, 'Create').disabled, true)
        const nameInput = drawer.querySelector<HTMLInputElement>('input')
        assert.ok(nameInput !== null)
        await actKey(nameInput, 'Enter', { metaKey: true })
        assert.deepEqual(events, [], 'Cmd+Enter must not submit while canSave=false')

        await actType(nameInput, 'gpu-api')
        assert.deepEqual(drafts, [{ name: 'gpu-api' }])
        assert.equal(
          [...drawer.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Delete'),
          false,
          'create drawer has no delete action',
        )
        await click(requireBtn(drawer, 'Cancel'))
        assert.deepEqual(events, ['close'])
      },
    )

    stubSample()
    const source = await mountModel(ctx, { edit: 'r-error' })
    const { editingRule, editingRow } = source.model
    source.unmount()
    assert.ok(editingRule !== undefined && editingRow !== undefined)

    const editEvents: string[] = []
    await withElement(
      ctx,
      e(
        loaded.PortForwardRuleDrawer,
        baseDrawerProps({
          editingRule,
          editingRow,
          draft: {
            name: 'broken-port-updated',
            nodeId: 'local',
            listenHost: '127.0.0.1',
            listenPort: '19000',
            targetHost: '127.0.0.1',
            targetPort: '9000',
            enabled: true,
          },
          canSave: true,
          onRequestDelete: () => editEvents.push('delete'),
          onClose: () => editEvents.push('close'),
          onSubmit: () => editEvents.push('submit'),
        }),
      ),
      async (host) => {
        const drawer = host.querySelector('[role="dialog"]')
        assert.ok(drawer !== null)
        assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'broken-port')
        assert.match(drawer.querySelector('.primary-drawer-id')?.textContent ?? '', /r-error/)
        assert.ok(drawer.querySelector('.kv-grid') !== null, 'edit drawer shows runtime KvGrid')
        assert.match(drawer.textContent ?? '', /EADDRINUSE: already in use/)
        assert.ok(buttonByText(drawer, 'Delete') !== undefined, 'edit drawer offers delete')

        const saveBtn = requireBtn(drawer, 'Save')
        assert.equal(saveBtn.disabled, false)
        assert.equal(saveBtn.getAttribute('aria-busy'), null)

        await actKey(drawer.querySelector('input'), 'Enter', { ctrlKey: true })
        assert.deepEqual(editEvents, ['submit'], 'Ctrl+Enter submits once canSave')
        await click(requireBtn(drawer, 'Delete'))
        await click(requireBtn(drawer, 'Cancel'))
        assert.deepEqual(editEvents, ['submit', 'delete', 'close'])
      },
    )
  })
})
