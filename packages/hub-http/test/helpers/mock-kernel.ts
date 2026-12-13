/**
 * Shared mock `CoreRoutesTarget` / `KernelHttpTarget`, EventHub stubs, HTTP call helpers, SSE parser,
 * and PluginHost test harness for `@helmx/hub-http` test suites.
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

export class NoopEventHub implements HttpEventHub {
  openStream(): never {
    throw new HelmxError('not_implemented', 'global event stream is not wired in this test kernel', 501)
  }
}

export class TestEventHub implements HttpEventHub {
  seq = 0
  live = 0
  private listeners = new Set<(event: { type: string; payload: unknown }) => void>()
  listenerCount(): number {
    return this.listeners.size
  }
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

export function makeSummary(
  id: number,
  title = `conversation ${id}`,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  const now = Date.now()
  return makeConversationSummary({ id, title, model: 'faux/model', createdAt: now, updatedAt: now, ...overrides })
}

export function createHttpTestKernel(
  overrides: Record<string, unknown> = {},
  calls: MockCallLog = newMockCallLog(),
): KernelHttpTarget {
  const base = createMockRoutesKernel(calls) as unknown as Record<string, unknown>
  return {
    ...base,
    events: new NoopEventHub(),
    ...overrides,
  } as unknown as KernelHttpTarget
}

export interface CallHubOptions {
  body?: unknown
  raw?: string
  rawBody?: BodyInit
  auth?: boolean
  token?: string
  contentType?: string
  headers?: Record<string, string>
  origin?: string
  host?: string
  baseUrl?: string
}

export async function callHubHandler(
  handler: (req: Request) => Promise<Response>,
  method: string,
  path: string,
  opts?: CallHubOptions,
): Promise<{ status: number; body: any; headers: Headers; text: string }> {
  const headers: Record<string, string> = { ...(opts?.headers ?? {}) }
  if (opts?.body !== undefined || opts?.raw !== undefined) {
    headers['content-type'] = opts?.contentType ?? headers['content-type'] ?? 'application/json'
  } else if (opts?.contentType !== undefined) {
    headers['content-type'] = opts.contentType
  }
  if (opts?.origin !== undefined) headers.origin = opts.origin
  if (opts?.host !== undefined) headers.host = opts.host
  if (opts?.auth !== false && opts?.token !== undefined) headers.authorization = `Bearer ${opts.token}`
  const body: BodyInit | undefined =
    opts?.rawBody !== undefined
      ? opts.rawBody
      : opts?.raw !== undefined
        ? opts.raw
        : opts?.body !== undefined
          ? JSON.stringify(opts.body)
          : undefined
  const response = await handler(
    new Request(`${opts?.baseUrl ?? 'http://127.0.0.1:3202'}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    }),
  )
  const text = await response.text()
  let parsed: any
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null
  } catch {
    parsed = text
  }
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
      if (line.startsWith('event: ')) event = line.slice('event: '.length)
      else if (line.startsWith('data: ')) data += line.slice('data: '.length)
    }
    frames.push({ event, data: data === '' ? null : (JSON.parse(data) as unknown) })
  }
  return frames
}

export interface PluginHostHttpHarness {
  readonly dataDir: string
  readonly host: PluginHost
  readonly processTokens: ProcessTokenAuthority
  readonly stash: SecretStash | undefined
  readonly handle: (req: Request) => Promise<Response>
  req(path: string, init?: RequestInit): Promise<Response>
  postMcp(body: unknown, opts?: { token?: string; origin?: string; host?: string; rawBody?: string }): Promise<Response>
  close(): Promise<void>
}

export async function createPluginHostHarness(
  t: CleanupRegistrar | undefined,
  plugins: readonly PluginDefinition[],
  opts: {
    prefix?: string
    token?: string
    stash?: SecretStash | null
    extraCoreActions?: (host: PluginHost) => void
    productRoutes?: ProductRouteHandler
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
  for (const def of plugins) {
    await host.register(def, { enabled: true })
  }
  opts.extraCoreActions?.(host)
  const kernelStub = createHttpTestKernel({
    dataDir,
    auth: { verifyToken: async (tok: string) => tok === expectedToken },
    processTokens,
    plugins: host,
    stash,
  })
  const handle = createHubHandler({
    kernel: kernelStub,
    ...(opts.productRoutes !== undefined ? { productRoutes: opts.productRoutes } : {}),
  })
  const close = async (): Promise<void> => {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
  }
  t?.onTestFinished(close)
  return {
    dataDir,
    host,
    processTokens,
    stash,
    handle,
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
      return handle(
        new Request('http://127.0.0.1:3202/api/mcp', {
          method: 'POST',
          headers,
          body: mcpOpts.rawBody ?? JSON.stringify(body),
        }),
      )
    },
    close,
  }
}

export type MockCallLog = Record<string, unknown[]>

export function newMockCallLog(): MockCallLog {
  return {
    authSetup: [], authLogin: [], credentialSet: [], providersSave: [],
    pluginDisable: [], pluginConfig: [], actionInvoke: [], submitInput: [],
    runtimeModel: [], skillSave: [], skillDelete: [],
    resetConversation: [], forkConversation: [], listAsks: [], answerAsk: [],
    withdrawQueuedInput: [], promoteQueuedInput: [],
    setDefaultModel: [], setModelThinkingDefault: [], setDisabledModels: [],
    issueNodeToken: [], upgradeNode: [], startNodeForward: [], execEnv: [],
  }
}

export function createMockRoutesKernel(
  calls: MockCallLog = newMockCallLog(),
  overrides: Partial<CoreRoutesTarget> = {},
): CoreRoutesTarget {
  const modelThinkingLevels: Record<string, string> = {}
  const kernel = {
    dataDir: '/tmp/helmx-schema-parity',
    auth: {
      status: async () => ({ configured: true }),
      verifyToken: async () => true,
      setup: async (password: string) => {
        calls.authSetup!.push(password)
        return { token: 'issued-token' } as never
      },
      login: async (password: string) => {
        calls.authLogin!.push(password)
        return { token: 'issued-token' } as never
      },
    },
    events: { response: () => new Response(null, { status: 200 }) },
    sessionDocEvents: {
      seq: 0,
      openStream: () => { throw new HelmxError('not_implemented', 'not wired', 501) },
      openMultiplexStream: () => { throw new HelmxError('not_implemented', 'not wired', 501) },
    },
    profiles: {
      list: async () => [],
      get: async () => undefined,
      save: async (p: unknown) => p,
      delete: async () => {},
      getSystem: async () => '',
      getEnriched: async (id: string) => ({ id }),
      createProfile: async (p: unknown) => p,
      replaceProfile: async (id: string, p: unknown) => ({ ...(p as object), id }),
      patchProfile: async (id: string, _raw: unknown, p: unknown) => ({ ...(p as object), id }),
      deleteProfile: async () => {},
      ensureDefault: async () => ({ id: 'assistant' }),
      mutationEpoch: 0,
      invalidateCache: () => {},
    },
    skills: {
      list: async () => [],
      readFile: async () => '',
      saveCustomSkill: async (id: string, input: unknown) => {
        calls.skillSave!.push([id, input])
        return { id, name: id, references: [] }
      },
      deleteCustomSkill: async (id: string) => {
        calls.skillDelete!.push(id)
      },
    },
    credentials: {
      list: async () => [],
      set: async (id: string, value: string) => {
        calls.credentialSet!.push([id, value])
      },
      delete: async () => {},
    },
    providers: {
      list: async () => [],
      save: async (items: unknown) => {
        calls.providersSave!.push(items)
        return items
      },
    },
    artifacts: {
      get: async () => { throw new HelmxError('not_found', 'x', 404) },
      list: async () => [],
      writeUploaded: async () => { throw new HelmxError('not_found', 'x', 404) },
    },
    plugins: {
      list: async () => [],
      get: () => undefined,
      getManifest: (id: string) => ({
        id,
        name: id,
        enabled: true,
        status: 'active',
        dependencies: [],
        hooks: [],
        actions: [],
        tools: [],
        ui: [],
        routes: [],
        docs: [],
        configFields: [],
        providers: [],
        services: [],
        clientModules: [],
      }),
      listConfigCatalog: () => [],
      enable: async () => {},
      disable: async (id: string, opts?: { force?: boolean }) => {
        calls.pluginDisable!.push([id, opts])
      },
      listActions: async () => [],
      invokeAction: async (pluginId: string, actionId: string, input: unknown, ctx?: { conversationId?: number }) => {
        calls.actionInvoke!.push([pluginId, actionId, input, ctx])
        return null
      },
      getConfig: () => ({}),
      getConfigSchema: () => ({}),
      getConfigSources: () => ({}),
      setConfig: (id: string, values: unknown) => {
        calls.pluginConfig!.push([id, values])
      },
      listRoutes: () => [],
      getPublicDoc: async () => ({ pluginId: 'p', name: 'n', value: {} }),
      getPublicSessionDoc: () => {
        throw new HelmxError('not_found', 'doc not found', 404)
      },
      getClientModule: async () => {
        throw new HelmxError('not_implemented', 'not wired', 501)
      },
      consumeCapability: () => [],
      beginTask: () => {},
      endTask: () => {},
      assertConversationActionGuard: () => {},
      issueChannelTicket: async () => {
        throw new HelmxError('not_found', 'channel not found', 404)
      },
      consumeChannelTicket: () => {
        throw new HelmxError('not_found', 'channel not found', 404)
      },
      getChannelConfig: () => undefined,
    },
    conversations: {
      listConversations: () => [],
      alignProfileConversations: async () => {},
      getConversation: (id: number) => ({ id, stateChangeSeq: 0 }),
      getConversationDetail: async (id: number) => { throw new HelmxError('not_found', `conversation not found: ${id}`, 404) },
      getConversationEntry: async (id: number, entryId: number) => { throw new HelmxError('not_found', `entry ${entryId} not found in conversation ${id}`, 404) },
      createConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      updateConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      setConversationRuntimeModel: async (id: number, target: unknown) => {
        calls.runtimeModel!.push([id, target])
        return { id, runtimeModelOverride: target !== null ? true : undefined } as never
      },
      deleteConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      submitInput: async (id: number, text: string, opts?: unknown) => {
        calls.submitInput!.push([id, text, opts])
        return { submissionId: 'sub-1' }
      },
      withdrawQueuedInput: async (id: number, opts: { submissionId: number }) => {
        calls.withdrawQueuedInput!.push([id, opts])
        return { status: 'withdrawn' } as never
      },
      promoteQueuedInput: async (id: number, opts: { submissionId: number }) => {
        calls.promoteQueuedInput!.push([id, opts])
        return { status: 'promoted' } as never
      },
      waitForInput: async () => { throw new HelmxError('not_found', 'x', 404) },
      continueConversation: async () => ({ submissionId: 'sub-1' }),
      abortConversation: async () => {},
      resetConversation: async (id: number, opts?: unknown) => {
        calls.resetConversation!.push([id, opts])
        return { id }
      },
      compactConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      forkConversation: async (id: number, opts: unknown) => {
        calls.forkConversation!.push([id, opts])
        return { id: id + 100 }
      },
      search: async () => [],
    },
    asks: {
      listAsks: (filter?: unknown) => {
        calls.listAsks!.push(filter)
        return []
      },
      answerAsk: async (id: string, answers: unknown, expectedStateSeq?: number) => {
        calls.answerAsk!.push([id, answers, expectedStateSeq])
        return { id } as never
      },
      cancelAsk: async () => ({ id: 'x' } as never),
    },
    stash: { redact: (text: string) => text },
    models: {
      reloadModels: async () => {},
      listModels: async () => ({
        models: [],
        thinkingLevels: {},
        ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels: { ...modelThinkingLevels } } : {}),
      }),
      setDisabledModels: async (provider: string | undefined, disabledModels: string[]) => {
        calls.setDisabledModels!.push([provider, disabledModels])
        return { models: [], thinkingLevels: {} }
      },
      setDefaultModel: async (
        model?: string,
        thinkingLevel?: string,
        compactionModel?: string,
        compactionThinkingLevel?: string,
        levels?: Record<string, string>,
        update?: { model: string; level: string },
      ) => {
        const args: unknown[] = compactionThinkingLevel !== undefined
          ? [model, thinkingLevel, compactionModel, compactionThinkingLevel]
          : compactionModel !== undefined
            ? [model, thinkingLevel, compactionModel]
            : [model, thinkingLevel]
        if (levels !== undefined) args.push(levels)
        if (update !== undefined) args.push(update)
        calls.setDefaultModel!.push(args)
        if (levels !== undefined) {
          for (const key of Object.keys(modelThinkingLevels)) delete modelThinkingLevels[key]
          Object.assign(modelThinkingLevels, levels)
        }
        if (update !== undefined) {
          if (update.level === '') delete modelThinkingLevels[update.model]
          else modelThinkingLevels[update.model] = update.level
        }
      },
      setModelThinkingDefault: async (model: string, level: string) => {
        calls.setModelThinkingDefault!.push([model, level])
        if (level === '') delete modelThinkingLevels[model]
        else modelThinkingLevels[model] = level
      },
      listModelProviders: () => [],
      testProviderConnection: async (provider: string) => ({
        provider,
        ok: true,
        status: 'ok',
        reachable: true,
        authenticated: true,
        modelCount: 0,
        latencyMs: 1,
        protocol: 'openai-completions',
        message: 'ok',
      }),
    },
    nodes: {
      listNodes: async () => [],
      issueNodeToken: async (nodeId: string, opts?: { hubUrl?: string }) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nodeId)) {
          throw new HelmxError('validation_error', 'nodeId must match node ID format', 400, { nodeId })
        }
        calls.issueNodeToken!.push(opts !== undefined ? [nodeId, opts] : nodeId)
        return { nodeId, token: 'node-token', createdAt: 0 } as never
      },
      removeNode: async () => {},
      checkNodeUpgrade: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
      upgradeNode: async (nodeId: string, input?: unknown) => {
        calls.upgradeNode!.push([nodeId, input])
        return { ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true } as never
      },
      execEnv: async (req: unknown) => {
        calls.execEnv!.push(req)
        return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false } as never
      },
    },
    nodeForward: {
      start: async (nodeId: string, input: unknown) => {
        calls.startNodeForward!.push([nodeId, input])
        return {
          forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
          nodeId, listenHost: '127.0.0.1', listenPort: 1, targetPort: 2,
          activeConnections: 0, totalConnections: 0,
        } as never
      },
      stop: async () => {},
      get: () => undefined,
      list: () => [],
      onEvent: () => () => {},
      onStopped: () => () => {},
      acquireLease: () => () => {},
    },
    ...overrides,
  }
  return kernel as unknown as CoreRoutesTarget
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
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      kernel,
    )
    const json = (await response.json().catch(() => undefined)) as Record<string, unknown> & { error?: { code?: string } }
    return { status: response.status, code: json?.error?.code, json }
  } catch (error) {
    // ValidationError / HelmxError thrown directly (mapped uniformly into structured responses by hub.ts).
    if (error instanceof HelmxError) return { status: error.status, code: error.code, json: {} }
    throw error
  }
}

export async function expectMock400(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  body?: unknown,
  why?: string,
): Promise<void> {
  const res = await callMockApi(kernel, method, path, body)
  assert.equal(res.status, 400, `should reject with 400: ${why ?? JSON.stringify(body)}`)
  assert.equal(res.code, 'validation_error')
}

export async function expectAll400(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  bodies: readonly unknown[],
): Promise<void> {
  for (const body of bodies) {
    await expectMock400(kernel, method, path, body)
  }
}
