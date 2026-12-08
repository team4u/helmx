/**
 * Shared PluginHost test fixtures for `packages/kernel/test/plugins*.test.ts`.
 */
import assert from 'node:assert/strict'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type InputHookPayload,
  type PluginBuildProvider,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  PluginHost,
  type PluginConfigStore,
  type PluginHostBackend,
} from '../../src/plugins/index.js'
import { MemoryDocStore, makeConversationSummary } from '../helpers.js'
import { createPluginHostBackendFixture } from '../helpers.js'

export function makeConversation(id: number) {
  return makeConversationSummary({ id, profileId: 'default' })
}

/**
 * PluginHost backend fixture recording `manageConversation`, `onEvent`, `dispatchTrigger`,
 * `submitInput`, and `emitEvent` calls for lifecycle and event assertions.
 */
export function makeHostApi(
  events: string[] = [],
  eventPayloads: Array<{ type: string; payload: unknown }> = [],
): PluginHostBackend {
  return {
    ...createPluginHostBackendFixture(),
    dispatchTrigger: async () => {
      events.push('dispatchTrigger')
    },
    deliverAgentReport: async () => {
      events.push('deliverAgentReport')
    },
    createConversation: async (init) => ({
      ...makeConversation(42),
      title: init.title ?? 'new',
    }),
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
    onEvent: () => () => {
      events.push('unregister-workflow-settled')
    },
    getConversationOwnership(): 'helmx' | 'human' {
      return 'human'
    },
    spawnAgent: async () => ({}),
    runGate: async () => ({ ok: true, output: '' }),
    execEnv: async () => {
      throw new HelmxError('unsupported', 'this fixture do not execute node command', 501)
    },
    emitEvent(type: string, payload: unknown) {
      events.push(`event:${type}`)
      eventPayloads.push({ type, payload })
    },
  }
}

export function makeInput(over: Partial<InputHookPayload> = {}): InputHookPayload {
  return {
    conversationId: 1,
    input: {
      id: 'inp-1',
      text: 'hello',
      origin: 'human',
      createdAt: 1,
    },
    ...over,
  }
}

/** Assert a synchronous callback throws a `HelmxError` with the expected error code. */
export function throwsCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HelmxError, `expectation HelmxError, actual:${String(err)}`)
    assert.equal(err.code, code)
    return true
  })
}

export function createPluginHostFixture(opts: {
  dataDir: string
  docs: MemoryDocStore
  events: string[]
  eventPayloads: Array<{ type: string; payload: unknown }>
  config?: PluginConfigStore
  buildProvider?: PluginBuildProvider
  deferServices?: boolean
}): PluginHost {
  return new PluginHost({
    buildProvider: opts.buildProvider ?? createPluginBuildProvider(),
    dataDir: opts.dataDir,
    host: makeHostApi(opts.events, opts.eventPayloads),
    docs: opts.docs,
    config: opts.config,
    ...(opts.deferServices !== undefined ? { deferServices: opts.deferServices } : {}),
  })
}

/** Builds a minimal `PluginDefinition` with optional dependencies and custom `definePlugin` body. */
export function makeTestPlugin(
  id: string,
  definePlugin: PluginDefinition['definePlugin'] = () => {},
  extra: Omit<PluginDefinition, 'id' | 'definePlugin'> = {},
): PluginDefinition {
  return { id, ...extra, definePlugin }
}

/** Creates a self-contained `PluginHost` test fixture with pre-wired event capture and `MemoryDocStore`. */
export function createTestPluginHost(opts: {
  dataDir: string
  docs?: MemoryDocStore
  events?: string[]
  eventPayloads?: Array<{ type: string; payload: unknown }>
  config?: PluginConfigStore
  buildProvider?: PluginBuildProvider
  deferServices?: boolean
  hostOverrides?: Partial<PluginHostBackend>
}): {
  host: PluginHost
  docs: MemoryDocStore
  events: string[]
  eventPayloads: Array<{ type: string; payload: unknown }>
} {
  const docs = opts.docs ?? new MemoryDocStore()
  const events = opts.events ?? []
  const eventPayloads = opts.eventPayloads ?? []
  const backend: PluginHostBackend = {
    ...makeHostApi(events, eventPayloads),
    ...(opts.hostOverrides ?? {}),
  }
  const host = new PluginHost({
    buildProvider: opts.buildProvider ?? createPluginBuildProvider(),
    dataDir: opts.dataDir,
    host: backend,
    docs,
    config: opts.config,
    ...(opts.deferServices !== undefined ? { deferServices: opts.deferServices } : {}),
  })
  return { host, docs, events, eventPayloads }
}

/** Filter captured `plugin.changed` event payloads. */
export function changedPayloadsOf(
  eventPayloads: Array<{ type: string; payload: unknown }>,
): Array<{ plugin: { id: string; enabled: boolean }; ui: unknown[] }> {
  return eventPayloads
    .filter((e) => e.type === 'plugin.changed')
    .map((e) => e.payload as { plugin: { id: string; enabled: boolean }; ui: unknown[] })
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
