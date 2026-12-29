/**
 * Shared test harness for `builtin:workflow` client tests inside `@helmx/plugins/test`.
 * Registers happy-dom and bridges React / Lucide / @helmx/ui / @helmx/plugin-client onto
 * `CLIENT_SHARED_GLOBALS` in both stub mode and real SDK hook mode.
 */
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as ReactTypes from 'react'
import type * as SDKTypes from '@helmx/plugin-client'
import { createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { createReactDomHarness, ensureHappyDom, setNativeControlValue } from '@helmx/test-kit/dom'
import type {
  AskSpec, ConversationDetail, ConversationLive, ConversationSummary,
  HelmxLocale, NodeInfo, PluginNotifyOptions, Profile,
} from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../src/contracts.js'
import { indexWorkflowTasks, workflowTaskPage } from '../../src/workflow/run-pages.js'
import { matchWorkflowChildLink, WORKFLOW_TASK_SCOPE_DOC, type WorkflowChildLinkQuery, type WorkflowTaskScope } from '../../src/workflow/task-scope.js'
import { compileAndImportPluginClient, loadSharedPluginClientDeps, syncSharedPluginClientGlobals } from './plugin-client-runtime.js'

ensureHappyDom()

const deps = await loadSharedPluginClientDeps()
export const { React, ReactDOM, ReactDOMClient, ReactDOMServer, ReactJsxRuntime, LucideReact, HelmxPluginClient: SDK } = deps
const UI = deps.HelmxUi
export const { act } = React
export const { createRoot } = ReactDOMClient
export const { renderToString } = ReactDOMServer
const domHarness = createReactDomHarness({ react: React, act: (fn) => act(async () => { await fn() }), loadCreateRoot: async () => createRoot })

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
  syncSharedPluginClientGlobals(deps, { pluginClient: realHooks ? SDK : stubPluginClientNamespace })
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
  useConversationWorkingSet: () => stub.conversations ?? [],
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
  const fragment = options?.scope ? `${mode}-${mountGen}-${options.scope}` : `${mode}-${mountGen}`
  return compileAndImportPluginClient(deps, pluginId, root, moduleRef, cacheDir, { mode: 'data', fragment })
}

export const importWorkflowClientModule = (
  moduleRef = 'index.tsx',
  cacheDir = WORKFLOW_CLIENT_CACHE_DIR,
  options?: { realHooks?: boolean; scope?: string },
): Promise<Record<string, unknown>> =>
  compileAndImport('builtin:workflow', WORKFLOW_CLIENT_ROOT, moduleRef, cacheDir, options)

type WorkflowComponents = typeof import('../../src/workflow/client/index.tsx') & typeof import('../../src/workflow/client/workbench.tsx')
type MountedComponents = Record<keyof WorkflowComponents, ReactTypes.ComponentType<Record<string, unknown>>>

export async function loadWorkflowComponents(...entries: Array<'index.tsx' | 'workbench.tsx'>) {
  const modules = await Promise.all(entries.map(entry => importWorkflowClientModule(entry, undefined, { realHooks: true })))
  return Object.assign({}, ...modules) as MountedComponents
}

export async function loadWorktreeSlots(scope: string): Promise<WorktreeSlotComponents> {
  const slots = await importChangesClientModule('slots.tsx', undefined, { realHooks: true, scope })
  return {
    WorktreeInspectSlot: slots['WorkflowWorktreeInspectSlot'] as WorktreeSlotComponents['WorktreeInspectSlot'],
    WorktreeTraceInspectSlot: slots['WorktreeTraceInspectSlot'] as WorktreeSlotComponents['WorktreeTraceInspectSlot'],
  }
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

export const makeConvSummary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversationSummary({ id, title: `子会话 ${id}`, profileId: 'coder', model: '', createdAt: 0, updatedAt: 0, ...overrides })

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

export const flushAct = (turns = 1): Promise<void> => domHarness.flushAct(turns)

export const actClick = (el: HTMLElement): Promise<void> => domHarness.actClick(el)

export function activateTab(btn: HTMLElement): void {
  btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  btn.click()
}

export async function actTab(btn: HTMLElement): Promise<void> {
  await act(async () => { activateTab(btn) })
}

export function setControlledValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  setNativeControlValue(input, value)
}

export const actSetValue = (input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> =>
  domHarness.actType(input, value)

export interface WorkflowHostLog {
  actions: Array<{ pluginId: string; actionId: string; input: unknown }>
  previews: number[]
  drawers: number[]
  workbenchTabs: string[]
  workbenchOpens: boolean[]
  workbenchParams: Array<Record<string, unknown> | undefined>
  screens: string[]
  splitScreens: string[]
  notices: Array<{ message: string; tone: string; options?: PluginNotifyOptions }>
  loadDetailCalls: number[]
  liveSubscriptions: number[]
  standbyOpens: Array<{ profileId?: string; options?: SDKTypes.OpenAgentStandbyOptions }>
}

export function createWorkflowHostHarness(init: {
  conversationId: number
  conversations?: ConversationSummary[]
  coldSummaries?: ConversationSummary[]
  forbidCatalog?: boolean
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
  externalExecutionSlot?: ReactTypes.ComponentType<Record<string, unknown>>
  listNodeDirs?: SDKTypes.PluginClientNodesPort['listNodeDirs']
  onAction?: (pluginId: string, actionId: string, input: unknown) => Promise<unknown> | unknown
}) {
  const timelineToolCallsStore = SDK.createTimelineToolCallsStore(init.timelineToolCalls)
  const log: WorkflowHostLog = {
    actions: [], previews: [], drawers: [], workbenchTabs: [], workbenchOpens: [], workbenchParams: [],
    screens: [], splitScreens: [], notices: [], loadDetailCalls: [], liveSubscriptions: [], standbyOpens: [],
  }
  let currentConversations = init.conversations ?? [makeConvSummary(init.conversationId, { ownedBy: 'human' })]
  let coldSummaries = init.coldSummaries ?? []
  const missingSummaries = new Set<number>()
  const emptyRuns: WorkflowRunSummary[] = []
  const emptyAsks: AskSpec[] = []
  const sessionRuns = new Map<number, WorkflowRunSummary[]>(
    Object.entries(init.runsByConversation ?? {}).map(([k, v]) => [Number(k), v]),
  )
  const sessionStates = new Map<string, SDKTypes.PluginSessionDocState>()
  const initialScope = { epoch: 'test-epoch', tasks: 0, links: 0 }
  const scopeKey = (id: number) => `builtin:workflow/${WORKFLOW_TASK_SCOPE_DOC}/${id}`
  const getTaskScope = (id: number): WorkflowTaskScope => (sessionStates.get(scopeKey(id))?.value as WorkflowTaskScope | undefined) ?? initialScope
  const readyScope = (value: WorkflowTaskScope): SDKTypes.PluginSessionDocState => ({ hasValue: true, deleted: false, connected: true, value })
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
      cur = key.docName === WORKFLOW_TASK_SCOPE_DOC ? readyScope(initialScope) : { hasValue: true, deleted: false, connected: true, value: undefined }
      sessionStates.set(cacheKey, cur)
    }
    return cur
  }

  const summaryStates = new WeakMap<ConversationSummary, SDKTypes.ConversationSummaryState>()
  const getConversationSummary = (id: number) => currentConversations.find(c => c.id === id)
  const getServerConversations = () => [...new Map([...coldSummaries, ...currentConversations].map(summary => [summary.id, summary])).values()]
  const missingState = { missing: true } as const
  const assertCatalogAllowed = () => { if (init.forbidCatalog) throw new Error('Workflow accessed the browser conversation catalog') }
  const details = init.conversationDetails ?? {}
  const lives = init.conversationLives ?? {}
  const loadErrors = init.loadErrors ?? {}
  const pluginsSnapshot = { plugins: [], screens: [] }

  const slotMap = [
    ['builtin:workflow/worktree-inspect', 'builtin:changes', 'workflow-worktree-inspect', 'WorkflowWorktreeInspectSlot', init.worktreeSlots?.WorktreeInspectSlot],
    ['builtin:workflow/worktree-trace-inspect', 'builtin:changes', 'workflow-trace-inspect', 'WorktreeTraceInspectSlot', init.worktreeSlots?.WorktreeTraceInspectSlot],
    ['builtin:workflow/external-execution-inspect', 'test:external', 'inspect', 'Inspect', init.externalExecutionSlot],
  ] as const

  const basePort: SDKTypes.PluginClientHostPort = createProxyMock<SDKTypes.PluginClientHostPort>({
    getAuthenticated: () => true,
    getTheme: () => 'dark',
    ...(init.locale !== undefined ? { getLocale: () => init.locale! } : {}),
    ...(init.serverNowMs !== undefined ? { getServerNow: () => init.serverNowMs! } : {}),
    getConversationWorkingSet: () => { assertCatalogAllowed(); return currentConversations },
    subscribeConversationWorkingSet: (listener: () => void) => { assertCatalogAllowed(); return subscribeHost(listener) },
    ...(init.models !== undefined ? { getModels: () => init.models!, subscribeModels: subscribeHost } : {}),
    ...(init.nodes !== undefined ? { getNodes: () => init.nodes!, subscribeNodes: subscribeHost } : {}),
    ...(init.listNodeDirs !== undefined ? { listNodeDirs: init.listNodeDirs } : {}),
    ...(init.profiles !== undefined ? { getProfiles: () => init.profiles!, subscribeProfiles: subscribeHost } : {}),
    getConversationSummary,
    subscribeConversationSummary: (_id: number, listener: () => void) => subscribeHost(listener),
    getConversationSummaryState: (id: number) => {
      const summary = getConversationSummary(id) ?? coldSummaries.find(c => c.id === id)
      if (!summary) return missingSummaries.has(id) ? missingState : undefined
      let state = summaryStates.get(summary)
      if (!state) summaryStates.set(summary, state = { summary })
      return state
    },
    subscribeConversationSummaryState: (_id: number, listener: () => void) => subscribeHost(listener),
    reloadConversationSummary: NOOP,
    getConversationDetail: (id: number) => details[id],
    getConversationLive: (id: number) => lives[id],
    subscribeConversationLive: (id: number) => { log.liveSubscriptions.push(id); return NOOP },
    getConversationPendingAsks: (id: number) => pendingAsksByConv.get(id) ?? emptyAsks,
    getLoadError: (key: string) => loadErrors[key],
    getPluginsSnapshot: () => pluginsSnapshot,
    getPluginDocValue: (docKey: string) => pluginDocValues.get(docKey),
    hasPluginDoc: (docKey: string) => pluginDocValues.has(docKey),
    subscribePluginDoc: (docKey: string, listener: () => void) => {
      let set = pluginDocListeners.get(docKey)
      if (!set) { set = new Set(); pluginDocListeners.set(docKey, set) }
      return subSet(set, listener)
    },
    ensurePluginDoc: async (pluginId: string, docName: string) => pluginDocValues.get(`${pluginId}/${docName}`),
    getPluginSessionDoc: async (_p: string, _d: string, convId: number) => ({ runs: sessionRuns.get(convId) ?? emptyRuns }),
    subscribeSessionDoc: (_key: unknown, listener: () => void) => subSet(listeners, listener),
    getSessionDocState: getState,
    openAgentStandby: (profileId?: string, options?: SDKTypes.OpenAgentStandbyOptions) => { log.standbyOpens.push({ ...(profileId !== undefined ? { profileId } : {}), ...(options !== undefined ? { options } : {}) }); return true },
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown) => {
      log.actions.push({ pluginId, actionId, input })
      const result = await init.onAction?.(pluginId, actionId, input)
      if (result !== undefined) return result
      if (actionId === 'child_links') {
        const { conversationId = init.conversationId, pairs } = input as { conversationId?: number; pairs: WorkflowChildLinkQuery[] }
        const conversations = getServerConversations()
        return { scope: getTaskScope(conversationId), links: pairs.map(pair => matchWorkflowChildLink(conversations
          .filter(c => c.parentConversationId === pair.parentConversationId && c.parentToolCallId === pair.parentToolCallId).map(c => c.id))) }
      }
      if (actionId === 'task_page') {
        const { conversationId = init.conversationId, before, focusRunId } = input as { conversationId?: number; before?: string; focusRunId?: string }
        const runs = sessionRuns.get(conversationId) ?? []
        return {
          ...workflowTaskPage(indexWorkflowTasks({ rootConversationId: conversationId, conversations: getServerConversations(), runs }), 20, before, focusRunId),
          scope: getTaskScope(conversationId),
          resumableCount: runs.filter(run => run.conversationId === conversationId && run.status === 'failed' && run.resumable && run.resumedByRunId === undefined).length,
        }
      }
      return actionId === 'preset_list' ? { presets: [] } : init.onAction !== undefined ? undefined : { ok: true }
    },
    submitConversationInput: async () => undefined,
    openTarget: (target: string, options?: { split?: boolean }) => { (options?.split === true ? log.splitScreens : log.screens).push(target) },
    openConversationInSplit: (id: number) => { log.drawers.push(id) },
    openWorkbench: (options?: { tab?: string; params?: Record<string, unknown> }) => {
      log.workbenchOpens.push(true)
      if (options?.tab !== undefined) log.workbenchTabs.push(options.tab)
      log.workbenchParams.push(options?.params)
    },
    setWorkbenchOpen: (open: boolean) => { log.workbenchOpens.push(open) },
    setWorkbenchTab: (tab: string) => { log.workbenchTabs.push(tab) },
    notify: (message: string, tone: string, _conversationId?: number, options?: PluginNotifyOptions) => {
      log.notices.push({ message, tone, ...(options !== undefined ? { options } : {}) })
    },
    loadConversationDetail: (convId: number) => { log.loadDetailCalls.push(convId) },
    slots: {
      collectItems: (qualified: string) => {
        const hit = slotMap.find(([target, , , , component]) => target === qualified && component !== undefined)
        if (!hit) return []
        const [target, pluginId, id, name] = hit
        return [{ pluginId, contributionId: id, spec: { id, target, client: { module: 'slots.tsx', export: name } } }]
      },
      renderItem: (item: { pluginId: string; contributionId: string }, options: { conversationId?: number; slotProps?: Record<string, unknown> }) => {
        const Component = slotMap.find(([, pluginId, id]) => pluginId === item.pluginId && id === item.contributionId)?.[4]
        if (!Component) return null
        const slotCtx = SDK.createPluginClientContext(basePort, item.pluginId, options.conversationId ?? init.conversationId)
        return React.createElement(SDK.PluginClientContext.Provider, { value: slotCtx }, React.createElement(Component, options.slotProps ?? {}))
      },
    },
    conversationActivityLine: ({ conversationId, status, className }: { conversationId: number; status?: string; className?: string }) =>
      React.createElement('span', { className, 'data-activity-conversation-id': conversationId, 'data-activity-status': status }),
    markdown: {
      view: ({ text, conversationId, className, onLinkClick }: { text: string; conversationId?: number; className?: string; onLinkClick?: () => void }) =>
        React.createElement(
          'div',
          {
            'data-testid': 'markdown-view',
            'data-conversation-id': conversationId !== undefined ? String(conversationId) : '',
            className: className ? `msg-ai-body ${className}` : 'msg-ai-body',
          },
          React.createElement(SDK.MarkdownText, { text, onLinkClick }),
        ),
      codeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
    },
  }, (prop) => (prop.startsWith('subscribe') ? () => NOOP : prop === 'openAgentStandby' || prop === 'openArtifactPreview' ? NOOP : undefined))

  const ctx = SDK.createPluginClientContext(basePort, 'builtin:workflow', init.conversationId)

  const wrap = (node: ReactTypes.ReactNode): ReactTypes.ReactElement =>
    React.createElement(
      UI.UiLocaleProvider, { locale: init.locale },
      React.createElement(
        SDK.PluginClientHostContext.Provider, { value: basePort },
        React.createElement(
          SDK.PluginClientContext.Provider, { value: ctx },
          React.createElement(SDK.ConversationPreviewContext.Provider, { value: { open: id => { log.previews.push(id) } } },
            React.createElement(SDK.TimelineToolCallsContext.Provider, { value: timelineToolCallsStore }, node)),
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
    try { await act(async () => {}); return await fn(ui) } finally { ui.unmount() }
  }

  return {
    log, port: basePort, ctx, mountNode, withMounted, getTaskScope,
    setTaskScope: (conversationId: number, scope: WorkflowTaskScope, options?: { deleted?: boolean; connected?: boolean; error?: string }) => {
      sessionStates.set(scopeKey(conversationId), { ...readyScope(scope), ...options })
      emitSet(listeners)
    },
    setColdSummaries: (summaries: ConversationSummary[]) => {
      const ids = new Set(summaries.map(c => c.id))
      for (const c of coldSummaries) if (!ids.has(c.id)) missingSummaries.add(c.id)
      coldSummaries = summaries
      emitSet(hostListeners)
    },
    renderSsr: (node: ReactTypes.ReactNode): string => renderToString(wrap(node)),
    setRuns: (conversationId: number, runs: WorkflowRunSummary[]) => {
      sessionRuns.set(conversationId, runs)
      const scope = getTaskScope(conversationId)
      sessionStates.set(scopeKey(conversationId), readyScope({ ...scope, tasks: scope.tasks + 1 }))
      const signalKey = 'builtin:workflow/runs-signal'
      const signal = pluginDocValues.get(signalKey) as { rev?: number } | undefined
      pluginDocValues.set(signalKey, { ...signal, rev: (signal?.rev ?? 0) + 1 })
      emitSet(listeners)
      const subscribers = pluginDocListeners.get(signalKey)
      if (subscribers) emitSet(subscribers)
    },
    setConversations: (conversations: ConversationSummary[]) => { currentConversations = conversations; emitSet(hostListeners) },
    setTimelineToolCalls: (next: SDKTypes.TimelineToolCallsInput) => { act(() => { timelineToolCallsStore.update(next) }) },
    setPluginDoc: (docKey: string, value: unknown) => {
      pluginDocValues.set(docKey, value)
      const set = pluginDocListeners.get(docKey)
      if (set) emitSet(set)
    },
  }
}
