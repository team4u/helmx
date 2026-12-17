/**
 * Shared test harness for `builtin:workflow` client tests inside `@helmx/plugins/test`.
 * Registers happy-dom and bridges React / Lucide / @helmx/ui / @helmx/plugin-client onto
 * `CLIENT_SHARED_GLOBALS` in both stub mode and real SDK hook mode.
 */
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as ReactTypes from 'react'
import type * as SDKTypes from '@helmx/plugin-client'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import type {
  AskSpec, ConversationDetail, ConversationLive, ConversationSummary,
  HelmxLocale, NodeInfo, PluginNotifyOptions, Profile,
} from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../src/contracts.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const UI = await import('@helmx/ui')
const SDK = await import('@helmx/plugin-client')

const req = createRequire(new URL('../../../plugin-client/package.json', import.meta.url))
export const React = req('react') as typeof ReactTypes
export const ReactDOM = req('react-dom') as unknown
export const ReactDOMClient = req('react-dom/client') as {
  createRoot: (container: Element) => { render(node: ReactTypes.ReactNode): void; unmount(): void }
}
export const ReactDOMServer = req('react-dom/server') as {
  renderToString: (element: ReactTypes.ReactElement) => string
}
export const ReactJsxRuntime = req('react/jsx-runtime') as Record<string, unknown>
export const LucideReact = req('lucide-react') as Record<string, unknown>

export const { act } = React
export const { createRoot } = ReactDOMClient
export const { renderToString } = ReactDOMServer
export { SDK }

const HERE = dirname(fileURLToPath(import.meta.url))
export const WORKFLOW_CLIENT_ROOT = resolve(HERE, '../../src/workflow/client')
export const WORKFLOW_CLIENT_CACHE_DIR = resolve(HERE, '../../../../node_modules/.cache/helmx-test-workflow-clients')
export const CHANGES_CLIENT_ROOT = resolve(HERE, '../../src/changes/client')
export const CHANGES_CLIENT_CACHE_DIR = resolve(HERE, '../../../../node_modules/.cache/helmx-test-changes-clients')
mkdirSync(WORKFLOW_CLIENT_CACHE_DIR, { recursive: true })
mkdirSync(CHANGES_CLIENT_CACHE_DIR, { recursive: true })

export interface WorktreeSlotComponents {
  WorktreeInspectSlot?: ReactTypes.ComponentType<Record<string, unknown>>
  WorktreeTraceInspectSlot?: ReactTypes.ComponentType<Record<string, unknown>>
}

export interface WorkflowClientStubOptions {
  docValue?: unknown
  docStatus?: SDKTypes.PluginDocLoadStatus
  conversations?: unknown[]
  nodes?: NodeInfo[]
  profiles?: Profile[]
  conversation?: (
    id: number | undefined,
    options?: { includeDetail?: boolean; includeLive?: boolean },
  ) => Record<string, unknown>
  worktreeSlots?: WorktreeSlotComponents | false
}

let stub: WorkflowClientStubOptions = {}
let currentHookMode: 'stub' | 'real' = 'stub'
let mountGen = 0

function syncSharedPluginGlobals(realHooks: boolean): void {
  currentHookMode = realHooks ? 'real' : 'stub'
  const g = globalThis as Record<string, unknown>
  g.React = React
  g.IS_REACT_ACT_ENVIRONMENT = true
  g[CLIENT_SHARED_GLOBALS['react']!] = React
  g[CLIENT_SHARED_GLOBALS['react-dom']!] = ReactDOM
  g[CLIENT_SHARED_GLOBALS['react-dom/client']!] = ReactDOMClient
  g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = ReactJsxRuntime
  g[CLIENT_SHARED_GLOBALS['lucide-react']!] = LucideReact
  g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = UI
  g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = realHooks ? SDK : stubPluginClientNamespace
}

export function setWorkflowClientStub(options: WorkflowClientStubOptions = {}): void {
  stub = options
  syncSharedPluginGlobals(false)
}

const NOOP = (): void => {}

const stubPluginClientNamespace = {
  ...SDK,
  usePluginDoc: () => stub.docValue,
  usePluginDocState: () => ({ data: stub.docValue, status: stub.docStatus ?? ('ready' as const), retry: NOOP }),
  usePluginSessionDoc: () => stub.docValue,
  usePluginSessionDocState: () => ({ data: stub.docValue, status: stub.docStatus ?? ('ready' as const), retry: NOOP }),
  useConversations: () => stub.conversations ?? [],
  useHostNodes: () => stub.nodes,
  useHostProfiles: () => stub.profiles,
  useConversation: (id: number | undefined, options?: { includeDetail?: boolean; includeLive?: boolean }) =>
    stub.conversation?.(id, options) ?? {
      summary: undefined, detail: undefined, live: undefined, pendingAsks: [], loadError: undefined, reload: NOOP,
    },
  PluginSlot: (props: SDKTypes.PluginSlotProps) => {
    const slots = stub.worktreeSlots
    const fallback = props.fallback !== undefined ? React.createElement(React.Fragment, null, props.fallback) : null
    if (!slots) return fallback
    const shortName = props.name.includes('/') ? props.name.slice(props.name.indexOf('/') + 1) : props.name
    const Component =
      shortName === 'worktree-inspect' ? slots.WorktreeInspectSlot
      : shortName === 'worktree-trace-inspect' ? slots.WorktreeTraceInspectSlot
      : undefined
    if (Component === undefined) return fallback
    const className = props.className?.trim() ? props.className : undefined
    return React.createElement(
      props.inline === true ? 'span' : 'div',
      {
        className,
        style: className === undefined ? { display: 'contents' as const } : undefined,
        'data-helmx-slot': props.name.includes('/') ? props.name : `builtin:workflow/${props.name}`,
      },
      React.createElement(Component, props.slotProps ?? {}),
    )
  },
}

export function mountSharedPluginNamespaces(options: { realHooks?: boolean } = {}): void {
  mountGen += 1
  syncSharedPluginGlobals(options.realHooks === true)
}

export const WORKFLOW_SURFACE_MODULES = ['index.tsx', 'workbench.tsx', 'library.tsx'] as const

async function compileAndImport(
  pluginId: string,
  root: string,
  moduleRef: string,
  cacheDir: string,
  options?: { realHooks?: boolean; scope?: string },
): Promise<Record<string, unknown>> {
  const mode: 'real' | 'stub' =
    options?.realHooks !== undefined ? (options.realHooks ? 'real' : 'stub') : currentHookMode
  syncSharedPluginGlobals(mode === 'real')
  const { code } = await compilePluginClientModule(pluginId, root, moduleRef, cacheDir)
  const fragment = options?.scope ? `${mode}-${mountGen}-${options.scope}` : `${mode}-${mountGen}`
  return (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${fragment}`)) as Record<string, unknown>
}

export const importWorkflowClientModule = (
  moduleRef = 'index.tsx',
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
  options?: { realHooks?: boolean; scope?: string },
): Promise<Record<string, unknown>> =>
  compileAndImport('builtin:workflow', WORKFLOW_CLIENT_ROOT, moduleRef, cacheDir, options)

export async function importWorkflowSurfaces(
  modules: ReadonlyArray<(typeof WORKFLOW_SURFACE_MODULES)[number]> = WORKFLOW_SURFACE_MODULES,
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
  options?: { realHooks?: boolean; scope?: string },
): Promise<Record<string, unknown>> {
  const loaded = await Promise.all(modules.map((m) => importWorkflowClientModule(m, cacheDir, options)))
  return Object.assign({}, ...loaded) as Record<string, unknown>
}

export const importWorkflowParsers = (
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/workflow/client/parsers.ts')> =>
  importWorkflowClientModule('parsers.ts', cacheDir) as unknown as Promise<typeof import('../../src/workflow/client/parsers.ts')>

export const importWorkflowExecutionModel = (
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/workflow/client/models.ts')> =>
  importWorkflowClientModule('models.ts', cacheDir) as unknown as Promise<typeof import('../../src/workflow/client/models.ts')>

export const importWorkflowArgsFormModel = importWorkflowExecutionModel

export async function importWorkflowModels(
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/workflow/client/parsers.ts') & typeof import('../../src/workflow/client/models.ts')> {
  const [parsers, models] = await Promise.all([importWorkflowParsers(cacheDir), importWorkflowExecutionModel(cacheDir)])
  return { ...parsers, ...models }
}

export const importChangesClientModule = (
  moduleRef = 'slots.tsx',
  cacheDir = CHANGES_CLIENT_CACHE_DIR,
  options?: { realHooks?: boolean; scope?: string },
): Promise<Record<string, unknown>> =>
  compileAndImport('builtin:changes', CHANGES_CLIENT_ROOT, moduleRef, cacheDir, options)

export const importChangesModels = (
  cacheDir = CHANGES_CLIENT_CACHE_DIR,
): Promise<typeof import('../../src/changes/client/diff-model.ts')> =>
  importChangesClientModule('diff-model.ts', cacheDir) as unknown as Promise<typeof import('../../src/changes/client/diff-model.ts')>

export function makeConvSummary(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id, title: `子会话 ${id}`, profileId: 'coder', tags: [], cwd: '/tmp', model: '', thinkingLevel: '',
    status: 'idle', stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false,
    pendingAskCount: 0, createdAt: 0, updatedAt: 0, ...overrides,
  }
}

export const makeWorkflowNode = (partial: Partial<WorkflowNodeState> & { id: string }): WorkflowNodeState =>
  ({ kind: 'agent', status: 'done', ...partial })

export const makeWorkflowRunSummary = (partial: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: 'wf_test', name: '测试工作流', conversationId: 1, status: 'running',
  createdAt: 1_000, updatedAt: 61_000, ...partial,
})

export function findButtonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text) || (b.getAttribute('aria-label') ?? '').includes(text))
  if (found === undefined) {
    throw new Error(`应存在含「${text}」的按钮（实得：${buttons.map((b) => b.textContent || b.getAttribute('aria-label') || '').join(' | ')}）`)
  }
  return found
}

export function findExactButton(scope: ParentNode, label: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').trim() === label)
  if (found === undefined) {
    throw new Error(`应存在精确文本「${label}」的按钮（实得：${buttons.map((b) => b.textContent).join(' | ')}）`)
  }
  return found
}

export async function flushAct(turns = 1): Promise<void> {
  for (let i = 0; i < turns; i += 1) await act(async () => {})
}

export async function actClick(el: HTMLElement): Promise<void> {
  await act(async () => { el.click() })
}

export function activateTab(btn: HTMLElement): void {
  btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  btn.click()
}

export async function actTab(btn: HTMLElement): Promise<void> {
  await act(async () => { activateTab(btn) })
}

export function setControlledValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value)
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  if (key === undefined) throw new Error('missing __reactProps$ on controlled input')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  ;(props['onChange'] as (ev: { target: typeof input; currentTarget: typeof input }) => void)({ target: input, currentTarget: input })
}

export async function actSetValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => { setControlledValue(input, value) })
}

export interface WorkflowHostLog {
  actions: Array<{ pluginId: string; actionId: string; input: unknown }>
  drawers: number[]
  workbenchTabs: string[]
  workbenchOpens: boolean[]
  workbenchParams: Array<Record<string, unknown> | undefined>
  screens: string[]
  splitScreens: string[]
  notices: Array<{ message: string; tone: string; options?: PluginNotifyOptions }>
  loadDetailCalls: number[]
  liveSubscriptions: number[]
  activeToolCallIds: Set<string>
}

export function createWorkflowHostHarness(init: {
  conversationId: number
  conversations?: ConversationSummary[]
  models?: SDKTypes.HostModelsSlice
  nodes?: NodeInfo[]
  profiles?: Profile[]
  conversationDetails?: Record<number, ConversationDetail>
  conversationLives?: Record<number, ConversationLive>
  pendingAsks?: AskSpec[]
  loadErrors?: Record<string, string>
  runsByConversation?: Record<number, WorkflowRunSummary[]>
  pluginDocs?: Record<string, unknown>
  timelineToolCalls?: SDKTypes.TimelineToolCallsInput
  locale?: HelmxLocale
  serverNowMs?: number
  worktreeSlots?: WorktreeSlotComponents
  listNodeDirs?: SDKTypes.PluginClientNodesPort['listNodeDirs']
  onAction?: (pluginId: string, actionId: string, input: unknown) => Promise<unknown> | unknown
}) {
  const activeToolCallIds = new Set<string>()
  const timelineToolCallsStore = SDK.createTimelineToolCallsStore(init.timelineToolCalls)
  const log: WorkflowHostLog = {
    actions: [], drawers: [], workbenchTabs: [], workbenchOpens: [], workbenchParams: [],
    screens: [], splitScreens: [], notices: [], loadDetailCalls: [], liveSubscriptions: [], activeToolCallIds,
  }
  let currentConversations = init.conversations ?? [makeConvSummary(init.conversationId, { ownedBy: 'human' })]
  const emptyRuns: WorkflowRunSummary[] = []
  const emptyAsks: AskSpec[] = []
  const sessionRuns = new Map<number, WorkflowRunSummary[]>(
    Object.entries(init.runsByConversation ?? {}).map(([k, v]) => [Number(k), v]),
  )
  const sessionStates = new Map<string, { hasValue: boolean; deleted: boolean; connected: boolean; value: unknown }>()
  const listeners = new Set<() => void>()
  const hostListeners = new Set<() => void>()
  const pluginDocValues = new Map<string, unknown>(Object.entries(init.pluginDocs ?? {}))
  const pluginDocListeners = new Map<string, Set<() => void>>()
  const pendingAsksByConv = new Map<number, AskSpec[]>()
  for (const ask of init.pendingAsks ?? []) {
    const list = pendingAsksByConv.get(ask.conversationId) ?? []
    list.push(ask)
    pendingAsksByConv.set(ask.conversationId, list)
  }

  const subSet = (set: Set<() => void>, listener: () => void) => {
    set.add(listener)
    return () => { set.delete(listener) }
  }
  const emitSet = (set: Set<() => void>) => { act(() => { for (const fn of [...set]) fn() }) }
  const subscribeHost = (listener: () => void) => subSet(hostListeners, listener)

  const getState = (key: { pluginId: string; docName: string; conversationId: number }) => {
    const cacheKey = `${key.pluginId}/${key.docName}/${key.conversationId}`
    let cur = sessionStates.get(cacheKey)
    if (key.docName === 'runs') {
      const runs = sessionRuns.get(key.conversationId) ?? emptyRuns
      if (cur === undefined || (cur.value as { runs: WorkflowRunSummary[] }).runs !== runs) {
        cur = { hasValue: true, deleted: false, connected: true, value: { runs } }
        sessionStates.set(cacheKey, cur)
      }
      return cur
    }
    if (cur === undefined) {
      cur = { hasValue: true, deleted: false, connected: true, value: undefined }
      sessionStates.set(cacheKey, cur)
    }
    return cur
  }

  const details = init.conversationDetails ?? {}
  const lives = init.conversationLives ?? {}
  const loadErrors = init.loadErrors ?? {}
  const pluginsSnapshot = { plugins: [], screens: [] }

  const basePort: SDKTypes.PluginClientHostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => NOOP,
    getTheme: () => 'dark',
    ...(init.locale !== undefined ? { getLocale: () => init.locale! } : {}),
    ...(init.serverNowMs !== undefined ? { getServerNow: () => init.serverNowMs! } : {}),
    subscribePrefs: () => NOOP,
    getConversations: () => currentConversations,
    subscribeConversations: subscribeHost,
    ...(init.models !== undefined ? { getModels: () => init.models!, subscribeModels: subscribeHost } : {}),
    ...(init.nodes !== undefined ? { getNodes: () => init.nodes!, subscribeNodes: subscribeHost } : {}),
    ...(init.listNodeDirs !== undefined ? { listNodeDirs: init.listNodeDirs } : {}),
    ...(init.profiles !== undefined ? { getProfiles: () => init.profiles!, subscribeProfiles: subscribeHost } : {}),
    getConversationSummary: (id) => currentConversations.find((c) => c.id === id),
    subscribeConversationSummary: (_id, listener) => subscribeHost(listener),
    getConversationDetail: (id) => details[id],
    subscribeConversationDetail: () => NOOP,
    getConversationLive: (id) => lives[id],
    subscribeConversationLive: (id) => { log.liveSubscriptions.push(id); return NOOP },
    getConversationPendingAsks: (id) => pendingAsksByConv.get(id) ?? emptyAsks,
    subscribeConversationPendingAsks: () => NOOP,
    getLoadError: (key) => loadErrors[key],
    subscribeLoadError: () => NOOP,
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: () => NOOP,
    getPluginDocValue: (docKey) => pluginDocValues.get(docKey),
    hasPluginDoc: (docKey) => pluginDocValues.has(docKey),
    subscribePluginDoc: (docKey, listener) => {
      let set = pluginDocListeners.get(docKey)
      if (!set) { set = new Set(); pluginDocListeners.set(docKey, set) }
      return subSet(set, listener)
    },
    ensurePluginDoc: async (pluginId, docName) => pluginDocValues.get(`${pluginId}/${docName}`),
    getPluginSessionDoc: async (_p, _d, convId) => ({ runs: sessionRuns.get(convId) ?? emptyRuns }),
    subscribeSessionDoc: (_key, listener) => subSet(listeners, listener),
    getSessionDocState: getState,
    invokePluginAction: async (pluginId, actionId, input) => {
      log.actions.push({ pluginId, actionId, input })
      if (init.onAction !== undefined) {
        const result = await init.onAction(pluginId, actionId, input)
        return result !== undefined ? result : (actionId === 'preset_list' ? { presets: [] } : undefined)
      }
      return actionId === 'preset_list' ? { presets: [] } : { ok: true }
    },
    submitConversationInput: async () => undefined,
    openTarget: (target, options) => { (options?.split === true ? log.splitScreens : log.screens).push(target) },
    openAgentStandby: NOOP,
    openConversationDrawer: (id) => { log.drawers.push(id) },
    openArtifactPreview: () => undefined,
    openWorkbench: (options) => {
      log.workbenchOpens.push(true)
      if (options?.tab !== undefined) log.workbenchTabs.push(options.tab)
      log.workbenchParams.push(options?.params)
    },
    setWorkbenchOpen: (open) => { log.workbenchOpens.push(open) },
    setWorkbenchTab: (tab) => { log.workbenchTabs.push(tab) },
    notify: (message, tone, _conversationId, options) => {
      log.notices.push({ message, tone, ...(options !== undefined ? { options } : {}) })
    },
    loadConversationDetail: (convId) => { log.loadDetailCalls.push(convId) },
    slots: {
      collectItems: (qualified) => {
        const ws = init.worktreeSlots
        if (!ws) return []
        const slotMap = [
          ['builtin:workflow/worktree-inspect', 'workflow-worktree-inspect', 'WorkflowWorktreeInspectSlot', ws.WorktreeInspectSlot],
          ['builtin:workflow/worktree-trace-inspect', 'workflow-trace-inspect', 'WorktreeTraceInspectSlot', ws.WorktreeTraceInspectSlot],
        ] as const
        const hit = slotMap.find(([target, , , Comp]) => target === qualified && Comp !== undefined)
        return hit ? [{ pluginId: 'builtin:changes', contributionId: hit[1], spec: { id: hit[1], target: qualified, client: { module: 'slots.tsx', export: hit[2] } } }] : []
      },
      renderItem: (item, options) => {
        const ws = init.worktreeSlots
        const Component =
          item.contributionId === 'workflow-worktree-inspect' || item.contributionId === 'worktree-inspect'
            ? ws?.WorktreeInspectSlot
            : item.contributionId === 'workflow-trace-inspect' || item.contributionId === 'worktree-trace-inspect'
              ? ws?.WorktreeTraceInspectSlot
              : undefined
        if (!Component) return null
        const slotCtx = SDK.createPluginClientContext(basePort, item.pluginId, options.conversationId ?? init.conversationId)
        return React.createElement(SDK.PluginClientContext.Provider, { value: slotCtx }, React.createElement(Component, options.slotProps ?? {}))
      },
    },
    conversationActivityLine: ({ conversationId, status, className }) =>
      React.createElement('span', { className, 'data-activity-conversation-id': conversationId, 'data-activity-status': status }),
    markdown: {
      view: ({ text, conversationId, className, onLinkClick }) =>
        React.createElement(
          'div',
          {
            'data-testid': 'markdown-view',
            'data-conversation-id': conversationId !== undefined ? String(conversationId) : '',
            className: className ? `msg-ai-body ${className}` : 'msg-ai-body',
          },
          React.createElement(SDK.MarkdownText, { text, onLinkClick }),
        ),
      codeBlock: ({ code }) => React.createElement('pre', null, code),
    },
  }

  const ctx = SDK.createPluginClientContext(basePort, 'builtin:workflow', init.conversationId)
  const toolActivityRegistry: SDKTypes.ToolActivityRegistry = {
    activeToolCallIds,
    registerActivity: (callId) => { activeToolCallIds.add(callId); return () => { activeToolCallIds.delete(callId) } },
  }

  const wrap = (node: ReactTypes.ReactNode): ReactTypes.ReactElement =>
    React.createElement(
      UI.UiLocaleProvider, { locale: init.locale },
      React.createElement(
        SDK.PluginClientHostContext.Provider, { value: basePort },
        React.createElement(
          SDK.PluginClientContext.Provider, { value: ctx },
          React.createElement(
            SDK.ToolActivityContext.Provider, { value: toolActivityRegistry },
            React.createElement(SDK.TimelineToolCallsContext.Provider, { value: timelineToolCallsStore }, node),
          ),
        ),
      ),
    )

  const mountNode = (node: ReactTypes.ReactNode) => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => { root.render(wrap(node)) })
    return {
      container,
      rerender: (next: ReactTypes.ReactNode) => { act(() => { root.render(wrap(next)) }) },
      unmount: () => { act(() => { root.unmount() }); container.remove() },
    }
  }

  const withMounted = async <T>(
    node: ReactTypes.ReactNode,
    fn: (ui: ReturnType<typeof mountNode>) => Promise<T> | T,
  ): Promise<T> => {
    const ui = mountNode(node)
    try { return await fn(ui) } finally { ui.unmount() }
  }

  return {
    log, port: basePort, ctx, timelineToolCallsStore, mountNode, withMounted,
    renderSsr: (node: ReactTypes.ReactNode): string => renderToString(wrap(node)),
    setRuns: (conversationId: number, runs: WorkflowRunSummary[]) => { sessionRuns.set(conversationId, runs); emitSet(listeners) },
    setConversations: (conversations: ConversationSummary[]) => { currentConversations = conversations; emitSet(hostListeners) },
    setTimelineToolCalls: (next: SDKTypes.TimelineToolCallsInput) => { act(() => { timelineToolCallsStore.update(next) }) },
    setPluginDoc: (docKey: string, value: unknown) => {
      pluginDocValues.set(docKey, value)
      const set = pluginDocListeners.get(docKey)
      if (set) emitSet(set)
    },
  }
}
