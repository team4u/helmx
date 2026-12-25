/**
 * Shared `CoreRoutesTarget` / `KernelHttpTarget` mocks, EventHub fixtures,
 * HTTP call helpers, SSE parser, and PluginHost harness for `@helmx/hub-http` tests.
 */
import assert from 'node:assert/strict'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import {
  PluginHost,
  ProcessTokenAuthority,
  SecretStash,
  EventHub,
  type SnapshotProvider,
} from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { makeConversationSummary } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  createHubHandler,
  handleApi,
  type CoreRoutesTarget,
  type HttpEventHub,
  type KernelHttpTarget,
  type ProductRouteHandler,
} from '../../src/index.js'

class NoopEventHub implements HttpEventHub {
  openStream(): never {
    throw new HelmxError('not_implemented', 'global event stream is not wired in this test kernel', 501)
  }
}

export function makeEventHub(options: Partial<ConstructorParameters<typeof EventHub>[0]> = {}) {
  const initialSeq = options.initialSeq ?? 0
  const snapshotValue: ReturnType<SnapshotProvider> = {
    seq: initialSeq, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [],
  }
  const hub = new EventHub({ initialSeq, snapshot: () => snapshotValue, ...options })
  return { hub, snapshotValue }
}

export function makeSummary(id: number, title = `conversation ${id}`, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  const now = Date.now()
  return makeConversationSummary({ id, title, model: 'faux/model', createdAt: now, updatedAt: now, ...overrides })
}

export function createHttpTestKernel(overrides: Record<string, unknown> = {}): KernelHttpTarget {
  return createMockRoutesKernel(undefined, overrides as Partial<CoreRoutesTarget>) as unknown as KernelHttpTarget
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

/** Only parse complete frames, since a TCP read may split a JSON payload. */
export function collectSse(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder()
  let text = ''
  const readLoop = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      text += decoder.decode(value, { stream: true })
    }
  })()
  const frames = () => parseSseBlocks(text.slice(0, Math.max(0, text.lastIndexOf('\n\n'))))
  return { readLoop, text: () => text, frames }
}

export interface PluginHostHttpHarness {
  readonly kernel: KernelHttpTarget; readonly dataDir: string; readonly host: PluginHost; readonly processTokens: ProcessTokenAuthority
  readonly stash: SecretStash | undefined; readonly handle: (req: Request) => Promise<Response>
  req(path: string, init?: RequestInit): Promise<Response>
  postMcp(body: unknown, opts?: { token?: string; origin?: string; host?: string; rawBody?: string }): Promise<Response>
}

export async function createPluginHostHarness(
  t: CleanupRegistrar,
  plugins: readonly PluginDefinition[],
  opts: {
    prefix?: string; token?: string; stash?: SecretStash | null; redactText?: (text: string) => string
    extraCoreActions?: (host: PluginHost) => void; productRoutes?: ProductRouteHandler
  } = {},
): Promise<PluginHostHttpHarness> {
  const dataDir = await makeTempDir(opts.prefix ?? 'helmx-plugin-http-')
  const processTokens = new ProcessTokenAuthority(dataDir)
  const stash = opts.stash === null ? undefined : (opts.stash ?? new SecretStash())
  const expectedToken = opts.token ?? 'valid-token'
  const host = new PluginHost({
    dataDir,
    docs: new MemoryDocStore(),
    redactText: opts.redactText,
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (text) => (stash ? stash.redact(text) : text),
      issueScopedProcessToken: (scope) => processTokens.createScopedProcessToken(scope),
    },
  })
  t.onTestFinished(async () => {
    try { await host.dispose() } finally { await cleanupDir(dataDir) }
  })
  for (const def of plugins) await host.register(def, { enabled: true })
  opts.extraCoreActions?.(host)
  const kernel = createHttpTestKernel({ dataDir, auth: { verifyToken: async (tok: string) => tok === expectedToken }, processTokens, plugins: host, stash })
  const handle = createHubHandler({
    kernel,
    ...(opts.productRoutes !== undefined ? { productRoutes: opts.productRoutes } : {}),
  })
  return {
    kernel, dataDir, host, processTokens, stash, handle,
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

type MockCallLog = Record<string, unknown[]>
const ASYNC_VOID = async (): Promise<void> => {}
const EMPTY_ARR = (): unknown[] => []

export function createMockRoutesKernel(
  calls: MockCallLog = {},
  overrides: Partial<CoreRoutesTarget> = {},
): CoreRoutesTarget {
  let modelThinkingLevels: Record<string, string> = {}
  // Record only the route arguments under test, excluding the optional execution context.
  function record<A extends unknown[]>(key: string, arity: number, fn: (...args: A) => unknown = ASYNC_VOID) {
    const log: unknown[] = []
    calls[key] = log
    return (...args: A) => {
      log.push(arity === 1 ? args[0] : args.slice(0, arity))
      return fn(...args)
    }
  }

  return {
    dataDir: '/tmp/helmx-schema-parity',
    auth: {
      status: async () => ({ configured: true }),
      verifyToken: async () => true,
      setup: record('authSetup', 1, async () => ({ token: 'issued-token' })),
      login: record('authLogin', 1, async () => ({ token: 'issued-token' })),
    },
    events: new NoopEventHub(),
    profiles: {},
    scopedSkills: {
      listHub: async () => [],
      readHubForCaller: async () => ({ text: '' }),
    },
    skills: {
      saveCustomSkill: record('skillSave', 2, async (id: string) => ({ id, name: id, references: [] })),
      deleteCustomSkill: record('skillDelete', 1),
    },
    credentials: { set: record('credentialSet', 2) },
    providers: { save: record('providersSave', 1, async (items: unknown) => items) },
    plugins: {
      getManifest: (id: string) => ({
        id, name: id, enabled: true, status: 'active', dependencies: [], hooks: [], actions: [],
        tools: [], ui: [], routes: [], docs: [], configFields: [], providers: [], services: [], clientModules: [],
      }),
      listRoutes: EMPTY_ARR,
      list: EMPTY_ARR,
      consumeCapability: EMPTY_ARR,
      disable: record('pluginDisable', 2),
      invokeAction: record('actionInvoke', 4, async () => null),
      setConfig: record('pluginConfig', 2, () => {}),
      getConfig: () => ({}),
      getConfigSchema: () => ({}),
      getConfigSources: () => ({}),
      getPublicDoc: async () => ({ pluginId: 'p', name: 'n', value: {} }),
      getPublicSessionDoc: () => { throw new HelmxError('not_found', 'doc not found', 404) },
    },
    conversations: {
      listConversations: EMPTY_ARR,
      alignProfileConversations: ASYNC_VOID,
      getConversation: (id: number) => ({ id, stateChangeSeq: 0 }),
      setConversationRuntimeModel: record('runtimeModel', 2, async (id: number, target: unknown) => ({ id, runtimeModelOverride: target !== null ? true : undefined })),
      submitInput: record('submitInput', 3, async () => ({ submissionId: 'sub-1' })),
      withdrawQueuedInput: record('withdrawQueuedInput', 2, async () => ({ status: 'withdrawn' })),
      promoteQueuedInput: record('promoteQueuedInput', 2, async () => ({ status: 'promoted' })),
      resetConversation: record('resetConversation', 2, async (id: number) => ({ id })),
      forkConversation: record('forkConversation', 2, async (id: number) => ({ id: id + 100 })),
    },
    asks: {
      listAsks: record('listAsks', 1, EMPTY_ARR),
      answerAsk: record('answerAsk', 2, async (id: string) => ({ id })),
    },
    stash: { redact: (text: string) => text },
    models: {
      listModels: async () => ({
        models: [], thinkingLevels: {},
        ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels: { ...modelThinkingLevels } } : {}),
      }),
      setDisabledModels: record('setDisabledModels', 2, async () => ({ models: [], thinkingLevels: {} })),
      reloadModels: ASYNC_VOID,
      setDefaultModel: record('setDefaultModel', 6, async (
        _model: unknown, _thinking: unknown, _compact: unknown, _compactThinking: unknown,
        levels?: Record<string, string>, update?: { model: string; level: string },
      ) => {
        if (levels) modelThinkingLevels = { ...levels }
        if (update) {
          if (update.level === '') delete modelThinkingLevels[update.model]
          else modelThinkingLevels[update.model] = update.level
        }
      }),
      setModelThinkingDefault: record('setModelThinkingDefault', 2),
      refreshModels: record('refreshModels', 1, async () => ({ refreshed: [] })),
      testProviderConnection: record('testProviderConnection', 1, async (provider: string) => ({
        provider, ok: true, status: 'ok', reachable: true, authenticated: true,
        modelCount: 2, latencyMs: 5, protocol: 'openai-completions', message: 'ok',
      })),
    },
    nodes: {
      issueNodeToken: record('issueNodeToken', 2, async (nodeId: string) => ({ nodeId, token: 'node-token', createdAt: 0 })),
      checkNodeUpgrade: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
      upgradeNode: record('upgradeNode', 2, async () => ({ ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true })),
      execEnv: record('execEnv', 1, async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false })),
    },
    nodeForward: {
      start: record('startNodeForward', 2, async (nodeId: string) => ({
        forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
        nodeId, listenHost: '127.0.0.1', listenPort: 1, targetPort: 2, activeConnections: 0, totalConnections: 0,
      })),
    },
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
  const stream = collectSse(reader)
  await stream.readLoop
  return stream.text()
}
