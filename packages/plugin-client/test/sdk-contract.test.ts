import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS, resolveLocalizedText,
  type AskSpec, type ConversationDetail, type ConversationLive, type ConversationSummary,
  type NodeInfo, type PluginSummary, type Profile, type UsePluginsResult,
} from '@helmx/protocol'
import { createKeyedReactivePort, createReactivePort, deferred, makeConversationSummary, makePluginSummary, makeProfile } from '@helmx/test-kit'
import { CopyButton } from '@helmx/ui'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import {
  actClick, actRender, e, flushMacrotask, makeStubHostPort, mountDomRoot,
  resetHappyDom, withHost, withMountedRoot, withPluginCtx,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('export manifest locks SDK symbols, forbids @helmx/ui re-exports, shares pure helpers, and exposes host APIs', () => {
  const exported = new Set(Object.keys(SDK))
  const uiSet = new Set<string>(UI_SHARED_EXPORTS)
  for (const name of PLUGIN_CLIENT_SHARED_EXPORTS) {
    assert.ok(exported.has(name) && (SDK as Record<string, unknown>)[name] !== undefined, `missing manifest symbol ${name}`)
    assert.equal(uiSet.has(name), false, `overlap with UI_SHARED_EXPORTS (${name})`)
  }
  const forbidden = [
    'Button', 'IconButton', 'Badge', 'Kbd', 'Stack', 'Input', 'Textarea', 'Field', 'Card', 'SelectCard',
    'CardGrid', 'List', 'ListRow', 'MonoId', 'SearchBox', 'EmptyState', 'LoadingState', 'Screen',
    'ScreenSection', 'ScreenToolbar', 'DataTable', 'KvGrid', 'ModalDialog', 'DockTray', 'Dialog',
    'ModalDialog', 'Popover', 'Tooltip', 'DropdownMenu', 'AlertDialog', 'ConfirmDialog', 'Switch',
    'Checkbox', 'Select', 'MultiSelect', 'Tabs', 'SegmentedControl', 'StatusLight', 'Callout',
    'ViewBoundary', 'CopyButton', 'copyToClipboard', 'HelmxIcon', 'ScreenHostContext', 'useScreenHost',
    'formatTime', 'formatDurationMs',
  ]
  for (const name of forbidden) assert.equal(exported.has(name), false, `must not re-export @helmx/ui ${name}`)
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('resolveDefaultChainThinkingLevel'))
  assert.ok(typeof SDK.resolveDefaultChainThinkingLevel === 'function' && SDK.resolveDefaultChainThinkingLevel === PureSDK.resolveDefaultChainThinkingLevel)
  for (const name of [
    'PluginClientHostContext', 'usePluginClientHost', 'PluginClientContext', 'usePluginContext',
    'createPluginClientContext', 'resolveWorkbenchPanelTabId', 'usePluginDocValue', 'usePluginDocValueState',
    'usePluginSessionDocDiagnostics', 'usePluginSessionDocValue',
    'TimelineToolCallsContext', 'createTimelineToolCallsStore', 'useTimelineToolCalls',
    'ComposerCommandContext', 'createComposerCommandRegistry', 'useComposerCommand', 'ScreenParamsContext',
  ] as const) assert.ok(name in SDK && (SDK as Record<string, unknown>)[name] !== undefined, `${name} must be exported`)
})

test('conversation discovery requires the host query capability and never substitutes the live working set', async () => {
  assert.ok(PLUGIN_CLIENT_SHARED_EXPORTS.includes('useConversationQuery'))
  const port = makeStubHostPort({ useConversationPage(input) {
    assert.deepEqual(input, { scope: 'groups:test:groups/directory/team', rootsOnly: true, source: 'all', limit: 50, includeOptions: false })
    return { pending: false, error: 'Conversation queries unavailable', retry() {} }
  }, getGroupMembershipEpoch: () => 'boot',
    getConversationWorkingSet: () => assert.fail('Unexpected working set read'),
  })
  let result!: ReturnType<typeof SDK.useConversationQuery>
  function Probe() {
    result = SDK.useConversationQuery({ scope: 'groups:test:groups/directory/team' })
    return null
  }
  await withMountedRoot(withHost(port, e(Probe)), async () => {
    assert.match(result.error ?? '', /unavailable/)
    assert.equal(result.pending, false)
    assert.equal(result.rows, undefined)
  })
})

test('point membership batches IDs and invalidates pending results across revisions and reconnects', async () => {
  const epoch = createReactivePort<string | null>('first-boot')
  const calls: { ids: number[]; signal: AbortSignal }[] = []
  const stale = deferred<unknown>()
  let fail = true
  const port = makeStubHostPort({ getGroupMembershipEpoch: epoch.get, subscribeGroupMemberships: epoch.subscribe,
    readGroupMemberships: async ({ conversationIds }, signal) => {
      calls.push({ ids: conversationIds, signal })
      if (calls.length === 1) return stale.promise
      if (fail) throw new Error('Membership provider unavailable')
      return { items: conversationIds.map(conversationId => conversationId === 1 ? { conversationId, status: 'missing' }
        : conversationId === 2 ? { conversationId, status: 'child' }
          : { conversationId, status: 'known', groupId: conversationId === 3 ? null : 'moved' }) }
    },
  })
  const ids = Array.from({ length: 103 }, (_, i) => i + 1)
  let membership!: ReturnType<typeof SDK.useDirectoryMembership>
  function Probe({ directory }: { directory: SDK.GroupMembershipDirectory }) {
    membership = SDK.useDirectoryMembership('example', 'directory', directory, ids)
    return null
  }
  const view = (revision: number) => withHost(port, e(Probe, { directory: { membership: 'session', revision } }))
  await withMountedRoot(view(1), async ({ rerender }) => {
    assert.equal(membership.get(3), undefined)
    assert.equal(membership.pending, true)
    await rerender(view(2))
    assert.equal(calls[0]?.signal.aborted, true)
    assert.match(membership.error ?? '', /Membership provider unavailable/)
    await actRender(() => stale.resolve({ items: [] }))
    assert.equal(membership.get(3), undefined)
    fail = false
    await actRender(membership.retry)
    assert.deepEqual(calls.slice(-2).map(call => call.ids.length), [100, 3])
    assert.deepEqual([membership.status(1), membership.status(2), membership.status(3)], ['missing', 'child', 'known'])
    assert.deepEqual([membership.get(1), membership.get(2), membership.get(3), membership.get(103)], [undefined, undefined, null, 'moved'])
    await actRender(() => { epoch.set(null) })
    assert.equal(membership.get(103), undefined)
    await actRender(() => { epoch.set('new-boot') })
    assert.equal(membership.get(103), 'moved')
  })
})

interface PortStateInit {
  authenticated?: boolean; theme?: 'light' | 'dark'; locale?: SDK.HelmxLocale | null; translate?: null
  conversations?: ConversationSummary[]; conversationDetails?: Record<number, ConversationDetail>
  conversationLives?: Record<number, ConversationLive>; pendingAsks?: AskSpec[]
  plugins?: PluginSummary[]; pluginDocs?: Record<string, unknown>; overrides?: Partial<SDK.PluginClientHostPort>
}

const makeSummary = (id: number, title = `c${id}`) => makeConversationSummary({ id, title, profileId: 'p' })
const makeDetail = (id: number) => ({ id, entries: [] }) as unknown as ConversationDetail
const EMPTY_ASKS: AskSpec[] = Object.freeze([]) as unknown as AskSpec[]
const withPlugin = (port: SDK.PluginClientHostPort, pluginId: string, convId: number | undefined, ...children: React.ReactNode[]) =>
  withHost(port, withPluginCtx(SDK.createPluginClientContext(port, pluginId, convId), ...children))

function createReactiveHostPort(init: PortStateInit = {}) {
  const log = {
    actions: [] as Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number; opts?: { intent?: 'query' } }>,
    inputs: [] as Array<{ conversationId: number } & Parameters<SDK.PluginClientHostPort['submitConversationInput']>[1]>,
    targets: [] as Array<{ target: string; split?: boolean }>,
    standbyCalls: [] as Array<{ profileId?: string; options?: SDK.OpenAgentStandbyOptions }>,
    drawers: [] as number[], artifacts: [] as Array<{ artifactId: string; conversationId?: number }>,
    workbench: [] as Array<boolean | string>, notices: [] as Array<{ message: string; tone: string; conversationId?: number }>,
    docs: [] as Array<{ pluginId: string; docName: string; conversationId?: number }>,
  }
  const auth = createReactivePort(init.authenticated ?? true)
  const prefs = createReactivePort<{ theme: 'light' | 'dark'; locale: SDK.HelmxLocale | undefined }>({
    theme: init.theme ?? 'dark', locale: init.locale === null ? undefined : (init.locale ?? 'zh-CN'),
  })
  const convs = createReactivePort<ConversationSummary[]>(init.conversations ?? [makeSummary(7)])
  const summaries = createKeyedReactivePort<number, ConversationSummary>(convs.get().map((c) => [c.id, c]))
  const summaryStates = createKeyedReactivePort<number, SDK.ConversationSummaryState>(convs.get().map(summary => [summary.id, { summary }]))
  const details = createKeyedReactivePort<number, ConversationDetail>(Object.entries(init.conversationDetails ?? {}).map(([k, v]) => [Number(k), v]))
  const lives = createKeyedReactivePort<number, ConversationLive>(Object.entries(init.conversationLives ?? {}).map(([k, v]) => [Number(k), v]))
  const asksByConv = new Map<number, AskSpec[]>()
  for (const a of init.pendingAsks ?? []) asksByConv.set(a.conversationId, [...(asksByConv.get(a.conversationId) ?? []), a])
  const loadErrors = createKeyedReactivePort<string, string>()
  const plugins = createReactivePort<UsePluginsResult>({ plugins: init.plugins ?? [], screens: [] })
  const pluginDocs = createKeyedReactivePort<string, unknown>(Object.entries(init.pluginDocs ?? { 'p1/state': { ok: 1 } }))

  const port = makeStubHostPort({
    getAuthenticated: auth.get, subscribeAuthenticated: auth.subscribe,
    getTheme: () => prefs.get().theme, subscribePrefs: (l: () => void) => prefs.subscribe(l),
    getLocale: init.locale === null ? undefined : () => prefs.get().locale ?? 'en',
    getTranslate: init.translate === null ? undefined : () => (t: Parameters<SDK.LocaleTranslator>[0]) => resolveLocalizedText(t, prefs.get().locale ?? 'en'),
    getNodes: undefined, subscribeNodes: undefined,
    getConversationWorkingSet: convs.get, subscribeConversationWorkingSet: convs.subscribe,
    getConversationSummary: summaries.get, subscribeConversationSummary: summaries.subscribe,
    getConversationSummaryState: summaryStates.get, subscribeConversationSummaryState: summaryStates.subscribe,
    getConversationDetail: details.get, subscribeConversationDetail: details.subscribe,
    getConversationLive: lives.get, subscribeConversationLive: lives.subscribe,
    getConversationPendingAsks: (id: number) => asksByConv.get(id) ?? EMPTY_ASKS,
    getLoadError: loadErrors.get, subscribeLoadError: loadErrors.subscribe,
    getPluginsSnapshot: plugins.get, subscribePlugins: plugins.subscribe,
    getPluginDocValue: pluginDocs.get, subscribePluginDoc: pluginDocs.subscribe,
    ensurePluginDoc: (pluginId: string, docName: string) => { log.docs.push({ pluginId, docName }); return Promise.resolve({ ok: 1 }) },
    getPluginSessionDoc: (pluginId: string, docName: string, conversationId: number) => { log.docs.push({ pluginId, docName, conversationId }); return Promise.resolve({ session: true }) },
    getSessionDocState: (key: SDK.PluginSessionDocKey) => ({ hasValue: true, deleted: false, connected: true, value: { key: `${key.pluginId}/${key.docName}/${key.conversationId}` } }),
    invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query' }) => { log.actions.push({ pluginId, actionId, input, conversationId, ...(opts !== undefined ? { opts } : {}) }); return Promise.resolve({ done: true }) },
    submitConversationInput: (conversationId, input) => { log.inputs.push({ conversationId, ...input }); return Promise.resolve() },
    openTarget: (target: string, options?: { split?: boolean }) => { log.targets.push({ target, split: options?.split }) },
    openAgentStandby: (profileId?: string, options?: SDK.OpenAgentStandbyOptions) => { log.standbyCalls.push({ ...(profileId !== undefined ? { profileId } : {}), ...(options !== undefined ? { options } : {}) }); return true },
    openConversationInSplit: (id: number) => { log.drawers.push(id) },
    openArtifactPreview: (artifactId: string, conversationId?: number) => { log.artifacts.push({ artifactId, conversationId }) },
    setWorkbenchOpen: (open: boolean) => { log.workbench.push(open) },
    setWorkbenchTab: (tab: string) => { log.workbench.push(tab) },
    notify: (message: string, tone: string, conversationId?: number) => { log.notices.push({ message, tone, conversationId }) },
    loadConversationDetail: () => Promise.resolve(undefined),
    slots: {
      collectItems: (q: string) => q === 'owner/zone'
        ? [
            { pluginId: 'p2', contributionId: 'badge', spec: { id: 'badge', target: 'owner/zone', client: { module: 'badge.tsx', export: 'Badge' } } },
            { pluginId: 'p3', contributionId: 'extra', spec: { id: 'extra', target: 'owner/zone', client: { module: 'extra.tsx', export: 'Extra' } } },
          ]
        : [],
      renderItem: (item: SDK.PluginSlotPortItem, options: { slotProps?: Record<string, unknown>; label: string }) =>
        e('div', { 'data-slot': `${item.pluginId}/${item.contributionId}`, 'data-label': options.label }, JSON.stringify(options.slotProps ?? null)),
    },
    markdown: {
      view: ({ text, workspaceBaseDir, className, onLinkClick, resolveImage }: SDK.MarkdownViewProps) =>
        e('div', { 'data-md': 'host', 'data-base-dir': workspaceBaseDir ?? '', 'data-has-resolve-image': String(resolveImage !== undefined), className },
          onLinkClick ? e('a', { href: '#custom-ref', onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => onLinkClick('#custom-ref', ev) }, text) : text),
      codeBlock: ({ code, language }: { code: string; language?: string }) => e('pre', { 'data-code': 'host', 'data-lang': language }, code),
    },
    ...(init.overrides ?? {}),
  })
  return {
    port, log,
    setAuthenticated: (next: boolean) => { auth.set(next) },
    setTheme: (theme: 'light' | 'dark') => { prefs.set((p) => ({ ...p, theme })) },
    setLocale: (locale: SDK.HelmxLocale) => { prefs.set((p) => ({ ...p, locale })) },
    setConversationLive: (id: number, next: ConversationLive | undefined) => { lives.set(id, next) },
    setLoadError: (key: string, next: string | undefined) => { loadErrors.set(key, next) },
    setPlugins: (next: PluginSummary[]) => { plugins.set({ plugins: next, screens: plugins.get().screens }) },
    setPluginDoc: (docKey: string, next: unknown) => { pluginDocs.set(docKey, next) },
  }
}

test('hooks fetch through port, auto-ensure missing docs, inherit session conv, useScreenParams, and throw without host', async () => {
  for (const hook of [SDK.useConversationWorkingSet, SDK.useHostModels, SDK.useHostNodes, SDK.useHostProfiles]) {
    assert.throws(() => renderToString(e(() => { void hook(); return null })), /usePluginClientHost must be called inside <PluginClientHostContext\.Provider>/)
  }

  const { port, log } = createReactiveHostPort()
  let docValue: unknown, missingDoc: unknown, conversations: unknown[] | undefined, screens: unknown[] | undefined
  await withMountedRoot(withPlugin(port, 'p1', 7, e(() => {
    docValue = SDK.usePluginDoc('state', 'p1'); missingDoc = SDK.usePluginDoc('missing')
    conversations = SDK.useConversationWorkingSet(); screens = SDK.usePlugins().screens
    return e('div', null, String(missingDoc))
  })), () => {
    assert.deepEqual([docValue, conversations?.length, screens], [{ ok: 1 }, 1, []])
    assert.deepEqual(log.docs, [{ pluginId: 'p1', docName: 'missing' }])
  })

  const seen: string[] = [], states = new Map<string, SDK.PluginSessionDocState>()
  port.getSessionDocState = (key) => {
    const k = `${key.pluginId}/${key.docName}/${key.conversationId}`
    seen.push(k)
    return states.get(k) ?? (states.set(k, { hasValue: true, deleted: false, connected: true, value: 42 }), states.get(k)!)
  }
  let inherited: unknown, overridden: unknown, none: unknown
  await withMountedRoot(withHost(port,
    withPluginCtx(SDK.createPluginClientContext(port, 'p1', 7), e(() => { inherited = SDK.usePluginSessionDoc('runs'); return null })),
    withPluginCtx(SDK.createPluginClientContext(port, 'p1', 7), e(() => { overridden = SDK.usePluginSessionDoc('runs', { conversationId: 9, pluginId: 'other' }); return null })),
    withPluginCtx(SDK.createPluginClientContext(port, 'p1', undefined), e(() => { none = SDK.usePluginSessionDoc('runs'); return null })),
  ), () => {
    assert.deepEqual([inherited, overridden, none, [...new Set(seen)]], [42, 42, undefined, ['p1/runs/7', 'other/runs/9']])
  })

  const writes: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
  const scope: SDK.ScreenParamsScope = { params: { view: 'main', tab: 'all' }, isSplit: true, setParams: (patch, options) => { writes.push({ patch, options }) } }
  let outside: SDK.ScreenParamsScope | null | undefined, inside: SDK.ScreenParamsScope | null | undefined
  await withMountedRoot(e(() => { outside = SDK.useScreenParams(); return null }), () => { assert.equal(outside, null) })
  await withMountedRoot(e(SDK.ScreenParamsContext.Provider, { value: scope }, e(() => { inside = SDK.useScreenParams(); return null })), async () => {
    assert.ok(inside === scope && inside.isSplit)
    assert.deepEqual(inside.params, { view: 'main', tab: 'all' })
    await actRender(() => { inside?.setParams({ view: undefined, tab: 'pinned' }, { push: true }) })
    assert.deepEqual(writes, [{ patch: { view: undefined, tab: 'pinned' }, options: { push: true } }])
  })
})

test('useHostModels / useHostNodes / useHostProfiles: absent/SSR undefined, honest three-state, isolated', async () => {
  const EmptyCatalogProbe = () => {
    assert.deepEqual([SDK.useHostModels(), SDK.useHostNodes(), SDK.useHostProfiles()], [undefined, undefined, undefined])
    return null
  }
  await withMountedRoot(withHost(createReactiveHostPort().port, e(EmptyCatalogProbe)), () => {})

  const entries: ReadonlyArray<SDK.HostModelEntry> = [
    { id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off', 'high'] },
    { id: 'anthropic/claude', provider: 'anthropic', modelId: 'claude', available: false, disabled: true, label: 'Claude', thinkingLevels: ['off'] },
  ]
  const loading: SDK.HostModelsSlice = { models: entries, defaultModel: 'openai/gpt-4o' }
  const loaded: SDK.HostModelsSlice = { models: [...entries], defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'off' }
  const empty: SDK.HostModelsSlice = { models: [] }
  const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }, gpuNode: NodeInfo = { id: 'gpu-1', kind: 'byom', online: true }
  const assistantProfile: Profile = makeProfile({ id: 'assistant', name: 'Assistant' }), coderProfile: Profile = makeProfile({ id: 'coder', name: 'Coder' })

  const modelsCell = createReactivePort<SDK.HostModelsSlice | undefined>(undefined)
  const nodesCell = createReactivePort<SDK.HostNodesSlice | undefined>([localNode])
  const profilesCell = createReactivePort<SDK.HostProfilesSlice | undefined>([assistantProfile])
  const reactive = createReactiveHostPort({
    overrides: {
      getModels: modelsCell.get, subscribeModels: modelsCell.subscribe,
      getNodes: nodesCell.get, subscribeNodes: nodesCell.subscribe,
      getProfiles: profilesCell.get, subscribeProfiles: profilesCell.subscribe,
    },
  })

  renderToString(withHost(reactive.port, e(EmptyCatalogProbe)))
  nodesCell.set(undefined); profilesCell.set(undefined)
  const renders = { models: 0, nodes: 0, profiles: 0 }
  const seen: { models?: SDK.HostModelsSlice; nodes?: SDK.HostNodesSlice; profiles?: SDK.HostProfilesSlice } = {}
  const ModelsProbe = React.memo(() => { renders.models += 1; seen.models = SDK.useHostModels(); return null })
  const NodesProbe = React.memo(() => { renders.nodes += 1; seen.nodes = SDK.useHostNodes(); return null })
  const ProfilesProbe = React.memo(() => { renders.profiles += 1; seen.profiles = SDK.useHostProfiles(); return null })

  await withMountedRoot(withHost(reactive.port, e(ModelsProbe), e(NodesProbe), e(ProfilesProbe)), async () => {
    assert.deepEqual(renders, { models: 1, nodes: 1, profiles: 1 })
    assert.deepEqual([seen.models, seen.nodes, seen.profiles], [undefined, undefined, undefined])
    await actRender(() => {
      reactive.setConversationLive(7, { conversationId: 7, text: 'streaming', tools: [], updatedAt: 10 } as ConversationLive)
      reactive.setPluginDoc('p1/state', { ok: 2 }); reactive.setTheme('light'); reactive.setLocale('en')
    })
    assert.deepEqual(renders, { models: 1, nodes: 1, profiles: 1 })

    await actRender(() => { modelsCell.set(loading) })
    assert.ok(reactive.port.getModels?.() === loading)
    assert.deepEqual([seen.models === loading, seen.models?.defaultModel], [true, 'openai/gpt-4o'])
    await actRender(() => { modelsCell.set(loading) })
    assert.equal(renders.models, 2)
    await actRender(() => { modelsCell.set(loaded) })
    assert.deepEqual([renders.models, seen.models === loaded], [3, true])
    await actRender(() => { modelsCell.set(empty) })
    assert.deepEqual([seen.models === empty, seen.models?.models.length], [true, 0])

    const emptyNodes: SDK.HostNodesSlice = [], emptyProfiles: SDK.HostProfilesSlice = []
    await actRender(() => { nodesCell.set(emptyNodes) })
    assert.deepEqual([renders.nodes, renders.profiles, seen.nodes === emptyNodes], [2, 1, true])
    await actRender(() => { profilesCell.set(emptyProfiles) })
    assert.deepEqual([renders.nodes, renders.profiles, seen.profiles === emptyProfiles], [2, 2, true])
    await actRender(() => { nodesCell.set(emptyNodes); profilesCell.set(emptyProfiles) })
    assert.deepEqual([renders.nodes, renders.profiles], [2, 2])

    const twoNodes: SDK.HostNodesSlice = [localNode, gpuNode], twoProfiles: SDK.HostProfilesSlice = [assistantProfile, coderProfile]
    await actRender(() => { nodesCell.set(twoNodes) })
    assert.deepEqual([renders.nodes, seen.nodes === twoNodes], [3, true])
    await actRender(() => { profilesCell.set(twoProfiles) })
    assert.deepEqual([renders.profiles, seen.profiles === twoProfiles], [3, true])
  })
})

test('createPluginClientContext: actions, input, nav, workbench, docs, validation, and openWorkspaceFile', async () => {
  const { port, log } = createReactiveHostPort()
  const ctx = SDK.createPluginClientContext(port, 'p1', 7, {
    draft: '', attachments: [], sending: false, setDraft() {}, insertText() {}, submit: () => Promise.resolve(),
  })
  assert.deepEqual([ctx.pluginId, ctx.conversationId, ctx.theme, ctx.locale], ['p1', 7, 'dark', 'zh-CN'])
  assert.deepEqual([ctx.translate('plain'), ctx.translate({ en: 'Hi', 'zh-CN': '你好' }), ctx.translate({ en: 'Hi' })], ['plain', '你好', 'Hi'])
  assert.ok(ctx.composer !== undefined && ctx.closeScreen === undefined && ctx.openWorkspaceFile === undefined)

  await ctx.callAction('reload', { x: 1 })
  await ctx.callAction('reload', { x: 2 }, { pluginId: 'p2', conversationId: 9 })
  assert.deepEqual(log.actions, [{ pluginId: 'p1', actionId: 'reload', input: { x: 1 }, conversationId: 7 }, { pluginId: 'p2', actionId: 'reload', input: { x: 2 }, conversationId: 9 }])

  // intent:'query' is forwarded to the host port as an option (server decides read-only-ness); absent intent forwards no opts at all
  log.actions.length = 0
  await ctx.callAction('list', {}, { intent: 'query' })
  await ctx.callAction('list', {}, { pluginId: 'p2', intent: 'query' })
  assert.deepEqual(log.actions, [
    { pluginId: 'p1', actionId: 'list', input: {}, conversationId: 7, opts: { intent: 'query' } },
    { pluginId: 'p2', actionId: 'list', input: {}, conversationId: 7, opts: { intent: 'query' } },
  ])
  log.actions.length = 0
  await ctx.submitInput('hello', { whenBusy: 'followUp' })
  assert.deepEqual(log.inputs, [{ conversationId: 7, text: 'hello', whenBusy: 'followUp' }])

  ctx.openScreen('conversation:1'); ctx.openSplitScreen('screen:builtin:herdr/overview')
  const standbyOpts: SDK.OpenAgentStandbyOptions = {
    split: true, references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'topics/overview.md'), range: { startLine: 10, endLine: 25 }, expectedRevision: 'a'.repeat(64), label: 'Overview', hint: 'topics', icon: 'file-text' }],
    appendText: '[Overview](topics/overview.md)\n', dedupeToken: '(topics/overview.md)', nodeId: 'win-node-1', cwd: 'C:\\work\\repo',
  }
  assert.equal(ctx.openAgentStandby('  notes  ', standbyOpts), true)
  assert.deepEqual(log.targets, [{ target: 'conversation:1', split: undefined }, { target: 'screen:builtin:herdr/overview', split: true }])
  assert.deepEqual(log.standbyCalls, [{ profileId: 'notes', options: standbyOpts }])

  const navCalls: Array<{ op: 'open' | 'close'; target: string; options?: unknown }> = []
  const ctxWithTabNav = SDK.createPluginClientContext(
    { ...port, openTarget: (target, options) => { navCalls.push({ op: 'open', target, options }) }, closeTarget: (target, options) => { navCalls.push({ op: 'close', target, options }) } },
    'builtin:notes', undefined,
  )
  ctxWithTabNav.openScreen('screen:builtin:notes/library?path=a.md', { tabMode: 'preview', history: 'push' })
  ctxWithTabNav.closeScreen?.('screen:builtin:notes/library?path=a.md', { force: true })
  assert.deepEqual(navCalls, [
    { op: 'open', target: 'screen:builtin:notes/library?path=a.md', options: { tabMode: 'preview', history: 'push' } },
    { op: 'close', target: 'screen:builtin:notes/library?path=a.md', options: { force: true } },
  ])

  ctx.openConversationInSplit(3); ctx.openArtifact('art-1')
  ctx.openArtifact('art-2', { conversationId: 9 })
  assert.throws(() => ctx.openArtifact('invalid', { conversationId: 0 }), /positive integer/)
  ctx.openWorkbench('plugin:builtin:memory/main'); ctx.openWorkbench('tasks'); ctx.openWorkbench('artifacts'); ctx.closeWorkbench()
  ctx.notify('boom', 'error')
  await ctx.getPluginDoc('state'); await ctx.getPluginDoc('state', 'p2'); await ctx.getPluginSessionDoc('runs', { conversationId: 8 })
  assert.deepEqual([log.drawers, log.artifacts, log.workbench, log.notices, log.docs], [
    [3], [{ artifactId: 'art-1', conversationId: 7 }, { artifactId: 'art-2', conversationId: 9 }],
    [true, 'plugin:builtin:memory/main', true, 'plugin:p1/tasks', true, 'artifacts', false],
    [{ message: 'boom', tone: 'error', conversationId: 7 }],
    [{ pluginId: 'p1', docName: 'state' }, { pluginId: 'p2', docName: 'state' }, { pluginId: 'p1', docName: 'runs', conversationId: 8 }],
  ])

  const openCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> } | undefined> = []
  const wb = createReactiveHostPort({ overrides: { openWorkbench: (o) => { openCalls.push(o) } } })
  const wbCtx = SDK.createPluginClientContext(wb.port, 'builtin:workflow', 42)
  wbCtx.openWorkbench('tasks', { runId: 'wf_1', nodeId: 'n1' }); wbCtx.openWorkbench('files')
  wbCtx.openWorkbench('artifacts'); wbCtx.openWorkbench('plugin:builtin:swarm/groups', { groupId: 'g1' }); wbCtx.openWorkbench()
  assert.deepEqual([openCalls, wb.log.workbench], [[
    { tab: 'plugin:builtin:workflow/tasks', conversationId: 42, params: { runId: 'wf_1', nodeId: 'n1' } },
    { tab: 'plugin:builtin:workflow/files', conversationId: 42 }, { tab: 'artifacts', conversationId: 42 },
    { tab: 'plugin:builtin:swarm/groups', conversationId: 42, params: { groupId: 'g1' } }, { conversationId: 42 },
  ], []])

  const noConv = SDK.createPluginClientContext(createReactiveHostPort().port, 'p1', undefined)
  await assert.rejects(() => noConv.submitInput('x'), /submitInput has no target conversation/)
  noConv.openAgentStandby('   ')
  assert.throws(() => { void noConv.callAction('a', 1, { conversationId: 0 }) }, /must be a positive integer/)
  await assert.rejects(() => noConv.getPluginSessionDoc('runs'), /getPluginSessionDoc has no target conversation/)

  const opened: Array<{ conversationId: number; path: string; startLine?: number; endLine?: number }> = []
  const filePort = createReactiveHostPort({ overrides: { openWorkspaceFile: async (o) => { opened.push(o); return true } } }).port
  const fileCtx = SDK.createPluginClientContext(filePort, 'builtin:changes', 7)
  assert.equal(await fileCtx.openWorkspaceFile?.({ path: '  src/app.ts  ', startLine: 12 }), true)
  assert.equal(await fileCtx.openWorkspaceFile?.({ conversationId: 9, path: '/repo/a.ts', startLine: 3, endLine: 8 }), true)
  assert.deepEqual(opened, [{ conversationId: 7, path: 'src/app.ts', startLine: 12 }, { conversationId: 9, path: '/repo/a.ts', startLine: 3, endLine: 8 }])
  await assert.rejects(() => fileCtx.openWorkspaceFile!({ path: '   ' }), /openWorkspaceFile requires a non-empty path/)
  await assert.rejects(() => SDK.createPluginClientContext(filePort, 'builtin:changes', undefined).openWorkspaceFile!({ path: 'src/app.ts' }), /openWorkspaceFile has no target conversation/)
})

test('createPluginClientContext.fetchRoute: validates paths, delegates to port, returns Response', async () => {
  const routeCalls: Array<{ pluginId: string; path: string; init?: RequestInit }> = []
  const streamBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const { port } = createReactiveHostPort({
    overrides: {
      fetchPluginRoute: async (pluginId, path, init) => {
        routeCalls.push({ pluginId, path, init })
        return new Response(streamBytes, { status: 201, headers: { 'Content-Type': 'application/octet-stream', 'X-Route-Echo': path } })
      },
    },
  })
  const ctx = SDK.createPluginClientContext(port, 'builtin:demo', 7)
  const init: RequestInit = { method: 'POST', headers: { 'X-Test': '1' } }
  const res = await ctx.fetchRoute('/items/123?limit=20&next=../ok', init)
  assert.deepEqual([res.status, res.headers.get('X-Route-Echo'), new Uint8Array(await res.arrayBuffer())], [201, '/items/123?limit=20&next=../ok', streamBytes])
  assert.ok(routeCalls.length === 1 && routeCalls[0]!.pluginId === 'builtin:demo' && routeCalls[0]!.path === '/items/123?limit=20&next=../ok' && routeCalls[0]!.init === init)
  assert.equal((await ctx.fetchRoute('/files/dir%2Fsub.bin?download=1')).status, 201)
  assert.equal((await ctx.fetchRoute('/orgs/acme%2Fcorp/items/it-42')).status, 201)
  assert.equal(routeCalls.length, 3)

  for (const bad of [
    '', 'items', 'http://evil.example/items', '/', '/?a=1', '//evil.example/items', '/items//sub',
    '/items/', '/items\\sub', '/items#frag', '/items?a=1#frag', '/.', '/..', '/items/../secret',
    '/items/./sub', '/items/%2e%2e/secret', '/items/%2E/sub', '/%2e%2e%2fconfig',
    '/items/%2e%2e%2fsecret', '/items/%2e%2fsub', '/items/foo%2f..%2fbar', '/items/%5c/sub',
    '/items/%zz', '/items\nbad', '/foo%00bar', '/foo%0abar', '/foo%7fbar',
  ]) await assert.rejects(() => ctx.fetchRoute(bad), /fetchRoute path/, `invalid ${JSON.stringify(bad)}`)
  assert.equal(routeCalls.length, 3)
  await assert.rejects(() => SDK.createPluginClientContext(createReactiveHostPort().port, 'builtin:demo', 7).fetchRoute('/items'), /fetchRoute is unavailable: host port does not implement fetchPluginRoute/)
})

test('usePluginDocState & usePluginSessionDocState: loading / ready / error transitions and manual retry', async () => {
  const retriedPublic: Array<{ pluginId: string; docName: string }> = [], retriedSession: SDK.PluginSessionDocKey[] = []
  const sessionCell = createReactivePort<SDK.PluginSessionDocState>({ hasValue: false, deleted: false, connected: false })
  const reactive = createReactiveHostPort({
    pluginDocs: {},
    overrides: {
      hasPluginDoc: (docKey) => docKey === 'p1/ready' || reactive.port.getPluginDocValue(docKey) !== undefined,
      retryPluginDoc: (pluginId, docName) => {
        retriedPublic.push({ pluginId, docName }); reactive.setLoadError(`doc:${pluginId}/${docName}`, undefined)
        reactive.setPluginDoc(`${pluginId}/${docName}`, { recovered: true }); return Promise.resolve({ recovered: true })
      },
      subscribeSessionDoc: (_key, l) => sessionCell.subscribe(l), getSessionDocState: () => sessionCell.get(),
      retrySessionDoc: (key) => { retriedSession.push(key); sessionCell.set({ hasValue: true, deleted: false, connected: true, value: { seq: 9 } }) },
    },
  })
  let docState: SDK.PluginDocState<{ recovered?: boolean }> | undefined, docThin: { recovered?: boolean } | undefined
  let sessState: SDK.PluginDocState<{ seq?: number }> | undefined, sessThin: { seq?: number } | undefined, noConvState: SDK.PluginDocState<unknown> | undefined
  await withMountedRoot(withHost(reactive.port,
    withPluginCtx(SDK.createPluginClientContext(reactive.port, 'p1', 7), e(() => {
      docState = SDK.usePluginDocState('items'); docThin = SDK.usePluginDoc('items')
      sessState = SDK.usePluginSessionDocState('runs', 12); sessThin = SDK.usePluginSessionDoc('runs', { conversationId: 12 })
      return e('div', null, `${docState.status}:${sessState.status}`)
    })),
    withPluginCtx(SDK.createPluginClientContext(reactive.port, 'p1', undefined), e(() => { noConvState = SDK.usePluginSessionDocState('runs'); return null })),
  ), async () => {
    assert.deepEqual([docState?.status, docState?.data, docThin, sessState?.status, sessState?.data, sessThin, noConvState?.status, noConvState?.data],
      ['loading', undefined, undefined, 'loading', undefined, undefined, 'ready', undefined])
    await actRender(() => { reactive.setLoadError('doc:p1/items', 'HTTP 503'); sessionCell.set({ hasValue: false, deleted: false, connected: false, error: 'stream broken' }) })
    assert.deepEqual([docState?.status, docState?.error, sessState?.status, sessState?.error, sessThin], ['error', 'HTTP 503', 'error', 'stream broken', undefined])
    await actRender(() => { docState!.retry(); sessState!.retry() })
    assert.deepEqual([retriedPublic, retriedSession, docState?.status, docState?.data, docThin, sessState?.status, sessState?.data, sessThin],
      [[{ pluginId: 'p1', docName: 'items' }], [{ pluginId: 'p1', docName: 'runs', conversationId: 12 }], 'ready', { recovered: true }, { recovered: true }, 'ready', { seq: 9 }, { seq: 9 }])
  })
})

test('locale fallback/precedence and ToolCallDetails SSR + DOM localization/artifact contract', async () => {
  const fallbackCtx = SDK.createPluginClientContext(createReactiveHostPort({ locale: null, translate: null }).port, 'p1', 7)
  assert.deepEqual([fallbackCtx.locale, fallbackCtx.translate({ en: 'Hi', 'zh-CN': '你好' }), fallbackCtx.translate({ 'zh-CN': '你好' })], ['en', 'Hi', '你好'])

  const { port } = createReactiveHostPort()
  const seen: Array<{ locale: string; translated: string }> = []
  const Probe = () => { seen.push({ locale: String(SDK.usePluginLocale()), translated: SDK.usePluginTranslator()({ en: 'Hi', 'zh-CN': '你好' }) }); return null }
  await withMountedRoot(withHost(port, withPluginCtx(SDK.createPluginClientContext(port, 'p1', 7), e(Probe)), e(Probe)), () => {})
  await withMountedRoot(e(() => { seen.push({ locale: String(SDK.usePluginLocale()), translated: SDK.usePluginTranslator()('plain') }); return null }), () => {})
  assert.deepEqual(seen, [{ locale: 'zh-CN', translated: '你好' }, { locale: 'zh-CN', translated: '你好' }, { locale: 'en', translated: 'plain' }])

  const enCtx = SDK.createPluginClientContext(createReactiveHostPort({ locale: 'en' }).port, 'builtin:workflow', 7)
  const withArtifact = renderToString(withPluginCtx(enCtx, e(SDK.ToolCallDetails, { input: { cmd: 'ls' }, result: 'ok', artifactRef: 'art_42', defaultOpen: true })))
  assert.match(withArtifact, /<button[^>]*type="button"[^>]*class="btn btn-inline"[^>]*title="art_42"[^>]*><svg[^>]*>[\s\S]*<\/svg><span class="btn-label">Open full artifact<\/span><\/button>/)
  assert.doesNotMatch(withArtifact, /#art_42/)
  assert.doesNotMatch(renderToString(withPluginCtx(enCtx, e(SDK.ToolCallDetails, { input: { cmd: 'ls' }, result: 'ok', artifactRef: '' }))), /<button/)

  const reactive = createReactiveHostPort({ locale: 'zh-CN' })
  await withMountedRoot(withPlugin(reactive.port, 'p1', 7, e(SDK.ToolCallDetails, { input: { resume: 11 }, result: 'done text', artifactRef: 'art_full' })), async ({ host }) => {
    const details = host.querySelector<HTMLDetailsElement>('details.tool-call-details')!
    assert.deepEqual([details.open, details.querySelector('summary')?.textContent, details.querySelector('.trace-expanded-body')?.classList.contains('selectable')], [false, '调用详情', true])
    assert.deepEqual([...details.querySelectorAll('h3')].map((n) => n.textContent), ['输入', '输出'])
    assert.match(details.textContent!, /"resume": 11[\s\S]*done text/)
    const artifact = details.querySelector('button')!
    assert.deepEqual([artifact.textContent, artifact.title, artifact.classList.contains('btn-inline')], ['打开完整产物', 'art_full', true])
    await actClick(artifact)
    assert.deepEqual(reactive.log.artifacts, [{ artifactId: 'art_full', conversationId: 7 }])
    await actRender(() => reactive.setLocale('en'))
    assert.deepEqual([host.querySelector('summary')?.textContent, artifact.textContent, [...host.querySelectorAll('h3')].map((n) => n.textContent)], ['Call details', 'Open full artifact', ['Input', 'Output']])
  })
  await withMountedRoot(withPlugin(reactive.port, 'p1', 7, e(SDK.ToolCallDetails, { input: { prompt: 'hello' }, result: 'world', defaultOpen: true })), ({ host }) => {
    assert.equal(host.querySelector<HTMLDetailsElement>('details.tool-call-details')?.open, true)
  })
  await withMountedRoot(withPlugin(createReactiveHostPort().port, 'p1', 7, e(SDK.ToolCallDetails, { result: { ok: true }, artifactRef: '' })), ({ host }) => {
    const details = host.querySelector('details.tool-call-details')!
    assert.deepEqual([[...details.querySelectorAll('h3')].map((n) => n.textContent), details.querySelectorAll('button').length], [['输出'], 0])
    assert.match(details.textContent!, /"ok": true/)
  })
})

test('PluginSlot: short names, list/single/fallback/inline/className, missing owner, cycle & max depth 16', async () => {
  const [portEn, portZh] = [createReactiveHostPort({ locale: 'en' }).port, createReactiveHostPort({ locale: 'zh-CN' }).port]
  const tree = (name: string, extra: Record<string, unknown> = {}, fallback?: React.ReactNode, port = portEn) =>
    withPlugin(port, 'owner', undefined, e(SDK.PluginSlot, { name, ...extra, ...(fallback !== undefined ? { fallback } : {}) }))

  await withMountedRoot(tree('zone', { slotProps: { z: 1 } }), ({ host }) => {
    const badge = host.querySelector('[data-slot="p2/badge"]')
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.deepEqual([host.querySelectorAll('[data-slot]').length, badge?.getAttribute('data-label'), badge?.textContent, anchor.tagName, anchor.style.display], [2, 'Slot owner/zone/badge', '{"z":1}', 'DIV', 'contents'])
  })
  await withMountedRoot(tree('zone', { className: 'custom-slot' }), ({ host }) => {
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.deepEqual([anchor.classList.contains('custom-slot'), anchor.style.display], [true, ''])
  })
  await withMountedRoot(tree('zone', { inline: true }), ({ host }) => {
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.deepEqual([anchor.tagName, anchor.style.display], ['SPAN', 'contents'])
  })
  await withMountedRoot(tree('zone', { mode: 'single' }), ({ host }) => { assert.equal(host.querySelectorAll('[data-slot]').length, 1) })
  await withMountedRoot(tree('nope', {}, e('div', null, 'fallback-here')), ({ host }) => {
    assert.ok(host.textContent === 'fallback-here' && host.querySelector('[data-helmx-slot]') === null)
  })
  await withMountedRoot(withHost(portEn, e(SDK.PluginSlot, { name: 'zone' })), ({ host }) => { assert.match(host.textContent ?? '', /no host plugin context/) })
  await withMountedRoot(withHost(portZh, e(SDK.PluginSlot, { name: 'zone' })), ({ host }) => { assert.match(host.textContent ?? '', /缺少宿主插件上下文/) })
  await withMountedRoot(tree('a/b/c', {}, undefined, portZh), ({ host }) => { assert.match(host.textContent ?? '', /非法/) })

  const attachCycle = (port: SDK.PluginClientHostPort) => {
    port.slots = {
      collectItems: (q) => q === 'owner/loop' ? [{ pluginId: 'p2', contributionId: 'cycle', spec: { id: 'cycle', target: 'owner/loop', client: { module: 'cycle.tsx', export: 'Cycle' } } }] : [],
      renderItem: (item) => withPlugin(port, item.pluginId, undefined, e(SDK.PluginSlot, { name: 'owner/loop' })),
    }
    return port
  }
  await withMountedRoot(withPlugin(attachCycle(createReactiveHostPort({ locale: 'en' }).port), 'owner', undefined, e(SDK.PluginSlot, { name: 'loop' })), ({ host }) => { assert.match(host.textContent ?? '', /cycle detected/) })
  await withMountedRoot(withPlugin(attachCycle(createReactiveHostPort({ locale: 'zh-CN' }).port), 'owner', undefined, e(SDK.PluginSlot, { name: 'loop' })), ({ host }) => { assert.match(host.textContent ?? '', /循环引用/) })

  const nested = attachCycle(createReactiveHostPort({ locale: 'en' }).port)
  const rendered: Array<number | undefined> = []
  nested.slots.renderItem = (item, { conversationId }) => {
    rendered.push(conversationId)
    return withPlugin(nested, item.pluginId, conversationId === 1 ? 2 : 1, e(SDK.PluginSlot, { name: 'owner/loop' }))
  }
  await withMountedRoot(withPlugin(nested, 'owner', 1, e(SDK.PluginSlot, { name: 'loop' })), ({ host }) => {
    assert.deepEqual(rendered, [1, 2])
    assert.match(host.textContent ?? '', /cycle detected/)
  })

  const deepPort = createReactiveHostPort({ locale: 'en' }).port
  deepPort.slots = {
    collectItems: (q) => {
      const m = /^owner\/step-(\d+)$/.exec(q)
      return m ? [{ pluginId: `p-${m[1]}`, contributionId: `c-${m[1]}`, spec: { id: `c-${m[1]}`, target: q, client: { module: 's.tsx', export: 'S' } } }] : []
    },
    renderItem: (item) => withPlugin(deepPort, item.pluginId, undefined, e(SDK.PluginSlot, { name: `owner/step-${Number(/^p-(\d+)$/.exec(item.pluginId)![1]) + 1}` })),
  }
  await withMountedRoot(withPlugin(deepPort, 'owner', undefined, e(SDK.PluginSlot, { name: 'step-0' })), ({ host }) => { assert.match(host.textContent ?? '', /exceeded the maximum depth of 16/) })
})

test('MarkdownView / CodeBlockView forward host props & MarkdownText enforces strict URL filtering', async () => {
  const { port } = createReactiveHostPort()
  const html = renderToString(withHost(port, e('div', null,
    e(SDK.MarkdownView, { text: '# hi', workspaceBaseDir: 'docs/sub', className: 'custom-md-class', resolveImage: async () => null }),
    e(SDK.CodeBlockView, { code: 'let x = 1', language: 'ts' }))))
  for (const pat of [/data-md="host"/, /data-base-dir="docs\/sub"/, /data-has-resolve-image="true"/, /custom-md-class/, /# hi/, /data-code="host"/, /data-lang="ts"/]) assert.match(html, pat)
  const clicked: string[] = []
  await withMountedRoot(withHost(port, e(SDK.MarkdownView, { text: '# ref', onLinkClick: (href, ev) => { ev.preventDefault(); clicked.push(href) } })), async ({ host }) => {
    await actClick(host.querySelector('a'))
    assert.deepEqual(clicked, ['#custom-ref'])
  })

  const safeHtml = renderToString(e(SDK.MarkdownText, {
    text: [
      '[Ext](https://example.com/a)', '[Guide](docs/guide.md#L5)', '[Art](artifact:art-1)',
      '[File](file:///repo/README.md#L10)', '[Win](C:/repo/src/App.tsx#L10)', '[Js](javascript:alert(1))',
      '[Data](data:text/html,<script>alert(1)</script>)', '[Vbs](vbscript:msgbox(1))', '[Custom](custom:foo)',
    ].join(' '),
  }))
  const container = document.createElement('div')
  container.innerHTML = safeHtml
  const links = [...container.querySelectorAll('a[href]')]
  assert.deepEqual(links.map((link) => link.getAttribute('href')), ['https://example.com/a', 'docs/guide.md#L5'])
  assert.ok(links.every((link) => link.classList.contains('helmx-prose-link')))
  for (const bad of ['artifact:art-1', 'file:///repo/README.md#L10', 'C:/repo/src/App.tsx#L10', 'javascript:alert(1)', 'data:text/html', 'vbscript:msgbox(1)', 'custom:foo']) {
    assert.equal(safeHtml.includes(bad), false, `must not leak ${bad}`)
  }
})

test('useConversation: includeDetail & includeLive control auto-load, live subscription, and reload', async () => {
  const loadCalls: Array<{ id: number; force?: boolean }> = [], liveSubscriptions: number[] = []
  const summaryReloads: number[] = []
  const cachedDetail = makeDetail(8)
  const { port } = createReactiveHostPort({
    conversations: [makeSummary(7), makeSummary(8)], conversationDetails: { 8: cachedDetail },
    conversationLives: { 7: { conversationId: 7, status: 'working', text: 'streaming...' } as unknown as ConversationLive },
    pendingAsks: [{ id: 'ask-7', conversationId: 7 } as unknown as AskSpec],
    overrides: {
      loadConversationDetail: (id, force) => { loadCalls.push({ id, force }); return Promise.resolve(undefined) },
      reloadConversationSummary: id => { summaryReloads.push(id) },
      subscribeConversationLive: (id) => { liveSubscriptions.push(id); return () => {} },
    },
  })
  let view7!: SDK.ConversationHookResult, view8!: SDK.ConversationHookResult
  const Probe = ({ includeDetail, includeLive }: { includeDetail?: boolean; includeLive?: boolean }) => {
    view7 = SDK.useConversation(7, includeDetail === undefined && includeLive === undefined ? undefined : { includeDetail, includeLive })
    view8 = SDK.useConversation(8, { includeDetail: false, includeLive: false })
    return null
  }
  await withMountedRoot(withHost(port, e(Probe, { includeDetail: false, includeLive: false })), async ({ rerender }) => {
    assert.deepEqual([loadCalls, liveSubscriptions, view7.summary?.id, view7.detail, view7.live, view7.pendingAsks.length], [[], [], 7, undefined, undefined, 1])
    assert.ok(view8.detail === cachedDetail)
    await actRender(() => view7.reload())
    assert.deepEqual(summaryReloads, [7])
    assert.deepEqual(loadCalls, [])
    await rerender(withHost(port, e(Probe, { includeDetail: false, includeLive: true })))
    assert.deepEqual([liveSubscriptions, view7.live?.text], [[7], 'streaming...'])
    await rerender(withHost(port, e(Probe, {})))
    assert.deepEqual(loadCalls, [{ id: 7, force: undefined }])
    await actRender(() => view7.reload())
    assert.deepEqual(loadCalls, [{ id: 7, force: undefined }, { id: 7, force: true }])
  })
})

test('useSharedNowMs: SSR undefined, 20 consumers share interval, unmount clears, port.getServerNow & fallback', async () => {
  let ssrValue: number | undefined = 123
  assert.equal(renderToString(e(() => { ssrValue = SDK.useSharedNowMs(true, 25); return e('span', null, String(ssrValue)) })), '<span>undefined</span>')
  assert.equal(ssrValue, undefined)

  const [origSet, origClear] = [globalThis.setInterval, globalThis.clearInterval]
  let setCount = 0, clearCount = 0
  const activeTimers = new Set<unknown>()
  globalThis.setInterval = ((h: TimerHandler, t?: number, ...a: unknown[]) => { setCount += 1; const handle = origSet(h, t, ...a); activeTimers.add(handle); return handle }) as typeof setInterval
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => { if (activeTimers.delete(handle)) clearCount += 1; origClear(handle) }) as typeof clearInterval

  let mounted: Awaited<ReturnType<typeof mountDomRoot>> | undefined
  try {
    const latest = new Array<number | undefined>(20).fill(undefined)
    let fastValue: number | undefined
    const Card = ({ idx, active }: { idx: number; active: boolean }) => { latest[idx] = SDK.useSharedNowMs(active, 25); return null }
    const FastCard = ({ active }: { active: boolean }) => { fastValue = SDK.useSharedNowMs(active, 40); return null }
    const buildTree = (a20: boolean, aFast: boolean) => e('div', null, ...Array.from({ length: 20 }, (_, idx) => e(Card, { key: idx, idx, active: a20 })), e(FastCard, { active: aFast }))
    mounted = await mountDomRoot(buildTree(false, false))
    assert.deepEqual([setCount, activeTimers.size], [0, 0])
    assert.ok(latest.every((v) => v === undefined))
    await mounted.rerender(buildTree(true, true))
    assert.deepEqual([setCount, activeTimers.size], [2, 2])
    assert.ok(latest.every((v) => typeof v === 'number') && typeof fastValue === 'number')
    const initialSample = latest[0]!
    await flushMacrotask(70)
    assert.ok(latest[0]! > initialSample && latest.every((v) => v === latest[0]))
    await mounted.rerender(buildTree(false, true))
    assert.ok(latest.every((v) => v === undefined) && clearCount === 1 && activeTimers.size === 1)
    await mounted.unmount(); mounted = undefined
    assert.deepEqual([clearCount, activeTimers.size], [2, 0])
  } finally { if (mounted) await mounted.unmount(); globalThis.setInterval = origSet; globalThis.clearInterval = origClear }

  let fakeServerNow = 1_700_000_000_000, serverNowCalls = 0
  const basePort = createReactiveHostPort().port
  const portWithClock: SDK.PluginClientHostPort = {
    ...basePort,
    getServerNow() { assert.ok(this === portWithClock); serverNowCalls += 1; return fakeServerNow },
  }
  assert.equal(renderToString(withHost(portWithClock, e(() => e('span', null, String(SDK.useSharedNowMs(true, 20)))))), '<span>undefined</span>')
  assert.equal(serverNowCalls, 0)
  const seenA: Array<number | undefined> = [], seenB: Array<number | undefined> = []
  const Consumer = ({ bucket }: { bucket: Array<number | undefined> }) => { bucket.push(SDK.useSharedNowMs(true, 20)); return null }
  await withMountedRoot(withHost(portWithClock, e('div', null, e(Consumer, { bucket: seenA }), e(Consumer, { bucket: seenB }))), async () => {
    assert.deepEqual([seenA.at(-1), seenB.at(-1)], [1_700_000_000_000, 1_700_000_000_000])
    const callsAfterMount = serverNowCalls
    fakeServerNow = 1_700_000_005_000
    await flushMacrotask(45)
    assert.deepEqual([seenA.at(-1), seenB.at(-1)], [1_700_000_005_000, 1_700_000_005_000])
    assert.ok(serverNowCalls > callsAfterMount)
  })
  for (const broken of [() => { throw new Error('clock fault') }, () => Number.NaN, () => Number.POSITIVE_INFINITY]) {
    let observed: number | undefined
    const before = Date.now()
    await withMountedRoot(withHost({ ...basePort, getServerNow: broken }, e(() => { observed = SDK.useSharedNowMs(true, 50); return null })), () => {
      assert.ok(typeof observed === 'number' && observed >= before && observed <= Date.now())
    })
  }
})

test('usePluginConfig & fine-grained subscription isolation', async () => {
  const initialPlugins: PluginSummary[] = [
    makePluginSummary({ id: 'p1', name: 'P1', publicConfig: { slidingWindowMs: 1500, mode: 'auto' } }),
    makePluginSummary({ id: 'p2', name: 'P2' }),
  ]
  const cfgReactive = createReactiveHostPort({ plugins: initialPlugins })
  const p1Seen: Array<{ slidingWindowMs?: number; mode?: string; apiKey?: string }> = [], p2Seen: Array<Record<string, unknown>> = []
  const P1Probe = React.memo(() => { p1Seen.push(SDK.usePluginConfig()); return null })
  const P2Probe = React.memo(() => { p2Seen.push(SDK.usePluginConfig()); return null })
  await withMountedRoot(withHost(cfgReactive.port,
    withPluginCtx(SDK.createPluginClientContext(cfgReactive.port, 'p1', undefined), e(P1Probe)),
    withPluginCtx(SDK.createPluginClientContext(cfgReactive.port, 'p2', undefined), e(P2Probe)),
  ), async () => {
    assert.deepEqual([p1Seen.at(-1), p1Seen.at(-1)?.apiKey, p2Seen.at(-1)], [{ slidingWindowMs: 1500, mode: 'auto' }, undefined, {}])
    const [firstEmptyRef, p2Before] = [p2Seen.at(-1), p2Seen.length]
    await actRender(() => { cfgReactive.setPlugins([{ ...initialPlugins[0]!, publicConfig: { slidingWindowMs: 2500, mode: 'fast' } }, initialPlugins[1]!]) })
    assert.deepEqual(p1Seen.at(-1), { slidingWindowMs: 2500, mode: 'fast' })
    assert.ok(p2Seen.at(-1) === firstEmptyRef && p2Seen.length === p2Before)
  })
  assert.throws(() => renderToString(withHost(cfgReactive.port, e(() => { SDK.usePluginConfig(); return null }))), /usePluginContext/)

  const reactive = createReactiveHostPort({
    authenticated: false, theme: 'dark', locale: 'en', conversations: [makeSummary(1), makeSummary(2)],
    conversationDetails: { 1: makeDetail(1), 2: makeDetail(2) }, pluginDocs: { 'p1/state': { v: 1 }, 'p2/other': { v: 2 } },
  })
  const counts = { conv1: 0, conv2: 0, convsList: 0, plugins: 0, docP1: 0, docMissing: 0, locale: 0, pluginCtx: 0, slot: 0, copyBtn: 0 }
  let observedTheme: 'light' | 'dark' | undefined, observedLocale: SDK.HelmxLocale | undefined, observedConv1Text: string | undefined
  const probe = (k: keyof typeof counts, fn: () => React.ReactNode) => React.memo(() => { counts[k] += 1; return fn() })
  const probes = [
    probe('conv1', () => { observedConv1Text = SDK.useConversation(1).live?.text; return null }),
    probe('conv2', () => { void SDK.useConversation(2); return null }),
    probe('convsList', () => { void SDK.useConversationWorkingSet(); return null }),
    probe('plugins', () => { void SDK.usePlugins(); return null }),
    probe('docP1', () => { void SDK.usePluginDoc('state'); return null }),
    probe('docMissing', () => { void SDK.usePluginDoc('lazy'); return null }),
    probe('locale', () => { observedLocale = SDK.usePluginLocale(); return null }),
    probe('pluginCtx', () => { observedTheme = SDK.usePluginContext().theme; return null }),
    probe('slot', () => e(SDK.PluginSlot, { name: 'owner/zone', ownerPluginId: 'owner', conversationId: 1 })),
    probe('copyBtn', () => e(CopyButton, { text: 'hello' })),
  ]
  await withMountedRoot(withPlugin(reactive.port, 'p1', 1, ...probes.map((P, i) => e(P, { key: i }))), async () => {
    assert.deepEqual(reactive.log.docs, [])
    const base = { ...counts }
    for (let i = 1; i <= 10; i += 1) await actRender(() => { reactive.setConversationLive(1, { conversationId: 1, text: `tok-${i}`, tools: [], updatedAt: i } as ConversationLive) })
    assert.deepEqual([observedConv1Text, counts.conv1], ['tok-10', base.conv1 + 10])
    for (const k of ['conv2', 'convsList', 'plugins', 'docP1', 'locale', 'pluginCtx', 'slot', 'copyBtn'] as const) assert.equal(counts[k], base[k], `${k} isolated`)
    await actRender(() => reactive.setPluginDoc('p2/other', { v: 99 }))
    assert.equal(counts.docP1, base.docP1)
    await actRender(() => reactive.setTheme('light'))
    assert.deepEqual([observedTheme, counts.pluginCtx, counts.locale, counts.docP1], ['light', base.pluginCtx + 1, base.locale, base.docP1])
    await actRender(() => reactive.setLocale('zh-CN'))
    assert.deepEqual([observedLocale, counts.locale, counts.docP1], ['zh-CN', base.locale + 1, base.docP1])
    await actRender(() => reactive.setAuthenticated(true))
    assert.deepEqual(reactive.log.docs, [{ pluginId: 'p1', docName: 'lazy' }])
  })
})

test('useTimelineToolCalls: frozen empty fallback, sharded updates, dynamic switching, and summary boundary', async () => {
  const outsideSnaps: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = []
  const OutsideProbe = ({ toolName }: { toolName: string }) => { const calls = SDK.useTimelineToolCalls(toolName); outsideSnaps.push(calls); return e('div', { 'data-count': calls.length }, String(calls.length)) }
  assert.match(renderToString(e(OutsideProbe, { toolName: 'subagent' })), /data-count="0"/)
  assert.ok(outsideSnaps.length === 1 && outsideSnaps[0]!.length === 0 && Object.isFrozen(outsideSnaps[0]))
  await withMountedRoot(e(OutsideProbe, { toolName: 'subagent' }), async ({ host, rerender }) => {
    assert.equal(host.querySelector('[data-count="0"]')?.textContent, '0')
    await rerender(e(OutsideProbe, { toolName: 'bash' })); await rerender(e(OutsideProbe, { toolName: '' }))
    assert.ok(outsideSnaps.length >= 4 && outsideSnaps.every((s) => s === outsideSnaps[0]))
  })

  const metaSub1 = { runId: 'wf_1', status: 'running' }, metaBash1 = { exitCode: 0 }
  const sub1: SDK.TimelineToolCallSummary = { callId: 'c1', toolName: 'subagent', index: 0, status: 'running', input: { prompt: 'audit', resume: 11 }, presentationMeta: metaSub1 }
  const bash1Done: SDK.TimelineToolCallSummary = { callId: 'c2', toolName: 'bash', index: 1, status: 'done', input: { command: 'ls' }, presentationMeta: metaBash1 }
  const read1: SDK.TimelineToolCallSummary = { callId: 'c3', toolName: 'read', index: 2, status: 'done', input: { path: 'a.ts' } }
  const store = SDK.createTimelineToolCallsStore([sub1, { callId: 'c2', toolName: 'bash', index: 1, status: 'running', input: bash1Done.input }])
  let subRenders = 0, bashRenders = 0
  const subSnaps: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = [], bashSnaps: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = []
  const SubProbe = () => { subRenders += 1; subSnaps.push(SDK.useTimelineToolCalls('subagent')); return null }
  const BashProbe = () => { bashRenders += 1; bashSnaps.push(SDK.useTimelineToolCalls('bash')); return null }

  await withMountedRoot(e(SDK.TimelineToolCallsContext.Provider, { value: store }, e(SubProbe), e(BashProbe)), async () => {
    const initialSubRef = subSnaps[0]!
    assert.deepEqual([subRenders, bashRenders], [1, 1])
    assert.ok(initialSubRef.length === 1 && initialSubRef[0]!.callId === 'c1' && initialSubRef[0]!.index === 0 && Object.isFrozen(initialSubRef) && Object.isFrozen(initialSubRef[0]))
    await actRender(() => { assert.equal(store.update([sub1, bash1Done, read1]), true) })
    assert.deepEqual([subRenders, bashRenders], [1, 2])
    assert.ok(store.getSnapshot('subagent') === initialSubRef)
    assert.deepEqual([bashSnaps.at(-1)?.[0]?.status, bashSnaps.at(-1)?.[0]?.presentationMeta], ['done', metaBash1])
    await actRender(() => { assert.equal(store.update(new Map([['subagent', [sub1]], ['bash', [bash1Done]], ['read', [read1]]])), false) })
    assert.deepEqual([subRenders, bashRenders], [1, 2])
    await actRender(() => { store.update([sub1, bash1Done, { callId: 'c4', toolName: 'subagent', index: 2, status: 'done', presentationMeta: { runId: 'wf_2', status: 'done' } }]) })
    const nextSubRef = subSnaps.at(-1)!
    assert.ok(subRenders === 2 && bashRenders === 2 && nextSubRef.length === 2 && nextSubRef[0] === initialSubRef[0] && nextSubRef[1]!.callId === 'c4' && nextSubRef[1]!.index === 2)
    await actRender(() => { assert.equal(store.update([]), true) })
    assert.deepEqual([subRenders, bashRenders, subSnaps.at(-1), bashSnaps.at(-1)], [3, 3, [], []])
    await actRender(() => { assert.equal(store.update(new Map([['subagent', []]])), false) })
    assert.deepEqual([subRenders, bashRenders], [3, 3])
  })

  const swStore = SDK.createTimelineToolCallsStore([{ callId: 's1', toolName: 'subagent', index: 0, status: 'done' }, { callId: 'b1', toolName: 'bash', index: 1, status: 'running' }])
  let latest: ReadonlyArray<SDK.TimelineToolCallSummary> = [], swRenders = 0
  const SwitchProbe = ({ toolName }: { toolName: string }) => { swRenders += 1; latest = SDK.useTimelineToolCalls(toolName); return e('div', { 'data-ids': latest.map((c) => c.callId).join(',') }) }
  const swTree = (toolName: string) => e(SDK.TimelineToolCallsContext.Provider, { value: swStore }, e(SwitchProbe, { toolName }))
  assert.match(renderToString(swTree('subagent')), /data-ids="s1"/)
  swRenders = 0
  await withMountedRoot(swTree('subagent'), async ({ rerender }) => {
    assert.deepEqual(latest.map((c) => c.callId), ['s1'])
    await rerender(swTree('bash')); assert.deepEqual(latest.map((c) => c.callId), ['b1'])
    const beforeUnrelated = swRenders
    await actRender(() => { swStore.update([{ callId: 's1', toolName: 'subagent', index: 0, status: 'error' }, { callId: 'b1', toolName: 'bash', index: 1, status: 'running' }]) })
    assert.equal(swRenders, beforeUnrelated)
    await rerender(swTree('')); assert.deepEqual(latest, [])
    const whenEmpty = swRenders
    await actRender(() => { swStore.update([]) }); assert.equal(swRenders, whenEmpty)
  })

  const strictStore = SDK.createTimelineToolCallsStore([{ callId: 'keep-1', toolName: 'subagent', index: 0, status: 'done', presentationMeta: { runId: 'wf_keep' } }])
  let listenerCalls = 0
  const unsub = strictStore.subscribe('subagent', () => { listenerCalls += 1 })
  const unsubTemp = strictStore.subscribe('bash', () => {}); unsubTemp(); unsubTemp()
  try {
    const base = { callId: 'c1', toolName: 'subagent', index: 0, status: 'done' }
    for (const [label, input] of [
      ['bulky result', [{ ...base, result: 'huge output' }]], ['bulky resultText', [{ ...base, resultText: 'huge' }]],
      ['bulky resultTruncation', [{ ...base, resultTruncation: { truncated: true } }]], ['bulky structuredOutput', [{ ...base, structuredOutput: { ok: true } }]],
      ['empty callId', [{ ...base, callId: '' }]], ['empty toolName', [{ ...base, toolName: '' }]],
      ['negative index', [{ ...base, index: -1 }]], ['non-integer index', [{ ...base, index: 1.5 }]],
      ['invalid status', [{ ...base, status: 'unknown' }]], ['array presentationMeta', [{ ...base, presentationMeta: ['bad'] }]],
      ['null presentationMeta', [{ ...base, presentationMeta: null }]], ['mismatched map shard key', new Map([['bash', [base]]])],
    ] as Array<[string, unknown]>) assert.throws(() => strictStore.update(input as SDK.TimelineToolCallsInput), TypeError, label)
    assert.equal(listenerCalls, 0)
    assert.ok(strictStore.getSnapshot('subagent').length === 1 && strictStore.getSnapshot('subagent')[0]!.callId === 'keep-1')

    strictStore.update([{ callId: 'c-clean', toolName: 'subagent', index: 0, status: 'done', extraLeak: 'ignored' } as unknown as SDK.TimelineToolCallSummary])
    const stored = strictStore.getSnapshot('subagent')[0]! as unknown as Record<string, unknown>
    assert.deepEqual(Object.keys(stored).sort(), ['callId', 'index', 'status', 'toolName'])
    assert.ok(!('extraLeak' in stored))
    assert.equal(listenerCalls, 1)
    for (const protoTool of ['__proto__', 'constructor', 'toString']) {
      assert.deepEqual(strictStore.getSnapshot(protoTool), [])
      strictStore.update([{ callId: `id-${protoTool}`, toolName: protoTool, index: 0, status: 'done' }])
      assert.equal(strictStore.getSnapshot(protoTool)[0]!.toolName, protoTool)
    }
  } finally { unsub() }
})

test('composer command registry & useComposerCommand: LIFO stacking, yield, fresh closure, cleanup', async () => {
  const registry = SDK.createComposerCommandRegistry()
  let listenerCalls = 0
  const unsub = registry.subscribe(() => { listenerCalls += 1 })
  const unsubNoop = registry.subscribe(() => {}); unsubNoop(); unsubNoop()
  try {
    assert.ok(registry.getVersion() === 0 && !registry.has('builtin:plan', 'toggle-plan'))
    assert.deepEqual(registry.invoke('builtin:plan', 'toggle-plan'), { handled: false })
    registry.register('', 'toggle-plan', () => {})()
    assert.equal(registry.getVersion(), 0)

    const calls: string[] = []
    const rel1 = registry.register('builtin:plan', 'toggle-plan', () => { calls.push('first') })
    assert.equal(listenerCalls, 1)
    assert.ok(registry.getVersion() === 1 && registry.has('builtin:plan', 'toggle-plan'))
    const rel2 = registry.register('builtin:plan', 'toggle-plan', () => { calls.push('second') })
    assert.equal(listenerCalls, 1)
    assert.ok(registry.getVersion() === 1 && registry.invoke('builtin:plan', 'toggle-plan').handled)
    assert.deepEqual(calls, ['second'])
    rel2(); rel2()
    assert.ok(registry.getVersion() === 1 && registry.has('builtin:plan', 'toggle-plan') && registry.invoke('builtin:plan', 'toggle-plan').handled)
    assert.deepEqual(calls, ['second', 'first'])
    rel1()
    assert.equal(listenerCalls, 2)
    assert.ok(registry.getVersion() === 2 && !registry.has('builtin:plan', 'toggle-plan'))
    assert.deepEqual(registry.invoke('builtin:plan', 'toggle-plan'), { handled: false })

    const relYield = registry.register('builtin:btw', 'btw', (meta) => {
      if ((meta?.args?.trim() ?? '') === '') return false
      calls.push(`btw:${meta?.args}`); return true
    })
    assert.deepEqual(registry.invoke('builtin:btw', 'btw', { source: 'menu' }), { handled: false })
    assert.deepEqual(registry.invoke('builtin:btw', 'btw', { args: 'why?', source: 'slash' }), { handled: true, result: undefined })
    assert.equal(calls.at(-1), 'btw:why?')
    relYield()
  } finally { unsub() }

  const ctx = SDK.createPluginClientContext(createReactiveHostPort().port, 'builtin:plan', 7)
  const hookReg = SDK.createComposerCommandRegistry(), observed: string[] = []
  const Probe = ({ label, enabled = true }: { label: string; enabled?: boolean }) => {
    SDK.useComposerCommand('toggle-plan', enabled ? () => { observed.push(label) } : undefined)
    return null
  }
  const wrap = (label: string, enabled = true) =>
    e(SDK.ComposerCommandContext.Provider, { value: hookReg }, withPluginCtx(ctx, e(Probe, { label, enabled })))
  const mounted = await mountDomRoot(e(Probe, { label: 'bare' }))
  try {
    assert.equal(hookReg.getVersion(), 0)
    await mounted.rerender(wrap('v1'))
    assert.ok(hookReg.getVersion() === 1 && hookReg.has('builtin:plan', 'toggle-plan'))
    hookReg.invoke('builtin:plan', 'toggle-plan'); assert.deepEqual(observed, ['v1'])
    await mounted.rerender(wrap('v2'))
    assert.equal(hookReg.getVersion(), 1)
    hookReg.invoke('builtin:plan', 'toggle-plan'); assert.deepEqual(observed, ['v1', 'v2'])
    await mounted.rerender(wrap('v3', false))
    assert.ok(hookReg.getVersion() === 2 && !hookReg.has('builtin:plan', 'toggle-plan'))
    await mounted.rerender(wrap('v4', true))
    assert.ok(hookReg.getVersion() === 3 && hookReg.has('builtin:plan', 'toggle-plan'))
  } finally { await mounted.unmount() }
  assert.ok(hookReg.getVersion() === 4 && !hookReg.has('builtin:plan', 'toggle-plan'))
})

test('useWorkbenchNavigation binds the plugin and conversation once and works with minimal test hosts', async () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('useWorkbenchNavigation'))
  const calls: string[] = []
  const state = createReactivePort<SDK.WorkbenchNavigation>({
    active: false, canCompare: true,
    openIfEmpty: () => { calls.push('open'); return true }, toggle: () => { calls.push('toggle') },
  })
  let subscriptions = 0
  const { port } = createReactiveHostPort({ overrides: {
    workbenchNavigation: ({ tab, conversationId }) => {
      assert.equal(tab, 'plugin:p1/board')
      assert.equal(conversationId, 7)
      return { getSnapshot: state.get, subscribe: listener => { subscriptions++; return state.subscribe(listener) } }
    },
  } })
  let observed!: SDK.WorkbenchNavigation
  function Probe() { observed = SDK.useWorkbenchNavigation('board'); return null }
  await withMountedRoot(withPlugin(port, 'p1', 7, e(Probe)), async () => {
    const before = observed
    assert.ok(observed.openIfEmpty())
    await actRender(() => { state.set({ ...before, active: true }) })
    assert.ok(observed.active && observed.canCompare && observed.toggle === before.toggle)
    observed.toggle()
    assert.equal(subscriptions, 1)
  })
  assert.equal(state.listenerCount, 0)
  await withMountedRoot(withPlugin(makeStubHostPort(), 'p1', 7, e(Probe)), () => {
    assert.ok(!observed.active && !observed.canCompare && !observed.openIfEmpty())
    observed.toggle()
  })
  assert.deepEqual(calls, ['open', 'toggle'])
})

test('conversation links share the panel selector without requiring a panel, and recheck it on invocation', async () => {
  const state = createReactivePort<SDK.WorkbenchNavigation>({ active: false, canCompare: true, openIfEmpty: () => false, toggle() {} })
  const { port, log } = createReactiveHostPort({ overrides: {
    workbenchNavigation: source => {
      assert.equal(source.pluginId, 'p1')
      assert.equal(source.tab, undefined)
      return { subscribe: state.subscribe, getSnapshot: state.get }
    },
  } })
  let link!: ReturnType<typeof SDK.useConversationLink>
  let compare!: boolean
  function Probe() {
    link = SDK.useConversationLink()
    compare = SDK.useConversationComparison()
    return null
  }
  const target = 'conversation:3?entry=19'
  await withMountedRoot(withPlugin(port, 'p1', undefined, e(Probe)), async () => {
    assert.ok(compare)
    const saved = link
    saved(target)
    await actRender(() => { state.set({ ...state.get(), canCompare: false }) })
    assert.ok(!compare)
    saved(target)
  })
  assert.equal(state.listenerCount, 0)
  await withMountedRoot(withPlugin({ ...port, workbenchNavigation: undefined }, 'p1', 7, e(Probe)), () => {
    assert.ok(!compare)
    link(target)
  })
  assert.deepEqual(log.targets, [{ target, split: true }, { target, split: undefined }, { target, split: undefined }])
})
