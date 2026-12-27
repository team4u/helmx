/** Compile the worktree's actual clients against the production SDK and host port. */
import assert from 'node:assert/strict'
import * as React from 'react'
import { onTestFinished } from 'vitest'
import { act, useState } from 'react'
import { fileURLToPath } from 'node:url'
import * as HelmxPluginClient from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/ui'
import type {
  ConversationSummary,
  OpenWorkspaceFileOptions,
  PluginClientContext as PluginClientContextType,
  ScreenProps,
} from '@helmx/protocol/browser'
import { requireClientExport } from '../../src/lib/plugin-client.js'
import { createPluginClientHostPort } from '../../src/lib/plugin-client-host.js'
import { makePlugin, makeTestStore, type TestStoreOverrides } from './fixtures.js'
import { HelmxExternalStoreContext } from './store.js'
import { withStoreRoot } from './host-store.js'
import { withTestStore } from './center-harness.js'
import { actClick, flushMacrotask, mountDomRoot } from './dom-harness.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals } from './plugin-namespace.js'

const e = React.createElement

export function mountSharedPluginNamespaces({ realHooks }: { realHooks: true }): void {
  assert.equal(realHooks, true)
  mountPluginNamespaceGlobals(HelmxPluginClient)
}

export async function importBuiltinClientModule(pluginId: string, moduleRef = 'index.tsx'): Promise<Record<string, unknown>> {
  const name = /^builtin:([a-z0-9-]+)$/.exec(pluginId)?.[1]
  if (!name) throw new Error(`未知内置插件 clientRoot：${pluginId}`)
  mountPluginNamespaceGlobals(HelmxPluginClient)
  const root = fileURLToPath(new URL(`../../../plugins/src/${name}/client`, import.meta.url))
  return importCompiledPluginClient(pluginId, root, moduleRef)
}

/** Verify each export at its module boundary before using the typed components or hooks. */
export async function loadBuiltinExports<T extends object>(
  pluginId: string, files: Record<keyof T, string>, exact: boolean | readonly string[] = false,
): Promise<T> {
  const entries = Object.entries<string>(files)
  const exports: Record<string, unknown> = {}
  const modules = new Set(entries.map(([, file]) => file))
  await Promise.all([...modules].map(async file => {
    const mod = await importBuiltinClientModule(pluginId, file)
    const names = entries.filter(([, source]) => source === file).map(([name]) => name)
    if (exact === true || (exact && exact.includes(file))) {
      assert.deepEqual(Object.keys(mod).filter(k => k !== '__helmxClientCss').sort(), names.sort(), file)
    }
    for (const name of names) exports[name] = requireClientExport(pluginId, file, name, mod)
  }))
  return exports as T
}

type ScreenPatch = Parameters<ScreenProps['setParams']>[0]
type ScreenPatchOptions = Parameters<ScreenProps['setParams']>[1]

export function useTestScreenParams(
  initial: Readonly<Record<string, string>>,
  recordPatch: (patch: ScreenPatch, options: ScreenPatchOptions) => void,
) {
  const [params, setParamsState] = useState(() => ({ ...initial }))
  const setParams: ScreenProps['setParams'] = (patch, options) => {
    recordPatch(patch, options)
    setParamsState((previous) => {
      const next = { ...previous }
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || value === '') delete next[key]
        else next[key] = value
      }
      return next
    })
  }
  return { params, setParams, setParamsState, isSplit: false }
}

export type BuiltinData = Pick<TestStoreOverrides,
  'models' | 'modelDefaults' | 'nodes' | 'conversations' | 'conversationLives' | 'plugins' | 'pendingAsks' | 'profiles' |
  'uiContributions' | 'pluginDocs' | 'uiState' | 'primaryTarget' | 'rightTarget' | 'rightCollapsed' | 'focusedPanel'
> & {
  docs?: Record<string, unknown>
  config?: Record<string, unknown>
}

function builtinStoreOptions(pluginId: string, locale: HelmxLocale, data: BuiltinData): TestStoreOverrides {
  const { docs, config, ...store } = data
  const plugins = [...(store.plugins ?? [])]
  if (config) {
    const index = plugins.findIndex(p => p.id === pluginId)
    if (index < 0) plugins.push(makePlugin({ id: pluginId, publicConfig: config }))
    else plugins[index] = { ...plugins[index]!, publicConfig: config }
  }
  return {
    ...store, locale,
    assetsLoaded: store.models !== undefined,
    nodesLoaded: store.nodes !== undefined,
    profilesLoaded: store.profiles !== undefined,
    plugins,
    pluginDocs: { ...data.pluginDocs, ...Object.fromEntries(Object.entries(docs ?? {}).map(([name, value]) => [`${pluginId}/${name}`, value])) },
    actionOverrides: { ensurePluginDoc: async () => undefined, loadConversationDetail: async () => undefined },
  }
}

export function withBuiltinContext<T>(
  data: BuiltinData,
  ctx: PluginClientContextType,
  element: React.ReactElement,
  run: (host: HTMLElement) => T | Promise<T>,
): Promise<T> {
  const tree = e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, element)
  return withTestStore(tree, builtinStoreOptions(ctx.pluginId, ctx.locale, data), async ({ container }) => {
    await flushMacrotask(0)
    return run(container)
  })
}

export function withPluginProbe<T>(
  store: ReturnType<typeof makeTestStore>, ctx: PluginClientContextType, use: () => T,
  run: (read: () => T | undefined) => void | Promise<void>,
) {
  let captured: T | undefined
  function Probe() {
    captured = use()
    return null
  }
  return withStoreRoot(store, e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, e(Probe)), () => run(() => captured))
}

interface BuiltinScreenTestHandle {
  host: HTMLElement
  readonly params: Record<string, string>
  patches: ReadonlyArray<{ patch: ScreenPatch; options: ScreenPatchOptions }>
  setParams: (next: Record<string, string>) => void
}

type BuiltinScreenScope = Pick<ScreenProps, 'params' | 'setParams' | 'isSplit'>

export function withBuiltinScreen<T>(
  data: BuiltinData,
  ctx: PluginClientContextType,
  render: (scope: BuiltinScreenScope) => React.ReactElement,
  run: (handle: BuiltinScreenTestHandle) => T | Promise<T>,
  initialParams: Record<string, string> = {},
): Promise<T> {
  const patches: Array<{ patch: ScreenPatch; options: ScreenPatchOptions }> = []
  let latest: ReturnType<typeof useTestScreenParams>
  function Harness() {
    latest = useTestScreenParams(initialParams, (patch, options) => patches.push({ patch, options }))
    const { params, setParams, isSplit } = latest
    return render({ params, setParams, isSplit })
  }
  return withBuiltinContext(data, ctx, React.createElement(Harness), (host) => run({
    host, patches,
    get params() { return latest.params },
    setParams: (next) => { act(() => latest.setParamsState(next)) },
  }))
}

export function createBuiltinModelHarness<Model>(screenId: string, useModel: (props: ScreenProps, hosted: boolean) => Model) {
  return function withModel<T>(
    data: BuiltinData,
    ctx: PluginClientContextType,
    run: (handle: Pick<BuiltinScreenTestHandle, 'patches' | 'setParams'> & { readonly model: Model }) => T | Promise<T>,
    initialParams: Record<string, string> = {},
    hosted = true,
  ): Promise<T> {
    let latest: Model
    function Probe(props: ScreenProps) {
      latest = useModel(props, hosted)
      return null
    }
    return withBuiltinScreen(data, ctx, (scope) => React.createElement(Probe, { ...scope, screenId, pluginId: ctx.pluginId }),
      ({ patches, setParams }) => run({ get model() { return latest }, patches, setParams }), initialParams)
  }
}

export async function clickBuiltinControl(element: Element | null | undefined): Promise<void> {
  await actClick(element)
  await flushMacrotask(0)
}

export async function runBuiltinAction(run: () => void | Promise<void>): Promise<void> {
  await act(async () => { await run() })
  await flushMacrotask(0)
}

export function pluginTree(
  store: ReturnType<typeof makeTestStore>,
  port: HelmxPluginClient.PluginClientHostPort,
  ctx: PluginClientContextType,
  child: React.ReactElement,
) {
  return e(HelmxExternalStoreContext.Provider, { value: store },
    e(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, child)))
}

interface BuiltinHostHarnessLogs {
  actions: Array<{ pluginId: string; actionId: string; input: Record<string, unknown> }>
  submissions: Array<{ conversationId: number; text: string; whenBusy?: string }>
  screens: string[]
  previews: number[][]
  splitScreens: string[]
  workbenchOpens: Array<{ panelId?: string; conversationId?: number; params?: Record<string, unknown> }>
  workspaceFileOpens: OpenWorkspaceFileOptions[]
  paramUpdates: Array<{ patch: Record<string, string | undefined>; push?: boolean }>
  notices: Array<{ message: string; tone: string }>
}

export interface BuiltinHostMountHandle {
  container: HTMLDivElement
  setParams: (next: Record<string, string>) => Promise<void>
  rerender: (next: React.ReactElement) => Promise<void>
  unmount: () => Promise<void>
}

export function createBuiltinHostHarness(options: BuiltinData & {
  pluginId: string
  locale?: HelmxLocale
  conversationId?: number
  onAction?: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  const { pluginId, locale = 'en', conversationId, onAction, ...data } = options
  const store = makeTestStore(builtinStoreOptions(pluginId, locale, data))
  onTestFinished(() => store.dispose())
  const logs: BuiltinHostHarnessLogs = {
    actions: [],
    submissions: [],
    screens: [],
    previews: [],
    splitScreens: [],
    workbenchOpens: [],
    workspaceFileOpens: [],
    paramUpdates: [],
    notices: [],
  }
  const docState = { hasValue: false, deleted: false, connected: true, value: undefined }
  const port: HelmxPluginClient.PluginClientHostPort = {
    ...createPluginClientHostPort(store),
    // Some tests publish docs through their own port. The SDK must read presence from that same source.
    hasPluginDoc: undefined,
    retryPluginDoc: undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: () => () => {},
    getSessionDocState: () => docState,
    retainSessionDoc: undefined,
    retrySessionDoc: undefined,
    requestPluginChannelTicket: undefined,
    fetchPluginRoute: undefined,
    invokePluginAction: async (pluginId, actionId, input) => {
      const rec = (input ?? {}) as Record<string, unknown>
      logs.actions.push({ pluginId, actionId, input: rec })
      return onAction ? onAction(pluginId, actionId, rec) : {}
    },
    submitConversationInput: async (conversationId, input) => {
      logs.submissions.push({ conversationId, text: input.text, whenBusy: input.whenBusy })
    },
    openTarget: (target, opts) => { (opts?.split ? logs.splitScreens : logs.screens).push(target) },
    openAgentStandby: () => true,
    openConversationInSplit: (id, entry) => { logs.splitScreens.push(`conversation:${id}${entry ? `?entry=${entry}` : ''}`) },
    openArtifactPreview: () => {},
    openWorkspaceFile: async (opts) => {
      logs.workspaceFileOpens.push(opts)
      return true
    },
    openWorkbench: (opts) => {
      logs.workbenchOpens.push({
        ...(opts?.tab !== undefined ? { panelId: opts.tab } : {}),
        ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
        ...(opts?.params !== undefined ? { params: opts.params } : {}),
      })
    },
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message, tone) => { logs.notices.push({ message, tone }) },
    groupActivity: ({ children }) => children(undefined),
    groupComposer: () => null,
    markdown: {
      view: ({ text }: { text: string }) => e('div', null, text),
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  }

  const preview = { open(id: number, entry?: number) { logs.previews.push(entry ? [id, entry] : [id]) } }
  const ctx = HelmxPluginClient.createPluginClientContext(port, pluginId, conversationId)

  function setConversationSummary(next: ConversationSummary | undefined, id = next?.id) {
    if (id === undefined) return
    store.updateLive(live => {
      const current = live.conversations
      const conversations = !next ? current.filter(item => item.id !== id)
        : current.some(item => item.id === id) ? current.map(item => item.id === id ? next : item) : [...current, next]
      return { ...live, conversations }
    })
  }

  function publishDoc(name: string, value: unknown, owner = pluginId) {
    store.updateLive(live => ({ ...live, pluginDocs: { ...live.pluginDocs, [`${owner}/${name}`]: value } }))
  }

  const updateConversation = (next: ConversationSummary) => runBuiltinAction(() => setConversationSummary(next))

  const mount = async (
    element: React.ReactElement,
    initialParams?: Record<string, string>,
  ): Promise<BuiltinHostMountHandle> => {
    let scope: ReturnType<typeof useTestScreenParams>
    function Wrapper({ child }: { child: React.ReactElement }) {
      scope = useTestScreenParams(initialParams ?? {}, (patch, opts) => {
        logs.paramUpdates.push({ patch, ...(opts?.push !== undefined ? { push: opts.push } : {}) })
      })
      return e(HelmxPluginClient.ScreenParamsContext.Provider, { value: scope }, child)
    }
    const wrap = (child: React.ReactElement) => pluginTree(store, port, ctx,
      e(HelmxPluginClient.ConversationPreviewContext.Provider, { value: preview }, e(Wrapper, { child })))
    const { container, rerender, unmount } = await mountDomRoot(wrap(element))
    await act(async () => { await flushMacrotask(0) })
    return {
      container,
      setParams: (next) => runBuiltinAction(() => scope.setParamsState(next)),
      rerender: async (next) => {
        await rerender(wrap(next))
        await flushMacrotask(0)
      },
      unmount,
    }
  }

  const withMount = async <T>(
    element: React.ReactElement,
    fn: (handle: BuiltinHostMountHandle) => Promise<T> | T,
    initialParams?: Record<string, string>,
  ): Promise<T> => {
    const handle = await mount(element, initialParams)
    try {
      return await fn(handle)
    } finally {
      await handle.unmount()
    }
  }

  return { store, port, ctx, logs, preview, publishDoc, setConversationSummary, updateConversation, mount, withMount }
}
