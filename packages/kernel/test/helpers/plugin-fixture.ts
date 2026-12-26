/**
 * Canonical `PluginHost` test fixtures for `packages/kernel/test/plugin*.test.ts`.
 * Consolidates `makeHost` / `makeHostApi` / `MemorySessionDocStore` / auto-cleaned temp PluginHost
 * setup across kernel plugin suites.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type ConversationSummary,
  type HelmxHostApi,
  type InputHookPayload,
  type PluginDefinition,
  type PluginSummary,
  type PluginUiContribution,
} from '@helmx/protocol'
import {
  PluginHost,
  type PluginConfigStore,
  type PluginHostBackend,
  type PluginHostOptions,
} from '../../src/plugins/index.js'
export { MemorySessionDocStore } from '../../src/testing.js'
import {
  MemoryDocStore,
  createPluginHostBackendFixture,
  makeConversationSummary,
  useTempDir as allocTempDir,
  type CleanupRegistrar,
} from '../helpers.js'

export function makeConversation(
  id: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return makeConversationSummary({ id, profileId: 'default', ...overrides })
}

/**
 * PluginHost backend fixture recording `manageConversation`, `onEvent`, `dispatchTrigger`,
 * `deliverAgentReport`, and `emitEvent` calls for lifecycle and event assertions.
 */
export function makeHostApi(
  events: string[] = [],
  eventPayloads: Array<{ type: string; payload: unknown }> = [],
  overrides: Partial<PluginHostBackend> = {},
): PluginHostBackend {
  return {
    ...createPluginHostBackendFixture(),
    dispatchTrigger: async () => { events.push('dispatchTrigger') },
    deliverAgentReport: async () => { events.push('deliverAgentReport') },
    createConversation: async (init) => ({ ...makeConversation(42), title: init.title ?? 'new' }),
    listConversations: () => [makeConversation(1)],
    getConversation: (id) => makeConversation(id),
    updateConversation: async (id) => makeConversation(id),
    manageConversation: (id, pluginId) => {
      events.push(`manage:${pluginId}:${id}`)
      return () => events.push(`release:${pluginId}:${id}`)
    },
    markConversationOwnership: () => {},
    createAsk: async () => ({ id: 'ask-1', status: 'answered', answers: {} }),
    cancelAsk: async () => {},
    onEvent: () => () => { events.push('unregister-workflow-settled') },
    getConversationOwnership: () => 'human',
    spawnAgent: async () => ({}),
    runGate: async () => ({ ok: true, output: '' }),
    execEnv: async () => {
      throw new HelmxError('unsupported', 'this fixture do not execute node command', 501)
    },
    emitEvent(type: string, payload: unknown) {
      events.push(`event:${type}`)
      eventPayloads.push({ type, payload })
    },
    ...overrides,
  }
}

type HumanChannel = NonNullable<PluginHostBackend['humanChannel']>

export function stubHumanChannel(overrides: Partial<HumanChannel> = {}): HumanChannel {
  const unused = async (): Promise<never> => { throw new Error('unused') }
  return {
    submitInput: async () => ({ status: 'accepted', submissionId: 1 }),
    waitForInput: unused,
    withdrawQueuedInput: async () => ({ status: 'withdrawn' }),
    continueConversation: async () => ({ status: 'accepted', submissionId: 2 }),
    abortConversation: async () => {},
    resetConversation: unused,
    compactConversation: unused,
    createConversation: unused,
    forkConversation: unused,
    updateConversation: unused,
    listAsks: () => [],
    getAsk: () => undefined,
    answerAsk: async () => {},
    ...overrides,
  }
}

export function makeInput(over: Partial<InputHookPayload> = {}): InputHookPayload {
  return {
    conversationId: 1,
    input: { id: 'inp-1', text: 'hello', origin: 'human', createdAt: 1 },
    ...over,
  }
}

/** Capture the host for the registration epoch. Tests that observe re-enable capture each epoch separately. */
export async function captureHostApi(host: PluginHost, id: string) {
  let api!: HelmxHostApi
  await host.register(makeTestPlugin(id, (ctx) => { api = ctx.host }), { enabled: true })
  return api
}

/** Builds a minimal `PluginDefinition` with optional dependencies and custom `definePlugin` body. */
export function makeTestPlugin(
  id: string,
  definePlugin: PluginDefinition['definePlugin'] = () => {},
  extra: Omit<PluginDefinition, 'id' | 'definePlugin'> = {},
): PluginDefinition {
  return { id, ...extra, definePlugin }
}

export class MemoryToggleStore implements PluginConfigStore {
  enabled = new Map<string, boolean>()
  configs = new Map<string, Record<string, unknown>>()
  onSetEnabled?: (pluginId: string, enabled: boolean) => Promise<void> | void
  failSetEnabled: Error | undefined
  get(pluginId: string): Record<string, unknown> { return { ...(this.configs.get(pluginId) ?? {}) } }
  set(pluginId: string, value: Record<string, unknown>): void { this.configs.set(pluginId, { ...value }) }
  getEnabled(pluginId: string): boolean | undefined { return this.enabled.get(pluginId) }
  async setEnabled(pluginId: string, on: boolean): Promise<void> {
    if (this.failSetEnabled) throw this.failSetEnabled
    if (this.onSetEnabled) await this.onSetEnabled(pluginId, on)
    this.enabled.set(pluginId, on)
  }
}

export function servicePlugin(id: string, opts: { onInput?: () => void; onStart?: () => void; onStop?: () => void; liveTasks?: () => string[] } = {}): PluginDefinition {
  return makeTestPlugin(id, (ctx) => {
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string', 'x-helmx': { title: 'Endpoint' } } } })
    ctx.ui.sidebarItem({ id: 'nav', label: 'Navigation' })
    ctx.hook.onInput(() => { opts.onInput?.(); return { action: 'continue' } })
    ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
    void ctx.host.manageConversation(7)
    ctx.service({
      id: 'daemon',
      start: () => opts.onStart?.(),
      stop: () => opts.onStop?.(),
      ...(opts.liveTasks ? { liveTasks: opts.liveTasks } : {}),
    })
  })
}

export interface TestPluginHostOptions
  extends Omit<Partial<PluginHostOptions>, 'dataDir' | 'host' | 'docs'> {
  dataDir?: string
  docs?: MemoryDocStore
  events?: string[]
  eventPayloads?: Array<{ type: string; payload: unknown }>
  host?: PluginHostBackend
  hostOverrides?: Partial<PluginHostBackend>
}

/** Creates a self-contained `PluginHost` test fixture with pre-wired event capture and `MemoryDocStore`. */
export function createTestPluginHost(opts: TestPluginHostOptions = {}) {
  const {
    dataDir = join(tmpdir(), 'helmx-test-plugins'),
    docs = new MemoryDocStore(),
    events = [],
    eventPayloads = [],
    host: customBackend,
    hostOverrides,
    buildProvider,
    ...rest
  } = opts
  const backend: PluginHostBackend = customBackend ?? makeHostApi(events, eventPayloads, hostOverrides)
  const host = new PluginHost({
    ...rest,
    buildProvider: buildProvider ?? createPluginBuildProvider(),
    dataDir,
    host: backend,
    docs,
  })
  return { dataDir, host, backend, docs, events, eventPayloads }
}

/**
 * Opens an auto-cleaned `PluginHost` against a fresh temp `dataDir` (or `opts.dataDir`),
 * disposing the host before removing its directory on test finish.
 */
export async function openTestPluginHost(
  t: CleanupRegistrar,
  opts: TestPluginHostOptions & { prefix?: string } = {},
) {
  const { prefix, dataDir: explicitDir, ...rest } = opts
  const dataDir = explicitDir ?? allocTempDir(t, prefix ?? 'helmx-plugin-host-')
  const bundle = createTestPluginHost({ ...rest, dataDir })
  t.onTestFinished(() => bundle.host.dispose().catch(() => {}))
  return bundle
}

/** Filter captured `plugin.changed` event payloads. */
export function changedPayloadsOf(eventPayloads: Array<{ type: string; payload: unknown }>) {
  return eventPayloads
    .filter((e) => e.type === 'plugin.changed')
    .map((e) => e.payload as { plugin: PluginSummary; ui: PluginUiContribution[] })
}

/** Declare a full plugin with UI / action / tool / service / host assets (injectable stop handler). */
export function fullPlugin(id: string, stop: () => void): PluginDefinition {
  return {
    id,
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'scr', label: 'screen' })
      ctx.ui.sidebarItem({ id: 'nav', label: 'navigation' })
      ctx.action({
        id: 'act',
        description: 'action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        exposeAsTool: true,
        handler: () => ({ ok: true }),
      })
      ctx.tool({
        name: 'direct_tool',
        description: 'tool',
        inputSchema: { type: 'object' },
        execute: () => 'ok',
      })
      ctx.service({ id: 'svc', start: () => {}, stop })
      void ctx.host.manageConversation(7)
    },
  }
}
