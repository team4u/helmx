/**
 * Shared conversation/tracker/model/thinking test fixtures for `@helmx/kernel` tests.
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { HelmxError } from '@helmx/protocol'
import type {
  ConversationLive,
  InputHookPayload,
  ConversationSummary,
  TurnSettledPayload,
} from '@helmx/protocol'
import { ConversationTracker, type TrackerEvents } from '../../src/runtime/conversations.js'
import type { KernelRuntime } from '../../src/runtime/index.js'
import { getSdkConversation } from '../../src/runtime/sdk-ids.js'
import { initialConversationState, type ConvMeta } from '../../src/runtime/store/conversation-repo.js'
import { createBarrier, deferred, makeFauxModels, type CleanupRegistrar } from '../helpers.js'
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
  const core = fauxProvider({
    provider: options.provider,
    models: options.models.map((model) => ({ ...model, reasoning: model.reasoning ?? true })),
  })
  for (const [i, model] of core.models.entries()) {
    const levels = options.models[i]!.thinkingLevelMap
    if (levels) model.thinkingLevelMap = levels
  }
  return { core, provider: core.provider }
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

export function harnessOf(kernel: KernelRuntime): Harness {
  return kernel['harness']
}

/** Keep the input hook suspended while a second write advances the conversation. */
export async function pauseInput(
  t: CleanupRegistrar, kernel: KernelRuntime, id: string, matches: (payload: InputHookPayload) => boolean,
) {
  const barrier = createBarrier(t)
  await kernel.plugins.register({
    id,
    definePlugin(ctx) {
      ctx.hook.onInput(async (payload) => {
        if (matches(payload)) await barrier.wait()
      })
    },
  })
  return barrier
}

/** Pause an SDK lookup before I/O. Restore it on failure as well as explicit release. */
export function pauseLookup(
  t: CleanupRegistrar, kernel: KernelRuntime, slot: 'conversation' | 'submission', target?: number,
) {
  type Lookup = (id: never, ctx: Parameters<Harness['conversation']>[1]) => Promise<unknown>
  const harness: Record<typeof slot, Lookup> = harnessOf(kernel)
  const original = harness[slot]
  const barrier = createBarrier()
  const lookup = original.bind(harness)
  let armed = true
  const paused: Lookup = (id, ctx) => {
    if (!armed || (target !== undefined && target !== Number(id))) return lookup(id, ctx)
    armed = false
    return barrier.wait().then(() => lookup(id, ctx))
  }
  harness[slot] = paused
  const release = () => {
    if (harness[slot] === paused) harness[slot] = original
    barrier.release()
  }
  t.onTestFinished(release)
  return { entered: barrier.entered, release }
}

export function trackerOf(kernel: KernelRuntime): ConversationTracker {
  return kernel['tracker']
}

/** Reads the live SDK `agent` record backing a runtime conversation. */
export async function sdkAgent(kernel: KernelRuntime, id: number) {
  const conv = await getSdkConversation(harnessOf(kernel), id, BACKGROUND_CONTEXT)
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
  const summary = kernel.conversations.getConversation(id)
  assert.equal(summary.thinkingLevel, effective)
  assert.equal(summary.thinkingLevelOverride, override)
  assert.equal((await sdkAgent(kernel, id)).thinkingLevel, effective || 'off', 'real SDK state must match mirror')
}

/** Creates a valid `ConvMeta` mirror row for raw `ConversationTracker` tests. */
export function makeConvMeta(id: number, overrides: Partial<ConvMeta> = {}): ConvMeta {
  return {
    id,
    title: `conversation ${id}`,
    profileId: 'assistant',
    nodeId: 'local',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    ...initialConversationState(Date.now()),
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

/** Compare just the stated fields, including explicit expectations of undefined. */
export function assertConvFields(summary: ConversationSummary, expected: Partial<ConversationSummary>) {
  for (const key of Object.keys(expected) as (keyof ConversationSummary)[]) {
    assert.deepEqual(summary[key], expected[key], `conversation ${summary.id}.${key}`)
  }
}

/** Pass a test context for automatic cleanup, or unsubscribe explicitly before a restart. */
export function recordUpserts(kernel: KernelRuntime, conversationId?: number, t?: CleanupRegistrar) {
  const frames: ConversationSummary[] = []
  const stop = kernel.events.subscribe(({ event }) => {
    if (event.type !== 'conversation.upsert' || !('conversation' in event)) return
    if (conversationId === undefined || event.conversation.id === conversationId) frames.push(event.conversation)
  })
  t?.onTestFinished(stop)
  return { frames, stop }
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
  const gate = createBarrier(t)
  await kernel.plugins.register({
    id: pluginId,
    definePlugin(ctx) {
      ctx.tool({
        name: toolName,
        description: 'holds turn open until gate opens',
        inputSchema: { type: 'object', additionalProperties: false },
        execute: async () => {
          await gate.wait()
          return result
        },
      })
    },
  })
  kernel.refreshPluginTools()
  return { started: gate.entered, release: gate.release }
}

interface TrackerHarnessOptions {
  registry?: ReturnType<typeof createRegistry>
  settings?: Parameters<typeof Harness.open>[1]['settings']
  fauxOptions?: Parameters<typeof makeFauxModels>[0]
  autoResume?: boolean
}

type SdkConversation = Awaited<ReturnType<Harness['createConversation']>>
type TrackerHarness = Awaited<ReturnType<typeof openStoreAt>> & {
  harness: Harness
  tracker: ConversationTracker
  faux: ReturnType<typeof makeFauxModels>['faux']
  createConv(meta?: Partial<ConvMeta>): Promise<{ conv: SdkConversation; id: number }>
}

/** Keep resume, mirror creation and observation separate for the restart and history tests. */
export async function openTrackerHarness(
  dir: string, options: TrackerHarnessOptions = {}, events: Partial<TrackerEvents> = {},
): Promise<TrackerHarness> {
  const { database, store } = await openStoreAt(dir)
  const { models, faux } = makeFauxModels(options.fauxOptions)
  const harness = await Harness.open(database.storage, {
    models: () => models,
    registry: options.registry ?? createRegistry(),
    ...(options.settings !== undefined ? { settings: options.settings } : {}),
  }, BACKGROUND_CONTEXT)
  if (options.autoResume !== false) harness.resume()
  const tracker = new ConversationTracker({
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
  async function createConv(meta?: Partial<ConvMeta>) {
    const conv = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      BACKGROUND_CONTEXT,
    )
    const id = conv.id as number
    if (meta) store.upsertConv(makeConvMeta(id, meta))
    return { conv, id }
  }
  async function close() {
    tracker.close()
    try {
      await harness.close(BACKGROUND_CONTEXT)
      const err = await store.close()
      if (err !== undefined) throw new HelmxError('store_flush_failed', String(err), 500)
    } finally {
      await database.close()
    }
  }
  return { database, store, harness, faux, tracker, createConv, close }
}

/** Seed and observe a fresh conversation when a test does not need to control adoption. */
export async function openRawTracker(
  t: CleanupRegistrar, dir: string, events: Partial<TrackerEvents>, options: TrackerHarnessOptions = {},
): Promise<TrackerHarness & { conv: SdkConversation; conversationId: number }> {
  const raw = await openTrackerHarness(dir, options, { onLiveChanged: () => {}, ...events })
  t.onTestFinished(raw.close)
  const { conv, id } = await raw.createConv({})
  await raw.tracker.observe(id)
  return { ...raw, conv, conversationId: id }
}
