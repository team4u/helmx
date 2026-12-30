/**
 * `builtin:acp` 单元测试与集成测试共享基座：
 * 真实子进程 Pipe 工厂、`createAcpHostHarness`、`saveFakeAcpAgent`、`readAcpTrace`、`assistantTextOf` 与 SQLite 辅助。
 */
import assert from 'node:assert/strict'
import { openLocalPipeProcess } from '@helmx/envfabric'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { AssistantMessage, Message, Provider, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai'
import { PluginHost } from '@helmx/kernel'
import { ResourceAccessService } from '@helmx/platform'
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
import type { AcpListOutput, AcpSaveInput } from '../../src/acp/contracts.js'
import {
  MemoryConfigStore,
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  cleanupDir,
  makeConversationSummary,
  makeTempDir,
  waitFor,
  type CleanupRegistrar,
} from './plugin-test-env.js'

export const FAKE_ACP_CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), '../acp-fake-cli.mjs')

export function createRealPipeProcessFactory() {
  const handles = new Set<PipeProcessHandle>()
  const openedInputs: Array<{ nodeId: string; input: OpenPipeProcessInput }> = []
  return {
    openedInputs,
    async openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal) {
      openedInputs.push({ nodeId, input })
      const handle = await openLocalPipeProcess(input, { signal })
      handles.add(handle)
      const forget = () => handles.delete(handle)
      void handle.exited.then(forget, forget)
      return handle
    },
    async cleanupAll() {
      for (const handle of handles) handle.kill('SIGKILL')
      await Promise.allSettled([...handles].map((h) => h.exited))
    },
  }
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

export type SaveFakeAcpAgentInput = Pick<AcpSaveInput, 'id'> & Partial<Omit<AcpSaveInput, 'command'>>

export function saveFakeAcpAgent(
  plugins: { invokeAction: (pluginId: string, actionId: string, input: Record<string, unknown>) => Promise<unknown> },
  input: SaveFakeAcpAgentInput,
): Promise<unknown> {
  return plugins.invokeAction(ACP_PLUGIN_ID, 'save', {
    command: process.execPath,
    args: [FAKE_ACP_CLI_PATH],
    name: `Fake ${input.id}`,
    enabled: true,
    defaultNodeId: 'local',
    env: {},
    approvalMode: 'auto',
    maxConcurrentSessions: 4,
    selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] }],
    ...input,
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
  localHubUrl?: string
  remoteHubUrl?: string
  parentProfile?: Profile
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
  const summary = (id: number) => makeConversationSummary({ id, nodeId: 'local', cwd: tmp, ...(opts.parentModel ? { model: opts.parentModel } : {}) })
  const conversations = new Map([1, 2].map((id) => [id, summary(id)]))
  const profileMap = new Map<string, Profile>()
  if (opts.parentProfile) profileMap.set(opts.parentProfile.id, { ...opts.parentProfile })
  for (const p of opts.extraProfiles ?? []) profileMap.set(p.id, p)

  let registeredProvider: Provider | undefined
  let tokenSeq = 0
  let taskSeq = 0

  const redact = (text: string): string => {
    let out = text
    for (const secret of activeRedactions) if (secret) out = out.split(secret).join('[REDACTED]')
    return out
  }

  const localHubUrl = opts.localHubUrl ?? 'http://127.0.0.1:3202'
  const baseFixture = createPluginHostBackendFixture()
  const hostBackend = {
    ...baseFixture,
    resourceAccess: new ResourceAccessService(tmp),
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
    getConversation: (id: number) => conversations.get(id) ?? summary(id),
    createAsk: async (spec: AskCreateSpec): Promise<AskResult> => {
      askSpecs.push(spec)
      return opts.onAsk ? opts.onAsk(spec) : { id: 'ask-default', status: 'answered', decision: 'allow_once', answers: {} }
    },
    nodeIpc: {
      isOnline: () => true,
      getNodeHubUrl: (nodeId: string) => (nodeId === 'local' ? localHubUrl : opts.remoteHubUrl),
      listNodes: () => [
        { id: 'local', kind: 'local' as const, online: true, hubUrl: localHubUrl },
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
      await pipes.cleanupAll()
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

  const runProviderTurn = (params: Omit<Parameters<typeof startProviderStream>[0], 'messages'> & {
    prompt: string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    history?: Message[]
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
