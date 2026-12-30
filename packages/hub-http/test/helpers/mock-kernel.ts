/**
 * Shared `CoreRoutesTarget` / `KernelHttpTarget` mocks, EventHub fixtures,
 * HTTP call helpers, SSE parser, and PluginHost harness for `@helmx/hub-http` tests.
 */
import assert from 'node:assert/strict'
import { vi } from 'vitest'
import { AccountService } from '@helmx/platform'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import {
  ArtifactService,
  InMemoryArtifactRepository,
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
  type NodeServerKernelTarget,
  type ProductRouteHandler,
} from '../../src/index.js'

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

// Test doubles implement only the ports exercised by the scenario. Validate supplied
// methods at the call site and confine the partial-host assertion to this boundary.
export type HttpTestPorts = {
  [K in keyof NodeServerKernelTarget]?: K extends 'setHubUrl' | 'setHubListenInfo'
    ? NodeServerKernelTarget[K] : Partial<NodeServerKernelTarget[K]>
}

export function createHttpTestKernel(ports: HttpTestPorts): NodeServerKernelTarget {
  const host = ports.plugins instanceof PluginHost ? ports.plugins
    : new PluginHost({ dataDir: ports.dataDir ?? '.', docs: new MemoryDocStore(), host: createPluginHostBackendFixture() })
  const plugins = ports.plugins === host ? host : {
    withInvocation: host.withInvocation.bind(host),
    projectPublicDoc: <T,>(doc: T) => doc,
    assertResourceAccess: host.assertResourceAccess.bind(host),
    assertConversationAccess: host.assertConversationAccess.bind(host),
    ...ports.plugins,
  }
  const conversations = {
    guardConversationRead(id: number) {
      const check = () => plugins.assertConversationAccess(id, 'read')
      check()
      return check
    },
    ...ports.conversations,
  }
  return { ...ports, plugins, conversations } as NodeServerKernelTarget
}

export function createHttpServices(dataDir: string) {
  const stash = new SecretStash()
  return {
    dataDir, stash, auth: new AccountService(dataDir), processTokens: new ProcessTokenAuthority(dataDir),
    artifacts: new ArtifactService(dataDir, new InMemoryArtifactRepository(), stash),
  }
}

export interface CallHubOptions {
  signal?: AbortSignal
  body?: unknown; raw?: string; rawBody?: BodyInit; auth?: boolean; token?: string
  contentType?: string; headers?: Record<string, string>; origin?: string; host?: string; baseUrl?: string
}

export function hubRequest(method: string, path: string, opts?: CallHubOptions): Request {
  const headers: Record<string, string> = { ...(opts?.headers ?? {}) }
  if (opts?.body !== undefined || opts?.raw !== undefined) headers['content-type'] = opts?.contentType ?? headers['content-type'] ?? 'application/json'
  else if (opts?.contentType !== undefined) headers['content-type'] = opts.contentType
  if (opts?.origin !== undefined) headers.origin = opts.origin
  if (opts?.host !== undefined) headers.host = opts.host
  if (opts?.auth !== false && opts?.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  const body: BodyInit | undefined = opts?.rawBody ?? opts?.raw ?? (opts?.body !== undefined ? JSON.stringify(opts.body) : undefined)
  return new Request(`${opts?.baseUrl ?? 'http://127.0.0.1:3202'}${path}`, { method, headers, body, signal: opts?.signal })
}

export async function callHubHandler<T = unknown>(
  handler: (req: Request) => Promise<Response>,
  method: string,
  path: string,
  opts?: CallHubOptions,
): Promise<{ status: number; body: T; headers: Headers; text: string }> {
  const response = await handler(hubRequest(method, path, opts))
  const text = await response.text()
  let parsed: unknown
  try { parsed = text.length > 0 ? JSON.parse(text) : null } catch { parsed = text }
  return { status: response.status, body: parsed as T, headers: response.headers, text }
}

export async function expectHttpError(response: Response, status: number, code: string | number, label?: string) {
  assert.equal(response.status, status, label)
  const { error } = await response.json() as { error: { code: unknown } }
  assert.equal(error.code, code, label)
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

export type McpOptions = Pick<CallHubOptions, 'token' | 'origin' | 'host'> & { rawBody?: string }
export type PluginHostHttpHarness = Awaited<ReturnType<typeof createPluginHostHarness>>

export async function createPluginHostHarness(
  t: CleanupRegistrar,
  plugins: readonly PluginDefinition[],
  opts: {
    prefix?: string; token?: string; stash?: SecretStash | null; redactText?: (text: string) => string
    extraCoreActions?: (host: PluginHost) => void; productRoutes?: ProductRouteHandler
  } = {},
) {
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
      getConversation: id => makeSummary(id),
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
  const handle = createHubHandler({ kernel, productRoutes: opts.productRoutes })
  return {
    kernel, dataDir, host, processTokens, stash, handle,
    req(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers)
      if (!headers.has('authorization')) headers.set('authorization', `Bearer ${expectedToken}`)
      return handle(new Request(`http://hub.local${path}`, { ...init, headers }))
    },
    postMcp(body: unknown, mcpOpts: McpOptions = {}) {
      return handle(hubRequest('POST', '/api/mcp', {
        ...mcpOpts, body, auth: mcpOpts.token !== '', token: mcpOpts.token ?? expectedToken, contentType: 'application/json',
      }))
    },
  }
}

export function createMockRoutesKernel() {
  let modelThinkingLevels: Record<string, string> = {}
  const ports = {
    auth: {
      setup: vi.fn(async () => ({ token: 'issued-token' })),
      login: vi.fn(async () => ({ token: 'issued-token' })),
    },
    scopedSkills: {
      listHub: async () => [],
      readHubForCaller: async () => ({ text: '' }),
    },
    skills: {
      saveCustomSkill: vi.fn(async (id: string) => ({ id, name: id, references: [] })),
      deleteCustomSkill: vi.fn<CoreRoutesTarget['skills']['deleteCustomSkill']>(async () => {}),
    },
    credentials: { set: vi.fn(async () => {}) },
    providers: { save: vi.fn<CoreRoutesTarget['providers']['save']>(async items => items) },
    plugins: {
      getManifest: (id: string) => ({
        id, name: id, enabled: true, status: 'active', dependencies: [], hooks: [], actions: [],
        tools: [], ui: [], routes: [], docs: [], configFields: [], providers: [], services: [], clientModules: [],
      }),
      list: () => [],
      get: (id: string) => id === 'builtin:x' ? { id, name: id, enabled: true, status: 'active' as const, hooks: [], actions: [], tools: [] } : undefined,
      disable: vi.fn(async () => {}),
      invokeAction: vi.fn<CoreRoutesTarget['plugins']['invokeAction']>(async () => null),
      setConfig: vi.fn(async () => {}),
      getPublicDoc: () => ({ pluginId: 'p', name: 'n', value: {} }),
      getPublicSessionDoc: () => { throw new HelmxError('not_found', 'doc not found', 404) },
    },
    conversations: {
      countModelOverrides: () => ({ sessionOverrideCount: 0, tempOverrideCount: 0 }),
      listConversations: () => [],
      alignProfileConversations: async () => {},
      getConversation: (id: number) => makeSummary(id),
      setConversationRuntimeModel: vi.fn(async (id: number) => makeSummary(id)),
      submitInput: vi.fn(async () => ({ status: 'accepted' as const, submissionId: 1 })),
      withdrawQueuedInput: vi.fn(async () => ({ status: 'withdrawn' as const })),
      promoteQueuedInput: vi.fn(async () => ({ status: 'promoted' as const })),
      resetConversation: vi.fn(async (id: number) => makeSummary(id)),
      forkConversation: vi.fn(async (id: number) => makeSummary(id + 100)),
    },
    asks: {
      listAsks: vi.fn<CoreRoutesTarget['asks']['listAsks']>(() => []),
      answerAsk: vi.fn<CoreRoutesTarget['asks']['answerAsk']>(async id => ({
        id, conversationId: 1, kind: 'approval', title: 'Approve', inputSchema: {}, initialValues: {}, status: 'answered', createdAt: 0,
      })),
    },
    models: {
      listModels: async () => ({
        models: [], thinkingLevels: {},
        ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels: { ...modelThinkingLevels } } : {}),
      }),
      setDisabledModels: vi.fn(async () => ({ models: [], thinkingLevels: {} })),
      reloadModels: async () => {},
      setDefaultModel: vi.fn<CoreRoutesTarget['models']['setDefaultModel']>(async (...args) => {
        const [, , , , levels, update] = args
        if (levels) modelThinkingLevels = { ...levels }
        if (update) {
          if (update.level === '') delete modelThinkingLevels[update.model]
          else modelThinkingLevels[update.model] = update.level
        }
      }),
      setModelThinkingDefault: vi.fn(async () => {}),
      refreshModels: vi.fn<CoreRoutesTarget['models']['refreshModels']>(async () => ({
        providers: [], aborted: false, errors: {}, models: [], providerCatalog: [],
      })),
      testProviderConnection: vi.fn<CoreRoutesTarget['models']['testProviderConnection']>(async provider => ({
        provider, ok: true, status: 'ok', reachable: true, authenticated: true,
        modelCount: 2, latencyMs: 5, protocol: 'openai-completions', message: 'ok',
      })),
    },
    nodes: {
      issueNodeToken: vi.fn(async (nodeId: string) => ({ nodeId, token: 'node-token', createdAt: 0 })),
      checkNodeUpgrade: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
      upgradeNode: vi.fn(async () => ({ ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true })),
      execEnv: vi.fn<CoreRoutesTarget['nodes']['execEnv']>(async () => ({ ok: true, exitCode: 0, output: '', timedOut: false })),
    },
    nodeForward: {
      start: vi.fn<CoreRoutesTarget['nodeForward']['start']>(async (nodeId: string) => ({
        forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
        nodeId, listenHost: '127.0.0.1', listenPort: 1, targetHost: '127.0.0.1', targetPort: 2, activeConnections: 0, totalConnections: 0,
      })),
    },
  } satisfies HttpTestPorts
  return { kernel: createHttpTestKernel(ports), ports }
}

export async function callMockApi(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code?: string; json: Record<string, unknown> }> {
  try {
    const options = typeof body === 'string' ? { raw: body } : { body }
    const response = await handleApi(hubRequest(method, path, { baseUrl: 'http://hub', ...options }), kernel, undefined, { authKind: 'user' })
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
