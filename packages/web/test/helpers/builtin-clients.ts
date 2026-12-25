/**
 * 测试当前 worktree 内置插件（changes / swarm / triggers / magpie / tiers / plan / steps / port-forward / token-speed …）的真实 client
 * 编译产物（tsx 执行 kernel 编译器源码；浏览器 ESM 经 data: URL 导入，共享宿主
 * React/SDK）。默认只替换数据 hooks 以构造状态；上下文始终读取真实 Provider。
 */
import * as React from 'react'
import { act, useContext, useState, useSyncExternalStore } from 'react'
import { fileURLToPath } from 'node:url'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import type {
  ConversationSummary,
  HostModelsSlice,
  HostNodesSlice,
  OpenWorkspaceFileOptions,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
} from '@helmx/protocol/browser'
import { actClick, flushMacrotask, withMountedRoot } from './dom-harness.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals } from './plugin-namespace.js'

export async function loadTestActivityLine() {
  const [{ ConversationActivityLineView }, { buildTimelineItems }, { selectConversationActivity }] = await Promise.all([
    import('../../src/conversation/ConversationActivityLine.js'),
    import('../../src/conversation/timeline-model.js'),
    import('../../src/conversation/tool-execution-model.js'),
  ])
  return function TestActivityLine({ conversationId, status, className }: HelmxPluginClient.ConversationActivityLineProps) {
    const { detail, live, pendingAsks } = HelmxPluginClient.useConversation(conversationId, { includeDetail: false })
    const locale = HelmxPluginClient.usePluginLocale()
    const turn = buildTimelineItems(detail?.entries ?? [], { live, working: true }).findLast((item) => item.kind === 'assistant')
    const ask = pendingAsks[0]
    const activity = status === 'blocked' || ask !== undefined
      ? { kind: 'blocked' as const, text: ask ? resolveLocalizedText(ask.title, locale) : undefined }
      : selectConversationActivity(turn?.kind === 'assistant' ? turn : undefined, live)
    return React.createElement(ConversationActivityLineView, { activity, className })
  }
}

export interface BuiltinClientStubOptions {
  /** docName → doc 值（usePluginDoc 按 docName 路由返回）。 */
  docs?: Record<string, unknown>
  /** 非敏感插件配置投影（usePluginConfig 返回值，缺省在无真实宿主时回落空对象）。 */
  config?: Record<string, unknown>
  /** 宿主模型目录切片（显式提供时覆盖；缺省优先读真实 PluginClientHostContext）。 */
  hostModels?: HostModelsSlice
  /** 宿主计算节点切片（显式提供时覆盖；未显式覆盖且无真实宿主时返回 undefined）。 */
  hostNodes?: HostNodesSlice
  /** 会话摘要列表（useConversations 返回值，显式提供时覆盖宿主上下文）。 */
  conversations?: ReadonlyArray<ConversationSummary>
}

let stub: BuiltinClientStubOptions = {}
let realHooks = false

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const UNDEFINED_SNAPSHOT = (): undefined => undefined
const EMPTY_CONVERSATIONS: ConversationSummary[] = []
const EMPTY_CONVERSATIONS_SNAPSHOT = (): ConversationSummary[] => EMPTY_CONVERSATIONS
const EMPTY_CONFIG: Record<string, unknown> = Object.freeze({})

export function setBuiltinClientStub(options: BuiltinClientStubOptions = {}): void {
  stub = options
}

const NOOP_RETRY = (): void => {}

const sharedPluginClientNamespace = {
  ...HelmxPluginClient,
  usePluginDoc: (name: string, pluginId?: string) => (realHooks ? HelmxPluginClient.usePluginDoc(name, pluginId) : stub.docs?.[name]),
  usePluginDocState: (name: string, pluginId?: string) =>
    realHooks
      ? HelmxPluginClient.usePluginDocState(name, pluginId)
      : { data: stub.docs?.[name], status: 'ready' as const, retry: NOOP_RETRY },
  usePluginSessionDoc: (name: string, options?: { conversationId?: number; pluginId?: string }) =>
    realHooks ? HelmxPluginClient.usePluginSessionDoc(name, options) : undefined,
  usePluginSessionDocState: (name: string, options?: HelmxPluginClient.PluginSessionDocOptions) =>
    realHooks
      ? HelmxPluginClient.usePluginSessionDocState(name, options)
      : { data: undefined, status: 'ready' as const, retry: NOOP_RETRY },
  usePluginConfig: () => {
    const host = useContext(HelmxPluginClient.PluginClientHostContext)
    const ctx = useContext(HelmxPluginClient.PluginClientContext)
    const live = useSyncExternalStore(
      host?.subscribePlugins ?? NOOP_SUBSCRIBE,
      () => {
        const plugin = host?.getPluginsSnapshot().plugins.find((item) => item.id === ctx?.pluginId)
        return (plugin?.publicConfig ?? EMPTY_CONFIG) as Record<string, unknown>
      },
      () => EMPTY_CONFIG,
    )
    if (realHooks || (stub.config === undefined && host !== null && ctx !== null)) {
      return live
    }
    return stub.config ?? EMPTY_CONFIG
  },
  useHostModels: () => {
    const host = useContext(HelmxPluginClient.PluginClientHostContext)
    const live = useSyncExternalStore(
      host?.subscribeModels ?? NOOP_SUBSCRIBE,
      host?.getModels ?? UNDEFINED_SNAPSHOT,
      UNDEFINED_SNAPSHOT,
    )
    if (realHooks) return live
    return stub.hostModels !== undefined ? stub.hostModels : live
  },
  useHostNodes: () => {
    const host = useContext(HelmxPluginClient.PluginClientHostContext)
    const live = useSyncExternalStore(
      host?.subscribeNodes ?? NOOP_SUBSCRIBE,
      host?.getNodes ?? UNDEFINED_SNAPSHOT,
      UNDEFINED_SNAPSHOT,
    )
    if (realHooks) return live
    return 'hostNodes' in stub ? stub.hostNodes : live
  },
  useConversations: () => {
    const host = useContext(HelmxPluginClient.PluginClientHostContext)
    const live = useSyncExternalStore(
      host?.subscribeConversations ?? NOOP_SUBSCRIBE,
      host?.getConversations ?? EMPTY_CONVERSATIONS_SNAPSHOT,
      EMPTY_CONVERSATIONS_SNAPSHOT,
    )
    if (realHooks) return live
    return stub.conversations !== undefined ? stub.conversations : live
  },
}

export function mountSharedPluginNamespaces(options: { realHooks?: boolean } = {}): void {
  realHooks = options.realHooks === true
  mountPluginNamespaceGlobals({ ...sharedPluginClientNamespace })
}

const CLIENT_ROOTS: Record<string, string> = {
  'builtin:changes': fileURLToPath(new URL('../../../plugins/src/changes/client', import.meta.url)),
  'builtin:swarm': fileURLToPath(new URL('../../../plugins/src/swarm/client', import.meta.url)),
  'builtin:triggers': fileURLToPath(new URL('../../../plugins/src/triggers/client', import.meta.url)),
  'builtin:magpie': fileURLToPath(new URL('../../../plugins/src/magpie/client', import.meta.url)),
  'builtin:tiers': fileURLToPath(new URL('../../../plugins/src/tiers/client', import.meta.url)),
  'builtin:plan': fileURLToPath(new URL('../../../plugins/src/plan/client', import.meta.url)),
  'builtin:steps': fileURLToPath(new URL('../../../plugins/src/steps/client', import.meta.url)),
  'builtin:port-forward': fileURLToPath(new URL('../../../plugins/src/port-forward/client', import.meta.url)),
  'builtin:notes': fileURLToPath(new URL('../../../plugins/src/notes/client', import.meta.url)),
  'builtin:context-receipt': fileURLToPath(new URL('../../../plugins/src/context-receipt/client', import.meta.url)),
  'builtin:btw': fileURLToPath(new URL('../../../plugins/src/btw/client', import.meta.url)),
  'builtin:token-speed': fileURLToPath(new URL('../../../plugins/src/token-speed/client', import.meta.url)),
}

export async function importBuiltinClientModule(
  pluginId: keyof typeof CLIENT_ROOTS | string,
  moduleRef = 'index.tsx',
): Promise<Record<string, unknown>> {
  const root = CLIENT_ROOTS[pluginId]
  if (root === undefined) throw new Error(`未知内置插件 clientRoot：${pluginId}`)
  return importCompiledPluginClient(pluginId, root, moduleRef)
}

type ScreenPatch = Parameters<ScreenProps['setParams']>[0]
type ScreenPatchOptions = Parameters<ScreenProps['setParams']>[1]

function useTestScreenParams(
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

export function withBuiltinContext<T>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  run: (host: HTMLElement) => T | Promise<T>,
): Promise<T> {
  const tree = React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, element)
  return withMountedRoot(tree, async ({ host }) => {
    await flushMacrotask(0)
    return run(host)
  })
}

interface BuiltinScreenTestHandle {
  host: HTMLElement
  readonly params: Record<string, string>
  patches: ReadonlyArray<{ patch: ScreenPatch; options: ScreenPatchOptions }>
  setParams: (next: Record<string, string>) => void
}

type BuiltinScreenScope = Pick<ScreenProps, 'params' | 'setParams' | 'isSplit'>

export function withBuiltinScreen<T>(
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
  return withBuiltinContext(ctx, React.createElement(Harness), (host) => run({
    host, patches,
    get params() { return latest.params },
    setParams: (next) => { act(() => latest.setParamsState(next)) },
  }))
}

export function createBuiltinModelHarness<Model>(screenId: string, useModel: (props: ScreenProps, hosted: boolean) => Model) {
  return function withModel<T>(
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
    return withBuiltinScreen(ctx, (scope) => React.createElement(Probe, { ...scope, screenId, pluginId: ctx.pluginId }),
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

export interface BuiltinHostHarnessLogs {
  actions: Array<{ pluginId: string; actionId: string; input: Record<string, unknown> }>
  submissions: Array<{ conversationId: number; text: string; whenBusy?: string }>
  screens: string[]
  splitScreens: string[]
  workbenchOpens: Array<{ panelId?: string; conversationId?: number; params?: Record<string, unknown> }>
  workspaceFileOpens: OpenWorkspaceFileOptions[]
  workbenchCloses: number
  events: string[]
  paramUpdates: Array<{ patch: Record<string, string | undefined>; push?: boolean }>
  notices: Array<{ message: string; tone: string }>
}

export interface BuiltinHostMountHandle {
  container: HTMLDivElement
  setParams: (next: Record<string, string>) => Promise<void>
  rerender: (next: React.ReactElement) => Promise<void>
  unmount: () => void
}

export function createBuiltinHostHarness(options: {
  pluginId: string
  locale?: HelmxLocale
  conversationId?: number
  conversations?: ConversationSummary[]
  plugins?: PluginSummary[]
  onAction?: (pluginId: string, actionId: string, input: Record<string, unknown>) => unknown
}) {
  const e = React.createElement
  const locale = options.locale ?? 'en'
  let currentConversations = [...(options.conversations ?? [])]
  const convListeners = new Set<() => void>()
  const logs: BuiltinHostHarnessLogs = {
    actions: [],
    submissions: [],
    screens: [],
    splitScreens: [],
    workbenchOpens: [],
    workspaceFileOpens: [],
    workbenchCloses: 0,
    events: [],
    paramUpdates: [],
    notices: [],
  }
  const emptyAsks: [] = []
  const pluginsSnapshot = { plugins: options.plugins ?? [], screens: [] }
  const docState = { hasValue: false, deleted: false, connected: true, value: undefined }

  const navigation = { active: false, canCompare: false, toggle() {}, openIfEmpty: () => false }
  const port: HelmxPluginClient.PluginClientHostPort = {
    workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: NOOP_SUBSCRIBE }),
    getAuthenticated: () => true,
    subscribeAuthenticated: NOOP_SUBSCRIBE,
    getTheme: () => 'dark',
    getLocale: () => locale,
    subscribePrefs: NOOP_SUBSCRIBE,
    getConversations: () => currentConversations,
    subscribeConversations: (listener) => {
      convListeners.add(listener)
      return () => { convListeners.delete(listener) }
    },
    getConversationSummary: (id) => currentConversations.find((c) => c.id === id),
    subscribeConversationSummary: (_id, listener) => {
      convListeners.add(listener)
      return () => { convListeners.delete(listener) }
    },
    getConversationDetail: () => undefined,
    subscribeConversationDetail: NOOP_SUBSCRIBE,
    getConversationLive: () => undefined,
    subscribeConversationLive: NOOP_SUBSCRIBE,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: NOOP_SUBSCRIBE,
    getLoadError: () => undefined,
    subscribeLoadError: NOOP_SUBSCRIBE,
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: NOOP_SUBSCRIBE,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: NOOP_SUBSCRIBE,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: NOOP_SUBSCRIBE,
    getSessionDocState: () => docState,
    subscribeActionCatalog: () => () => {},
    isActionCatalogReady: () => true,
    getActionManifest: () => undefined,
    invokePluginAction: async (pluginId, actionId, input) => {
      const rec = (input ?? {}) as Record<string, unknown>
      logs.actions.push({ pluginId, actionId, input: rec })
      return options.onAction ? options.onAction(pluginId, actionId, rec) : {}
    },
    submitConversationInput: async (conversationId, input) => {
      logs.submissions.push({ conversationId, text: input.text, whenBusy: input.whenBusy })
    },
    openTarget: (target, opts) => {
      if (opts?.split === true) {
        logs.events.push(`openSplitScreen:${target}`)
        logs.splitScreens.push(target)
      } else {
        logs.events.push(`openScreen:${target}`)
        logs.screens.push(target)
      }
    },
    openAgentStandby: () => {},
    openConversationInSplit: () => {},
    openArtifactPreview: () => {},
    openWorkspaceFile: async (opts) => {
      logs.workspaceFileOpens.push(opts)
      return true
    },
    openWorkbench: (opts) => {
      logs.events.push(`openWorkbench:${opts?.tab ?? ''}`)
      logs.workbenchOpens.push({
        ...(opts?.tab !== undefined ? { panelId: opts.tab } : {}),
        ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
        ...(opts?.params !== undefined ? { params: opts.params } : {}),
      })
    },
    setWorkbenchOpen: (open) => {
      if (!open) {
        logs.events.push('closeWorkbench')
        logs.workbenchCloses += 1
      }
    },
    setWorkbenchTab: () => {},
    notify: (message, tone) => { logs.notices.push({ message, tone }) },
    loadConversationDetail: () => undefined,
    slots: { collectItems: () => [], renderItem: () => null },
    groupActivity: ({ children }) => children(undefined),
    groupComposer: () => null,
    conversationActivityLine: () => null,
    markdown: {
      view: ({ text }: { text: string }) => e('div', null, text),
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  }

  const ctx: PluginClientContextType = {
    pluginId: options.pluginId,
    callAction: (actionId, input, callOpts) =>
      port.invokePluginAction(callOpts?.pluginId ?? options.pluginId, actionId, input, callOpts?.conversationId),
    fetchRoute: async () => { throw new Error('fetchRoute unused') },
    submitInput: (text, submitOpts) =>
      port.submitConversationInput(submitOpts?.conversationId ?? 1, {
        text,
        whenBusy: submitOpts?.whenBusy,
      }),
    openScreen: (target) => port.openTarget(target),
    openSplitScreen: (target) => port.openTarget(target, { split: true }),
    openAgentStandby: (profileId, opts) => port.openAgentStandby(profileId, opts),
    openConversationInSplit: () => {},
    openArtifact: () => {},
    openWorkspaceFile: (opts) =>
      port.openWorkspaceFile!({
        conversationId: opts.conversationId ?? options.conversationId ?? 1,
        path: opts.path,
        ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
        ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
      }),
    openWorkbench: (panelId, params) => {
      const resolved =
        panelId === undefined || panelId.trim() === ''
          ? undefined
          : panelId.startsWith('plugin:') || panelId === 'artifacts' || panelId === 'files'
            ? panelId
            : `plugin:${options.pluginId}/${panelId}`
      port.openWorkbench?.({
        ...(resolved !== undefined ? { tab: resolved } : {}),
        ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
        ...(params !== undefined ? { params } : {}),
      })
    },
    closeWorkbench: () => port.setWorkbenchOpen(false),
    notify: (message, tone = 'info') => port.notify(message, tone),
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const updateConversation = async (next: ConversationSummary): Promise<void> => {
    currentConversations = currentConversations.some((c) => c.id === next.id)
      ? currentConversations.map((c) => (c.id === next.id ? next : c))
      : [...currentConversations, next]
    await act(async () => { for (const listener of convListeners) listener() })
    await act(async () => { await flushMacrotask(0) })
  }

  const mount = async (
    element: React.ReactElement,
    initialParams?: Record<string, string>,
  ): Promise<BuiltinHostMountHandle> => {
    const { createRoot } = await import('react-dom/client')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    let setExternalParams: ((next: Record<string, string>) => void) | undefined
    let setExternalElement: ((next: React.ReactElement) => void) | undefined

    function Wrapper() {
      const scope = useTestScreenParams(initialParams ?? {}, (patch, opts) => {
        logs.paramUpdates.push({ patch, ...(opts?.push !== undefined ? { push: opts.push } : {}) })
      })
      const [currentElement, setCurrentElement] = useState<React.ReactElement>(element)
      setExternalParams = scope.setParamsState
      setExternalElement = setCurrentElement
      return e(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: port },
        e(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: ctx },
          e(HelmxPluginClient.ScreenParamsContext.Provider, { value: scope }, currentElement),
        ),
      )
    }

    await act(async () => { root.render(e(Wrapper)) })
    await act(async () => { await flushMacrotask(0) })

    return {
      container,
      setParams: async (next) => {
        await act(async () => { setExternalParams?.(next) })
        await act(async () => { await flushMacrotask(0) })
      },
      rerender: async (next) => {
        await act(async () => { setExternalElement?.(next) })
        await act(async () => { await flushMacrotask(0) })
      },
      unmount: () => {
        act(() => root.unmount())
        container.remove()
      },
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
      handle.unmount()
    }
  }

  return { port, ctx, logs, updateConversation, mount, withMount }
}
