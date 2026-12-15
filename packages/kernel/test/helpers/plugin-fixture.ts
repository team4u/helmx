/**
 * Canonical `PluginHost` test fixtures for `packages/kernel/test/plugin*.test.ts`.
 * Consolidates `makeHost` / `makeHostApi` / `MemorySessionDocStore` / auto-cleaned temp PluginHost
 * setup across kernel plugin suites (`plugins-fixture.ts` re-exports from here).
 */
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type ConversationSummary,
  type InputHookPayload,
  type PluginBuildProvider,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  PluginHost,
  type PluginConfigStore,
  type PluginHostBackend,
  type PluginHostOptions,
  type PluginSessionDocStore,
} from '../../src/plugins/index.js'
import {
  MemoryDocStore,
  cleanupDir,
  createPluginHostBackendFixture,
  makeConversationSummary,
  makeTempDir,
  type CleanupRegistrar,
} from '../helpers.js'

/** In-memory `PluginSessionDocStore` for unit tests of `ctx.sessionDoc` and doc limits. */
export class MemorySessionDocStore implements PluginSessionDocStore {
  readonly store = new Map<string, string>()
  flushed = false

  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.store.get(`${pluginId}\0${name}\0${conversationId}`)
  }
  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.store.set(`${pluginId}\0${name}\0${conversationId}`, valueJson)
  }
  delete(pluginId: string, name: string, conversationId: number): void {
    this.store.delete(`${pluginId}\0${name}\0${conversationId}`)
  }
  listConversationIds(pluginId: string, name: string): number[] {
    const out: number[] = []
    const prefix = `${pluginId}\0${name}\0`
    for (const key of this.store.keys()) {
      if (!key.startsWith(prefix)) continue
      const id = Number(key.split('\0')[2])
      if (Number.isSafeInteger(id) && id > 0) out.push(id)
    }
    return out.sort((a, b) => a - b)
  }
  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) this.store.delete(key)
    }
  }
  async flush(): Promise<void> {
    this.flushed = true
  }
}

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

export function makeInput(over: Partial<InputHookPayload> = {}): InputHookPayload {
  return {
    conversationId: 1,
    input: { id: 'inp-1', text: 'hello', origin: 'human', createdAt: 1 },
    ...over,
  }
}

function matchesHelmxError(
  err: unknown,
  code: string,
  status?: number,
  messageIncludes?: string | RegExp,
): err is HelmxError {
  assert.ok(err instanceof HelmxError, `expected HelmxError(${code}), got: ${String(err)}`)
  assert.equal(err.code, code)
  if (status !== undefined) assert.equal(err.status, status)
  if (typeof messageIncludes === 'string') {
    assert.ok(err.message.includes(messageIncludes), `expected message to include "${messageIncludes}", got "${err.message}"`)
  } else if (messageIncludes instanceof RegExp) {
    assert.match(err.message, messageIncludes)
  }
  return true
}

/** Predicate for `assert.throws` / `assert.rejects` checking `HelmxError` code, optional status, and optional message substring/regex. */
export function isHelmxError(
  code: string,
  status?: number,
  messageIncludes?: string | RegExp,
): (err: unknown) => boolean {
  return (err) => matchesHelmxError(err, code, status, messageIncludes)
}

/** Assert a synchronous callback throws a `HelmxError` with the expected error code, optional HTTP status, and optional message check. */
export function throwsCode(
  fn: () => unknown,
  code: string,
  status?: number,
  messageIncludes?: string | RegExp,
): HelmxError {
  let caught: HelmxError | undefined
  assert.throws(fn, (err: unknown) => {
    matchesHelmxError(err, code, status, messageIncludes)
    caught = err as HelmxError
    return true
  })
  return caught!
}

/** Assert an async callback/promise rejects with a `HelmxError` matching code, optional HTTP status, and optional message check. */
export async function rejectsCode(
  fn: (() => Promise<unknown>) | Promise<unknown>,
  code: string,
  status?: number,
  messageIncludes?: string | RegExp,
): Promise<HelmxError> {
  let caught: HelmxError | undefined
  await assert.rejects(fn, (err: unknown) => {
    matchesHelmxError(err, code, status, messageIncludes)
    caught = err as HelmxError
    return true
  })
  return caught!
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
  return createTestPluginHost(opts).host
}

/** Builds a minimal `PluginDefinition` with optional dependencies and custom `definePlugin` body. */
export function makeTestPlugin(
  id: string,
  definePlugin: PluginDefinition['definePlugin'] = () => {},
  extra: Omit<PluginDefinition, 'id' | 'definePlugin'> = {},
): PluginDefinition {
  return { id, ...extra, definePlugin }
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

export interface TestPluginHostBundle {
  dataDir: string
  host: PluginHost
  backend: PluginHostBackend
  docs: MemoryDocStore
  events: string[]
  eventPayloads: Array<{ type: string; payload: unknown }>
}

/** Creates a self-contained `PluginHost` test fixture with pre-wired event capture and `MemoryDocStore`. */
export function createTestPluginHost(opts: TestPluginHostOptions = {}): TestPluginHostBundle {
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
 * optionally registers `plugins`, and disposes the host before removing the temp dir on test finish.
 */
export async function openTestPluginHost(
  t: CleanupRegistrar,
  opts: TestPluginHostOptions & { prefix?: string; plugins?: readonly PluginDefinition[] } = {},
): Promise<TestPluginHostBundle> {
  const { prefix, plugins, dataDir: explicitDir, ...rest } = opts
  const ownedDir = explicitDir === undefined
  const dataDir = explicitDir ?? (await makeTempDir(prefix ?? 'helmx-plugin-host-'))
  const bundle = createTestPluginHost({ ...rest, dataDir })
  t.onTestFinished(async () => {
    await bundle.host.dispose().catch(() => {})
    if (ownedDir) await cleanupDir(dataDir)
  })
  for (const plugin of plugins ?? []) {
    await bundle.host.register(plugin, { enabled: true })
  }
  return bundle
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
