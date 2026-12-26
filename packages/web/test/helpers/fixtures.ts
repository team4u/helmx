/**
 * 共享 Web 测试夹具与轻量 Spy 工厂：
 * - 统一复导 `@helmx/test-kit` 同构原语，避免测试散落重复定义 DTO 与异步工具；
 * - 保持零 Radix / `@helmx/plugin-client` 运行时静态依赖，
 *   可安全在 `ensureHappyDom()` 之前静态导入。
 */
import {
  createLocaleTranslator,
  pickDefinedFields,
  type AskSpec,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxSnapshot,
  type PluginClientContext,
  type PluginSummary,
  type Profile,
  type SkillSummary,
} from '@helmx/protocol/browser'
import {
  deferred,
  jsonResponse,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  waitFor,
  type Deferred,
  type WaitForOptions,
} from '@helmx/test-kit'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { disposeTestStores, makeTestStore, stubStoreActions, type TestStoreOverrides } from './store.js'

export {
  deferred,
  disposeTestStores,
  jsonResponse,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  makeTestStore,
  stubStoreActions,
  waitFor,
  type Deferred,
  type Profile,
  type TestStoreOverrides,
  type WaitForOptions,
}

/**
 * 构造 Web 侧 `ConversationSummary` 夹具（默认 `ownedBy: 'human'`、`nodeId: 'local'`）。
 * 支持 `makeConversation(id, overrides?)` 与 `makeConversation(overrides?)` 两种调用形态。
 */
export function makeConversation(
  idOrOverrides?: number | Partial<ConversationSummary>,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  const merged: Partial<ConversationSummary> =
    typeof idOrOverrides === 'number' ? { id: idOrOverrides, ...overrides } : (idOrOverrides ?? {})
  return makeConversationSummary({
    ownedBy: 'human',
    nodeId: 'local',
    ...merged,
  })
}

/** 构造 `ConversationDetail` 夹具（摘要 + `entries` 时间线，默认空数组）。 */
export function makeConversationDetail(
  idOrOverrides?: number | Partial<ConversationDetail>,
  overrides: Partial<ConversationDetail> = {},
): ConversationDetail {
  const merged: Partial<ConversationDetail> =
    typeof idOrOverrides === 'number' ? { id: idOrOverrides, ...overrides } : (idOrOverrides ?? {})
  const { entries = [], nextCursor, ...summaryOverrides } = merged
  return {
    ...makeConversation(summaryOverrides),
    entries,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  }
}

/** 构造 `PluginSummary` 夹具（默认 `id: 'builtin:test'`、`enabled: true`）。 */
export function makePlugin(overrides: Partial<PluginSummary> & { id?: string } = {}): PluginSummary {
  return makePluginSummary({
    id: 'builtin:test',
    ...overrides,
  })
}

/** 构造 `SkillSummary` 夹具（默认含 `references: []` 与描述）。 */
export function makeSkill(overrides: Partial<SkillSummary> & { id?: string } = {}): SkillSummary {
  const id = overrides.id ?? 'test-skill'
  return {
    id,
    name: overrides.name ?? id,
    description: 'Test skill',
    references: [],
    ...overrides,
  }
}

/** 构造待处理 `AskSpec` 夹具（默认含一个必填文本字段与 `status: 'pending'`）。 */
export function makeAsk(overrides: Partial<AskSpec> = {}): AskSpec {
  const id = overrides.id ?? 'ask-1'
  return {
    id,
    conversationId: 1,
    title: `Ask ${id}`,
    kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { confirm: { type: 'string', title: 'Confirm' } }, required: ['confirm'] }, initialValues: {},
    status: 'pending',
    createdAt: 1,
    ...overrides,
  }
}

/** 构造通用 `ConversationEntry` 夹具（默认一条已完成的 `pi.assistant` 文本条）。 */
export function makeEntry(overrides: Partial<ConversationEntry> = {}): ConversationEntry {
  const createdAt = overrides.createdAt ?? 1
  return {
    id: 1,
    kind: 'pi.assistant',
    createdAt,
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        timestamp: createdAt,
        stopReason: 'stop',
      },
    ],
    ...overrides,
  }
}

/** 构造用户输入 `ConversationEntry`（`kind: 'helmx.input'`）。 */
export function makeUserEntry(
  text: string,
  overrides: Partial<ConversationEntry> = {},
): ConversationEntry {
  const createdAt = overrides.createdAt ?? 1
  return {
    id: 1,
    kind: 'helmx.input',
    createdAt,
    data: { text, origin: 'human' },
    model: [{ role: 'user', content: [{ type: 'text', text }], timestamp: createdAt }],
    ...overrides,
  }
}

/** 构造助手回复 `ConversationEntry`（`kind: 'pi.assistant'`）。 */
export function makeAssistantEntry(
  text: string,
  overrides: Partial<ConversationEntry> = {},
): ConversationEntry {
  const createdAt = overrides.createdAt ?? 2
  return makeEntry({
    id: 1,
    createdAt,
    model: [
      {
        role: 'assistant',
        content: [{ type: 'text', text }],
        timestamp: createdAt,
        stopReason: 'stop',
      },
    ],
    ...overrides,
  })
}

/** 构造 SSE 首帧 `HelmxSnapshot` 负载（默认 `bootId: 'boot-1'`、`seq: 1` 及空列表）。 */
export function makeSnapshot(overrides: Partial<HelmxSnapshot> = {}): HelmxSnapshot {
  return {
    bootId: 'boot-1',
    seq: 1,
    conversations: [],
    pendingAsks: [],
    plugins: [],
    ui: [],
    ...overrides,
  }
}

/** 将 `HelmxSnapshot` 序列化为标准 SSE `event: snapshot` 帧文本。 */
export function makeSnapshotFrame(overrides: Partial<HelmxSnapshot> = {}): string {
  return `event: snapshot\ndata: ${JSON.stringify(makeSnapshot(overrides))}\n\n`
}

/** 构造真实 `HelmxExternalStore` 测试实例（`makeTestStore` 别名，随 `resetHappyDom` 清理）。 */
export function makeMockStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  return makeTestStore(overrides)
}

export type SpyHostOverrides = Partial<PluginClientContext>
export type SpyPluginClientContext = ReturnType<typeof makeSpyHost>

/** Record before dispatch, including calls that throw or reject. */
function observe<Args extends unknown[], Result, Entry>(invoke: (...args: Args) => Result, entry: (...args: Args) => Entry) {
  const calls: Entry[] = []
  const call = (...args: Args) => {
    calls.push(entry(...args))
    return invoke(...args)
  }
  return [call, calls] as const
}

export function makeSpyHost(overrides: SpyHostOverrides = {}) {
  const locale = overrides.locale ?? 'en'
  const noop = () => {}
  const optionsField = <T,>(options: T) => options === undefined ? {} : { options }
  const [callAction, actionCalls] = observe(overrides.callAction ?? (async () => ({})),
    (actionId, input, options) => ({ actionId, input, ...optionsField(options) }))
  const [fetchRoute, fetchRouteCalls] = observe(overrides.fetchRoute ?? (async () => new Response(null, { status: 204 })),
    (path, init) => ({ path, ...pickDefinedFields({ init }, 'init') }))
  const [submitInput, submitInputCalls] = observe(overrides.submitInput ?? (async () => {}),
    (text, options) => ({ text, ...optionsField(options) }))
  const [openScreen, openScreenCalls] = observe(overrides.openScreen ?? noop,
    (target, options) => ({ target, ...optionsField(options) }))
  const [closeScreen, closeScreenCalls] = observe(overrides.closeScreen ?? noop,
    (target, options) => ({ target, ...optionsField(options) }))
  const [openSplitScreen, openSplitScreenCalls] = observe(overrides.openSplitScreen ?? noop, target => target)
  const [openAgentStandby, openAgentStandbyCalls] = observe(overrides.openAgentStandby ?? noop,
    (profileId, options) => ({ profileId, ...optionsField(options) }))
  const [openConversationInSplit, openConversationInSplitCalls] = observe(overrides.openConversationInSplit ?? noop, id => id)
  const [openArtifact, openArtifactCalls] = observe(overrides.openArtifact ?? noop, id => id)
  const [openWorkbench, openWorkbenchCalls] = observe(overrides.openWorkbench ?? noop,
    (panelId, params) => pickDefinedFields({ panelId, params }, 'panelId', 'params'))
  const [notify, notifyCalls] = observe(overrides.notify ?? noop,
    (message, tone, options) => ({ message, ...pickDefinedFields({ tone, options }, 'tone', 'options') }))
  const ctx: PluginClientContext = {
    pluginId: overrides.pluginId ?? 'builtin:test',
    theme: overrides.theme ?? 'light',
    locale,
    translate: overrides.translate ?? createLocaleTranslator(locale),
    ...pickDefinedFields(overrides, 'conversationId', 'composer', 'requestChannelTicket', 'openWorkspaceFile'),
    callAction: async (...args) => callAction(...args),
    fetchRoute: async (...args) => fetchRoute(...args),
    submitInput: async (...args) => { await submitInput(...args) },
    openScreen, closeScreen, openSplitScreen, openAgentStandby,
    openConversationInSplit, openArtifact, openWorkbench, notify,
    closeWorkbench() {
      spy.closeWorkbenchCalls++
      overrides.closeWorkbench?.()
    },
    getPluginDoc: overrides.getPluginDoc ?? (async () => undefined),
    getPluginSessionDoc: overrides.getPluginSessionDoc ?? (async () => undefined),
  }
  const spy = Object.assign(ctx, {
    actionCalls,
    fetchRouteCalls,
    submitInputCalls,
    openScreenCalls,
    closeScreenCalls,
    openSplitScreenCalls,
    openAgentStandbyCalls,
    openConversationInSplitCalls,
    openArtifactCalls,
    openWorkbenchCalls,
    closeWorkbenchCalls: 0,
    notifyCalls,
  })
  return spy
}
