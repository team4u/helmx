/**
 * `builtin:port-forward` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `usePortForwardManagerModel`（Probe 挂载）：rules/runtime doc 解析与行合成、状态计数、
 *   状态 + 搜索 + `params.node` 过滤与一键重置、`useScreenDrawer` 路由（closed→open push、
 *   open→切换 replace、close 对称）与草稿按目标一次性水合、patch → dirty → canSave、
 *   校验门控提交（公网绑定禁用 / 端口非法）、toggle / delete / bulk 动作与通知、动作互斥 pending、
 *   抽屉关闭清理待删确认；
 * - `PortForwardRuleList` / `PortForwardRuleDrawer`（隔离挂载）：空态 / 筛选空态、行回调与 busy 禁用、
 *   未找到态、create / edit 标题、公网绑定告警、`nodes === undefined` 禁用 Select、
 *   Cmd/Ctrl+Enter 提交门控与页脚回调；
 * - 模块导出契约：list / form 仅导出 PascalCase 组件，model 仅导出 hook（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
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
import { flushMacrotask } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const

interface Scope {
  readonly params: Record<string, string>
  readonly patches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }>
  setParams: PortForwardManagerScreenProps['setParams']
}

interface SpyCtx extends PluginClientContextType {
  actionCalls: Array<{ actionId: string; input: unknown }>
  notifications: Array<{ message: string; tone: string }>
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

const SAMPLE_RULES = {
  items: [
    { id: 'r-working', name: 'vllm-api', nodeId: 'gpu-1', listenHost: '127.0.0.1', listenPort: 18000, targetHost: '127.0.0.1', targetPort: 8000, enabled: true, createdAt: 1000, updatedAt: 1000 },
    { id: 'r-error', name: 'broken-port', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 19000, targetHost: '127.0.0.1', targetPort: 9000, enabled: true, createdAt: 1003, updatedAt: 1003 },
    { id: 'r-stopped', name: 'paused-metrics', nodeId: 'gpu-off', listenHost: '127.0.0.1', listenPort: 19100, targetHost: '127.0.0.1', targetPort: 9100, enabled: false, createdAt: 1004, updatedAt: 1004 },
  ],
}

const SAMPLE_RUNTIME = {
  byId: {
    'r-working': { listenerState: 'listening', activeConnections: 2, totalConnections: 5 },
    'r-error': { listenerState: 'error', activeConnections: 0, totalConnections: 0, lastError: 'EADDRINUSE: already in use' },
    'r-stopped': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
  },
}

function makeSpyCtx(options: { callAction?: (actionId: string, input: unknown) => Promise<unknown> | unknown } = {}): SpyCtx {
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const notifications: Array<{ message: string; tone: string }> = []
  const base: PluginClientContextType = {
    pluginId: 'builtin:port-forward',
    callAction: async (actionId, input) => {
      actionCalls.push({ actionId, input })
      if (options.callAction !== undefined) return options.callAction(actionId, input)
      if (actionId === 'create') return { item: { id: 'new-1', name: 'created-rule' } }
      if (actionId === 'pause_runtime') return { stoppedListeners: 3, closedConnections: 2 }
      if (actionId === 'stop_all') return { stopped: 4 }
      return {}
    },
    fetchRoute: async () => {
      throw new Error('fetchRoute not used')
    },
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => {
      notifications.push({ message, tone })
    },
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale: 'en',
    translate: (text) => resolveLocalizedText(text, 'en' satisfies HelmxLocale),
  }
  return Object.assign(base, { actionCalls, notifications })
}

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

async function renderInto(container: HTMLElement, node: React.ReactElement): Promise<() => void> {
  const root = createRoot(container)
  await act(async () => {
    root.render(node)
  })
  await act(async () => {
    await flushMacrotask(0)
  })
  return () => {
    act(() => root.unmount())
    container.remove()
  }
}

/** Mounts the model hook behind a Probe so routing changes can be replayed by re-rendering with new params. */
async function mountModel(
  ctx: PluginClientContextType,
  initialParams: Record<string, string> = {},
): Promise<{
  readonly model: PortForwardManagerModel
  readonly scope: Scope
  /** Re-renders the Probe (e.g. after setParams changed the URL params) and flushes effects. */
  rerender: () => Promise<void>
  unmount: () => void
}> {
  const scope = makeScope(initialParams)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let latest!: PortForwardManagerModel
  function Probe({ scope }: { scope: Scope }): null {
    latest = loaded.usePortForwardManagerModel({
      pluginId: 'builtin:port-forward',
      screenId: 'main',
      isSplit: false,
      params: scope.params,
      setParams: scope.setParams,
    })
    return null
  }
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope })))
    })
    await act(async () => {
      await flushMacrotask(0)
    })
  }
  await render()
  return {
    get model(): PortForwardManagerModel {
      return latest
    },
    scope,
    rerender: render,
    unmount: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

async function mountElement(ctx: PluginClientContextType, element: React.ReactElement): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const unmount = await renderInto(host, e(PluginClientContext.Provider, { value: ctx }, element))
  return { host, unmount }
}

function click(el: HTMLElement): Promise<void> {
  return act(async () => {
    el.click()
    await flushMacrotask(0)
  })
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text)
  assert.ok(found !== undefined, `应存在文案为「${text}」的按钮`)
  return found
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement.value setter required')
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('port-forward-manager-model', () => {
  before(async () => {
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
  }, TIMEOUT)

  test('split modules export only the hook / PascalCase components (Fast Refresh contract)', TIMEOUT, () => {
    assert.deepEqual(Object.keys(rawModelModule).filter((k) => k !== '__helmxClientCss').sort(), ['usePortForwardManagerModel'])
    assert.deepEqual(Object.keys(rawListModule).filter((k) => k !== '__helmxClientCss').sort(), ['PortForwardRuleList'])
    assert.deepEqual(Object.keys(rawFormModule).filter((k) => k !== '__helmxClientCss').sort(), ['PortForwardRuleDrawer'])
    assert.equal(typeof loaded.usePortForwardManagerModel, 'function')
    assert.equal(typeof loaded.PortForwardRuleList, 'function')
    assert.equal(typeof loaded.PortForwardRuleDrawer, 'function')
  })

  test('model: loading gate, row synthesis + counts, status/search/node filtering and resetFilters clears the URL node param', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })
    const loading = await mountModel(ctx)
    try {
      assert.equal(loading.model.loading, true)
      assert.deepEqual(loading.model.rows, [])
    } finally {
      loading.unmount()
    }

    setBuiltinClientStub({
      docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME },
      hostNodes: SAMPLE_NODES,
      config: { allowPublicBind: false },
    })
    const mounted = await mountModel(ctx, { node: 'gpu-1' })
    try {
      const m = mounted.model
      assert.equal(m.loading, false)
      assert.equal(m.allowPublicBind, false)
      assert.deepEqual(m.rows.map((r) => r.id), ['r-working', 'r-error', 'r-stopped'])
      assert.deepEqual(m.counts, { all: 3, active: 1, stopped: 1, error: 1, activeConnections: 2, enabled: 2 })
      assert.equal(m.nodeFilter, 'gpu-1')
      assert.deepEqual(m.filteredRows.map((r) => r.id), ['r-working'])

      // Filters compose: the node filter already hides the error row; adding status + search leaves nothing.
      act(() => m.setStatusFilter('error'))
      assert.equal(mounted.model.filteredRows.length, 0)
      act(() => m.setQuery('vllm'))
      assert.equal(mounted.model.filteredRows.length, 0)

      // resetFilters: search + status cleared locally, node param cleared through the host.
      act(() => m.resetFilters())
      assert.deepEqual(mounted.scope.patches, [{ patch: { node: undefined }, options: undefined }])
      await mounted.rerender()
      assert.equal(mounted.model.query, '')
      assert.equal(mounted.model.statusFilter, 'all')
      assert.equal(mounted.model.nodeFilter, '')
      assert.equal(mounted.model.filteredRows.length, 3)

      // Without a node param the status filter narrows to the error row; resetFilters then touches no URL param.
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

  test('model: drawer routing pushes closed→open, replaces open→switch, closes symmetrically; create/edit drafts hydrate once per target', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({
      docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME },
      hostNodes: SAMPLE_NODES,
      config: { allowPublicBind: true },
    })
    const mounted = await mountModel(ctx, { node: 'gpu-1' })
    try {
      let m = mounted.model
      assert.equal(m.drawerOpen, false)
      assert.equal(m.canSave, false, 'closed drawer never allows save')

      // closed -> create pushes and seeds the draft with the node filter
      act(() => m.openCreateDrawer())
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
      assert.equal(mounted.model.draft.nodeId, 'gpu-1')
      await mounted.rerender()
      m = mounted.model
      assert.equal(m.creating, true)
      assert.equal(m.drawerOpen, true)
      assert.equal(m.editingRule, undefined)
      assert.equal(m.editingRow, undefined)
      assert.equal(m.canSave, true, 'create mode is always saveable while idle')

      // open -> switch to an existing rule: replace (no push) and hydrate the rule draft exactly once
      act(() => m.openEditDrawer('r-error'))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { edit: 'r-error', create: undefined }, options: undefined })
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

      // close: symmetric replace, form error cleared
      act(() => m.closeDrawer())
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerOpen, false)
      assert.equal(mounted.model.formError, null)
      assert.equal(ctx.actionCalls.length, 0)
    } finally {
      mounted.unmount()
    }
  })

  test('model: submitDraft is validation-gated (public bind disabled, invalid port) then creates / updates with notice + drawer close', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({
      docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME },
      hostNodes: SAMPLE_NODES,
      config: { allowPublicBind: false },
    })
    const creating = await mountModel(ctx, { node: 'gpu-1', create: '1' })
    try {
      assert.equal(creating.model.creating, true)
      const submit = async (): Promise<void> => {
        await act(async () => {
          await creating.model.submitDraft()
          await flushMacrotask(0)
        })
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
      assert.deepEqual([...ctx.actionCalls], [
        {
          actionId: 'create',
          input: { nodeId: 'gpu-1', listenHost: '127.0.0.1', listenPort: 18888, targetHost: '127.0.0.1', targetPort: 8888, enabled: true },
        },
      ])
      assert.deepEqual([...ctx.notifications], [{ message: 'Created mapping "created-rule"', tone: 'info' }])
      assert.equal(creating.model.formError, null)
      assert.deepEqual(creating.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    } finally {
      creating.unmount()
    }

    const editing = await mountModel(ctx, { edit: 'r-error' })
    try {
      act(() => editing.model.patchDraft({ name: 'broken-port-updated' }))
      await act(async () => {
        await editing.model.submitDraft()
        await flushMacrotask(0)
      })
      assert.deepEqual(ctx.actionCalls.at(-1), {
        actionId: 'update',
        input: { id: 'r-error', name: 'broken-port-updated', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 19000, targetHost: '127.0.0.1', targetPort: 9000, enabled: true },
      })
      // The stub `update` result carries no item, so the notice falls back to the saved rule name.
      assert.equal(ctx.notifications.at(-1)?.message, 'Updated mapping "broken-port"')
      assert.deepEqual(editing.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    } finally {
      editing.unmount()
    }
  })

  test('model: toggle/delete/bulk actions run with notices, share one pending mutex, and a closed drawer drops a staged delete', TIMEOUT, async () => {
    let releaseStop: (() => void) | undefined
    const ctx = makeSpyCtx({
      callAction: (actionId) =>
        actionId === 'stop'
          ? new Promise<void>((resolve) => {
              releaseStop = resolve
            })
          : actionId === 'pause_runtime'
            ? { stoppedListeners: 3, closedConnections: 2 }
            : actionId === 'stop_all'
              ? { stopped: 4 }
              : {},
    })
    setBuiltinClientStub({
      docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME },
      hostNodes: SAMPLE_NODES,
      config: { allowPublicBind: true },
    })
    const mounted = await mountModel(ctx, { edit: 'r-error' })
    const settle = async (run: () => void): Promise<void> => {
      await act(async () => {
        run()
        await flushMacrotask(0)
      })
    }
    try {
      const m = mounted.model
      const working = m.rows.find((r) => r.id === 'r-working')
      const errorRow = m.rows.find((r) => r.id === 'r-error')
      assert.ok(working !== undefined && errorRow !== undefined)

      // toggle in flight: mutex held (canSave false), no notice until the action settles
      await settle(() => mounted.model.toggleRule(working, false))
      assert.deepEqual([...ctx.actionCalls], [{ actionId: 'stop', input: { id: 'r-working' } }])
      assert.equal(mounted.model.actions.pending, true)
      assert.equal(mounted.model.actions.pendingKey, 'toggle:r-working')
      assert.equal(mounted.model.canSave, false)
      assert.equal(ctx.notifications.length, 0)
      await act(async () => {
        releaseStop?.()
        await flushMacrotask(0)
      })
      assert.equal(mounted.model.actions.pending, false)
      assert.equal(mounted.model.actions.pendingKey, undefined)
      assert.deepEqual([...ctx.notifications], [{ message: 'Stopped mapping "vllm-api"', tone: 'info' }])

      await settle(() => mounted.model.toggleRule(working, true))
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'start', input: { id: 'r-working' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Started mapping "vllm-api"')

      // bulk confirm -> pause_runtime / stop_all with count notices
      act(() => mounted.model.requestBulkConfirm('pause'))
      assert.equal(mounted.model.pendingBulkConfirm, 'pause')
      await settle(() => mounted.model.confirmBulk())
      assert.equal(mounted.model.pendingBulkConfirm, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'pause_runtime', input: {} })
      assert.match(ctx.notifications.at(-1)?.message ?? '', /Paused 3 listener\(s\) and closed 2 connection\(s\)/)
      act(() => mounted.model.requestBulkConfirm('stop_all'))
      await settle(() => mounted.model.confirmBulk())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'stop_all', input: {} })
      assert.equal(ctx.notifications.at(-1)?.message, 'Stopped 4 port-forward rule(s)')

      // deleting the rule open in the drawer also closes the drawer
      act(() => mounted.model.requestDelete(errorRow))
      assert.equal(mounted.model.pendingDelete?.id, 'r-error')
      await settle(() => mounted.model.confirmDelete())
      assert.equal(mounted.model.pendingDelete, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'delete', input: { id: 'r-error' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted mapping "broken-port"')
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    } finally {
      mounted.unmount()
    }

    // Staged delete is dropped when the drawer closes (param cleared from outside).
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

  test('PortForwardRuleList: empty / filter-empty states and row toggle / delete / select callbacks with busy gating', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })

    const empty = await mountElement(ctx, e(loaded.PortForwardRuleList, {
      rows: [],
      hasRules: false,
      nodes: SAMPLE_NODES,
      editingId: undefined,
      busy: false,
      pendingKey: undefined,
      onResetFilters: () => assert.fail('empty state must not offer reset'),
      onToggle: () => assert.fail('no rows'),
      onRequestDelete: () => assert.fail('no rows'),
      onSelect: () => assert.fail('no rows'),
    }))
    try {
      assert.match(empty.host.textContent ?? '', /No port-forward rules yet/)
      assert.equal(empty.host.querySelectorAll('[data-rule-id]').length, 0)
      assert.equal(
        [...empty.host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Reset filters')),
        false,
        'prominent empty state has no reset action',
      )
    } finally {
      empty.unmount()
    }

    let resets = 0
    const filtered = await mountElement(ctx, e(loaded.PortForwardRuleList, {
      rows: [],
      hasRules: true,
      nodes: SAMPLE_NODES,
      editingId: undefined,
      busy: false,
      pendingKey: undefined,
      onResetFilters: () => {
        resets += 1
      },
      onToggle: () => assert.fail('no rows'),
      onRequestDelete: () => assert.fail('no rows'),
      onSelect: () => assert.fail('no rows'),
    }))
    try {
      assert.match(filtered.host.textContent ?? '', /No rules match the current search/)
      await click(buttonByText(filtered.host, 'Reset filters'))
      assert.equal(resets, 1)
    } finally {
      filtered.unmount()
    }

    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES })
    const source = await mountModel(ctx)
    const rows = source.model.rows
    source.unmount()
    assert.equal(rows.length, 3)

    const toggles: Array<[string, boolean]> = []
    const deletes: string[] = []
    const selects: string[] = []
    const roster = await mountElement(ctx, e(loaded.PortForwardRuleList, {
      rows,
      hasRules: true,
      nodes: SAMPLE_NODES,
      editingId: 'r-error',
      busy: false,
      pendingKey: undefined,
      onResetFilters: () => assert.fail('rows present'),
      onToggle: (row: SynthesizedPortForwardRow, next: boolean) => toggles.push([row.id, next]),
      onRequestDelete: (row: SynthesizedPortForwardRow) => deletes.push(row.id),
      onSelect: (id: string) => selects.push(id),
    }))
    try {
      const rowEls = roster.host.querySelectorAll('[data-rule-id]')
      assert.equal(rowEls.length, 3)
      assert.ok(roster.host.querySelector('[data-rule-id="r-error"].is-selected') !== null, 'editing row is highlighted')
      assert.match(roster.host.textContent ?? '', /EADDRINUSE: already in use/)
      assert.match(roster.host.textContent ?? '', /gpu-off/)
      assert.match(roster.host.textContent ?? '', /Offline/)

      const switches = roster.host.querySelectorAll<HTMLButtonElement>('[role="switch"]')
      assert.equal(switches.length, 3)
      await click(switches[0]!)
      assert.deepEqual(toggles, [['r-working', false]])

      const deleteButtons = [...roster.host.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete"]')]
      assert.equal(deleteButtons.length, 3)
      await click(deleteButtons[1]!)
      assert.deepEqual(deletes, ['r-error'])

      const triggers = roster.host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
      assert.equal(triggers.length, 3)
      await click(triggers[2]!)
      assert.deepEqual(selects, ['r-stopped'])
    } finally {
      roster.unmount()
    }

    const busy = await mountElement(ctx, e(loaded.PortForwardRuleList, {
      rows,
      hasRules: true,
      nodes: SAMPLE_NODES,
      editingId: undefined,
      busy: true,
      pendingKey: 'delete:r-working',
      onResetFilters: () => assert.fail('rows present'),
      onToggle: () => assert.fail('busy must block toggle'),
      onRequestDelete: () => assert.fail('busy must block delete'),
      onSelect: () => assert.fail('busy must block select'),
    }))
    try {
      const controls = busy.host.querySelectorAll<HTMLButtonElement>('[role="switch"], button[aria-label="Delete"]')
      assert.equal(controls.length, 6)
      for (const control of controls) {
        assert.equal(control.disabled, true, 'busy disables every row control')
      }
    } finally {
      busy.unmount()
    }
  })

  test('PortForwardRuleDrawer: not-found body, create/edit titles, public-bind warning, nodes loading, Cmd/Ctrl+Enter gating and footer callbacks', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, hostNodes: SAMPLE_NODES })

    const missing = await mountElement(ctx, e(loaded.PortForwardRuleDrawer, {
      open: true,
      inline: true,
      creating: false,
      editingRule: undefined,
      editingRow: undefined,
      draft: { name: '', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '', targetHost: '127.0.0.1', targetPort: '', enabled: true },
      onDraftChange: () => assert.fail('not-found drawer has no form'),
      formError: null,
      actionError: undefined,
      allowPublicBind: true,
      nodes: SAMPLE_NODES,
      canSave: false,
      busy: false,
      saving: false,
      onRequestDelete: () => assert.fail('not-found drawer has no delete'),
      onClose: () => assert.fail('use the Cancel button'),
      onSubmit: () => assert.fail('not-found drawer cannot submit'),
    }))
    try {
      const drawer = missing.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.match(drawer.textContent ?? '', /may have been deleted or has not finished loading/)
      const footerLabels = [...drawer.querySelectorAll('button')]
        .map((b) => (b.textContent ?? '').trim())
        .filter((text) => text !== '')
      assert.deepEqual(footerLabels, ['Cancel'], 'not-found drawer footer only offers Cancel')
    } finally {
      missing.unmount()
    }

    const drafts: Array<Record<string, unknown>> = []
    const events: string[] = []
    const create = await mountElement(ctx, e(loaded.PortForwardRuleDrawer, {
      open: true,
      inline: true,
      creating: true,
      editingRule: undefined,
      editingRow: undefined,
      draft: { name: '', nodeId: 'gpu-1', listenHost: '0.0.0.0', listenPort: '18000', targetHost: '127.0.0.1', targetPort: '8000', enabled: true },
      onDraftChange: (patch: Record<string, unknown>) => drafts.push(patch),
      formError: null,
      actionError: 'boom',
      allowPublicBind: false,
      nodes: undefined,
      canSave: false,
      busy: false,
      saving: false,
      onRequestDelete: () => events.push('delete'),
      onClose: () => events.push('close'),
      onSubmit: () => events.push('submit'),
    }))
    try {
      const drawer = create.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'New port-forward rule')
      assert.match(drawer.textContent ?? '', /boom/, 'action error surfaces in the drawer body')
      assert.match(drawer.textContent ?? '', /Non-loopback bind exposes target service/)
      assert.match(drawer.textContent ?? '', /allowPublicBind = false/)
      const selectTrigger = drawer.querySelector<HTMLButtonElement>('.helmx-select-trigger')
      assert.ok(selectTrigger !== null)
      assert.equal(selectTrigger.disabled, true, 'Select disabled while nodes === undefined')
      assert.equal(selectTrigger.textContent?.trim(), 'gpu-1', 'unknown current node is preserved verbatim while nodes load')

      const createBtn = buttonByText(drawer, 'Create')
      assert.equal(createBtn.disabled, true, 'canSave=false disables the primary button')
      const nameInput = drawer.querySelector<HTMLInputElement>('input')
      assert.ok(nameInput !== null)
      await act(async () => {
        nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
      })
      assert.deepEqual(events, [], 'Cmd+Enter must not submit while canSave=false')

      await act(async () => {
        setInputValue(nameInput, 'gpu-api')
      })
      assert.deepEqual(drafts, [{ name: 'gpu-api' }])
      assert.equal(
        [...drawer.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Delete'),
        false,
        'create drawer has no delete action',
      )
      await click(buttonByText(drawer, 'Cancel'))
      assert.deepEqual(events, ['close'])
    } finally {
      create.unmount()
    }

    // Edit mode: rule title + MonoId + runtime KV, save gated by canSave, Cmd+Enter submits, footer delete / cancel.
    setBuiltinClientStub({ docs: { rules: SAMPLE_RULES, runtime: SAMPLE_RUNTIME }, hostNodes: SAMPLE_NODES })
    const source = await mountModel(ctx, { edit: 'r-error' })
    const { editingRule, editingRow } = source.model
    source.unmount()
    assert.ok(editingRule !== undefined && editingRow !== undefined)

    const editEvents: string[] = []
    const edit = await mountElement(ctx, e(loaded.PortForwardRuleDrawer, {
      open: true,
      inline: true,
      creating: false,
      editingRule,
      editingRow,
      draft: { name: 'broken-port-updated', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '19000', targetHost: '127.0.0.1', targetPort: '9000', enabled: true },
      onDraftChange: () => assert.fail('no field edits in this scenario'),
      formError: null,
      actionError: undefined,
      allowPublicBind: true,
      nodes: SAMPLE_NODES,
      canSave: true,
      busy: false,
      saving: false,
      onRequestDelete: () => editEvents.push('delete'),
      onClose: () => editEvents.push('close'),
      onSubmit: () => editEvents.push('submit'),
    }))
    try {
      const drawer = edit.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'broken-port')
      assert.match(drawer.querySelector('.primary-drawer-id')?.textContent ?? '', /r-error/)
      assert.ok(drawer.querySelector('.kv-grid') !== null, 'edit drawer shows the runtime KvGrid')
      assert.match(drawer.textContent ?? '', /EADDRINUSE: already in use/)
      assert.equal(
        [...drawer.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Delete'),
        true,
        'edit drawer offers delete',
      )
      const saveBtn = buttonByText(drawer, 'Save')
      assert.equal(saveBtn.disabled, false)
      assert.equal(saveBtn.getAttribute('aria-busy'), null, 'idle save button is not busy')

      await act(async () => {
        drawer.querySelector('input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      assert.deepEqual(editEvents, ['submit'], 'Ctrl+Enter submits once canSave')
      await click(buttonByText(drawer, 'Delete'))
      await click(buttonByText(drawer, 'Cancel'))
      assert.deepEqual(editEvents, ['submit', 'delete', 'close'])
    } finally {
      edit.unmount()
    }
  })
})
