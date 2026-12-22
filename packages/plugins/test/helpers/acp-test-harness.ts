/**
 * `builtin:acp` 单元测试与集成测试共享基座：
 * 真实子进程 Pipe 工厂、`createAcpHostHarness`、`saveFakeAcpAgent`、`readAcpTrace`、`assistantTextOf` 与 SQLite 辅助。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { AssistantMessage, Message, Provider, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai'
import { PluginHost } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type AskCreateSpec,
  type AskResult,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type ModelCatalog,
  type NotificationEvent,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
  type PluginDefinition,
  type Profile,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  ACP_PLUGIN_ID,
  ACP_RUNTIME_DOC,
  ACP_SESSION_DOC,
  ACP_TURNS_DOC,
  createAcpPlugin,
  type AcpConversationBinding,
  type AcpSessionRuntimeDoc,
  type AcpTurnsSessionDoc,
} from '../../src/acp.js'
import type { AcpListOutput, AcpModelOption } from '../../src/acp/contracts.js'
import {
  MemoryConfigStore,
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  cleanupDir,
  deferred,
  makeConversationSummary,
  makeTempDir,
  waitFor,
  type CleanupRegistrar,
} from './plugin-test-env.js'

export const FAKE_ACP_CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), '../acp-fake-cli.mjs')

export function createRealPipeProcessFactory() {
  const openChildren = new Set<ReturnType<typeof spawn>>()
  const openedInputs: Array<{ nodeId: string; input: OpenPipeProcessInput }> = []

  const openPipeProcess = async (nodeId: string, input: OpenPipeProcessInput): Promise<PipeProcessHandle> => {
    openedInputs.push({ nodeId, input })
    const child = spawn(input.command, [...(input.args ?? [])], {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    openChildren.add(child)
    const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
    child.once('exit', (exitCode, signal) => { openChildren.delete(child); exitDef.resolve({ exitCode, signal }) })
    child.once('error', (err) => { openChildren.delete(child); exitDef.reject(err) })
    const tryDo = (fn: () => void) => { try { fn() } catch { /* ignore */ } }
    return {
      pipeId: `test-pipe-${child.pid ?? Math.random()}`,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: exitDef.promise,
      kill: (sig) => tryDo(() => child.kill(sig ?? 'SIGTERM')),
      close: () => { tryDo(() => child.stdin.end()); tryDo(() => child.kill('SIGTERM')) },
    }
  }

  const cleanupAll = (): void => {
    for (const child of [...openChildren]) { try { child.kill('SIGKILL') } catch { /* ignore */ } }
    openChildren.clear()
  }
  return { openPipeProcess, openedInputs, cleanupAll }
}

export function readAcpTrace(tracePath: string): Array<Record<string, unknown>> {
  if (!existsSync(tracePath)) return []
  try { return JSON.parse(readFileSync(tracePath, 'utf8')) as Array<Record<string, unknown>> } catch { return [] }
}

export function assistantTextOf(msg: AssistantMessage): string {
  return msg.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('')
}

export function localizedBodyText(body: NotificationEvent['body']): string {
  if (typeof body === 'string') return body
  if (!body) return ''
  return [body['zh-CN'], body.en].filter((v): v is string => typeof v === 'string').join(' ')
}

export function readSessionDocRow(dataDir: string, pluginId: string, name: string, conversationId: number): unknown {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    const row = db
      .prepare('SELECT value FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?')
      .get(pluginId, name, conversationId) as { value?: string } | undefined
    return row?.value !== undefined ? JSON.parse(row.value) : undefined
  } finally {
    db.close()
  }
}

export function writeSessionDocRow(dataDir: string, pluginId: string, name: string, conversationId: number, value: unknown): void {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'))
  try {
    db.prepare(
      `INSERT INTO helmx_plugin_session_docs (plugin_id, name, conversation_id, value, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id, name, conversation_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(pluginId, name, conversationId, JSON.stringify(value), Date.now())
  } finally {
    db.close()
  }
}

export interface SaveFakeAcpAgentInput {
  id: string
  name?: string
  enabled?: boolean
  defaultNodeId?: string
  defaultCwd?: string
  args?: string[]
  env?: Record<string, string>
  secretEnv?: Record<string, string>
  approvalMode?: 'auto' | 'ask'
  maxConcurrentSessions?: number
  selectedModels?: AcpModelOption[]
  defaultModelId?: string
  defaultThinkingLevel?: string
}

export function saveFakeAcpAgent(
  plugins: { invokeAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => Promise<unknown> },
  input: SaveFakeAcpAgentInput,
): Promise<unknown> {
  return plugins.invokeAction(ACP_PLUGIN_ID, 'save', {
    id: input.id,
    name: input.name ?? `Fake ${input.id}`,
    enabled: input.enabled ?? true,
    defaultNodeId: input.defaultNodeId ?? 'local',
    ...(input.defaultCwd !== undefined ? { defaultCwd: input.defaultCwd } : {}),
    command: process.execPath,
    args: input.args ?? [FAKE_ACP_CLI_PATH],
    env: input.env ?? {},
    ...(input.secretEnv !== undefined ? { secretEnv: input.secretEnv } : {}),
    approvalMode: input.approvalMode ?? 'auto',
    maxConcurrentSessions: input.maxConcurrentSessions ?? 4,
    selectedModels: input.selectedModels ?? [
      { id: 'fake-model-1', displayName: 'Fake Model 1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
    ],
    ...(input.defaultModelId !== undefined ? { defaultModelId: input.defaultModelId } : {}),
    ...(input.defaultThinkingLevel !== undefined ? { defaultThinkingLevel: input.defaultThinkingLevel } : {}),
  })
}

export async function waitForConvIdle(
  kernel: { conversations: { getConversation: (id: number) => ConversationSummary } },
  convId: number,
  expectedMinCompletionSeq: number,
): Promise<ConversationSummary> {
  await waitFor(
    () => {
      const c = kernel.conversations.getConversation(convId)
      return c.completionSeq >= expectedMinCompletionSeq && (c.status === 'idle' || c.status === 'done' || c.status === 'error')
    },
    { timeoutMs: 15_000 },
  )
  return kernel.conversations.getConversation(convId)
}

export interface AcpHostHarnessOptions {
  t?: CleanupRegistrar
  prefix?: string
  onAsk?: (spec: AskCreateSpec) => Promise<AskResult>
  pluginOpts?: Parameters<typeof createAcpPlugin>[0]
  restrictToNode?: string
  restrictToCwd?: string
  strictRemoteCwd?: boolean
  remoteHubUrl?: string
  parentProfile?: { id: string; name: string; model?: string; skills?: string[] }
  extraProfiles?: Profile[]
  parentModel?: string
  defaultModel?: string
  modelTiers?: Array<{ id: string; model: string; available: boolean }>
  isReadOnly?: () => boolean
  extraPlugins?: readonly PluginDefinition[]
  initialAgentsDoc?: unknown
  reconcile?: boolean
}

export async function createAcpHostHarness(opts: AcpHostHarnessOptions = {}) {
  const tmp = await makeTempDir(opts.prefix ?? 'acp-host-')
  const pipes = createRealPipeProcessFactory()
  const docStore = new MemoryDocStore()
  if (opts.initialAgentsDoc !== undefined) docStore.set(`${ACP_PLUGIN_ID}:agents`, opts.initialAgentsDoc)
  const sessionDocs = new MemorySessionDocStore()
  const configStore = new MemoryConfigStore()
  const kvStore = new MemoryKvStore()
  const secretsMap = new Map<string, string>()
  const secretFailures = new Set<string>()
  const activeRedactions = new Set<string>()
  const askSpecs: AskCreateSpec[] = []
  const issuedTokens: Array<{ token: string; principal: string; allowActions: string[]; disposed: boolean }> = []
  const emittedEvents: Array<{ type: string; payload: unknown }> = []
  const eventListeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()
  const turnCtxBySignal = new WeakMap<AbortSignal, TurnRequestContext>()
  const conversations = new Map<number, ConversationSummary>([
    [1, makeConversationSummary({ id: 1, nodeId: 'local', cwd: tmp, ...(opts.parentModel ? { model: opts.parentModel } : {}) })],
    [2, makeConversationSummary({ id: 2, nodeId: 'local', cwd: tmp, ...(opts.parentModel ? { model: opts.parentModel } : {}) })],
  ])
  const profileMap = new Map<string, Profile>()
  if (opts.parentProfile) {
    profileMap.set(opts.parentProfile.id, {
      id: opts.parentProfile.id,
      name: opts.parentProfile.name,
      ...(opts.parentProfile.model !== undefined ? { model: opts.parentProfile.model } : {}),
      ...(opts.parentProfile.skills !== undefined ? { skills: opts.parentProfile.skills } : {}),
    })
  }
  for (const p of opts.extraProfiles ?? []) profileMap.set(p.id, p)

  let registeredProvider: Provider | undefined
  let tokenSeq = 0
  let taskSeq = 0

  const redact = (text: string): string => {
    let out = text
    for (const secret of activeRedactions) if (secret) out = out.split(secret).join('[REDACTED]')
    return out
  }

  const baseFixture = createPluginHostBackendFixture()
  const hostBackend = {
    ...baseFixture,
    listModels: async (): Promise<ModelCatalog> => ({
      models: [],
      thinkingLevels: {},
      ...(opts.defaultModel !== undefined ? { defaultModel: opts.defaultModel } : {}),
      ...(opts.modelTiers !== undefined ? { modelTiers: opts.modelTiers } : {}),
    }),
    profiles: { ...baseFixture.profiles, get: async (id: string) => profileMap.get(id) },
    skills: {
      ...baseFixture.skills,
      list: async () =>
        opts.parentProfile
          ? [
              { id: 'notes', name: 'notes', description: 'Notes', source: 'hub' as const, managedByPlugin: 'builtin:notes' },
              { id: 'workflow', name: 'workflow', description: 'Workflow', source: 'hub' as const, managedByPlugin: 'builtin:workflow' },
            ]
          : [],
      ensureSkill: async () => {},
    },
    secrets: {
      get: async (_pid: string, key: string) => {
        if (secretFailures.has(key)) throw new HelmxError('internal', `secret store unavailable for ${key}`, 500)
        return secretsMap.get(key)
      },
      set: async (_pid: string, key: string, value: string) => { secretsMap.set(key, value) },
      delete: async (_pid: string, key: string) => { secretsMap.delete(key) },
      addRedaction: (value: string) => {
        activeRedactions.add(value)
        return () => { activeRedactions.delete(value) }
      },
    },
    redact,
    openPipeProcess: pipes.openPipeProcess,
    resolveTurnRequest: (signal?: AbortSignal) => (signal ? turnCtxBySignal.get(signal) : undefined),
    issueScopedProcessToken: (scope: { nodeId: string; principal?: string; allowActions?: readonly string[] }) => {
      const entry = {
        token: `hxr~tok${++tokenSeq}~sig`,
        principal: scope.principal ?? `plugin:builtin:acp:tok${tokenSeq}`,
        allowActions: [...(scope.allowActions ?? [])],
        disposed: false,
      }
      issuedTokens.push(entry)
      return { token: entry.token, principal: entry.principal, dispose: () => { entry.disposed = true } }
    },
    resolveSpawnTarget: async (input: { requestNodeId?: string; requestCwd?: string }) => {
      const targetNode = input.requestNodeId ?? 'local'
      if (opts.restrictToNode && targetNode !== opts.restrictToNode) {
        throw new HelmxError('path_outside_workspace', `restricted to node ${opts.restrictToNode}`, 403)
      }
      if (opts.restrictToCwd && input.requestCwd !== undefined && input.requestCwd !== opts.restrictToCwd && !input.requestCwd.startsWith(`${opts.restrictToCwd}/`)) {
        throw new HelmxError('path_outside_workspace', `cwd '${input.requestCwd}' escapes restricted workspace '${opts.restrictToCwd}'`, 403)
      }
      if (opts.strictRemoteCwd && targetNode !== 'local' && input.requestCwd === undefined) {
        throw new HelmxError('validation_error', `spawn targets remote node '${targetNode}' without a cwd`, 400, { nodeId: targetNode })
      }
      return { nodeId: targetNode, sourceCwd: input.requestCwd ?? tmp, parentCwd: tmp }
    },
    getConversation: (id: number) =>
      conversations.get(id) ?? makeConversationSummary({ id, nodeId: 'local', cwd: tmp, ...(opts.parentModel ? { model: opts.parentModel } : {}) }),
    createAsk: async (spec: AskCreateSpec): Promise<AskResult> => {
      askSpecs.push(spec)
      return opts.onAsk ? opts.onAsk(spec) : { id: 'ask-default', status: 'answered', decision: 'allow_once', answers: {} }
    },
    nodeIpc: {
      isOnline: () => true,
      getNodeHubUrl: (nodeId: string) => (nodeId === 'local' ? 'http://127.0.0.1:3202' : opts.remoteHubUrl),
      listNodes: () => [
        { id: 'local', kind: 'local' as const, online: true, hubUrl: 'http://127.0.0.1:3202' },
        { id: 'remote-1', kind: 'byom' as const, online: true, ...(opts.remoteHubUrl ? { hubUrl: opts.remoteHubUrl } : {}) },
      ],
    },
    onEvent: (type: string, listener: (payload: unknown) => Promise<void> | void) => {
      let set = eventListeners.get(type)
      if (!set) { set = new Set(); eventListeners.set(type, set) }
      set.add(listener)
      return () => { set?.delete(listener) }
    },
    emitEvent: (type: string, payload: unknown) => { emittedEvents.push({ type, payload }) },
  }

  const host = new PluginHost({
    dataDir: tmp,
    docs: docStore,
    sessionDocs,
    config: configStore,
    kv: kvStore,
    buildProvider: createPluginBuildProvider(),
    providers: {
      register: async (provider) => {
        registeredProvider = provider
        return async () => { registeredProvider = undefined }
      },
      assertIdle: () => {},
    },
    host: hostBackend as never,
  })

  const dispose = async () => {
    try {
      await host.dispose()
    } finally {
      pipes.cleanupAll()
      await cleanupDir(tmp)
    }
  }
  try {
    if (opts.isReadOnly) {
      const checkRo = opts.isReadOnly
      await host.register({
        id: 'test:ro-guard',
        definePlugin(ctx) {
          ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
            assertActionAllowed: (req) => {
              if (checkRo() && req.idempotent !== true) {
                throw new HelmxError('action_read_only_violation', `blocked ${req.pluginId}.${req.actionId}`, 403)
              }
            },
          })
        },
      }, { enabled: true })
    }
    if (opts.parentProfile) {
      const stubAction = (id: string, idempotent: boolean, res: Record<string, unknown>) => ({
        id, description: id, idempotent,
        inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
        outputSchema: { type: 'object' as const, properties: {}, additionalProperties: true },
        handler: () => res,
      })
      await host.register({ id: 'builtin:notes', definePlugin(ctx) { ctx.action(stubAction('list_vaults', true, { vaults: [] })); ctx.action(stubAction('create_note', false, { created: true })) } }, { enabled: true })
      await host.register({ id: 'builtin:workflow', definePlugin(ctx) { ctx.action(stubAction('run', false, { ok: true })) } }, { enabled: true })
    }
    for (const plugin of opts.extraPlugins ?? []) await host.register(plugin, { enabled: true })
    await host.register(createAcpPlugin(opts.pluginOpts), { enabled: true })
    await host.start()
    if (opts.reconcile !== false) await host.reconcile()
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }
  opts.t?.onTestFinished(dispose)

  const emitHostEvent = async (type: string, payload: unknown): Promise<void> => {
    for (const listener of [...(eventListeners.get(type) ?? [])]) await listener(payload)
  }
  const setConversation = (patch: Partial<ConversationSummary>, id = 1) => {
    const prev = conversations.get(id) ?? makeConversationSummary({ id, nodeId: 'local', cwd: tmp })
    conversations.set(id, { ...prev, ...patch })
  }

  const startProviderStream = (params: {
    conversationId?: number
    parentConversationId?: number
    agentId: string
    modelId?: string
    messages: Message[]
    reasoning?: SimpleStreamOptions['reasoning'] | 'off'
    nodeId?: string
    cwd?: string
    signal?: AbortSignal
    controller?: AbortController
    steerHooks?: Pick<TurnRequestContext, 'onSteerAvailable' | 'peekQueuedSteers' | 'consumeQueuedSteers'>
    syncConversationModel?: boolean
  }) => {
    assert.ok(registeredProvider !== undefined, 'ACP provider should be registered')
    const convId = params.conversationId ?? 1
    const targetModelId = `${params.agentId}/${params.modelId ?? 'fake-model-1'}`
    const model = registeredProvider.getModels().find((m) => m.id === targetModelId)
    assert.ok(model !== undefined, `Expected projected model ${targetModelId}`)
    if (params.syncConversationModel) {
      setConversation({ model: `acp/${model.id}`, thinkingLevel: typeof params.reasoning === 'string' && params.reasoning !== 'off' ? params.reasoning : '' }, convId)
    }
    const controller = params.controller ?? new AbortController()
    if (params.signal) {
      if (params.signal.aborted) controller.abort()
      else params.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }
    const conv = conversations.get(convId)
    turnCtxBySignal.set(controller.signal, {
      conversationId: convId,
      taskId: ++taskSeq,
      attempt: 1,
      nodeId: params.nodeId ?? conv?.nodeId ?? 'local',
      cwd: params.cwd ?? conv?.cwd ?? tmp,
      profileId: conv?.profileId ?? 'assistant',
      ...(params.parentConversationId !== undefined ? { parentConversationId: params.parentConversationId } : {}),
      ownedBy: 'human',
      ...(params.steerHooks ?? {}),
    })
    const reasoning = params.reasoning !== undefined && params.reasoning !== 'off' ? params.reasoning : undefined
    const stream = registeredProvider.streamSimple(
      model,
      { messages: params.messages } as unknown as TranscriptContext,
      { signal: controller.signal, ...(reasoning !== undefined ? { reasoning } : {}) },
    )
    return { stream, controller }
  }

  const runProviderTurn = (params: {
    conversationId?: number
    parentConversationId?: number
    agentId: string
    modelId?: string
    reasoning?: SimpleStreamOptions['reasoning'] | 'off'
    nodeId?: string
    cwd?: string
    prompt: string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    history?: Message[]
    signal?: AbortSignal
  }): Promise<AssistantMessage> =>
    startProviderStream({
      ...params,
      messages: [...(params.history ?? []), { role: 'user', content: params.prompt, timestamp: Date.now() }],
    }).stream.result()

  return {
    host, tmp, pipes, docStore, sessionDocs, kvStore, secretsMap, secretFailures, activeRedactions,
    askSpecs, conversations, profileMap, issuedTokens, emittedEvents, emitHostEvent, setConversation,
    startProviderStream, runProviderTurn,
    saveAgent: (input: SaveFakeAcpAgentInput) => saveFakeAcpAgent(host, input),
    getRuntime: (id = 1) => host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, id).value as AcpSessionRuntimeDoc | null,
    getTurns: (id = 1) => host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, id).value as AcpTurnsSessionDoc | null,
    getBinding: (id = 1) => sessionDocs.getParsed<AcpConversationBinding | null>(ACP_PLUGIN_ID, ACP_SESSION_DOC, id) ?? null,
    listStatus: () => host.invokeAction(ACP_PLUGIN_ID, 'list', {}) as Promise<AcpListOutput>,
    dispose,
  }
}
