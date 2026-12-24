/**
 * Shared Proxy-backed `CoreRoutesTarget` / `KernelHttpTarget` mocks, EventHub stubs,
 * HTTP call helpers, SSE parser, and PluginHost harness for `@helmx/hub-http` tests.
 */
import assert from 'node:assert/strict'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import {
  PluginHost,
  ProcessTokenAuthority,
  SecretStash,
  serializeEventFrame,
  type EventStreamHandle,
  type EventStreamSink,
  type PluginHostBackend,
} from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  createHubHandler,
  handleApi,
  type CoreRoutesTarget,
  type HttpEventHub,
  type KernelHttpTarget,
  type ProductRouteHandler,
} from '../../src/index.js'

export class NoopEventHub implements HttpEventHub {
  openStream(): never {
    throw new HelmxError('not_implemented', 'global event stream is not wired in this test kernel', 501)
  }
}

export class TestEventHub implements HttpEventHub {
  seq = 0
  live = 0
  private listeners = new Set<(event: { type: string; payload: unknown }) => void>()
  listenerCount(): number { return this.listeners.size }
  subscribe(listener: (event: { type: string; payload: unknown }) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  publish(type: string, payload: unknown): void {
    this.seq += 1
    for (const listener of this.listeners) listener({ type, payload })
  }
  openStream(sink: EventStreamSink): EventStreamHandle {
    this.live += 1
    let unsubscribe: (() => void) | undefined
    let open = true
    const close = (): void => {
      if (!open) return
      open = false
      this.live -= 1
      unsubscribe?.()
      unsubscribe = undefined
      sink.close()
    }
    return {
      handshake: [serializeEventFrame('snapshot', { seq: 0, conversations: [], pendingAsks: [], plugins: [] })],
      replay: [],
      goLive: (): boolean => {
        if (!open) return false
        unsubscribe = this.subscribe((e) => {
          if (!sink.send(serializeEventFrame(e.type, { seq: this.seq, event: e }))) close()
        })
        return true
      },
      close,
    }
  }
}

export function makeSummary(id: number, title = `conversation ${id}`, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  const now = Date.now()
  return makeConversationSummary({ id, title, model: 'faux/model', createdAt: now, updatedAt: now, ...overrides })
}

export function createHttpTestKernel(overrides: Record<string, unknown> = {}, calls: MockCallLog = newMockCallLog()): KernelHttpTarget {
  return createMockRoutesKernel(calls, { events: new NoopEventHub(), ...overrides } as Partial<CoreRoutesTarget>) as unknown as KernelHttpTarget
}

export interface CallHubOptions {
  body?: unknown; raw?: string; rawBody?: BodyInit; auth?: boolean; token?: string
  contentType?: string; headers?: Record<string, string>; origin?: string; host?: string; baseUrl?: string
}

export async function callHubHandler(
  handler: (req: Request) => Promise<Response>,
  method: string,
  path: string,
  opts?: CallHubOptions,
): Promise<{ status: number; body: any; headers: Headers; text: string }> {
  const headers: Record<string, string> = { ...(opts?.headers ?? {}) }
  if (opts?.body !== undefined || opts?.raw !== undefined) headers['content-type'] = opts?.contentType ?? headers['content-type'] ?? 'application/json'
  else if (opts?.contentType !== undefined) headers['content-type'] = opts.contentType
  if (opts?.origin !== undefined) headers.origin = opts.origin
  if (opts?.host !== undefined) headers.host = opts.host
  if (opts?.auth !== false && opts?.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  const body: BodyInit | undefined = opts?.rawBody ?? opts?.raw ?? (opts?.body !== undefined ? JSON.stringify(opts.body) : undefined)
  const response = await handler(new Request(`${opts?.baseUrl ?? 'http://127.0.0.1:3202'}${path}`, { method, headers, ...(body !== undefined ? { body } : {}) }))
  const text = await response.text()
  let parsed: any
  try { parsed = text.length > 0 ? JSON.parse(text) : null } catch { parsed = text }
  return { status: response.status, body: parsed, headers: response.headers, text }
}

/** Parse accumulated SSE text into `{ event, data }` frames (keepalive comment lines yield `null` data). */
export function parseSseBlocks(text: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = []
  for (const block of text.split('\n\n')) {
    if (block === '') continue
    let event = 'message'
    let data = ''
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7)
      else if (line.startsWith('data: ')) data += line.slice(6)
    }
    frames.push({ event, data: data === '' ? null : (JSON.parse(data) as unknown) })
  }
  return frames
}

export interface PluginHostHttpHarness {
  readonly dataDir: string; readonly host: PluginHost; readonly processTokens: ProcessTokenAuthority
  readonly stash: SecretStash | undefined; readonly handle: (req: Request) => Promise<Response>
  req(path: string, init?: RequestInit): Promise<Response>
  postMcp(body: unknown, opts?: { token?: string; origin?: string; host?: string; rawBody?: string }): Promise<Response>
  close(): Promise<void>
}

export async function createPluginHostHarness(
  t: CleanupRegistrar | undefined,
  plugins: readonly PluginDefinition[],
  opts: {
    prefix?: string; token?: string; stash?: SecretStash | null
    extraCoreActions?: (host: PluginHost) => void; productRoutes?: ProductRouteHandler
    hostOverrides?: Partial<PluginHostBackend>
  } = {},
): Promise<PluginHostHttpHarness> {
  const dataDir = await makeTempDir(opts.prefix ?? 'helmx-plugin-http-')
  const processTokens = new ProcessTokenAuthority(dataDir)
  const stash = opts.stash === null ? undefined : (opts.stash ?? new SecretStash())
  const expectedToken = opts.token ?? 'valid-token'
  const host = new PluginHost({
    dataDir,
    docs: new MemoryDocStore(),
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (text) => (stash ? stash.redact(text) : text),
      issueScopedProcessToken: (scope) => processTokens.createScopedProcessToken(scope),
      ...opts.hostOverrides,
    },
  })
  for (const def of plugins) await host.register(def, { enabled: true })
  opts.extraCoreActions?.(host)
  const handle = createHubHandler({
    kernel: createHttpTestKernel({ dataDir, auth: { verifyToken: async (tok: string) => tok === expectedToken }, processTokens, plugins: host, stash }),
    ...(opts.productRoutes !== undefined ? { productRoutes: opts.productRoutes } : {}),
  })
  const close = async (): Promise<void> => { await host.dispose().catch(() => {}); await cleanupDir(dataDir) }
  t?.onTestFinished(close)
  return {
    dataDir, host, processTokens, stash, handle, close,
    req(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers)
      if (!headers.has('authorization')) headers.set('authorization', `Bearer ${expectedToken}`)
      return handle(new Request(`http://hub.local${path}`, { ...init, headers }))
    },
    postMcp(body, mcpOpts = {}) {
      const headers = new Headers({ 'content-type': 'application/json' })
      if (mcpOpts.token !== '') headers.set('authorization', `Bearer ${mcpOpts.token ?? expectedToken}`)
      if (mcpOpts.origin !== undefined) headers.set('origin', mcpOpts.origin)
      if (mcpOpts.host !== undefined) headers.set('host', mcpOpts.host)
      return handle(new Request('http://127.0.0.1:3202/api/mcp', { method: 'POST', headers, body: mcpOpts.rawBody ?? JSON.stringify(body) }))
    },
  }
}

export type MockCallLog = Record<string, unknown[]>

const CALL_KEYS = [
  'authSetup', 'authLogin', 'credentialSet', 'providersSave', 'pluginDisable', 'pluginConfig',
  'actionInvoke', 'submitInput', 'runtimeModel', 'skillSave', 'skillDelete', 'resetConversation',
  'forkConversation', 'listAsks', 'answerAsk', 'withdrawQueuedInput', 'promoteQueuedInput',
  'setDefaultModel', 'setModelThinkingDefault', 'setDisabledModels', 'issueNodeToken',
  'upgradeNode', 'startNodeForward', 'execEnv',
] as const

export function newMockCallLog(): MockCallLog {
  return Object.fromEntries(CALL_KEYS.map((k) => [k, []]))
}

const NOT_FOUND = async (): Promise<never> => { throw new HelmxError('not_found', 'x', 404) }
const NOT_IMPL = (): never => { throw new HelmxError('not_implemented', 'not wired', 501) }
const ASYNC_VOID = async (): Promise<void> => {}
const EMPTY_ARR = (): unknown[] => []
const NOOP_UNSUB = (): (() => void) => () => {}

const defaultServiceFallback = (prop: string): unknown =>
  prop.startsWith('list') || prop === 'search' ? EMPTY_ARR : prop.startsWith('get') ? () => undefined : ASYNC_VOID

export function createMockRoutesKernel(
  calls: MockCallLog = newMockCallLog(),
  overrides: Partial<CoreRoutesTarget> = {},
): CoreRoutesTarget {
  const modelThinkingLevels: Record<string, string> = {}
  const rec1 = <A, R>(key: string, fn: (arg: A) => R) => (arg: A): R => { ;(calls[key] ??= []).push(arg); return fn(arg) }
  const recN = <A extends unknown[], R>(key: string, arity: number, fn: (...args: A) => R) => (...args: A): R => {
    ;(calls[key] ??= []).push(Array.from({ length: arity }, (_, i) => args[i]))
    return fn(...args)
  }

  return {
    dataDir: '/tmp/helmx-schema-parity',
    auth: createProxyMock({
      status: async () => ({ configured: true }),
      verifyToken: async () => true,
      setup: rec1('authSetup', async () => ({ token: 'issued-token' }) as never),
      login: rec1('authLogin', async () => ({ token: 'issued-token' }) as never),
    }),
    events: { response: () => new Response(null, { status: 200 }) },
    sessionDocEvents: createProxyMock({ seq: 0 }, () => NOT_IMPL),
    profiles: createProxyMock({
      save: async (p: unknown) => p,
      getSystem: async () => '',
      getEnriched: async (id: string) => ({ id }),
      createProfile: async (p: unknown) => p,
      replaceProfile: async (id: string, p: unknown) => ({ ...(p as object), id }),
      patchProfile: async (id: string, _r: unknown, p: unknown) => ({ ...(p as object), id }),
      ensureDefault: async () => ({ id: 'assistant' }),
      mutationEpoch: 0,
    }, defaultServiceFallback),
    scopedSkills: {
      listHub: async () => [],
      readHubForCaller: async () => ({ text: '' }),
      listCatalog: async () => ({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] }),
      readScoped: async () => ({ text: '' }),
    },
    skills: createProxyMock({
      saveCustomSkill: recN('skillSave', 2, async (id: string) => ({ id, name: id, references: [] })),
      deleteCustomSkill: rec1('skillDelete', ASYNC_VOID),
    }, defaultServiceFallback),
    credentials: createProxyMock({ set: recN('credentialSet', 2, ASYNC_VOID) }, defaultServiceFallback),
    providers: createProxyMock({ save: rec1('providersSave', async (items: unknown) => items) }, defaultServiceFallback),
    artifacts: createProxyMock({ list: EMPTY_ARR }, () => NOT_FOUND),
    plugins: createProxyMock({
      getManifest: (id: string) => ({
        id, name: id, enabled: true, status: 'active', dependencies: [], hooks: [], actions: [],
        tools: [], ui: [], routes: [], docs: [], configFields: [], providers: [], services: [], clientModules: [],
      }),
      consumeCapability: EMPTY_ARR,
      disable: recN('pluginDisable', 2, ASYNC_VOID),
      invokeAction: recN('actionInvoke', 4, async () => null),
      setConfig: recN('pluginConfig', 2, () => {}),
      getConfig: () => ({}),
      getConfigSchema: () => ({}),
      getConfigSources: () => ({}),
      getPublicDoc: async () => ({ pluginId: 'p', name: 'n', value: {} }),
      getPublicSessionDoc: () => { throw new HelmxError('not_found', 'doc not found', 404) },
      getClientModule: NOT_IMPL,
      issueChannelTicket: NOT_FOUND,
      consumeChannelTicket: NOT_FOUND,
    }, defaultServiceFallback),
    conversations: createProxyMock({
      listConversations: EMPTY_ARR,
      alignProfileConversations: ASYNC_VOID,
      getConversation: (id: number) => ({ id, stateChangeSeq: 0 }),
      getConversationDetail: async (id: number) => { throw new HelmxError('not_found', `conversation not found: ${id}`, 404) },
      getConversationEntry: async (id: number, entryId: number) => { throw new HelmxError('not_found', `entry ${entryId} not found in conversation ${id}`, 404) },
      setConversationRuntimeModel: recN('runtimeModel', 2, async (id: number, target: unknown) => ({ id, runtimeModelOverride: target !== null ? true : undefined }) as never),
      submitInput: recN('submitInput', 3, async () => ({ submissionId: 'sub-1' })),
      withdrawQueuedInput: recN('withdrawQueuedInput', 2, async () => ({ status: 'withdrawn' }) as never),
      promoteQueuedInput: recN('promoteQueuedInput', 2, async () => ({ status: 'promoted' }) as never),
      continueConversation: async () => ({ submissionId: 'sub-1' }),
      abortConversation: ASYNC_VOID,
      resetConversation: recN('resetConversation', 2, async (id: number) => ({ id })),
      forkConversation: recN('forkConversation', 2, async (id: number) => ({ id: id + 100 })),
      search: EMPTY_ARR,
    }, () => NOT_FOUND),
    asks: createProxyMock({
      listAsks: rec1('listAsks', EMPTY_ARR),
      answerAsk: recN('answerAsk', 2, async (id: string) => ({ id }) as never),
      cancelAsk: async () => ({ id: 'x' } as never),
    }),
    stash: { redact: (text: string) => text },
    models: createProxyMock({
      listModels: async () => ({
        models: [], thinkingLevels: {},
        ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels: { ...modelThinkingLevels } } : {}),
      }),
      setDisabledModels: recN('setDisabledModels', 2, async () => ({ models: [], thinkingLevels: {} })),
      setDefaultModel: async (
        model?: string, thinkingLevel?: string, compactionModel?: string, compactionThinkingLevel?: string,
        levels?: Record<string, string>, update?: { model: string; level: string },
      ) => {
        const args: unknown[] = compactionThinkingLevel !== undefined
          ? [model, thinkingLevel, compactionModel, compactionThinkingLevel]
          : compactionModel !== undefined ? [model, thinkingLevel, compactionModel] : [model, thinkingLevel]
        if (levels !== undefined) args.push(levels)
        if (update !== undefined) args.push(update)
        ;(calls.setDefaultModel ??= []).push(args)
        if (levels !== undefined) {
          for (const key of Object.keys(modelThinkingLevels)) delete modelThinkingLevels[key]
          Object.assign(modelThinkingLevels, levels)
        }
        if (update !== undefined) {
          if (update.level === '') delete modelThinkingLevels[update.model]
          else modelThinkingLevels[update.model] = update.level
        }
      },
      setModelThinkingDefault: recN('setModelThinkingDefault', 2, async (model: string, level: string) => {
        if (level === '') delete modelThinkingLevels[model]
        else modelThinkingLevels[model] = level
      }),
      testProviderConnection: async (provider: string) => ({
        provider, ok: true, status: 'ok', reachable: true, authenticated: true,
        modelCount: 0, latencyMs: 1, protocol: 'openai-completions', message: 'ok',
      }),
    }, defaultServiceFallback),
    nodes: createProxyMock({
      issueNodeToken: async (nodeId: string, opts?: { hubUrl?: string }) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nodeId)) {
          throw new HelmxError('validation_error', 'nodeId must match node ID format', 400, { nodeId })
        }
        ;(calls.issueNodeToken ??= []).push(opts !== undefined ? [nodeId, opts] : nodeId)
        return { nodeId, token: 'node-token', createdAt: 0 } as never
      },
      checkNodeUpgrade: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
      upgradeNode: recN('upgradeNode', 2, async () => ({ ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true }) as never),
      execEnv: rec1('execEnv', async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false }) as never),
    }, defaultServiceFallback),
    nodeForward: createProxyMock({
      start: recN('startNodeForward', 2, async (nodeId: string) => ({
        forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
        nodeId, listenHost: '127.0.0.1', listenPort: 1, targetPort: 2, activeConnections: 0, totalConnections: 0,
      }) as never),
      stop: ASYNC_VOID, get: () => undefined, list: EMPTY_ARR,
    }, () => NOOP_UNSUB),
    ...overrides,
  } as unknown as CoreRoutesTarget
}

export async function callMockApi(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code?: string; json: Record<string, unknown> }> {
  try {
    const response = await handleApi(
      new Request(`http://hub${path}`, {
        method,
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      kernel,
    )
    const json = (await response.json().catch(() => undefined)) as Record<string, unknown> & { error?: { code?: string } }
    return { status: response.status, code: json?.error?.code, json }
  } catch (error) {
    if (error instanceof HelmxError) return { status: error.status, code: error.code, json: {} }
    throw error
  }
}

export async function expectMock400(kernel: CoreRoutesTarget, method: string, path: string, body?: unknown, why?: string): Promise<void> {
  const res = await callMockApi(kernel, method, path, body)
  assert.equal(res.status, 400, `should reject with 400: ${why ?? JSON.stringify(body)}`)
  assert.equal(res.code, 'validation_error')
}

export async function expectAll400(kernel: CoreRoutesTarget, method: string, path: string, bodies: readonly unknown[]): Promise<void> {
  for (const body of bodies) await expectMock400(kernel, method, path, body)
}

export const isHelmxErr = (code: string, status?: number) => (err: unknown): boolean =>
  err instanceof HelmxError && err.code === code && (status === undefined || err.status === status)

/** Read until the stream yields a complete SSE block ending with `\n\n`. */
export async function readSseBlock(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    assert.equal(done, false, 'stream ended unexpectedly')
    out += decoder.decode(value, { stream: true })
    if (out.includes('\n\n')) return out
  }
}

export async function readStreamToDone(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text
    text += decoder.decode(value, { stream: true })
  }
}
