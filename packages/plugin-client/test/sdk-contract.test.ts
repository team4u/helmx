import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  PLUGIN_CLIENT_SHARED_EXPORTS,
  UI_SHARED_EXPORTS,
  resolveLocalizedText,
  type AskSpec,
  type ConversationDetail,
  type ConversationLive,
  type ConversationSummary,
  type NodeInfo,
  type PluginSummary,
  type Profile,
  type ScreenSpec,
  type UsePluginsResult,
} from '@helmx/protocol'
import { CopyButton } from '@helmx/ui'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import {
  actClick,
  actRender,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

// ---------------------------------------------------------------------------
// 1. Bidirectional export-list locking
// ---------------------------------------------------------------------------

test('every symbol in PLUGIN_CLIENT_SHARED_EXPORTS exists and zero @helmx/ui primitives are re-exported', () => {
  const exported = new Set(Object.keys(SDK))
  const uiSet = new Set<string>(UI_SHARED_EXPORTS)
  for (const name of PLUGIN_CLIENT_SHARED_EXPORTS) {
    assert.ok(exported.has(name), `missing manifest symbol ${name}`)
    assert.ok((SDK as Record<string, unknown>)[name] !== undefined, `symbol ${name} must not be undefined`)
    assert.equal(uiSet.has(name), false, `overlap with UI_SHARED_EXPORTS (${name})`)
  }
  const forbidden = [
    'Button', 'IconButton', 'Badge', 'Kbd', 'Stack', 'Input', 'Textarea', 'Field',
    'Card', 'SelectCard', 'CardGrid', 'List', 'ListRow', 'MonoId', 'SearchBox',
    'EmptyState', 'LoadingState', 'Screen', 'ScreenSection', 'ScreenToolbar',
    'DataTable', 'KvGrid', 'DetailDrawer', 'DockTray', 'Dialog', 'ModalDialog',
    'Popover', 'Tooltip', 'DropdownMenu', 'AlertDialog', 'ConfirmDialog',
    'Switch', 'Checkbox', 'Select', 'MultiSelect', 'Tabs', 'SegmentedControl',
    'StatusLight', 'Callout', 'ViewBoundary', 'CopyButton', 'copyToClipboard',
    'HelmxIcon', 'ScreenHostContext', 'useScreenHost', 'formatTime', 'formatDurationMs',
  ]
  for (const name of forbidden) assert.equal(exported.has(name), false, `must not re-export @helmx/ui ${name}`)
})

test('default-chain model helper is in the SDK export manifest and shared by component and pure entries', () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('resolveDefaultChainThinkingLevel'))
  assert.equal(typeof SDK.resolveDefaultChainThinkingLevel, 'function')
  assert.ok(SDK.resolveDefaultChainThinkingLevel === PureSDK.resolveDefaultChainThinkingLevel)
})

test('host-facing symbols (port / context / factory / explicit-addressing hooks) are really exported', () => {
  for (const name of [
    'PluginClientHostContext', 'usePluginClientHost', 'PluginClientContext', 'usePluginContext',
    'createPluginClientContext', 'resolveWorkbenchPanelTabId', 'usePluginDocValue', 'usePluginDocValueState',
    'usePluginSessionDocDiagnostics', 'usePluginSessionDocValue', 'ToolActivityContext', 'useToolActivity',
    'TimelineToolCallsContext', 'createTimelineToolCallsStore', 'useTimelineToolCalls',
    'ComposerCommandContext', 'createComposerCommandRegistry', 'useComposerCommand', 'ScreenParamsContext',
  ] as const) {
    assert.ok(name in SDK && (SDK as Record<string, unknown>)[name] !== undefined, `${name} must be exported`)
  }
})

// ---------------------------------------------------------------------------
// Test port & provider helpers
// ---------------------------------------------------------------------------

interface PortLog {
  actions: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }>
  inputs: Array<{ conversationId: number; text: string; origin: string; whenBusy?: string }>
  targets: Array<{ target: string; split?: boolean }>
  standbyCalls?: Array<{ profileId: string; options?: SDK.OpenAgentStandbyOptions }>
  drawers: number[]
  artifacts: Array<{ artifactId: string; conversationId?: number }>
  workbench: Array<boolean | string>
  notices: Array<{ message: string; tone: string; conversationId?: number }>
  docs: Array<{ pluginId: string; docName: string; conversationId?: number }>
}

interface PortStateInit {
  authenticated?: boolean
  theme?: 'light' | 'dark'
  locale?: SDK.HelmxLocale | null
  translate?: SDK.LocaleTranslator | null
  conversations?: ConversationSummary[]
  conversationDetails?: Record<number, ConversationDetail>
  conversationLives?: Record<number, ConversationLive>
  pendingAsks?: AskSpec[]
  loadErrors?: Record<string, string>
  plugins?: PluginSummary[]
  screens?: Array<{ pluginId: string; spec: ScreenSpec }>
  pluginDocs?: Record<string, unknown>
  overrides?: Partial<SDK.PluginClientHostPort>
}

interface ReactiveTestPort {
  port: SDK.PluginClientHostPort
  setAuthenticated: (next: boolean) => void
  setTheme: (next: 'light' | 'dark') => void
  setLocale: (next: SDK.HelmxLocale) => void
  setConversations: (next: ConversationSummary[]) => void
  setConversationDetail: (id: number, next: ConversationDetail | undefined) => void
  setConversationLive: (id: number, next: ConversationLive | undefined) => void
  setPendingAsks: (next: AskSpec[]) => void
  setLoadError: (key: string, next: string | undefined) => void
  setPlugins: (next: PluginSummary[], nextScreens?: Array<{ pluginId: string; spec: ScreenSpec }>) => void
  setPluginDoc: (docKey: string, next: unknown) => void
}

const makePortLog = (): PortLog => ({
  actions: [], inputs: [], targets: [], drawers: [], artifacts: [], workbench: [], notices: [], docs: [],
})

const makeSummary = (id: number, title = `c${id}`): ConversationSummary =>
  ({ id, title, tags: [], profileId: 'p' }) as unknown as ConversationSummary

const makeDetail = (id: number): ConversationDetail =>
  ({ id, entries: [] }) as unknown as ConversationDetail

const EMPTY_TEST_ASKS: AskSpec[] = Object.freeze([]) as unknown as AskSpec[]

const withHost = (port: SDK.PluginClientHostPort, ...children: React.ReactNode[]) =>
  e(SDK.PluginClientHostContext.Provider, { value: port }, ...children)

const withPlugin = (
  port: SDK.PluginClientHostPort,
  pluginId: string,
  conversationId: number | undefined,
  ...children: React.ReactNode[]
) =>
  withHost(
    port,
    e(
      SDK.PluginClientContext.Provider,
      { value: SDK.createPluginClientContext(port, pluginId, conversationId) },
      ...children,
    ),
  )

function createReactivePort(log: PortLog, init: PortStateInit = {}): ReactiveTestPort {
  let authenticated = init.authenticated ?? true
  let theme: 'light' | 'dark' = init.theme ?? 'dark'
  let locale: SDK.HelmxLocale | undefined = init.locale === null ? undefined : (init.locale ?? 'zh-CN')
  let conversations = init.conversations ?? [makeSummary(7)]
  const details: Record<number, ConversationDetail | undefined> = { ...(init.conversationDetails ?? {}) }
  const lives: Record<number, ConversationLive | undefined> = { ...(init.conversationLives ?? {}) }
  let pendingAsks: AskSpec[] = init.pendingAsks ?? []
  const pendingAsksByConv = new Map<number, AskSpec[]>()
  const rebuildPendingAsks = () => {
    const grouped = new Map<number, AskSpec[]>()
    for (const ask of pendingAsks) {
      const list = grouped.get(ask.conversationId)
      if (list) list.push(ask)
      else grouped.set(ask.conversationId, [ask])
    }
    const touched = new Set<number>([...pendingAsksByConv.keys(), ...grouped.keys()])
    pendingAsksByConv.clear()
    for (const [id, list] of grouped) pendingAsksByConv.set(id, list)
    return touched
  }
  rebuildPendingAsks()

  const loadErrors: Record<string, string | undefined> = { ...(init.loadErrors ?? {}) }
  let pluginsSnapshot: UsePluginsResult = { plugins: init.plugins ?? [], screens: init.screens ?? [] }
  const pluginDocs: Record<string, unknown> = { ...(init.pluginDocs ?? { 'p1/state': { ok: 1 } }) }

  const authL = new Set<() => void>()
  const prefsL = new Set<() => void>()
  const convsL = new Set<() => void>()
  const pluginsL = new Set<() => void>()
  const summaryL = new Map<number, Set<() => void>>()
  const detailL = new Map<number, Set<() => void>>()
  const liveL = new Map<number, Set<() => void>>()
  const askL = new Map<number, Set<() => void>>()
  const errL = new Map<string, Set<() => void>>()
  const docL = new Map<string, Set<() => void>>()

  const subSet = (set: Set<() => void>) => (l: () => void) => {
    set.add(l)
    return () => set.delete(l)
  }
  const subKey = <K>(map: Map<K, Set<() => void>>, key: K, l: () => void) => {
    let set = map.get(key)
    if (!set) map.set(key, (set = new Set()))
    set.add(l)
    return () => {
      const cur = map.get(key)
      if (!cur) return
      cur.delete(l)
      if (cur.size === 0) map.delete(key)
    }
  }
  const notifySet = (set: Set<() => void>) => { for (const fn of [...set]) fn() }
  const notifyKey = <K>(map: Map<K, Set<() => void>>, key: K) => {
    const set = map.get(key)
    if (set) notifySet(set)
  }

  const slotRender = (
    item: SDK.PluginSlotPortItem,
    options: { slotProps?: Record<string, unknown>; label: string },
  ): React.ReactNode =>
    e(
      'div',
      { 'data-slot': `${item.pluginId}/${item.contributionId}`, 'data-label': options.label },
      JSON.stringify(options.slotProps ?? null),
    )

  const port: SDK.PluginClientHostPort = {
    getAuthenticated: () => authenticated,
    subscribeAuthenticated: subSet(authL),
    getTheme: () => theme,
    ...(init.locale === null ? {} : { getLocale: () => locale ?? 'en' }),
    ...(init.translate === null
      ? {}
      : { getTranslate: () => init.translate ?? ((text) => resolveLocalizedText(text, locale ?? 'en')) }),
    subscribePrefs: subSet(prefsL),
    getConversations: () => conversations,
    subscribeConversations: subSet(convsL),
    getConversationSummary: (id) => conversations.find((c) => c.id === id),
    subscribeConversationSummary: (id, l) => subKey(summaryL, id, l),
    getConversationDetail: (id) => details[id],
    subscribeConversationDetail: (id, l) => subKey(detailL, id, l),
    getConversationLive: (id) => lives[id],
    subscribeConversationLive: (id, l) => subKey(liveL, id, l),
    getConversationPendingAsks: (id) => pendingAsksByConv.get(id) ?? EMPTY_TEST_ASKS,
    subscribeConversationPendingAsks: (id, l) => subKey(askL, id, l),
    getLoadError: (key) => loadErrors[key],
    subscribeLoadError: (key, l) => subKey(errL, key, l),
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: subSet(pluginsL),
    getPluginDocValue: (docKey) => (Object.hasOwn(pluginDocs, docKey) ? pluginDocs[docKey] : undefined),
    subscribePluginDoc: (docKey, l) => subKey(docL, docKey, l),
    ensurePluginDoc: (pluginId, docName) => {
      log.docs.push({ pluginId, docName })
      return Promise.resolve({ ok: 1 })
    },
    getPluginSessionDoc: (pluginId, docName, conversationId) => {
      log.docs.push({ pluginId, docName, conversationId })
      return Promise.resolve({ session: true })
    },
    subscribeSessionDoc: () => () => {},
    getSessionDocState: (key) => ({
      hasValue: true,
      deleted: false,
      connected: true,
      value: { key: `${key.pluginId}/${key.docName}/${key.conversationId}` },
    }),
    invokePluginAction: (pluginId, actionId, input, conversationId) => {
      log.actions.push({ pluginId, actionId, input, conversationId })
      return Promise.resolve({ done: true })
    },
    submitConversationInput: (conversationId, input) => {
      log.inputs.push({ conversationId, ...input, origin: input.origin, whenBusy: input.whenBusy })
      return Promise.resolve()
    },
    openTarget: (target, options) => { log.targets.push({ target, split: options?.split }) },
    openAgentStandby: (profileId, options) => {
      log.standbyCalls ??= []
      log.standbyCalls.push({ profileId, ...(options !== undefined ? { options } : {}) })
    },
    openConversationDrawer: (conversationId) => { log.drawers.push(conversationId) },
    openArtifactPreview: (artifactId, conversationId) => { log.artifacts.push({ artifactId, conversationId }) },
    setWorkbenchOpen: (open) => { log.workbench.push(open) },
    setWorkbenchTab: (tab) => { log.workbench.push(tab) },
    notify: (message, tone, conversationId) => { log.notices.push({ message, tone, conversationId }) },
    loadConversationDetail: () => Promise.resolve(undefined),
    slots: {
      collectItems: (q) =>
        q === 'owner/zone'
          ? [
              {
                pluginId: 'p2',
                contributionId: 'badge',
                spec: { id: 'badge', target: 'owner/zone', client: { module: 'badge.tsx', export: 'Badge' } },
              },
              {
                pluginId: 'p3',
                contributionId: 'extra',
                spec: { id: 'extra', target: 'owner/zone', client: { module: 'extra.tsx', export: 'Extra' } },
              },
            ]
          : [],
      renderItem: slotRender,
    },
    markdown: {
      view: ({ text, workspaceBaseDir, className, onLinkClick, resolveImage }) =>
        e(
          'div',
          {
            'data-md': 'host',
            'data-base-dir': workspaceBaseDir ?? '',
            'data-has-resolve-image': resolveImage !== undefined ? 'true' : 'false',
            className,
          },
          onLinkClick
            ? e(
                'a',
                {
                  href: '#custom-ref',
                  onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => onLinkClick('#custom-ref', ev),
                },
                text,
              )
            : text,
        ),
      codeBlock: ({ code, language }) => e('pre', { 'data-code': 'host', 'data-lang': language }, code),
    },
    ...(init.overrides ?? {}),
  }

  return {
    port,
    setAuthenticated: (next) => { authenticated = next; notifySet(authL) },
    setTheme: (next) => { theme = next; notifySet(prefsL) },
    setLocale: (next) => { locale = next; notifySet(prefsL) },
    setConversations: (next) => {
      const prevIds = new Set(conversations.map((c) => c.id))
      conversations = next
      notifySet(convsL)
      for (const id of new Set([...prevIds, ...next.map((c) => c.id)])) notifyKey(summaryL, id)
    },
    setConversationDetail: (id, next) => { details[id] = next; notifyKey(detailL, id) },
    setConversationLive: (id, next) => { lives[id] = next; notifyKey(liveL, id) },
    setPendingAsks: (next) => {
      pendingAsks = next
      for (const id of rebuildPendingAsks()) notifyKey(askL, id)
    },
    setLoadError: (key, next) => { loadErrors[key] = next; notifyKey(errL, key) },
    setPlugins: (next, nextScreens) => {
      pluginsSnapshot = { plugins: next, screens: nextScreens ?? pluginsSnapshot.screens }
      notifySet(pluginsL)
    },
    setPluginDoc: (docKey, next) => {
      if (next === undefined) delete pluginDocs[docKey]
      else pluginDocs[docKey] = next
      notifyKey(docL, docKey)
    },
  }
}

const makePort = (log: PortLog, init: PortStateInit = {}): SDK.PluginClientHostPort =>
  createReactivePort(log, init).port

// ---------------------------------------------------------------------------
// 2. Hooks fetch through the port; missing port throws explicitly
// ---------------------------------------------------------------------------

test('usePluginDoc / useConversations / usePlugins fetch through the port', async () => {
  const port = makePort(makePortLog())
  let docValue: unknown = 'unset'
  let conversations: unknown[] | undefined
  let screens: unknown[] | undefined
  function Probe(): React.ReactNode {
    docValue = SDK.usePluginDoc('state', 'p1')
    conversations = SDK.useConversations()
    screens = SDK.usePlugins().screens
    return e('div', null, 'probe')
  }
  await withMountedRoot(withPlugin(port, 'p1', 7, e(Probe)), () => {
    assert.deepEqual(docValue, { ok: 1 })
    assert.equal(conversations?.length, 1)
    assert.deepEqual(screens, [])
  })
})

test('useScreenParams: null outside provided scope; inside forwards params, isSplit, and setParams', async () => {
  const writes: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
  const scope: SDK.ScreenParamsScope = {
    params: { view: 'main', tab: 'all' },
    isSplit: true,
    setParams: (patch, options) => { writes.push({ patch, options }) },
  }
  let outside: SDK.ScreenParamsScope | null | undefined
  let inside: SDK.ScreenParamsScope | null | undefined
  const OutsideProbe = () => {
    outside = SDK.useScreenParams()
    return e('div', null, 'outside')
  }
  const InsideProbe = () => {
    inside = SDK.useScreenParams()
    return e('div', null, 'inside')
  }

  await withMountedRoot(e(OutsideProbe), () => {
    assert.equal(outside, null)
  })
  await withMountedRoot(e(SDK.ScreenParamsContext.Provider, { value: scope }, e(InsideProbe)), async () => {
    assert.equal(inside, scope)
    assert.deepEqual(inside?.params, { view: 'main', tab: 'all' })
    assert.equal(inside?.isSplit, true)
    await actRender(() => { inside?.setParams({ view: undefined, tab: 'pinned' }, { push: true }) })
    assert.deepEqual(writes, [{ patch: { view: undefined, tab: 'pinned' }, options: { push: true } }])
  })
})

test('useHostModels: throws explicitly without host context; absent capability reports undefined', async () => {
  assert.throws(
    () =>
      renderToString(
        e(() => {
          void SDK.useHostModels()
          return null
        }),
      ),
    /usePluginClientHost must be called inside <PluginClientHostContext\.Provider>/,
  )
  const seen: { slice?: SDK.HostModelsSlice } = {}
  const AbsentProbe = () => {
    seen.slice = SDK.useHostModels()
    return null
  }
  await withMountedRoot(withHost(makePort(makePortLog()), e(AbsentProbe)), () => {
    assert.ok(seen.slice === undefined)
  })
})

test('useHostModels: catalog revisions re-render exactly once; three-state semantics honest', async () => {
  const entries: ReadonlyArray<SDK.HostModelEntry> = [
    { id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off', 'high'] },
    {
      id: 'anthropic/claude',
      provider: 'anthropic',
      modelId: 'claude',
      available: false,
      disabled: true,
      label: 'Claude',
      thinkingLevels: ['off'],
    },
  ]
  const loading: SDK.HostModelsSlice = { models: entries, defaultModel: 'openai/gpt-4o' }
  const loaded: SDK.HostModelsSlice = {
    models: [...entries],
    defaultModel: 'openai/gpt-4o',
    defaultThinkingLevel: 'off',
  }
  const empty: SDK.HostModelsSlice = { models: [] }
  let current: SDK.HostModelsSlice | undefined
  const listeners = new Set<() => void>()
  const emit = () => actRender(() => { for (const l of [...listeners]) l() })
  const port = makePort(makePortLog(), {
    overrides: {
      getModels: () => current,
      subscribeModels: (l) => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
    },
  })
  let renders = 0
  const seen: { slice?: SDK.HostModelsSlice } = {}
  const Probe = React.memo(() => {
    renders += 1
    seen.slice = SDK.useHostModels()
    return null
  })

  await withMountedRoot(withHost(port, e(Probe)), async () => {
    assert.equal(renders, 1)
    assert.ok(seen.slice === undefined)

    current = loading
    assert.ok(port.getModels?.() === loading && port.getModels?.() === loading)
    await emit()
    assert.equal(renders, 2)
    assert.ok(seen.slice === loading)
    assert.deepEqual(seen.slice?.defaultModel, 'openai/gpt-4o')
    await emit()
    assert.equal(renders, 2)

    current = loaded
    await emit()
    assert.equal(renders, 3)
    assert.ok(seen.slice === loaded)

    current = empty
    await emit()
    assert.ok(seen.slice === empty && seen.slice.models.length === 0)
  })
})

test('useHostNodes & useHostProfiles: throw without host, undefined when absent/SSR, stay isolated', async () => {
  const log = makePortLog()
  assert.throws(
    () =>
      renderToString(
        e(() => {
          void SDK.useHostNodes()
          return null
        }),
      ),
    /usePluginClientHost must be called inside <PluginClientHostContext\.Provider>/,
  )
  assert.throws(
    () =>
      renderToString(
        e(() => {
          void SDK.useHostProfiles()
          return null
        }),
      ),
    /usePluginClientHost must be called inside <PluginClientHostContext\.Provider>/,
  )

  let absentNodes: SDK.HostNodesSlice | undefined = []
  let absentProfiles: SDK.HostProfilesSlice | undefined = []
  await withMountedRoot(
    withHost(
      makePort(log),
      e(() => {
        absentNodes = SDK.useHostNodes()
        absentProfiles = SDK.useHostProfiles()
        return null
      }),
    ),
    () => {
      assert.ok(absentNodes === undefined)
      assert.ok(absentProfiles === undefined)
    },
  )

  const localNode: NodeInfo = { id: 'local', kind: 'local', online: true }
  const gpuNode: NodeInfo = { id: 'gpu-1', kind: 'byom', online: true }
  const assistantProfile: Profile = { id: 'assistant', name: 'Assistant' } as Profile
  const coderProfile: Profile = { id: 'coder', name: 'Coder' } as Profile
  let currentNodes: SDK.HostNodesSlice | undefined = [localNode]
  let currentProfiles: SDK.HostProfilesSlice | undefined = [assistantProfile]
  const nodeL = new Set<() => void>()
  const profileL = new Set<() => void>()
  const emit = (set: Set<() => void>) => actRender(() => { for (const fn of [...set]) fn() })

  const reactive = createReactivePort(log, {
    overrides: {
      getNodes: () => currentNodes,
      subscribeNodes: (l) => {
        nodeL.add(l)
        return () => nodeL.delete(l)
      },
      getProfiles: () => currentProfiles,
      subscribeProfiles: (l) => {
        profileL.add(l)
        return () => profileL.delete(l)
      },
    },
  })

  let ssrNodes: SDK.HostNodesSlice | undefined = [localNode]
  let ssrProfiles: SDK.HostProfilesSlice | undefined = [assistantProfile]
  renderToString(
    withHost(
      reactive.port,
      e(() => {
        ssrNodes = SDK.useHostNodes()
        ssrProfiles = SDK.useHostProfiles()
        return null
      }),
    ),
  )
  assert.ok(ssrNodes === undefined)
  assert.ok(ssrProfiles === undefined)

  currentNodes = undefined
  currentProfiles = undefined
  let nodeRenders = 0
  let profileRenders = 0
  const seen: { nodes?: SDK.HostNodesSlice; profiles?: SDK.HostProfilesSlice } = {}
  const NodesProbe = React.memo(() => {
    nodeRenders += 1
    seen.nodes = SDK.useHostNodes()
    return null
  })
  const ProfilesProbe = React.memo(() => {
    profileRenders += 1
    seen.profiles = SDK.useHostProfiles()
    return null
  })

  await withMountedRoot(withHost(reactive.port, e(NodesProbe), e(ProfilesProbe)), async () => {
    assert.equal(nodeRenders, 1)
    assert.equal(profileRenders, 1)
    assert.ok(seen.nodes === undefined && seen.profiles === undefined)

    await actRender(() => {
      reactive.setConversationLive(7, {
        conversationId: 7,
        text: 'streaming',
        tools: [],
        updatedAt: 10,
      } as ConversationLive)
      reactive.setPluginDoc('p1/state', { ok: 2 })
      reactive.setTheme('light')
      reactive.setLocale('en')
    })
    assert.equal(nodeRenders, 1)
    assert.equal(profileRenders, 1)

    const emptyNodes: SDK.HostNodesSlice = []
    currentNodes = emptyNodes
    await emit(nodeL)
    assert.equal(nodeRenders, 2)
    assert.equal(profileRenders, 1)
    assert.ok(seen.nodes === emptyNodes && seen.nodes.length === 0)

    const emptyProfiles: SDK.HostProfilesSlice = []
    currentProfiles = emptyProfiles
    await emit(profileL)
    assert.equal(profileRenders, 2)
    assert.equal(nodeRenders, 2)
    assert.ok(seen.profiles === emptyProfiles && seen.profiles.length === 0)

    await actRender(() => {
      for (const fn of [...nodeL]) fn()
      for (const fn of [...profileL]) fn()
    })
    assert.equal(nodeRenders, 2)
    assert.equal(profileRenders, 2)

    const twoNodes: SDK.HostNodesSlice = [localNode, gpuNode]
    currentNodes = twoNodes
    await emit(nodeL)
    assert.equal(nodeRenders, 3)
    assert.ok(seen.nodes === twoNodes)

    const twoProfiles: SDK.HostProfilesSlice = [assistantProfile, coderProfile]
    currentProfiles = twoProfiles
    await emit(profileL)
    assert.equal(profileRenders, 3)
    assert.ok(seen.profiles === twoProfiles)
  })
})

test('usePluginDoc auto-triggers ensurePluginDoc for a missing key', async () => {
  const log = makePortLog()
  const port = makePort(log)
  const Probe = () => e('div', null, String(SDK.usePluginDoc('missing')))
  await withMountedRoot(withPlugin(port, 'p1', 7, e(Probe)), () => {
    assert.equal(log.docs.length, 1)
    assert.deepEqual(log.docs[0], { pluginId: 'p1', docName: 'missing' })
  })
})

test('usePluginSessionDoc: inherits ctx conversation; override wins; no conversation -> undefined', async () => {
  const seen: string[] = []
  const port = makePort(makePortLog())
  const states = new Map<string, SDK.PluginSessionDocState>()
  port.getSessionDocState = (key) => {
    const k = `${key.pluginId}/${key.docName}/${key.conversationId}`
    seen.push(k)
    let snap = states.get(k)
    if (!snap) states.set(k, (snap = { hasValue: true, deleted: false, connected: true, value: 42 }))
    return snap
  }
  let inherited: unknown = 'unset'
  let overridden: unknown = 'unset'
  let none: unknown = 'unset'
  const InheritedProbe = () => {
    inherited = SDK.usePluginSessionDoc('runs')
    return e('div', null, 'probe')
  }
  const OverriddenProbe = () => {
    overridden = SDK.usePluginSessionDoc('runs', { conversationId: 9, pluginId: 'other' })
    return e('div', null, 'probe')
  }
  const NoneProbe = () => {
    none = SDK.usePluginSessionDoc('runs')
    return e('div', null, 'probe')
  }

  await withMountedRoot(
    withHost(
      port,
      e(SDK.PluginClientContext.Provider, { value: SDK.createPluginClientContext(port, 'p1', 7) }, e(InheritedProbe)),
      e(SDK.PluginClientContext.Provider, { value: SDK.createPluginClientContext(port, 'p1', 7) }, e(OverriddenProbe)),
      e(
        SDK.PluginClientContext.Provider,
        { value: SDK.createPluginClientContext(port, 'p1', undefined) },
        e(NoneProbe),
      ),
    ),
    () => {
      assert.equal(inherited, 42)
      assert.equal(overridden, 42)
      assert.equal(none, undefined)
      assert.deepEqual([...new Set(seen)], ['p1/runs/7', 'other/runs/9'])
    },
  )
})

test('hooks throw explicitly without a host port (never silently degraded)', () => {
  assert.throws(
    () =>
      renderToString(
        e(() => {
          SDK.useConversations()
          return e('div', null, 'probe')
        }),
      ),
    /usePluginClientHost must be called inside <PluginClientHostContext\.Provider>/,
  )
})

// ---------------------------------------------------------------------------
// 3. createPluginClientContext port forwarding
// ---------------------------------------------------------------------------

test('createPluginClientContext: actions, input, nav, notifications, docs forward to port', async () => {
  const log: PortLog = { ...makePortLog(), standbyCalls: [] }
  const port = makePort(log)
  const ctx = SDK.createPluginClientContext(port, 'p1', 7, {
    draft: '', attachments: [], sending: false, setDraft() {}, insertText() {}, submit: () => Promise.resolve(),
  })
  assert.equal(ctx.pluginId, 'p1')
  assert.equal(ctx.conversationId, 7)
  assert.equal(ctx.theme, 'dark')
  assert.equal(ctx.locale, 'zh-CN')
  assert.equal(ctx.translate('plain'), 'plain')
  assert.equal(ctx.translate({ en: 'Hi', 'zh-CN': '你好' }), '你好')
  assert.equal(ctx.translate({ en: 'Hi' }), 'Hi')
  assert.ok(ctx.composer !== undefined)

  await ctx.callAction('reload', { x: 1 })
  await ctx.callAction('reload', { x: 2 }, { pluginId: 'p2', conversationId: 9 })
  assert.deepEqual(log.actions, [
    { pluginId: 'p1', actionId: 'reload', input: { x: 1 }, conversationId: 7 },
    { pluginId: 'p2', actionId: 'reload', input: { x: 2 }, conversationId: 9 },
  ])

  await ctx.submitInput('hello', { whenBusy: 'followUp' })
  assert.deepEqual(log.inputs, [{ conversationId: 7, text: 'hello', origin: 'agent', whenBusy: 'followUp' }])

  ctx.openScreen('conversation:1')
  ctx.openSplitScreen('screen:builtin:herdr/overview')
  assert.equal(ctx.closeScreen, undefined)
  const sampleRef: SDK.ContextReference = {
    provider: 'core:workspace', id: 'topics/overview.md#L10-L25', label: 'Overview', hint: 'topics', icon: 'file-text',
  }
  const standbyOpts: SDK.OpenAgentStandbyOptions = {
    split: true,
    references: [sampleRef],
    appendText: '[Overview](topics/overview.md)\n',
    dedupeToken: '(topics/overview.md)',
    nodeId: 'win-node-1',
    cwd: 'C:\\work\\repo',
  }
  ctx.openAgentStandby('  notes  ', standbyOpts)
  assert.deepEqual(log.targets, [
    { target: 'conversation:1', split: undefined },
    { target: 'screen:builtin:herdr/overview', split: true },
  ])
  assert.deepEqual(log.standbyCalls, [{ profileId: 'notes', options: standbyOpts }])

  ctx.openConversationDrawer(3)
  ctx.openArtifact('art-1')
  ctx.openWorkbench('plugin:builtin:memory/main')
  ctx.openWorkbench('tasks')

  const navCalls: Array<{ op: 'open' | 'close'; target: string; options?: unknown }> = []
  const ctxWithTabNav = SDK.createPluginClientContext(
    {
      ...port,
      openTarget: (target, options) => { navCalls.push({ op: 'open', target, options }) },
      closeTarget: (target, options) => { navCalls.push({ op: 'close', target, options }) },
    },
    'builtin:notes',
    undefined,
  )
  ctxWithTabNav.openScreen('screen:builtin:notes/library?path=a.md', { tabMode: 'preview', history: 'push' })
  ctxWithTabNav.closeScreen?.('screen:builtin:notes/library?path=a.md', { force: true })
  assert.deepEqual(navCalls, [
    { op: 'open', target: 'screen:builtin:notes/library?path=a.md', options: { tabMode: 'preview', history: 'push' } },
    { op: 'close', target: 'screen:builtin:notes/library?path=a.md', options: { force: true } },
  ])

  ctx.openWorkbench('artifacts')
  ctx.closeWorkbench()
  assert.deepEqual(log.drawers, [3])
  assert.deepEqual(log.artifacts, [{ artifactId: 'art-1', conversationId: 7 }])
  assert.deepEqual(log.workbench, [
    true,
    'plugin:builtin:memory/main',
    true,
    'plugin:p1/tasks',
    true,
    'artifacts',
    false,
  ])

  ctx.notify('boom', 'error')
  assert.deepEqual(log.notices, [{ message: 'boom', tone: 'error', conversationId: 7 }])

  await ctx.getPluginDoc('state')
  await ctx.getPluginDoc('state', 'p2')
  await ctx.getPluginSessionDoc('runs', { conversationId: 8 })
  assert.deepEqual(log.docs, [
    { pluginId: 'p1', docName: 'state' },
    { pluginId: 'p2', docName: 'state' },
    { pluginId: 'p1', docName: 'runs', conversationId: 8 },
  ])
})

test('createPluginClientContext: submitInput without conv rejects; invalid conv IDs throw', async () => {
  const ctx = SDK.createPluginClientContext(makePort(makePortLog()), 'p1', undefined)
  await assert.rejects(() => ctx.submitInput('x'), /submitInput has no target conversation/)
  assert.throws(() => ctx.openAgentStandby('   '), /non-empty profileId/)
  assert.throws(() => { void ctx.callAction('a', 1, { conversationId: 0 }) }, /must be a positive integer/)
  await assert.rejects(() => ctx.getPluginSessionDoc('runs'), /getPluginSessionDoc has no target conversation/)
})

test('createPluginClientContext.fetchRoute: validates paths, delegates to port, returns Response', async () => {
  const log = makePortLog()
  const routeCalls: Array<{ pluginId: string; path: string; init?: RequestInit }> = []
  const streamBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  const port = makePort(log, {
    overrides: {
      fetchPluginRoute: async (pluginId, path, init) => {
        routeCalls.push({ pluginId, path, init })
        return new Response(streamBytes, {
          status: 201,
          headers: { 'Content-Type': 'application/octet-stream', 'X-Route-Echo': path },
        })
      },
    },
  })
  const ctx = SDK.createPluginClientContext(port, 'builtin:demo', 7)

  const init: RequestInit = { method: 'POST', headers: { 'X-Test': '1' } }
  const res = await ctx.fetchRoute('/items/123?limit=20&next=../ok', init)
  assert.equal(res.status, 201)
  assert.equal(res.headers.get('X-Route-Echo'), '/items/123?limit=20&next=../ok')
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), streamBytes)
  assert.equal(routeCalls.length, 1)
  assert.equal(routeCalls[0]!.pluginId, 'builtin:demo')
  assert.equal(routeCalls[0]!.path, '/items/123?limit=20&next=../ok')
  assert.ok(routeCalls[0]!.init === init)

  assert.equal((await ctx.fetchRoute('/files/dir%2Fsub.bin?download=1')).status, 201)
  assert.equal((await ctx.fetchRoute('/orgs/acme%2Fcorp/items/it-42')).status, 201)
  assert.equal(routeCalls.length, 3)

  const invalidPaths = [
    '', 'items', 'http://evil.example/items', '/', '/?a=1', '//evil.example/items', '/items//sub',
    '/items/', '/items\\sub', '/items#frag', '/items?a=1#frag', '/.', '/..', '/items/../secret',
    '/items/./sub', '/items/%2e%2e/secret', '/items/%2E/sub', '/%2e%2e%2fconfig',
    '/items/%2e%2e%2fsecret', '/items/%2e%2fsub', '/items/foo%2f..%2fbar', '/items/%5c/sub',
    '/items/%zz', '/items\nbad', '/foo%00bar', '/foo%0abar', '/foo%7fbar',
  ]
  for (const bad of invalidPaths) {
    await assert.rejects(() => ctx.fetchRoute(bad), /fetchRoute path/, `invalid ${JSON.stringify(bad)}`)
  }
  assert.equal(routeCalls.length, 3)

  const unwiredCtx = SDK.createPluginClientContext(makePort(log), 'builtin:demo', 7)
  await assert.rejects(
    () => unwiredCtx.fetchRoute('/items'),
    /fetchRoute is unavailable: host port does not implement fetchPluginRoute/,
  )
})

test('createPluginClientContext.openWorkbench: resolves short local panelId and forwards params atomically', () => {
  const log = makePortLog()
  const openCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> } | undefined> = []
  const port = makePort(log, { overrides: { openWorkbench: (options) => { openCalls.push(options) } } })
  const ctx = SDK.createPluginClientContext(port, 'builtin:workflow', 42)
  ctx.openWorkbench('tasks', { runId: 'wf_1', nodeId: 'n1' })
  ctx.openWorkbench('files')
  ctx.openWorkbench('artifacts')
  ctx.openWorkbench('plugin:builtin:swarm/groups', { groupId: 'g1' })
  ctx.openWorkbench()

  assert.deepEqual(openCalls, [
    { tab: 'plugin:builtin:workflow/tasks', conversationId: 42, params: { runId: 'wf_1', nodeId: 'n1' } },
    { tab: 'plugin:builtin:workflow/files', conversationId: 42 },
    { tab: 'artifacts', conversationId: 42 },
    { tab: 'plugin:builtin:swarm/groups', conversationId: 42, params: { groupId: 'g1' } },
    { conversationId: 42 },
  ])
  assert.deepEqual(log.workbench, [])
})

test('usePluginDocState & usePluginSessionDocState: loading / ready / error transitions and manual retry', async () => {
  const retriedPublic: Array<{ pluginId: string; docName: string }> = []
  const retriedSession: SDK.PluginSessionDocKey[] = []
  let sessionSnapshot: SDK.PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const sessionL = new Set<() => void>()

  const reactive = createReactivePort(makePortLog(), {
    pluginDocs: {},
    overrides: {
      hasPluginDoc: (docKey) => docKey === 'p1/ready' || reactive.port.getPluginDocValue(docKey) !== undefined,
      retryPluginDoc: (pluginId, docName) => {
        retriedPublic.push({ pluginId, docName })
        reactive.setLoadError(`doc:${pluginId}/${docName}`, undefined)
        reactive.setPluginDoc(`${pluginId}/${docName}`, { recovered: true })
        return Promise.resolve({ recovered: true })
      },
      subscribeSessionDoc: (_key, l) => {
        sessionL.add(l)
        return () => sessionL.delete(l)
      },
      getSessionDocState: () => sessionSnapshot,
      retrySessionDoc: (key) => {
        retriedSession.push(key)
        sessionSnapshot = { hasValue: true, deleted: false, connected: true, value: { seq: 9 } }
        for (const fn of [...sessionL]) fn()
      },
    },
  })

  let docState: SDK.PluginDocState<{ recovered?: boolean }> | undefined
  let docThin: { recovered?: boolean } | undefined
  let sessState: SDK.PluginDocState<{ seq?: number }> | undefined
  let sessThin: { seq?: number } | undefined
  let noConvState: SDK.PluginDocState<unknown> | undefined

  const Probe = () => {
    docState = SDK.usePluginDocState<{ recovered?: boolean }>('items')
    docThin = SDK.usePluginDoc<{ recovered?: boolean }>('items')
    sessState = SDK.usePluginSessionDocState<{ seq?: number }>('runs', 12)
    sessThin = SDK.usePluginSessionDoc<{ seq?: number }>('runs', { conversationId: 12 })
    return e('div', null, `${docState.status}:${sessState.status}`)
  }
  const NoConvProbe = () => {
    noConvState = SDK.usePluginSessionDocState('runs')
    return e('div', null, noConvState.status)
  }

  await withMountedRoot(
    withHost(
      reactive.port,
      e(SDK.PluginClientContext.Provider, { value: SDK.createPluginClientContext(reactive.port, 'p1', 7) }, e(Probe)),
      e(
        SDK.PluginClientContext.Provider,
        { value: SDK.createPluginClientContext(reactive.port, 'p1', undefined) },
        e(NoConvProbe),
      ),
    ),
    async () => {
      assert.equal(docState?.status, 'loading')
      assert.equal(docState?.data, undefined)
      assert.equal(docThin, undefined)
      assert.equal(sessState?.status, 'loading')
      assert.equal(sessState?.data, undefined)
      assert.equal(sessThin, undefined)
      assert.equal(noConvState?.status, 'ready')
      assert.equal(noConvState?.data, undefined)

      await actRender(() => {
        reactive.setLoadError('doc:p1/items', 'HTTP 503')
        sessionSnapshot = { hasValue: false, deleted: false, connected: false, error: 'stream broken' }
        for (const fn of [...sessionL]) fn()
      })
      assert.equal(docState?.status, 'error')
      assert.equal(docState?.error, 'HTTP 503')
      assert.equal(sessState?.status, 'error')
      assert.equal(sessState?.error, 'stream broken')
      assert.equal(sessThin, undefined)

      await actRender(() => { docState!.retry(); sessState!.retry() })
      assert.deepEqual(retriedPublic, [{ pluginId: 'p1', docName: 'items' }])
      assert.deepEqual(retriedSession, [{ pluginId: 'p1', docName: 'runs', conversationId: 12 }])
      assert.equal(docState?.status, 'ready')
      assert.deepEqual(docState?.data, { recovered: true })
      assert.deepEqual(docThin, { recovered: true })
      assert.equal(sessState?.status, 'ready')
      assert.deepEqual(sessState?.data, { seq: 9 })
      assert.deepEqual(sessThin, { seq: 9 })
    },
  )
})

// ---------------------------------------------------------------------------
// 4. Locale, ToolCallDetails & PluginSlot port contract
// ---------------------------------------------------------------------------

test('createPluginClientContext: missing port locale falls back to default locale and derives translator', () => {
  const ctx = SDK.createPluginClientContext(makePort(makePortLog(), { locale: null, translate: null }), 'p1', 7)
  assert.equal(ctx.locale, 'en')
  assert.equal(ctx.translate({ en: 'Hi', 'zh-CN': '你好' }), 'Hi')
  assert.equal(ctx.translate({ 'zh-CN': '你好' }), '你好')
})

test('usePluginLocale / usePluginTranslator: context takes precedence over port, then default', async () => {
  const port = makePort(makePortLog())
  const seen: Array<{ locale: string; translated: string }> = []
  const Probe = () => {
    seen.push({
      locale: String(SDK.usePluginLocale()),
      translated: SDK.usePluginTranslator()({ en: 'Hi', 'zh-CN': '你好' }),
    })
    return e('div', null, 'probe')
  }
  const BareProbe = () => {
    seen.push({ locale: String(SDK.usePluginLocale()), translated: SDK.usePluginTranslator()('plain') })
    return e('div', null, 'probe')
  }
  await withMountedRoot(
    withHost(
      port,
      e(SDK.PluginClientContext.Provider, { value: SDK.createPluginClientContext(port, 'p1', 7) }, e(Probe)),
      e(Probe),
    ),
    () => {},
  )
  await withMountedRoot(e(BareProbe), () => {})
  assert.deepEqual(seen, [
    { locale: 'zh-CN', translated: '你好' },
    { locale: 'zh-CN', translated: '你好' },
    { locale: 'en', translated: 'plain' },
  ])
})

test('ToolCallDetails: bootstraps artifact trigger via @helmx/ui Button variant="inline" (SSR)', () => {
  const pluginCtx = SDK.createPluginClientContext(makePort(makePortLog(), { locale: 'en' }), 'builtin:workflow', 7)
  const withArtifact = renderToString(
    e(SDK.PluginClientContext.Provider, { value: pluginCtx },
      e(SDK.ToolCallDetails, { input: { cmd: 'ls' }, result: 'ok', artifactRef: 'art_42', defaultOpen: true })),
  )
  assert.match(
    withArtifact,
    new RegExp(
      '<button[^>]*type="button"[^>]*class="btn btn-inline"[^>]*title="art_42"[^>]*>' +
        '<svg[^>]*>[\\s\\S]*<\\/svg><span class="btn-label">Open full artifact<\\/span><\\/button>',
    ),
  )
  assert.doesNotMatch(withArtifact, /#art_42/)

  const withoutArtifact = renderToString(
    e(SDK.PluginClientContext.Provider, { value: pluginCtx },
      e(SDK.ToolCallDetails, { input: { cmd: 'ls' }, result: 'ok', artifactRef: '' })),
  )
  assert.doesNotMatch(withoutArtifact, /<button/)
})

test('PluginSlot: short names qualify, list/single/fallback/inline/className, missing owners warn', async () => {
  const log = makePortLog()
  const portEn = makePort(log, { locale: 'en' })
  const portZh = makePort(log, { locale: 'zh-CN' })
  const tree = (name: string, extra: Record<string, unknown> = {}, fallback?: React.ReactNode, port = portEn) =>
    withPlugin(
      port,
      'owner',
      undefined,
      e(SDK.PluginSlot, { name, ...extra, ...(fallback !== undefined ? { fallback } : {}) }),
    )

  await withMountedRoot(tree('zone', { slotProps: { z: 1 } }), ({ host }) => {
    assert.equal(host.querySelectorAll('[data-slot]').length, 2)
    assert.equal(host.querySelector('[data-slot="p2/badge"]')?.getAttribute('data-label'), 'Slot owner/zone/badge')
    assert.equal(host.querySelector('[data-slot="p2/badge"]')?.textContent, '{"z":1}')
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.ok(anchor !== null)
    assert.equal(anchor.tagName, 'DIV')
    assert.equal(anchor.style.display, 'contents')
  })

  await withMountedRoot(tree('zone', { className: 'custom-slot' }), ({ host }) => {
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.ok(anchor !== null && anchor.classList.contains('custom-slot'))
    assert.equal(anchor.style.display, '')
  })

  await withMountedRoot(tree('zone', { inline: true }), ({ host }) => {
    const anchor = host.querySelector<HTMLElement>('[data-helmx-slot="owner/zone"]')!
    assert.ok(anchor !== null)
    assert.equal(anchor.tagName, 'SPAN')
    assert.equal(anchor.style.display, 'contents')
  })

  await withMountedRoot(tree('zone', { mode: 'single' }), ({ host }) => {
    assert.equal(host.querySelectorAll('[data-slot]').length, 1)
  })

  await withMountedRoot(tree('nope', {}, e('div', null, 'fallback-here')), ({ host }) => {
    assert.equal(host.textContent, 'fallback-here')
    assert.ok(host.querySelector('[data-helmx-slot]') === null)
  })

  await withMountedRoot(withHost(portEn, e(SDK.PluginSlot, { name: 'zone' })), ({ host }) => {
    assert.match(host.textContent ?? '', /no host plugin context/)
  })
  await withMountedRoot(withHost(portZh, e(SDK.PluginSlot, { name: 'zone' })), ({ host }) => {
    assert.match(host.textContent ?? '', /缺少宿主插件上下文/)
  })
  await withMountedRoot(tree('a/b/c', {}, undefined, portZh), ({ host }) => {
    assert.match(host.textContent ?? '', /非法/)
  })
})

test('PluginSlot: reappearing contribution warns of cycle and nesting beyond depth 16 aborts', async () => {
  const log = makePortLog()
  const attachCycleSlot = (port: SDK.PluginClientHostPort) => {
    port.slots = {
      collectItems: (q) =>
        q === 'owner/loop'
          ? [
              {
                pluginId: 'p2',
                contributionId: 'cycle',
                spec: { id: 'cycle', target: 'owner/loop', client: { module: 'cycle.tsx', export: 'Cycle' } },
              },
            ]
          : [],
      renderItem: (item) => withPlugin(port, item.pluginId, undefined, e(SDK.PluginSlot, { name: 'owner/loop' })),
    }
    return port
  }
  const portEn = attachCycleSlot(makePort(log, { locale: 'en' }))
  const portZh = attachCycleSlot(makePort(log, { locale: 'zh-CN' }))

  await withMountedRoot(withPlugin(portEn, 'owner', undefined, e(SDK.PluginSlot, { name: 'loop' })), ({ host }) => {
    assert.match(host.textContent ?? '', /cycle detected/)
  })
  await withMountedRoot(withPlugin(portZh, 'owner', undefined, e(SDK.PluginSlot, { name: 'loop' })), ({ host }) => {
    assert.match(host.textContent ?? '', /循环引用/)
  })

  const deepPort = makePort(log, { locale: 'en' })
  deepPort.slots = {
    collectItems: (q) => {
      const m = /^owner\/step-(\d+)$/.exec(q)
      if (!m) return []
      const idx = Number(m[1])
      return [
        {
          pluginId: `p-${idx}`,
          contributionId: `c-${idx}`,
          spec: { id: `c-${idx}`, target: q, client: { module: 's.tsx', export: 'S' } },
        },
      ]
    },
    renderItem: (item) => {
      const next = Number(/^p-(\d+)$/.exec(item.pluginId)![1]) + 1
      return withPlugin(deepPort, item.pluginId, undefined, e(SDK.PluginSlot, { name: `owner/step-${next}` }))
    },
  }
  await withMountedRoot(withPlugin(deepPort, 'owner', undefined, e(SDK.PluginSlot, { name: 'step-0' })), ({ host }) => {
    assert.match(host.textContent ?? '', /exceeded the maximum depth of 16/)
  })
})

// ---------------------------------------------------------------------------
// 5. MarkdownView / CodeBlockView / MarkdownText
// ---------------------------------------------------------------------------

test('MarkdownView / CodeBlockView render host-port implementations (SSR safe) and forward props', async () => {
  const port = makePort(makePortLog())
  const html = renderToString(
    withHost(
      port,
      e('div', null,
        e(SDK.MarkdownView, {
          text: '# hi',
          workspaceBaseDir: 'docs/sub',
          className: 'custom-md-class',
          resolveImage: async () => null,
        }),
        e(SDK.CodeBlockView, { code: 'let x = 1', language: 'ts' })),
    ),
  )
  assert.match(html, /data-md="host"/)
  assert.match(html, /data-base-dir="docs\/sub"/)
  assert.match(html, /data-has-resolve-image="true"/)
  assert.match(html, /custom-md-class/)
  assert.match(html, /# hi/)
  assert.match(html, /data-code="host"/)
  assert.match(html, /data-lang="ts"/)

  const clicked: string[] = []
  await withMountedRoot(
    withHost(
      port,
      e(SDK.MarkdownView, {
        text: '# ref',
        onLinkClick: (href, ev) => {
          ev.preventDefault()
          clicked.push(href)
        },
      }),
    ),
    async ({ host }) => {
      const anchor = host.querySelector('a')
      assert.ok(anchor !== null)
      await actClick(anchor)
      assert.deepEqual(clicked, ['#custom-ref'])
    },
  )
})

test('MarkdownText enforces strict standard URL filtering without leaking unsafe protocols', () => {
  const md = [
    '[Ext](https://example.com/a)', '[Guide](docs/guide.md#L5)', '[Art](artifact:art-1)',
    '[File](file:///repo/README.md#L10)', '[Win](C:/repo/src/App.tsx#L10)', '[Js](javascript:alert(1))',
    '[Data](data:text/html,<script>alert(1)</script>)', '[Vbs](vbscript:msgbox(1))', '[Custom](custom:foo)',
  ].join(' ')
  const html = renderToString(e(SDK.MarkdownText, { text: md }))
  assert.match(html, /<a href="https:\/\/example\.com\/a">/)
  assert.match(html, /<a href="docs\/guide\.md#L5">/)
  for (const forbidden of [
    'artifact:art-1', 'file:///repo/README.md#L10', 'C:/repo/src/App.tsx#L10',
    'javascript:alert(1)', 'data:text/html', 'vbscript:msgbox(1)', 'custom:foo',
  ]) {
    assert.equal(html.includes(forbidden), false, `must not leak ${forbidden}`)
  }
})

// ---------------------------------------------------------------------------
// 6. useConversation & useSharedNowMs
// ---------------------------------------------------------------------------

test('useConversation: includeDetail defaults true; false skips auto-load, keeps detail/reload', async () => {
  const loadCalls: Array<{ id: number; force?: boolean }> = []
  const cachedDetail = makeDetail(8)
  const port = makePort(makePortLog(), {
    conversations: [makeSummary(7), makeSummary(8)],
    conversationDetails: { 8: cachedDetail },
    conversationLives: { 7: { conversationId: 7, status: 'working' } as unknown as ConversationLive },
    pendingAsks: [{ id: 'ask-7', conversationId: 7 } as unknown as AskSpec],
    overrides: {
      loadConversationDetail: (id, force) => {
        loadCalls.push({ id, force })
        return Promise.resolve(undefined)
      },
    },
  })

  let view7!: SDK.ConversationHookResult
  let view8!: SDK.ConversationHookResult
  const Probe = ({ includeDetail }: { includeDetail?: boolean }) => {
    view7 = SDK.useConversation(7, includeDetail === undefined ? undefined : { includeDetail })
    view8 = SDK.useConversation(8, { includeDetail: false })
    return e('div', null, 'probe')
  }

  await withMountedRoot(withHost(port, e(Probe, { includeDetail: false })), async ({ rerender }) => {
    assert.deepEqual(loadCalls, [])
    assert.equal(view7.summary?.id, 7)
    assert.equal(view7.detail, undefined)
    assert.equal(view7.live?.conversationId, 7)
    assert.equal(view7.pendingAsks.length, 1)
    assert.ok(view8.detail === cachedDetail)

    await actRender(() => view7.reload())
    assert.deepEqual(loadCalls, [{ id: 7, force: true }])

    await rerender(withHost(port, e(Probe, {})))
    assert.deepEqual(loadCalls, [{ id: 7, force: true }, { id: 7, force: undefined }])
  })
})

test('useConversation: includeLive: false skips live subscription and keeps live undefined', async () => {
  const liveSubscriptions: number[] = []
  const port = makePort(makePortLog(), {
    conversations: [makeSummary(7)],
    conversationLives: { 7: { conversationId: 7, text: 'streaming...' } as unknown as ConversationLive },
    overrides: {
      subscribeConversationLive: (id) => {
        liveSubscriptions.push(id)
        return () => {}
      },
    },
  })
  let latestView: SDK.ConversationHookResult | undefined
  const Probe = ({ includeLive }: { includeLive?: boolean }) => {
    latestView = SDK.useConversation(7, { includeDetail: false, includeLive })
    return e('div', null, 'probe')
  }
  await withMountedRoot(withHost(port, e(Probe, { includeLive: false })), async ({ rerender }) => {
    assert.deepEqual(liveSubscriptions, [])
    assert.equal(latestView?.summary?.id, 7)
    assert.equal(latestView?.live, undefined)

    await rerender(withHost(port, e(Probe, { includeLive: true })))
    assert.deepEqual(liveSubscriptions, [7])
    assert.equal(latestView?.live?.text, 'streaming...')
  })
})

test('useSharedNowMs: SSR undefined, 20 consumers share one interval, unmount clears timer', async () => {
  let ssrValue: number | undefined = 123
  const html = renderToString(
    e(() => {
      ssrValue = SDK.useSharedNowMs(true, 25)
      return e('span', null, String(ssrValue))
    }),
  )
  assert.equal(ssrValue, undefined)
  assert.equal(html, '<span>undefined</span>')

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  let setCount = 0
  let clearCount = 0
  const activeTimers = new Set<unknown>()
  globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    setCount += 1
    const handle = origSetInterval(handler, timeout, ...args)
    activeTimers.add(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (activeTimers.delete(handle)) clearCount += 1
    origClearInterval(handle)
  }) as typeof clearInterval

  let mounted: Awaited<ReturnType<typeof mountDomRoot>> | undefined
  try {
    const latest = new Array<number | undefined>(20).fill(undefined)
    let fastValue: number | undefined
    const Card = ({ idx, active }: { idx: number; active: boolean }) => {
      latest[idx] = SDK.useSharedNowMs(active, 25)
      return e('span', null, String(latest[idx]))
    }
    const FastCard = ({ active }: { active: boolean }) => {
      fastValue = SDK.useSharedNowMs(active, 40)
      return e('span', null, String(fastValue))
    }
    const buildTree = (a20: boolean, aFast: boolean) =>
      e(
        'div',
        null,
        ...Array.from({ length: 20 }, (_, idx) => e(Card, { key: idx, idx, active: a20 })),
        e(FastCard, { active: aFast }),
      )

    mounted = await mountDomRoot(buildTree(false, false))
    assert.equal(setCount, 0)
    assert.equal(activeTimers.size, 0)
    assert.ok(latest.every((v) => v === undefined))

    await mounted.rerender(buildTree(true, true))
    assert.equal(setCount, 2)
    assert.equal(activeTimers.size, 2)
    assert.ok(latest.every((v) => typeof v === 'number'))
    assert.equal(typeof fastValue, 'number')
    const initialSample = latest[0]!

    await flushMacrotask(70)
    assert.ok(latest[0]! > initialSample)
    assert.ok(latest.every((v) => v === latest[0]))

    await mounted.rerender(buildTree(false, true))
    assert.ok(latest.every((v) => v === undefined))
    assert.equal(clearCount, 1)
    assert.equal(activeTimers.size, 1)

    await mounted.unmount()
    mounted = undefined
    assert.equal(clearCount, 2)
    assert.equal(activeTimers.size, 0)
  } finally {
    if (mounted) await mounted.unmount()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  }
})

test('useSharedNowMs: consumes port.getServerNow(), keeps this-binding, falls back on error', async () => {
  let fakeServerNow = 1_700_000_000_000
  let serverNowCalls = 0
  const basePort = makePort(makePortLog())
  const portWithClock: SDK.PluginClientHostPort = {
    ...basePort,
    getServerNow() {
      assert.ok(this === portWithClock)
      serverNowCalls += 1
      return fakeServerNow
    },
  }

  let ssrVal: number | undefined = 999
  const ssrHtml = renderToString(
    withHost(
      portWithClock,
      e(() => {
        ssrVal = SDK.useSharedNowMs(true, 20)
        return e('span', null, String(ssrVal))
      }),
    ),
  )
  assert.equal(ssrVal, undefined)
  assert.equal(ssrHtml, '<span>undefined</span>')
  assert.equal(serverNowCalls, 0)

  const seenA: Array<number | undefined> = []
  const seenB: Array<number | undefined> = []
  const Consumer = ({ bucket }: { bucket: Array<number | undefined> }) => {
    const now = SDK.useSharedNowMs(true, 20)
    bucket.push(now)
    return e('span', null, String(now))
  }
  await withMountedRoot(
    withHost(portWithClock, e('div', null, e(Consumer, { bucket: seenA }), e(Consumer, { bucket: seenB }))),
    async () => {
      assert.equal(seenA.at(-1), 1_700_000_000_000)
      assert.equal(seenB.at(-1), 1_700_000_000_000)
      const callsAfterMount = serverNowCalls
      fakeServerNow = 1_700_000_005_000
      await flushMacrotask(45)
      assert.equal(seenA.at(-1), 1_700_000_005_000)
      assert.equal(seenB.at(-1), 1_700_000_005_000)
      assert.ok(serverNowCalls > callsAfterMount)
    },
  )

  for (const broken of [() => { throw new Error('clock fault') }, () => Number.NaN, () => Number.POSITIVE_INFINITY]) {
    let observed: number | undefined
    const before = Date.now()
    await withMountedRoot(
      withHost(
        { ...basePort, getServerNow: broken },
        e(() => {
          observed = SDK.useSharedNowMs(true, 50)
          return e('span', null, String(observed))
        }),
      ),
      () => {
        const after = Date.now()
        assert.ok(typeof observed === 'number' && observed >= before && observed <= after)
      },
    )
  }
})

// ---------------------------------------------------------------------------
// 7. usePluginConfig & ToolCallDetails
// ---------------------------------------------------------------------------

test('usePluginConfig: returns publicConfig, falls back to stable empty object, and updates reactively', async () => {
  const initialPlugins: PluginSummary[] = [
    {
      id: 'p1',
      name: 'P1',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
      publicConfig: { slidingWindowMs: 1500, mode: 'auto' },
    },
    { id: 'p2', name: 'P2', enabled: true, hooks: [], actions: [], tools: [] },
  ]
  const reactive = createReactivePort(makePortLog(), { plugins: initialPlugins })
  const p1Seen: Array<{ slidingWindowMs?: number; mode?: string; apiKey?: string }> = []
  const p2Seen: Array<Record<string, unknown>> = []

  const P1Probe = React.memo(() => {
    const cfg = SDK.usePluginConfig<{ slidingWindowMs?: number; mode?: string; apiKey?: string }>()
    p1Seen.push(cfg)
    return e('div', null, `${cfg.slidingWindowMs ?? 'none'}:${cfg.apiKey ?? 'no-secret'}`)
  })
  const P2Probe = React.memo(() => {
    const cfg = SDK.usePluginConfig()
    p2Seen.push(cfg)
    return e('div', null, JSON.stringify(cfg))
  })
  const ctx1 = SDK.createPluginClientContext(reactive.port, 'p1', undefined)
  const ctx2 = SDK.createPluginClientContext(reactive.port, 'p2', undefined)

  await withMountedRoot(
    withHost(
      reactive.port,
      e(SDK.PluginClientContext.Provider, { value: ctx1 }, e(P1Probe)),
      e(SDK.PluginClientContext.Provider, { value: ctx2 }, e(P2Probe)),
    ),
    async () => {
      assert.deepEqual(p1Seen.at(-1), { slidingWindowMs: 1500, mode: 'auto' })
      assert.equal(p1Seen.at(-1)?.apiKey, undefined)
      assert.deepEqual(p2Seen.at(-1), {})
      const firstEmptyRef = p2Seen.at(-1)
      const p2RendersBefore = p2Seen.length

      await actRender(() => {
        reactive.setPlugins([
          { ...initialPlugins[0]!, publicConfig: { slidingWindowMs: 2500, mode: 'fast' } },
          initialPlugins[1]!,
        ])
      })
      assert.deepEqual(p1Seen.at(-1), { slidingWindowMs: 2500, mode: 'fast' })
      assert.ok(p2Seen.at(-1) === firstEmptyRef)
      assert.equal(p2Seen.length, p2RendersBefore)
    },
  )
})

test('usePluginConfig: throws explicitly when called outside <PluginUiView>', () => {
  const port = makePort(makePortLog())
  assert.throws(
    () =>
      renderToString(
        withHost(
          port,
          e(() => {
            SDK.usePluginConfig()
            return e('div', null, 'probe')
          }),
        ),
      ),
    /usePluginContext/,
  )
})

test('ToolCallDetails: raw input/output, openArtifact, localization, defaultOpen/omitted props', async () => {
  const log = makePortLog()
  const reactive = createReactivePort(log, { locale: 'zh-CN' })
  await withMountedRoot(
    withPlugin(
      reactive.port,
      'p1',
      7,
      e(SDK.ToolCallDetails, { input: { resume: 11 }, result: 'done text', artifactRef: 'art_full' }),
    ),
    async ({ host }) => {
      const details = host.querySelector<HTMLDetailsElement>('details.tool-call-details')!
      assert.ok(details !== null)
      assert.equal(details.open, false)
      assert.equal(details.querySelector('summary')?.textContent, '调用详情')
      assert.deepEqual([...details.querySelectorAll('.trace-section-label')].map((n) => n.textContent), ['输入', '输出'])
      assert.equal(details.querySelector('.trace-expanded-body')?.classList.contains('selectable'), true)
      assert.match(details.textContent!, /"resume": 11/)
      assert.match(details.textContent!, /done text/)
      const artifact = details.querySelector('button')!
      assert.ok(artifact !== null)
      assert.equal(artifact.textContent, '打开完整产物')
      assert.equal(artifact.title, 'art_full')
      assert.equal(artifact.classList.contains('btn-inline'), true)
      await actClick(artifact)
      assert.deepEqual(log.artifacts, [{ artifactId: 'art_full', conversationId: 7 }])
      await actRender(() => reactive.setLocale('en'))
      assert.equal(host.querySelector('summary')?.textContent, 'Call details')
      assert.equal(artifact.textContent, 'Open full artifact')
      assert.deepEqual(
        [...host.querySelectorAll('.trace-section-label')].map((n) => n.textContent),
        ['Input', 'Output'],
      )
    },
  )

  await withMountedRoot(
    withPlugin(
      reactive.port,
      'p1',
      7,
      e(SDK.ToolCallDetails, { input: { prompt: 'hello' }, result: 'world', defaultOpen: true }),
    ),
    ({ host }) => {
      const details = host.querySelector<HTMLDetailsElement>('details.tool-call-details')
      assert.ok(details !== null && details.open === true)
    },
  )

  await withMountedRoot(
    withPlugin(makePort(makePortLog()), 'p1', 7, e(SDK.ToolCallDetails, { result: { ok: true }, artifactRef: '' })),
    ({ host }) => {
      const details = host.querySelector('details.tool-call-details')!
      assert.ok(details !== null)
      assert.deepEqual([...details.querySelectorAll('.trace-section-label')].map((n) => n.textContent), ['输出'])
      assert.match(details.textContent!, /"ok": true/)
      assert.equal(details.querySelectorAll('button').length, 0)
    },
  )
})

// ---------------------------------------------------------------------------
// 8. Fine-grained domain & keyed subscription isolation
// ---------------------------------------------------------------------------

test('streaming conversationLives frames only re-render the matching useConversation subscriber', async () => {
  const log = makePortLog()
  const reactive = createReactivePort(log, {
    authenticated: false,
    theme: 'dark',
    locale: 'en',
    conversations: [makeSummary(1), makeSummary(2)],
    conversationDetails: { 1: makeDetail(1), 2: makeDetail(2) },
    pluginDocs: { 'p1/state': { v: 1 }, 'p2/other': { v: 2 } },
  })
  const counts = {
    conv1: 0,
    conv2: 0,
    convsList: 0,
    plugins: 0,
    docP1: 0,
    docMissing: 0,
    locale: 0,
    pluginCtx: 0,
    slot: 0,
    copyBtn: 0,
  }
  let observedTheme: 'light' | 'dark' | undefined
  let observedLocale: SDK.HelmxLocale | undefined
  let observedConv1Text: string | undefined

  const Conv1Probe = React.memo(() => {
    counts.conv1 += 1
    observedConv1Text = SDK.useConversation(1).live?.text
    return null
  })
  const Conv2Probe = React.memo(() => {
    counts.conv2 += 1
    void SDK.useConversation(2)
    return null
  })
  const ConvsListProbe = React.memo(() => {
    counts.convsList += 1
    void SDK.useConversations()
    return null
  })
  const PluginsProbe = React.memo(() => {
    counts.plugins += 1
    void SDK.usePlugins()
    return null
  })
  const DocP1Probe = React.memo(() => {
    counts.docP1 += 1
    void SDK.usePluginDoc('state')
    return null
  })
  const DocMissingProbe = React.memo(() => {
    counts.docMissing += 1
    void SDK.usePluginDoc('lazy')
    return null
  })
  const LocaleProbe = React.memo(() => {
    counts.locale += 1
    observedLocale = SDK.usePluginLocale()
    return null
  })
  const PluginCtxProbe = React.memo(() => {
    counts.pluginCtx += 1
    observedTheme = SDK.usePluginContext().theme
    return null
  })
  const SlotProbe = React.memo(() => {
    counts.slot += 1
    return e(SDK.PluginSlot, { name: 'owner/zone', ownerPluginId: 'owner', conversationId: 1 })
  })
  const CopyBtnProbe = React.memo(() => {
    counts.copyBtn += 1
    return e(CopyButton, { text: 'hello' })
  })

  await withMountedRoot(
    withPlugin(
      reactive.port, 'p1', 1,
      e(Conv1Probe), e(Conv2Probe), e(ConvsListProbe), e(PluginsProbe), e(DocP1Probe),
      e(DocMissingProbe), e(LocaleProbe), e(PluginCtxProbe), e(SlotProbe), e(CopyBtnProbe),
    ),
    async () => {
      assert.deepEqual(log.docs, [])
      const base = { ...counts }

      for (let i = 1; i <= 10; i += 1) {
        await actRender(() => {
          reactive.setConversationLive(1, {
            conversationId: 1,
            text: `tok-${i}`,
            tools: [],
            updatedAt: i,
          } as ConversationLive)
        })
      }
      assert.equal(observedConv1Text, 'tok-10')
      assert.equal(counts.conv1, base.conv1 + 10)
      for (const k of ['conv2', 'convsList', 'plugins', 'docP1', 'locale', 'pluginCtx', 'slot', 'copyBtn'] as const) {
        assert.equal(counts[k], base[k], `${k} isolated from #1 live frames`)
      }

      await actRender(() => reactive.setPluginDoc('p2/other', { v: 99 }))
      assert.equal(counts.docP1, base.docP1)

      await actRender(() => reactive.setTheme('light'))
      assert.equal(observedTheme, 'light')
      assert.equal(counts.pluginCtx, base.pluginCtx + 1)
      assert.equal(counts.locale, base.locale)
      assert.equal(counts.docP1, base.docP1)

      await actRender(() => reactive.setLocale('zh-CN'))
      assert.equal(observedLocale, 'zh-CN')
      assert.equal(counts.locale, base.locale + 1)
      assert.equal(counts.docP1, base.docP1)

      await actRender(() => reactive.setAuthenticated(true))
      assert.deepEqual(log.docs, [{ pluginId: 'p1', docName: 'lazy' }])
    },
  )
})

// ---------------------------------------------------------------------------
// 9. TimelineToolCallsContext / useTimelineToolCalls
// ---------------------------------------------------------------------------

test('useTimelineToolCalls: returns referentially stable frozen empty array outside Provider and on SSR', async () => {
  const snapshots: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = []
  const OutsideProbe = ({ toolName }: { toolName: string }) => {
    const calls = SDK.useTimelineToolCalls(toolName)
    snapshots.push(calls)
    return e('div', { 'data-count': calls.length }, String(calls.length))
  }

  assert.match(renderToString(e(OutsideProbe, { toolName: 'subagent' })), /data-count="0"/)
  assert.equal(snapshots.length, 1)
  assert.deepEqual(snapshots[0], [])
  assert.ok(Object.isFrozen(snapshots[0]))

  await withMountedRoot(e(OutsideProbe, { toolName: 'subagent' }), async ({ host, rerender }) => {
    assert.equal(host.querySelector('[data-count="0"]')?.textContent, '0')
    await rerender(e(OutsideProbe, { toolName: 'bash' }))
    await rerender(e(OutsideProbe, { toolName: '' }))
    assert.ok(snapshots.length >= 4)
    for (const snap of snapshots) assert.ok(snap === snapshots[0])
  })
})

test('useTimelineToolCalls: shards by toolName so unrelated tool updates trigger zero re-renders', async () => {
  const inputSub1 = { prompt: 'audit', resume: 11 }
  const metaSub1 = { runId: 'wf_1', status: 'running' }
  const inputBash1 = { command: 'ls' }
  const metaBash1 = { exitCode: 0 }
  const inputRead1 = { path: 'a.ts' }

  const store = SDK.createTimelineToolCallsStore([
    { callId: 'c1', toolName: 'subagent', index: 0, status: 'running', input: inputSub1, presentationMeta: metaSub1 },
    { callId: 'c2', toolName: 'bash', index: 1, status: 'running', input: inputBash1 },
  ])

  let subRenders = 0
  let bashRenders = 0
  const subSnaps: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = []
  const bashSnaps: Array<ReadonlyArray<SDK.TimelineToolCallSummary>> = []
  const SubProbe = () => {
    subRenders += 1
    const calls = SDK.useTimelineToolCalls('subagent')
    subSnaps.push(calls)
    return e('div', { 'data-subagent': calls.map((c) => `${c.callId}:${c.status}`).join(',') })
  }
  const BashProbe = () => {
    bashRenders += 1
    const calls = SDK.useTimelineToolCalls('bash')
    bashSnaps.push(calls)
    return e('div', { 'data-bash': calls.map((c) => `${c.callId}:${c.status}`).join(',') })
  }

  await withMountedRoot(
    e(SDK.TimelineToolCallsContext.Provider, { value: store }, e(SubProbe), e(BashProbe)),
    async () => {
    assert.equal(subRenders, 1)
    assert.equal(bashRenders, 1)
    const initialSubRef = subSnaps[0]!
    assert.equal(initialSubRef.length, 1)
    assert.equal(initialSubRef[0]!.callId, 'c1')
    assert.equal(initialSubRef[0]!.index, 0)
    assert.ok(Object.isFrozen(initialSubRef) && Object.isFrozen(initialSubRef[0]))

    await actRender(() => {
      assert.equal(
        store.update([
          {
          callId: 'c1',
          toolName: 'subagent',
          index: 0,
          status: 'running',
          input: inputSub1,
          presentationMeta: metaSub1,
        },
          { callId: 'c2', toolName: 'bash', index: 1, status: 'done', input: inputBash1, presentationMeta: metaBash1 },
          { callId: 'c3', toolName: 'read', index: 2, status: 'done', input: inputRead1 },
        ]),
        true,
      )
    })
    assert.equal(subRenders, 1)
    assert.equal(bashRenders, 2)
    assert.ok(store.getSnapshot('subagent') === initialSubRef)
    assert.equal(bashSnaps.at(-1)?.[0]?.status, 'done')
    assert.deepEqual(bashSnaps.at(-1)?.[0]?.presentationMeta, metaBash1)

    await actRender(() => {
      assert.equal(
        store.update(
          new Map<string, ReadonlyArray<SDK.TimelineToolCallSummary>>([
            [
              'subagent',
              [
                {
                  callId: 'c1',
                  toolName: 'subagent',
                  index: 0,
                  status: 'running',
                  input: inputSub1,
                  presentationMeta: metaSub1,
                },
              ],
            ],
            [
              'bash',
              [
                {
                  callId: 'c2',
                  toolName: 'bash',
                  index: 1,
                  status: 'done',
                  input: inputBash1,
                  presentationMeta: metaBash1,
                },
              ],
            ],
            ['read', [{ callId: 'c3', toolName: 'read', index: 2, status: 'done', input: inputRead1 }]],
          ]),
        ),
        false,
      )
    })
    assert.equal(subRenders, 1)
    assert.equal(bashRenders, 2)

    await actRender(() => {
      store.update([
        {
          callId: 'c1',
          toolName: 'subagent',
          index: 0,
          status: 'running',
          input: inputSub1,
          presentationMeta: metaSub1,
        },
        { callId: 'c2', toolName: 'bash', index: 1, status: 'done', input: inputBash1, presentationMeta: metaBash1 },
        {
          callId: 'c4',
          toolName: 'subagent',
          index: 2,
          status: 'done',
          presentationMeta: { runId: 'wf_2', status: 'done' },
        },
      ])
    })
    assert.equal(subRenders, 2)
    assert.equal(bashRenders, 2)
    const nextSubRef = subSnaps.at(-1)!
    assert.equal(nextSubRef.length, 2)
    assert.ok(nextSubRef[0] === initialSubRef[0])
    assert.equal(nextSubRef[1]!.callId, 'c4')
    assert.equal(nextSubRef[1]!.index, 2)

    await actRender(() => { assert.equal(store.update([]), true) })
    assert.equal(subRenders, 3)
    assert.equal(bashRenders, 3)
    assert.deepEqual(subSnaps.at(-1), [])
    assert.deepEqual(bashSnaps.at(-1), [])
    await actRender(() => { assert.equal(store.update(new Map([['subagent', []]])), false) })
    assert.equal(subRenders, 3)
    assert.equal(bashRenders, 3)
  })
})

test('useTimelineToolCalls: dynamic toolName switching, empty toolName, and SSR inside Provider', async () => {
  const store = SDK.createTimelineToolCallsStore([
    { callId: 's1', toolName: 'subagent', index: 0, status: 'done' },
    { callId: 'b1', toolName: 'bash', index: 1, status: 'running' },
  ])
  let latest: ReadonlyArray<SDK.TimelineToolCallSummary> = []
  let renders = 0
  const SwitchProbe = ({ toolName }: { toolName: string }) => {
    renders += 1
    latest = SDK.useTimelineToolCalls(toolName)
    return e('div', { 'data-ids': latest.map((c) => c.callId).join(',') })
  }
  const tree = (toolName: string) =>
    e(SDK.TimelineToolCallsContext.Provider, { value: store }, e(SwitchProbe, { toolName }))

  assert.match(renderToString(tree('subagent')), /data-ids="s1"/)
  renders = 0
  await withMountedRoot(tree('subagent'), async ({ rerender }) => {
    assert.deepEqual(latest.map((c) => c.callId), ['s1'])

    await rerender(tree('bash'))
    assert.deepEqual(latest.map((c) => c.callId), ['b1'])
    const rendersBeforeUnrelated = renders

    await actRender(() => {
      store.update([
        { callId: 's1', toolName: 'subagent', index: 0, status: 'error' },
        { callId: 'b1', toolName: 'bash', index: 1, status: 'running' },
      ])
    })
    assert.equal(renders, rendersBeforeUnrelated)

    await rerender(tree(''))
    assert.deepEqual(latest, [])
    const rendersWhenEmpty = renders
    await actRender(() => { store.update([]) })
    assert.equal(renders, rendersWhenEmpty)
  })
})

test('createTimelineToolCallsStore: lightweight summary boundary, prototype safety, atomic reject', () => {
  const store = SDK.createTimelineToolCallsStore([
    { callId: 'keep-1', toolName: 'subagent', index: 0, status: 'done', presentationMeta: { runId: 'wf_keep' } },
  ])
  let listenerCalls = 0
  const unsub = store.subscribe('subagent', () => { listenerCalls += 1 })
  const unsubTemp = store.subscribe('bash', () => {})
  unsubTemp()
  unsubTemp()

  try {
    const base = { callId: 'c1', toolName: 'subagent', index: 0, status: 'done' }
    const invalidCases: Array<[string, unknown]> = [
      ['bulky result', [{ ...base, result: 'huge output' }]],
      ['bulky resultText', [{ ...base, resultText: 'huge' }]],
      ['bulky resultTruncation', [{ ...base, resultTruncation: { truncated: true } }]],
      ['bulky structuredOutput', [{ ...base, structuredOutput: { ok: true } }]],
      ['empty callId', [{ ...base, callId: '' }]],
      ['empty toolName', [{ ...base, toolName: '' }]],
      ['negative index', [{ ...base, index: -1 }]],
      ['non-integer index', [{ ...base, index: 1.5 }]],
      ['invalid status', [{ ...base, status: 'unknown' }]],
      ['array presentationMeta', [{ ...base, presentationMeta: ['bad'] }]],
      ['null presentationMeta', [{ ...base, presentationMeta: null }]],
      ['mismatched map shard key', new Map([['bash', [base]]])],
    ]
    for (const [label, input] of invalidCases) {
      assert.throws(() => store.update(input as SDK.TimelineToolCallsInput), TypeError, label)
    }
    assert.equal(listenerCalls, 0)
    assert.equal(store.getSnapshot('subagent').length, 1)
    assert.equal(store.getSnapshot('subagent')[0]!.callId, 'keep-1')

    store.update([
      {
        callId: 'c-clean',
        toolName: 'subagent',
        index: 0,
        status: 'done',
        extraLeak: 'ignored',
      } as unknown as SDK.TimelineToolCallSummary,
    ])
    const stored = store.getSnapshot('subagent')[0]! as unknown as Record<string, unknown>
    assert.deepEqual(Object.keys(stored).sort(), ['callId', 'index', 'status', 'toolName'])
    assert.equal('extraLeak' in stored, false)
    assert.equal(listenerCalls, 1)

    for (const protoTool of ['__proto__', 'constructor', 'toString']) {
      assert.deepEqual(store.getSnapshot(protoTool), [])
      store.update([{ callId: `id-${protoTool}`, toolName: protoTool, index: 0, status: 'done' }])
      assert.equal(store.getSnapshot(protoTool).length, 1)
      assert.equal(store.getSnapshot(protoTool)[0]!.toolName, protoTool)
    }
  } finally {
    unsub()
  }
})

// ---------------------------------------------------------------------------
// 10. ComposerCommandContext / createComposerCommandRegistry / useComposerCommand
// ---------------------------------------------------------------------------

test('createComposerCommandRegistry: version transitions, LIFO stacking, token-safe unregister, and yield', () => {
  const registry = SDK.createComposerCommandRegistry()
  let listenerCalls = 0
  const unsub = registry.subscribe(() => { listenerCalls += 1 })
  const unsubNoop = registry.subscribe(() => {})
  unsubNoop()
  unsubNoop()

  try {
    assert.equal(registry.getVersion(), 0)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), false)
    assert.deepEqual(registry.invoke('builtin:plan', 'toggle-plan'), { handled: false })

    registry.register('', 'toggle-plan', () => {})()
    assert.equal(registry.getVersion(), 0)

    const calls: string[] = []
    const rel1 = registry.register('builtin:plan', 'toggle-plan', () => { calls.push('first') })
    assert.equal(registry.getVersion(), 1)
    assert.equal(listenerCalls, 1)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), true)

    const rel2 = registry.register('builtin:plan', 'toggle-plan', () => { calls.push('second') })
    assert.equal(registry.getVersion(), 1)
    assert.equal(listenerCalls, 1)
    assert.equal(registry.invoke('builtin:plan', 'toggle-plan').handled, true)
    assert.deepEqual(calls, ['second'])

    rel2()
    rel2()
    assert.equal(registry.getVersion(), 1)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), true)
    assert.equal(registry.invoke('builtin:plan', 'toggle-plan').handled, true)
    assert.deepEqual(calls, ['second', 'first'])

    rel1()
    assert.equal(registry.getVersion(), 2)
    assert.equal(listenerCalls, 2)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), false)
    assert.deepEqual(registry.invoke('builtin:plan', 'toggle-plan'), { handled: false })

    const relYield = registry.register('builtin:btw', 'btw', (meta) => {
      if ((meta?.args?.trim() ?? '') === '') return false
      calls.push(`btw:${meta?.args}`)
      return true
    })
    assert.deepEqual(registry.invoke('builtin:btw', 'btw', { source: 'menu' }), { handled: false })
    assert.deepEqual(registry.invoke('builtin:btw', 'btw', { args: 'why?', source: 'slash' }), {
      handled: true,
      result: undefined,
    })
    assert.equal(calls.at(-1), 'btw:why?')
    relYield()
  } finally {
    unsub()
  }
})

test('useComposerCommand: registers under PluginClientContext, keeps fresh closure, unregisters', async () => {
  const { port } = createReactivePort(makePortLog())
  const ctx = SDK.createPluginClientContext(port, 'builtin:plan', 7)
  const registry = SDK.createComposerCommandRegistry()
  const observed: string[] = []

  const Probe = ({ label, enabled = true }: { label: string; enabled?: boolean }) => {
    SDK.useComposerCommand('toggle-plan', enabled ? () => { observed.push(label) } : undefined)
    return null
  }
  const wrap = (label: string, enabled = true) =>
    e(SDK.ComposerCommandContext.Provider, { value: registry },
      e(SDK.PluginClientContext.Provider, { value: ctx }, e(Probe, { label, enabled })))

  const mounted = await mountDomRoot(e(Probe, { label: 'bare' }))
  try {
    assert.equal(registry.getVersion(), 0)

    await mounted.rerender(wrap('v1'))
    assert.equal(registry.getVersion(), 1)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), true)
    registry.invoke('builtin:plan', 'toggle-plan')
    assert.deepEqual(observed, ['v1'])

    await mounted.rerender(wrap('v2'))
    assert.equal(registry.getVersion(), 1)
    registry.invoke('builtin:plan', 'toggle-plan')
    assert.deepEqual(observed, ['v1', 'v2'])

    await mounted.rerender(wrap('v3', false))
    assert.equal(registry.getVersion(), 2)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), false)

    await mounted.rerender(wrap('v4', true))
    assert.equal(registry.getVersion(), 3)
    assert.equal(registry.has('builtin:plan', 'toggle-plan'), true)
  } finally {
    await mounted.unmount()
  }
  assert.equal(registry.getVersion(), 4)
  assert.equal(registry.has('builtin:plan', 'toggle-plan'), false)
})

test('createPluginClientContext: openWorkspaceFile forwards valid requests, rejects missing/empty', async () => {
  const log = makePortLog()
  const opened: Array<{ conversationId: number; path: string; startLine?: number; endLine?: number }> = []
  assert.equal(SDK.createPluginClientContext(makePort(log), 'builtin:changes', 7).openWorkspaceFile, undefined)

  const port = makePort(log, {
    overrides: {
      openWorkspaceFile: async (opts) => {
        opened.push(opts)
        return true
      },
    },
  })
  const ctxWithConv = SDK.createPluginClientContext(port, 'builtin:changes', 7)
  assert.equal(await ctxWithConv.openWorkspaceFile?.({ path: '  src/app.ts  ', startLine: 12 }), true)
  assert.equal(
    await ctxWithConv.openWorkspaceFile?.({ conversationId: 9, path: '/repo/a.ts', startLine: 3, endLine: 8 }),
    true,
  )
  assert.deepEqual(opened, [
    { conversationId: 7, path: 'src/app.ts', startLine: 12 },
    { conversationId: 9, path: '/repo/a.ts', startLine: 3, endLine: 8 },
  ])
  await assert.rejects(
    () => ctxWithConv.openWorkspaceFile!({ path: '   ' }),
    /openWorkspaceFile requires a non-empty path/,
  )
  await assert.rejects(
    () => SDK.createPluginClientContext(port, 'builtin:changes').openWorkspaceFile!({ path: 'src/app.ts' }),
    /openWorkspaceFile has no target conversation/,
  )
})
