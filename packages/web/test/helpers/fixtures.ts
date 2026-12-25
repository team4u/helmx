/**
 * 共享 Web 测试夹具与轻量 Spy 工厂：
 * - 统一复导 `@helmx/test-kit` 同构原语，避免测试散落重复定义 DTO 与异步工具；
 * - 保持零 Radix / `@helmx/plugin-client` 运行时静态依赖，
 *   可安全在 `ensureHappyDom()` 之前静态导入。
 */
import {
  createLocaleTranslator,
  type AskSpec,
  type CallActionOptions,
  type CloseScreenOptions,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxLocale,
  type HelmxSnapshot,
  type OpenAgentStandbyOptions,
  type OpenScreenOptions,
  type PluginClientContext,
  type PluginNotifyOptions,
  type UiNoticeLevel,
  type PluginSummary,
  type Profile,
  type SkillSummary,
  type WhenBusy,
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

export interface SpyPluginClientContext extends PluginClientContext {
  actionCalls: Array<{ actionId: string; input: unknown; options?: CallActionOptions }>
  fetchRouteCalls: Array<{ path: string; init?: RequestInit }>
  submitInputCalls: Array<{ text: string; options?: { conversationId?: number; whenBusy?: WhenBusy } }>
  openScreenCalls: Array<{ target: string; options?: OpenScreenOptions }>
  closeScreenCalls: Array<{ target: string; options?: CloseScreenOptions }>
  openSplitScreenCalls: string[]
  openAgentStandbyCalls: Array<{ profileId?: string; options?: OpenAgentStandbyOptions }>
  openConversationInSplitCalls: number[]
  openArtifactCalls: string[]
  openWorkbenchCalls: Array<{ panelId?: string; params?: Record<string, unknown> }>
  closeWorkbenchCalls: number
  notifyCalls: Array<{
    message: string
    tone?: UiNoticeLevel
    options?: PluginNotifyOptions
  }>
}

export type SpyHostOverrides = Partial<PluginClientContext>

/**
 * 构造带调用记录的 `PluginClientContext` 测试桩：
 * - 所有动作/导航/通知调用均记录至 `*Calls` 数组；
 * - 覆写 `callAction` / `fetchRoute` 等回调时仍保留调用记录，避免测试手写双份桩逻辑。
 */
export function makeSpyHost(overrides: SpyHostOverrides = {}): SpyPluginClientContext {
  const locale: HelmxLocale = overrides.locale ?? 'en'
  const translate = overrides.translate ?? createLocaleTranslator(locale)
  const actionCalls: SpyPluginClientContext['actionCalls'] = []
  const fetchRouteCalls: SpyPluginClientContext['fetchRouteCalls'] = []
  const submitInputCalls: SpyPluginClientContext['submitInputCalls'] = []
  const openScreenCalls: SpyPluginClientContext['openScreenCalls'] = []
  const closeScreenCalls: SpyPluginClientContext['closeScreenCalls'] = []
  const openSplitScreenCalls: SpyPluginClientContext['openSplitScreenCalls'] = []
  const openAgentStandbyCalls: SpyPluginClientContext['openAgentStandbyCalls'] = []
  const openConversationInSplitCalls: SpyPluginClientContext['openConversationInSplitCalls'] = []
  const openArtifactCalls: SpyPluginClientContext['openArtifactCalls'] = []
  const openWorkbenchCalls: SpyPluginClientContext['openWorkbenchCalls'] = []
  const notifyCalls: SpyPluginClientContext['notifyCalls'] = []

  const ctx: SpyPluginClientContext = {
    pluginId: overrides.pluginId ?? 'builtin:test',
    theme: overrides.theme ?? 'light',
    locale,
    translate,
    ...(overrides.conversationId !== undefined ? { conversationId: overrides.conversationId } : {}),
    ...(overrides.composer !== undefined ? { composer: overrides.composer } : {}),
    ...(overrides.requestChannelTicket !== undefined
      ? { requestChannelTicket: overrides.requestChannelTicket }
      : {}),
    ...(overrides.openWorkspaceFile !== undefined
      ? { openWorkspaceFile: overrides.openWorkspaceFile }
      : {}),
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
    callAction: async (actionId, input, options) => {
      actionCalls.push({ actionId, input, ...(options !== undefined ? { options } : {}) })
      return overrides.callAction !== undefined ? overrides.callAction(actionId, input, options) : {}
    },
    fetchRoute: async (path, init) => {
      fetchRouteCalls.push({ path, ...(init !== undefined ? { init } : {}) })
      return overrides.fetchRoute !== undefined
        ? overrides.fetchRoute(path, init)
        : new Response(null, { status: 204 })
    },
    submitInput: async (text, options) => {
      submitInputCalls.push({ text, ...(options !== undefined ? { options } : {}) })
      if (overrides.submitInput !== undefined) {
        await overrides.submitInput(text, options)
      }
    },
    openScreen: (target, options) => {
      openScreenCalls.push({ target, ...(options !== undefined ? { options } : {}) })
      overrides.openScreen?.(target, options)
    },
    closeScreen: (target, options) => {
      closeScreenCalls.push({ target, ...(options !== undefined ? { options } : {}) })
      overrides.closeScreen?.(target, options)
    },
    openSplitScreen: (target) => {
      openSplitScreenCalls.push(target)
      overrides.openSplitScreen?.(target)
    },
    openAgentStandby: (profileId, options) => {
      openAgentStandbyCalls.push({ profileId, ...(options !== undefined ? { options } : {}) })
      overrides.openAgentStandby?.(profileId, options)
    },
    openConversationInSplit: (conversationId) => {
      openConversationInSplitCalls.push(conversationId)
      overrides.openConversationInSplit?.(conversationId)
    },
    openArtifact: (artifactId, options) => {
      openArtifactCalls.push(artifactId)
      overrides.openArtifact?.(artifactId, options)
    },
    openWorkbench: (panelId, params) => {
      openWorkbenchCalls.push({
        ...(panelId !== undefined ? { panelId } : {}),
        ...(params !== undefined ? { params } : {}),
      })
      overrides.openWorkbench?.(panelId, params)
    },
    closeWorkbench: () => {
      ctx.closeWorkbenchCalls += 1
      overrides.closeWorkbench?.()
    },
    notify: (message, tone, options) => {
      notifyCalls.push({
        message,
        ...(tone !== undefined ? { tone } : {}),
        ...(options !== undefined ? { options } : {}),
      })
      overrides.notify?.(message, tone, options)
    },
    getPluginDoc: overrides.getPluginDoc ?? (async () => undefined),
    getPluginSessionDoc: overrides.getPluginSessionDoc ?? (async () => undefined),
  }
  return ctx
}
