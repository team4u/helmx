/**
 * Shared conversation/tracker/model/thinking test fixtures for `@helmx/kernel` tests.
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { createProvider } from '@earendil-works/pi-ai/models'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import type {
  ConversationLive,
  ConversationSummary,
  HelmxEventFrame,
  TurnSettledPayload,
} from '@helmx/protocol'
import { ConversationTracker, type TrackerEvents } from '../../src/runtime/conversations.js'
import type { KernelRuntime } from '../../src/runtime/index.js'
import { getSdkConversation } from '../../src/runtime/sdk-ids.js'
import type { HelmxDatabase } from '../../src/runtime/sqlite.js'
import type { HelmxStore, ConvMeta } from '../../src/runtime/store.js'
import { deferred, makeFauxModels, type CleanupRegistrar } from '../helpers.js'
import type { TestRuntime } from './runtime-fixture.js'
import { openStoreAt } from './store-fixture.js'

export const FULL_THINKING_MAP: Record<string, string | null> = {
  off: null,
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

/** Clears `HELMX_MODEL` for the duration of a test file and restores it in `afterAll`. */
export function installCleanModelEnv(): void {
  let saved: string | undefined
  beforeAll(() => {
    saved = process.env['HELMX_MODEL']
    delete process.env['HELMX_MODEL']
  })
  afterAll(() => {
    if (saved === undefined) delete process.env['HELMX_MODEL']
    else process.env['HELMX_MODEL'] = saved
  })
}

export interface ReasoningFauxModelSpec {
  id: string
  name?: string
  reasoning?: boolean
  thinkingLevelMap?: Record<string, string | null>
}

/** Builds a faux provider whose models carry explicit `reasoning` / `thinkingLevelMap` metadata. */
export function createReasoningFauxProvider(options: {
  provider: string
  models: ReasoningFauxModelSpec[]
}) {
  const core = createFauxCore({
    provider: options.provider,
    models: options.models.map((m) => ({ id: m.id, name: m.name ?? m.id })),
  })
  const models = core.models.map((m, idx) => {
    const spec = options.models[idx]!
    return {
      ...m,
      reasoning: spec.reasoning ?? true,
      ...(spec.thinkingLevelMap !== undefined ? { thinkingLevelMap: spec.thinkingLevelMap } : {}),
    }
  })
  const provider = createProvider({
    id: core.provider,
    auth: { apiKey: { name: options.provider, resolve: async () => ({ auth: {} }) } },
    models,
    api: {
      stream: core.stream as never,
      streamSimple: core.streamSimple as never,
      fetchDeferred: core.fetchDeferred as never,
      cancelDeferred: core.cancelDeferred as never,
    },
  })
  return { core, provider }
}

/** Builds a minimal pi-ai `Model` for custom-provider tests. */
export function makeTestModel(provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id,
    name: id,
    api: 'openai-completions' as Api,
    provider,
    baseUrl: 'http://127.0.0.1:0',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    ...extra,
  }
}

/** Builds a minimal pi-ai `AssistantMessage` for custom-provider / observer tests. */
export function makeAssistantReply(
  provider: string,
  model: string,
  text: string,
  opts: { stopReason?: AssistantMessage['stopReason']; inputTokens?: number; outputTokens?: number } = {},
): AssistantMessage {
  const input = opts.inputTokens ?? 50
  const output = opts.outputTokens ?? 10
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider,
    model,
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.stopReason ?? 'stop',
    timestamp: Date.now(),
  }
}

/** Reads the live SDK `agent` record backing a runtime conversation. */
export async function sdkAgent(kernel: KernelRuntime, id: number) {
  const harness = (kernel as unknown as { harness: Parameters<typeof getSdkConversation>[0] }).harness
  const conv = await getSdkConversation(harness, id, BACKGROUND_CONTEXT)
  assert.ok(conv)
  return conv.agent(BACKGROUND_CONTEXT)
}

/** Asserts that conversation mirror thinking level/override and SDK agent thinkingLevel stay aligned. */
export async function assertThinking(
  kernel: KernelRuntime,
  id: number,
  effective: string,
  override?: string,
): Promise<void> {
  const summary = kernel.conversations.getConversation(id) as ConversationSummary & {
    thinkingLevelOverride?: string
  }
  assert.equal(summary.thinkingLevel, effective)
  assert.equal(summary.thinkingLevelOverride, override)
  assert.equal((await sdkAgent(kernel, id)).thinkingLevel, effective || 'off', 'real SDK state must match mirror')
}

/** Creates a valid `ConvMeta` mirror row for raw `ConversationTracker` tests. */
export function makeConvMeta(id: number, overrides: Partial<ConvMeta> = {}): ConvMeta {
  const now = Date.now()
  return {
    id,
    title: `conversation ${id}`,
    profileId: 'assistant',
    nodeId: 'local',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    unread: false,
    pinned: false,
    stateChangeSeq: 1,
    completionSeq: 0,
    runDurationMs: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/** Finds the current live snapshot for `conversationId`, if present. */
export function findLive(kernel: KernelRuntime, conversationId: number): ConversationLive | undefined {
  return (kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conversationId)
}

/** Registers a plugin collecting `turn_settled` payloads. */
export async function collectSettled(
  kernel: KernelRuntime,
  pluginId = 'test:settled-collector',
): Promise<TurnSettledPayload[]> {
  const settled: TurnSettledPayload[] = []
  await kernel.plugins.register({
    id: pluginId,
    definePlugin(ctx) {
      ctx.hook.onTurnSettled((payload) => {
        settled.push(payload)
      })
    },
  })
  return settled
}

/** Subscribes to `conversation.upsert` frames for `conversationId` (or all conversations when omitted). */
export function recordUpserts(
  kernel: KernelRuntime,
  conversationId?: number,
): {
  frames: ConversationSummary[]
  events: Array<{ conversation: ConversationSummary; seq: number }>
  stop: () => void
} {
  const frames: ConversationSummary[] = []
  const events: Array<{ conversation: ConversationSummary; seq: number }> = []
  const stop = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'conversation.upsert') return
    const conversation = (frame.event as { conversation?: ConversationSummary }).conversation
    if (!conversation) return
    if (conversationId !== undefined && conversation.id !== conversationId) return
    frames.push(conversation)
    events.push({ conversation, seq: frame.seq })
  })
  return { frames, events, stop }
}

/** Extracts plain text from either a string or a pi-ai content block array. */
export function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type?: string; text?: string } => typeof b === 'object' && b !== null)
    .map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('')
}

/** Sets a faux response that signals `started` and waits on `resolve()` (or abort signal). */
export function holdNextTurn(kernel: TestRuntime, t: CleanupRegistrar, replyText = 'unused') {
  const started = deferred<void>()
  const gate = deferred<ReturnType<typeof fauxAssistantMessage>>()
  t.onTestFinished(() => gate.resolve(fauxAssistantMessage(replyText)))
  kernel.__faux.setResponses([
    async (_ctx, opts) => {
      started.resolve()
      opts?.signal?.addEventListener('abort', () => gate.resolve(fauxAssistantMessage(replyText)), { once: true })
      return opts?.signal?.aborted ? fauxAssistantMessage(replyText) : gate.promise
    },
  ])
  return { started: started.promise, resolve: (text = 'done') => gate.resolve(fauxAssistantMessage(text)) }
}

/** Registers a tool plugin that holds execution open until `release()` is called. */
export async function registerHoldTool(
  kernel: TestRuntime,
  t: CleanupRegistrar,
  pluginId: string,
  toolName: string,
  result = 'step-ok',
) {
  const started = deferred<void>()
  const gate = deferred<void>()
  t.onTestFinished(() => {
    started.resolve()
    gate.resolve()
  })
  await kernel.plugins.register({
    id: pluginId,
    definePlugin(ctx) {
      ctx.tool({
        name: toolName,
        description: 'holds turn open until gate opens',
        inputSchema: { type: 'object', additionalProperties: false },
        execute: async () => {
          started.resolve()
          await gate.promise
          return result
        },
      })
    },
  })
  kernel.refreshPluginTools()
  return { started: started.promise, release: () => gate.resolve() }
}

export interface RawTrackerHandle {
  database: HelmxDatabase
  store: HelmxStore
  harness: Harness
  tracker: ConversationTracker
  faux: ReturnType<typeof makeFauxModels>['faux']
  models: ReturnType<typeof makeFauxModels>['models']
  conversationId: number
  close: () => Promise<void>
}

interface TrackerHarnessOptions {
  registry?: ReturnType<typeof createRegistry>
  settings?: Parameters<typeof Harness.open>[1]['settings']
  fauxOptions?: Parameters<typeof makeFauxModels>[0]
  autoResume?: boolean
}

interface TrackerHarnessHandle {
  database: HelmxDatabase
  store: HelmxStore
  harness: Harness
  faux: ReturnType<typeof makeFauxModels>['faux']
  models: ReturnType<typeof makeFauxModels>['models']
  makeTracker: (events?: Partial<TrackerEvents>) => ConversationTracker
}

/** Opens the real SDK and store before the test creates or recovers its own conversation. */
export async function openTrackerHarness(dir: string, options: TrackerHarnessOptions = {}): Promise<TrackerHarnessHandle> {
  const { database, store } = await openStoreAt(dir)
  const { models, faux } = makeFauxModels(options.fauxOptions)
  const harness = await Harness.open(database.storage, {
    models: () => models,
    registry: options.registry ?? createRegistry(),
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
  }, BACKGROUND_CONTEXT)
  if (options.autoResume !== false) harness.resume()
  const makeTracker = (events: Partial<TrackerEvents> = {}) => new ConversationTracker({
    harness,
    store,
    events: {
      onSummaryChanged: () => {},
      onInputCommitted: () => {},
      onAssistantText: () => {},
      onTurnSettled: () => {},
      ...events,
    },
  })
  return { database, store, harness, faux, models, makeTracker }
}

/** Opens a real tracker with one seeded conversation. */
export async function openRawTracker(
  dir: string,
  events: Partial<TrackerEvents> = {},
  options: TrackerHarnessOptions & { observe?: boolean } = {},
): Promise<RawTrackerHandle> {
  const { database, store, harness, faux, models, makeTracker } = await openTrackerHarness(dir, options)
  const tracker = makeTracker({ onLiveChanged: () => {}, ...events })
  const conv = await harness.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    BACKGROUND_CONTEXT,
  )
  const conversationId = conv.id as number
  store.upsertConv(makeConvMeta(conversationId))
  if (options.observe !== false) await tracker.observe(conversationId)
  return {
    database,
    store,
    harness,
    tracker,
    faux,
    models,
    conversationId,
    close: async () => {
      for (const { id } of store.listConvs()) tracker.stopObserving(id)
      await harness.close(BACKGROUND_CONTEXT).catch(() => {})
      await database.close().catch(() => {})
    },
  }
}
