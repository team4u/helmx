/**
 * Runtime tests for `builtin:acp` provider, `priority: 250` model-inheritance target alignment,
 * `probe`, MCP `hxr~` token lifecycle, `MODEL_MCP_READINESS_CAPABILITY_ID`, cancellable FIFO
 * capacity queue, idle slot park on archive, slot failure cleanup, and live `acp_turns` trace
 * redaction using a real child-process Fake ACP CLI (`acp-fake-cli.mjs`).
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { AssistantMessage, Message, Provider, TranscriptContext } from '@earendil-works/pi-ai'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  type AgentSpawnRequest,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalAgentContextInput,
  type ModelCatalog,
  type PluginDefinition,
  type Profile,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
  MODEL_MCP_READINESS_CAPABILITY_ID,
  type ExternalMcpExtraActionsCapability,
  type ModelMcpReadinessCapability,
} from '../src/contracts.js'
import {
  ACP_PLUGIN_ID,
  ACP_RUNTIME_DOC,
  ACP_TURNS_DOC,
  createAcpPlugin,
  type AcpSessionRuntimeDoc,
  type AcpTurnsSessionDoc,
} from '../src/acp.js'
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
} from './helpers/plugin-test-env.js'

import {
  FAKE_ACP_CLI_PATH as FAKE_CLI_PATH,
  assistantTextOf,
  createRealPipeProcessFactory,
  readAcpTrace as readTrace,
} from './helpers/acp-test-harness.js'

describe('builtin:acp provider runtime, priority:250 inheritance, MCP readiness & FIFO queue', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  async function setupHost(overrides?: {
    restrictToNode?: string
    restrictToCwd?: string
    strictRemoteCwd?: boolean
    remoteHubUrl?: string
    parentProfile?: { id: string; name: string; model?: string; skills?: string[] }
    extraProfiles?: Profile[]
    parentModel?: string
    defaultModel?: string
    modelTiers?: Array<{ id: string; model: string; available: boolean }>
    isPlanMode?: () => boolean
    extraPlugins?: readonly PluginDefinition[]
    pluginOpts?: Parameters<typeof createAcpPlugin>[0]
    initialAgentsDoc?: unknown
  }) {
    const tmp = await makeTempDir('acp-runtime-')
    const pipes = createRealPipeProcessFactory()
    const docStore = new MemoryDocStore()
    if (overrides?.initialAgentsDoc !== undefined) {
      docStore.set(`${ACP_PLUGIN_ID}:agents`, overrides.initialAgentsDoc)
    }
    const sessionDocs = new MemorySessionDocStore()
    const configStore = new MemoryConfigStore()
    const kvStore = new MemoryKvStore()
    const secretsMap = new Map<string, string>()
    const secretFailures = new Set<string>()
    const activeRedactions = new Set<string>()
    const issuedTokens: Array<{
      token: string
      principal: string
      allowActions: string[]
      disposed: boolean
    }> = []
    let tokenSeq = 0
    let taskSeq = 0
    let registeredProvider: Provider | undefined
    const turnCtxBySignal = new WeakMap<AbortSignal, TurnRequestContext>()
    const emittedEvents: Array<{ type: string; payload: unknown }> = []
    const eventListeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()

    const redact = (text: string): string => {
      let out = text
      for (const secret of activeRedactions) {
        if (secret) out = out.split(secret).join('[REDACTED]')
      }
      return out
    }

    const baseFixture = createPluginHostBackendFixture()

    const profileMap = new Map<string, Profile>()
    if (overrides?.parentProfile) {
      profileMap.set(overrides.parentProfile.id, {
        id: overrides.parentProfile.id,
        name: overrides.parentProfile.name,
        ...(overrides.parentProfile.model !== undefined ? { model: overrides.parentProfile.model } : {}),
        ...(overrides.parentProfile.skills !== undefined ? { skills: overrides.parentProfile.skills } : {}),
      })
    }
    for (const p of overrides?.extraProfiles ?? []) {
      profileMap.set(p.id, p)
    }

    const listModels = async (): Promise<ModelCatalog> => ({
      models: [],
      thinkingLevels: {},
      ...(overrides?.defaultModel !== undefined ? { defaultModel: overrides.defaultModel } : {}),
      ...(overrides?.modelTiers !== undefined ? { modelTiers: overrides.modelTiers } : {}),
    })

    const issueScopedProcessToken = (scope: {
      nodeId: string
      principal?: string
      allowActions?: readonly string[]
    }) => {
      const entry = {
        token: `hxr~tok${++tokenSeq}~sig`,
        principal: scope.principal ?? `plugin:builtin:acp:tok${tokenSeq}`,
        allowActions: [...(scope.allowActions ?? [])],
        disposed: false,
      }
      issuedTokens.push(entry)
      return {
        token: entry.token,
        principal: entry.principal,
        dispose: () => {
          entry.disposed = true
        },
      }
    }

    const hostBackend = {
      ...baseFixture,
      listModels,
      profiles: {
        ...baseFixture.profiles,
        get: async (id: string) => profileMap.get(id),
      },
      skills: {
        ...baseFixture.skills,
        list: async () =>
          overrides?.parentProfile
            ? [
                { id: 'notes', name: 'notes', description: 'Notes', source: 'hub' as const, managedByPlugin: 'builtin:notes' },
                { id: 'workflow', name: 'workflow', description: 'Workflow', source: 'hub' as const, managedByPlugin: 'builtin:workflow' },
              ]
            : [],
        ensureSkill: async () => {},
      },
      secrets: {
        get: async (_pluginId: string, key: string) => {
          if (secretFailures.has(key)) throw new HelmxError('internal', `secret store unavailable for ${key}`, 500)
          return secretsMap.get(key)
        },
        set: async (_pluginId: string, key: string, value: string) => {
          secretsMap.set(key, value)
        },
        delete: async (_pluginId: string, key: string) => {
          secretsMap.delete(key)
        },
        addRedaction: (value: string) => {
          activeRedactions.add(value)
          return () => {
            activeRedactions.delete(value)
          }
        },
      },
      redact,
      openPipeProcess: pipes.openPipeProcess,
      resolveTurnRequest: (signal?: AbortSignal) => (signal ? turnCtxBySignal.get(signal) : undefined),
      issueScopedProcessToken,
      resolveSpawnTarget: async (input: {
        parentConversationId: number
        profileId?: string
        requestNodeId?: string
        requestCwd?: string
      }) => {
        const targetNode = input.requestNodeId ?? 'local'
        if (overrides?.restrictToNode && targetNode !== overrides.restrictToNode) {
          throw new HelmxError(
            'path_outside_workspace',
            `restricted to node ${overrides.restrictToNode}`,
            403,
          )
        }
        if (
          overrides?.restrictToCwd &&
          input.requestCwd !== undefined &&
          input.requestCwd !== overrides.restrictToCwd &&
          !input.requestCwd.startsWith(`${overrides.restrictToCwd}/`)
        ) {
          throw new HelmxError(
            'path_outside_workspace',
            `cwd '${input.requestCwd}' escapes restricted workspace '${overrides.restrictToCwd}'`,
            403,
          )
        }
        if (overrides?.strictRemoteCwd && targetNode !== 'local' && input.requestCwd === undefined) {
          throw new HelmxError(
            'validation_error',
            `spawn targets remote node '${targetNode}' without a cwd`,
            400,
            { nodeId: targetNode },
          )
        }
        return {
          nodeId: targetNode,
          sourceCwd: input.requestCwd ?? tmp,
          parentCwd: tmp,
        }
      },
      getConversation: (id: number) =>
        makeConversationSummary({
          id,
          nodeId: 'local',
          cwd: tmp,
          ...(overrides?.parentModel !== undefined ? { model: overrides.parentModel } : {}),
        }),
      nodeIpc: {
        isOnline: () => true,
        getNodeHubUrl: (nodeId: string) => {
          if (nodeId === 'local') return 'http://127.0.0.1:3202'
          return overrides?.remoteHubUrl
        },
        listNodes: () => [
          { id: 'local', kind: 'local' as const, online: true, hubUrl: 'http://127.0.0.1:3202' },
          { id: 'remote-1', kind: 'byom' as const, online: true, ...(overrides?.remoteHubUrl ? { hubUrl: overrides.remoteHubUrl } : {}) },
        ],
      },
      onEvent: (type: string, listener: (payload: unknown) => Promise<void> | void) => {
        let set = eventListeners.get(type)
        if (!set) {
          set = new Set()
          eventListeners.set(type, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
      emitEvent: (type: string, payload: unknown) => {
        emittedEvents.push({ type, payload })
      },
    }

    const emitHostEvent = async (type: string, payload: unknown): Promise<void> => {
      for (const listener of [...(eventListeners.get(type) ?? [])]) {
        await listener(payload)
      }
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
          return async () => {
            registeredProvider = undefined
          }
        },
        assertIdle: () => {},
      },
      host: hostBackend as never,
    })

    await host.register(createAcpPlugin(overrides?.pluginOpts), { enabled: true })
    if (overrides?.parentProfile) {
      await host.register(
        {
          id: 'builtin:notes',
          definePlugin(ctx) {
            ctx.action({
              id: 'list_vaults',
              description: 'List vaults',
              idempotent: true,
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              outputSchema: { type: 'object', properties: {}, additionalProperties: true },
              handler: () => ({ vaults: [] }),
            })
            ctx.action({
              id: 'create_note',
              description: 'Create note',
              idempotent: false,
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              outputSchema: { type: 'object', properties: {}, additionalProperties: true },
              handler: () => ({ created: true }),
            })
          },
        },
        { enabled: true },
      )
      await host.register(
        {
          id: 'builtin:workflow',
          definePlugin(ctx) {
            ctx.action({
              id: 'run',
              description: 'Run workflow',
              idempotent: false,
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
              outputSchema: { type: 'object', properties: {}, additionalProperties: true },
              handler: () => ({ ok: true }),
            })
          },
        },
        { enabled: true },
      )
    }
    if (overrides?.isPlanMode) {
      const checkPlanMode = overrides.isPlanMode
      await host.register({
        id: 'test:plan-guard',
        definePlugin(ctx) {
          ctx.provide('helmx.conversation-action-guard', {
            assertActionAllowed: (req: { idempotent: boolean; pluginId: string; actionId: string }) => {
              if (checkPlanMode() && !req.idempotent) {
                throw new HelmxError('action_read_only_violation', `blocked ${req.pluginId}.${req.actionId}`, 403)
              }
            },
          })
        },
      })
    }
    for (const extraPlugin of overrides?.extraPlugins ?? []) {
      await host.register(extraPlugin, { enabled: true })
    }
    await host.start()
    await host.reconcile()

    const runProviderTurn = async (params: {
      conversationId?: number
      parentConversationId?: number
      agentId: string
      modelId?: string
      reasoning?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
      nodeId?: string
      cwd?: string
      prompt: string | Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
      history?: Message[]
      signal?: AbortSignal
    }): Promise<AssistantMessage> => {
      assert.ok(registeredProvider !== undefined, 'ACP provider must be registered')
      const convId = params.conversationId ?? 1
      const targetModelId = `${params.agentId}/${params.modelId ?? 'fake-model-1'}`
      const model = registeredProvider.getModels().find((m) => m.id === targetModelId)
      assert.ok(model !== undefined, `Expected projected model ${targetModelId}`)
      const ctrl = new AbortController()
      if (params.signal) {
        if (params.signal.aborted) ctrl.abort()
        else params.signal.addEventListener('abort', () => ctrl.abort(), { once: true })
      }
      turnCtxBySignal.set(ctrl.signal, {
        conversationId: convId,
        taskId: ++taskSeq,
        attempt: 1,
        nodeId: params.nodeId ?? 'local',
        cwd: params.cwd ?? tmp,
        profileId: 'assistant',
        ...(params.parentConversationId !== undefined ? { parentConversationId: params.parentConversationId } : {}),
        ownedBy: 'human',
      })
      const messages: Message[] = [
        ...(params.history ?? []),
        { role: 'user', content: params.prompt, timestamp: Date.now() },
      ]
      const stream = registeredProvider.streamSimple(
        model,
        { messages } as unknown as TranscriptContext,
        {
          signal: ctrl.signal,
          ...(params.reasoning !== undefined && params.reasoning !== 'off' ? { reasoning: params.reasoning } : {}),
        },
      )
      return stream.result()
    }

    cleanups.push(async () => {
      await host.dispose()
      pipes.cleanupAll()
      await cleanupDir(tmp)
    })

    return {
      host,
      tmp,
      pipes,
      issuedTokens,
      secretsMap,
      secretFailures,
      activeRedactions,
      kvStore,
      docStore,
      profileMap,
      emittedEvents,
      emitHostEvent,
      runProviderTurn,
    }
  }

  async function saveFakeAgent(
    host: PluginHost,
    id: string,
    extra?: {
      defaultNodeId?: string
      defaultCwd?: string
      args?: string[]
      env?: Record<string, string>
      secretEnv?: Record<string, string>
      approvalMode?: 'auto' | 'ask'
      maxConcurrentSessions?: number
      selectedModels?: Array<{
        id: string
        displayName?: string
        thinkingOptionId?: string
        supportedThinkingValues?: string[]
        effortModelIds?: Record<string, string>
        defaultEffort?: string
        contextWindow?: number
      }>
    },
  ) {
    return host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id,
      name: `Fake ${id}`,
      enabled: true,
      defaultNodeId: extra?.defaultNodeId ?? 'local',
      ...(extra?.defaultCwd !== undefined ? { defaultCwd: extra.defaultCwd } : {}),
      ...(extra?.maxConcurrentSessions !== undefined ? { maxConcurrentSessions: extra.maxConcurrentSessions } : {}),
      command: process.execPath,
      args: extra?.args ?? [FAKE_CLI_PATH],
      env: extra?.env ?? {},
      ...(extra?.secretEnv !== undefined ? { secretEnv: extra.secretEnv } : {}),
      approvalMode: extra?.approvalMode ?? 'auto',
      selectedModels: extra?.selectedModels ?? [
        {
          id: 'fake-model-1',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high'],
        },
        {
          id: 'fake-model-2',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'high'],
        },
      ],
      ...(extra?.selectedModels === undefined
        ? { defaultModelId: 'fake-model-1', defaultThinkingLevel: 'medium' }
        : {}),
    })
  }

  test('priority 250 resolves full model inheritance chain (explicit, Profile, fork, global default, tier/*) and enforces restrictToCwd', async () => {
    const { host, tmp } = await setupHost({
      defaultModel: 'tier/coding',
      modelTiers: [{ id: 'coding', model: 'acp/remote-agy/fake-model-1', available: true }],
      extraProfiles: [{ id: 'coder', name: 'Coder', model: 'acp/profile-agy/fake-model-1' }],
    })
    const remoteRepo = join(tmp, 'remote-repo')
    const profileRepo = join(tmp, 'profile-repo')
    mkdirSync(remoteRepo, { recursive: true })
    mkdirSync(profileRepo, { recursive: true })
    await saveFakeAgent(host, 'remote-agy', { defaultNodeId: 'remote-1', defaultCwd: remoteRepo })
    await saveFakeAgent(host, 'profile-agy', { defaultNodeId: 'remote-1', defaultCwd: profileRepo })

    // Observe what arrives at priority 200 (worktree hook position)
    const observedAt200: Array<{ nodeId?: string; cwd?: string }> = []
    await host.register({
      id: 'test:worktree-observer',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(
          async (req, next) => {
            observedAt200.push({ nodeId: req.nodeId, cwd: req.cwd })
            return next(req)
          },
          { priority: 200 },
        )
      },
    })

    // 1. Omitted model -> global defaultModel (`tier/coding` -> `acp/remote-agy/fake-model-1`)
    await host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'via global tier' } satisfies AgentSpawnRequest,
      async () => 'ok',
    )
    assert.deepEqual(observedAt200[0], { nodeId: 'remote-1', cwd: remoteRepo })

    // 2. Target Profile.model (`coder` -> `acp/profile-agy/fake-model-1`)
    await host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, agentType: 'coder', prompt: 'via profile' } satisfies AgentSpawnRequest,
      async () => 'ok',
    )
    assert.deepEqual(observedAt200[1], { nodeId: 'remote-1', cwd: profileRepo })

    // 3. Profile.restrictToCwd blocks cross-node defaultNodeId at priority 250
    const restricted = await setupHost({ restrictToNode: 'local' })
    await saveFakeAgent(restricted.host, 'remote-only', { defaultNodeId: 'remote-1' })
    await assert.rejects(
      restricted.host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'blocked',
          model: 'acp/remote-only/fake-model-1',
        } satisfies AgentSpawnRequest,
        async () => 'ok',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace',
    )
  })

  test('warm reuse, park, cold session/resume & session/load fallback (replay filtered) + model/thinking re-apply', async () => {
    const { host, tmp, runProviderTurn } = await setupHost()
    const traceFile = join(tmp, 'trace.json')
    await saveFakeAgent(host, 'fake', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1' },
    })

    // Turn 1
    const u1: Message = { role: 'user', content: 'first turn', timestamp: 1 }
    const m1 = await runProviderTurn({
      conversationId: 1,
      agentId: 'fake',
      modelId: 'fake-model-1',
      reasoning: 'low',
      prompt: 'first turn',
    })
    assert.equal(m1.stopReason, 'stop')
    const t1 = assistantTextOf(m1)
    assert.ok(t1.includes('turn=1'))
    assert.ok(t1.includes('model=fake-model-1'))
    assert.ok(t1.includes('thinking=low'))
    // Non-double-counted usage: 100+20+10+50 = 180
    assert.equal(m1.usage.totalTokens, 180)
    const pid1 = t1.match(/pid=(\d+)/)![1]

    // Turn 2: warm reuse -> same PID, model & thinking re-applied
    const m2 = await runProviderTurn({
      conversationId: 1,
      agentId: 'fake',
      modelId: 'fake-model-2',
      reasoning: 'high',
      history: [u1, m1],
      prompt: 'second warm turn',
    })
    assert.equal(m2.stopReason, 'stop')
    const t2 = assistantTextOf(m2)
    assert.ok(t2.includes(`pid=${pid1}`))
    assert.ok(t2.includes('turn=2'))
    assert.ok(t2.includes('model=fake-model-2'))
    assert.ok(t2.includes('thinking=high'))

    // Park warm idle process, then Turn 3 -> cold resume via session/resume
    const parkRes = (await host.invokeAction(ACP_PLUGIN_ID, 'park', {})) as {
      parkedProcesses: number
      busySkipped: number
    }
    assert.equal(parkRes.parkedProcesses, 1)
    assert.equal(parkRes.busySkipped, 0)

    const u2: Message = { role: 'user', content: 'second warm turn', timestamp: 2 }
    const m3 = await runProviderTurn({
      conversationId: 1,
      agentId: 'fake',
      modelId: 'fake-model-2',
      reasoning: 'high',
      history: [u1, m1, u2, m2],
      prompt: 'third cold resume turn',
    })
    assert.equal(m3.stopReason, 'stop')
    const t3 = assistantTextOf(m3)
    assert.notEqual(t3.match(/pid=(\d+)/)![1], pid1)
    assert.ok(t3.includes('model=fake-model-2'))
    assert.ok(t3.includes('thinking=high'))
    assert.ok(readTrace(traceFile).some((e) => e['event'] === 'session/resume'))

    // session/resume fails on resumable+loadable -> falls back to session/load with historical replay filtered
    const fallbackTrace = join(tmp, 'load-fallback.json')
    await saveFakeAgent(host, 'resume-fails', {
      env: {
        FAKE_ACP_STATE_FILE: fallbackTrace,
        FAKE_ACP_RESUMABLE: '1',
        FAKE_ACP_LOADABLE: '1',
        FAKE_ACP_FAIL_RESUME: '1',
      },
    })
    const lm1 = await runProviderTurn({ conversationId: 2, agentId: 'resume-fails', prompt: 'init load' })
    assert.equal(lm1.stopReason, 'stop')
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'resume-fails' })

    const lm2 = await runProviderTurn({
      conversationId: 2,
      agentId: 'resume-fails',
      history: [{ role: 'user', content: 'init load', timestamp: 1 }, lm1],
      prompt: 'after failed resume',
    })
    assert.equal(lm2.stopReason, 'stop')
    const lt2 = assistantTextOf(lm2)
    assert.ok(lt2.includes('after failed resume') && !lt2.includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'))
    const coldStartRpcs = readTrace(fallbackTrace)
      .map((e) => e['event'])
      .filter((event) => event === 'session/resume' || event === 'session/load')
    assert.deepEqual(coldStartRpcs, ['session/resume', 'session/load'])
  })

  test('image blocks forward when supportsImages=true and degrade cleanly when supportsImages=false', async () => {
    const { host, runProviderTurn } = await setupHost()
    await saveFakeAgent(host, 'img-ok', { env: { FAKE_ACP_IMAGES: '1' } })
    await saveFakeAgent(host, 'img-no', { env: { FAKE_ACP_IMAGES: '0' } })

    const imgPrompt = [
      { type: 'text' as const, text: 'check image' },
      { type: 'image' as const, data: Buffer.from([137, 80, 78, 71]).toString('base64'), mimeType: 'image/png' },
    ]
    const okMsg = await runProviderTurn({ conversationId: 1, agentId: 'img-ok', prompt: imgPrompt })
    assert.equal(okMsg.stopReason, 'stop')
    assert.ok(assistantTextOf(okMsg).includes('images=1'))

    const noMsg = await runProviderTurn({ conversationId: 2, agentId: 'img-no', prompt: imgPrompt })
    assert.equal(noMsg.stopReason, 'stop')
    assert.ok(assistantTextOf(noMsg).includes('images=0'))
  })

  test('AbortSignal sends session/cancel and agy soft-error settles error with redacted log tail', async () => {
    const { host, tmp, runProviderTurn } = await setupHost({ pluginOpts: { cancelDrainMs: 150 } })
    const traceFile = join(tmp, 'cancel-trace.json')
    await saveFakeAgent(host, 'hang', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_HANG_MS: '5000' },
    })

    const ac = new AbortController()
    const turnPromise = runProviderTurn({
      conversationId: 1,
      agentId: 'hang',
      prompt: 'slow work',
      signal: ac.signal,
    })
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/prompt'), { timeoutMs: 3000 })
    ac.abort()

    const abortedMsg = await turnPromise
    assert.equal(abortedMsg.stopReason, 'aborted')
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/cancel'), { timeoutMs: 3000 })

    // agy soft error detection via --log-file
    const softLogPath = join(tmp, 'agy-soft-err.log')
    await saveFakeAgent(host, 'agy-err', {
      args: [FAKE_CLI_PATH, '--log-file', softLogPath],
      env: { FAKE_ACP_SOFT_ERROR: '1', FAKE_ACP_LOG_SECRET: 'custom upstream fault detail' },
    })
    const softErrMsg = await runProviderTurn({
      conversationId: 2,
      agentId: 'agy-err',
      prompt: 'trigger soft error',
    })
    assert.equal(softErrMsg.stopReason, 'error')
    assert.ok(softErrMsg.errorMessage?.includes('acp_upstream_error'))
    assert.ok(softErrMsg.errorMessage?.includes('custom upstream fault detail'))
  })

  test('MODEL_MCP_READINESS_CAPABILITY_ID validates acp/* & tier/* models, supportsMcpHttp, and remote hubUrl', async () => {
    const { host } = await setupHost({
      modelTiers: [
        { id: 'coding', model: 'acp/no-mcp-http/fake-model-1', available: true },
        { id: 'chat', model: 'faux/faux-1', available: true },
        { id: 'acp-ok', model: 'acp/mcp-ok/fake-model-1', available: true },
      ],
    })
    await saveFakeAgent(host, 'mcp-ok', {
      env: { FAKE_ACP_MCP_HTTP: '1' },
    })
    await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'mcp-ok' })

    await saveFakeAgent(host, 'no-mcp-http', {
      env: { FAKE_ACP_MCP_HTTP: '0' },
    })
    await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'no-mcp-http' })

    await host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'disabled-agent',
      name: 'Disabled Agent',
      enabled: false,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1' }],
    })

    const provided = host.consumeCapability<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID)
    assert.equal(provided.length, 1)
    const readiness = provided[0]!.impl

    // Non-ACP models (direct & tier/*) pass through immediately
    await readiness.assertConversationMcpReady({ modelRef: 'faux/faux-1', nodeId: 'remote-1' })
    await readiness.assertConversationMcpReady({ modelRef: 'tier/chat', nodeId: 'remote-1' })

    // Missing agent -> 404 acp_agent_not_found
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'acp/ghost/m1', nodeId: 'local' }),
      (err: unknown) => err instanceof HelmxError && err.status === 404 && err.code === 'acp_agent_not_found',
    )

    // Disabled agent -> 409 acp_agent_disabled
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'acp/disabled-agent/fake-model-1', nodeId: 'local' }),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_agent_disabled',
    )

    // lastProbe.supportsMcpHttp === false -> 409 acp_mcp_http_unsupported (direct & tier/*)
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'acp/no-mcp-http/fake-model-1', nodeId: 'local' }),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_mcp_http_unsupported',
    )
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'tier/coding', nodeId: 'local' }),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_mcp_http_unsupported',
    )

    // Remote node without hubUrl -> 409 acp_remote_hub_url_missing (direct & tier/*)
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'acp/mcp-ok/fake-model-1', nodeId: 'remote-1' }),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_remote_hub_url_missing',
    )
    await assert.rejects(
      async () => readiness.assertConversationMcpReady({ modelRef: 'tier/acp-ok', nodeId: 'remote-1' }),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_remote_hub_url_missing',
    )

    // Valid local node passes cleanly
    await readiness.assertConversationMcpReady({ modelRef: 'acp/mcp-ok/fake-model-1', nodeId: 'local' })
    await readiness.assertConversationMcpReady({ modelRef: 'tier/acp-ok', nodeId: 'local' })

    // Remote node WITH reachable hubUrl passes cleanly
    const withRemoteHub = await setupHost({ remoteHubUrl: 'https://hub.example.test' })
    await saveFakeAgent(withRemoteHub.host, 'mcp-remote-ok', {
      env: { FAKE_ACP_MCP_HTTP: '1' },
    })
    await withRemoteHub.host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'mcp-remote-ok' })
    const remoteReadiness = withRemoteHub.host.consumeCapability<ModelMcpReadinessCapability>(
      MODEL_MCP_READINESS_CAPABILITY_ID,
    )[0]!.impl
    await remoteReadiness.assertConversationMcpReady({
      modelRef: 'acp/mcp-remote-ok/fake-model-1',
      nodeId: 'remote-1',
    })
  })

  test('cancellable FIFO capacity waiter queue serves concurrent async/child conversations in order, cancels on abort, and parks idle slots on archive', async () => {
    const { host, tmp, issuedTokens, emitHostEvent, runProviderTurn } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant' },
    })
    const traceFile = join(tmp, 'fifo-trace.json')
    const gateFile = join(tmp, 'fifo-gate.txt')
    await saveFakeAgent(host, 'fifo-agent', {
      maxConcurrentSessions: 1,
      env: {
        FAKE_ACP_STATE_FILE: traceFile,
        FAKE_ACP_MCP_HTTP: '1',
        FAKE_ACP_LIVE_GATE_FILE: gateFile,
      },
    })

    // 1. Conv 1 holds the only slot (maxConcurrentSessions = 1)
    const turn1 = runProviderTurn({
      conversationId: 1,
      agentId: 'fifo-agent',
      prompt: 'first-in-slot',
    })
    await waitFor(
      () => readTrace(traceFile).some((e) => e['event'] === 'session/prompt' && e['promptText'] === 'first-in-slot'),
      { timeoutMs: 5000 },
    )

    // 2. Conv 2 & Conv 3 (both async child conversations with parentConversationId: 1, like Swarm workers!)
    //    must queue in FIFO order instead of failing with 429 acp_nested_capacity_risk!
    const completionOrder: number[] = []
    const turn2 = runProviderTurn({
      conversationId: 2,
      parentConversationId: 1,
      agentId: 'fifo-agent',
      prompt: 'fifo-waiter-2',
    }).then((msg) => {
      completionOrder.push(2)
      return msg
    })
    // Yield a tick so waiter 2 registers ahead of waiter 3 and waiter 4
    await new Promise((r) => setTimeout(r, 20))

    const abortCtrl4 = new AbortController()
    const turn4 = runProviderTurn({
      conversationId: 4,
      parentConversationId: 1,
      agentId: 'fifo-agent',
      prompt: 'fifo-aborted-4',
      signal: abortCtrl4.signal,
    })
    await new Promise((r) => setTimeout(r, 20))

    const turn3 = runProviderTurn({
      conversationId: 3,
      parentConversationId: 1,
      agentId: 'fifo-agent',
      prompt: 'fifo-waiter-3',
    }).then((msg) => {
      completionOrder.push(3)
      return msg
    })
    await new Promise((r) => setTimeout(r, 20))

    // Abort waiter 4 while queued -> immediately settles aborted & disposes its hxr~ token without stalling waiter 2/3
    abortCtrl4.abort()
    const msg4 = await turn4
    assert.equal(msg4.stopReason, 'aborted')

    // Release gate so conv 1 finishes -> conv 2 runs, then conv 3 runs (strict FIFO)
    writeFileSync(gateFile, 'OK', 'utf8')
    const [msg1, msg2, msg3] = await Promise.all([turn1, turn2, turn3])
    assert.equal(msg1.stopReason, 'stop')
    assert.equal(msg2.stopReason, 'stop')
    assert.equal(msg3.stopReason, 'stop')
    assert.deepEqual(completionOrder, [2, 3], 'queued async conversations must execute in strict FIFO order')

    const prompts = readTrace(traceFile)
      .filter((e) => e['event'] === 'session/prompt')
      .map((e) => e['promptText'])
    assert.deepEqual(prompts, ['first-in-slot', 'fifo-waiter-2', 'fifo-waiter-3'])

    // 3. Generic EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID loss on conversation.upsert parks idle slot & revokes hxr~ token
    let extraActive = true
    await host.register({
      id: 'test:extra-mcp-actions',
      definePlugin(ctx) {
        ctx.provide<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, {
          resolveExtraActions: ({ conversationId }) =>
            extraActive && conversationId === 30 ? ['builtin:notes.list_vaults'] : [],
        })
      },
    })
    await saveFakeAgent(host, 'archive-agent', {
      env: { FAKE_ACP_MCP_HTTP: '1' },
    })
    const tokensBefore = issuedTokens.length
    const m30 = await runProviderTurn({
      conversationId: 30,
      parentConversationId: 1,
      agentId: 'archive-agent',
      prompt: 'active extra mcp worker',
    })
    assert.equal(m30.stopReason, 'stop')
    assert.equal(issuedTokens.length, tokensBefore + 1)
    const workerToken = issuedTokens[issuedTokens.length - 1]!
    assert.equal(workerToken.disposed, false)

    // Still holds extra actions -> unrelated conversation.upsert keeps warm slot alive
    await emitHostEvent('conversation.upsert', {
      type: 'conversation.upsert',
      conversation: makeConversationSummary({ id: 30, completionSeq: 1, tags: ['swarm-worker'] }),
    })
    assert.equal(workerToken.disposed, false)

    // Extra MCP actions revoked -> conversation.upsert gracefully parks idle slot and revokes hxr~ token
    extraActive = false
    await emitHostEvent('conversation.upsert', {
      type: 'conversation.upsert',
      conversation: makeConversationSummary({ id: 30, completionSeq: 1, tags: [] }),
    })
    assert.equal(workerToken.disposed, true)
    const rt30 = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 30).value as AcpSessionRuntimeDoc
    assert.equal(rt30.processState, 'standby')
  })

  test('probe discovers _meta.modelState with on-demand authenticate and skips authenticate when already authenticated (honest helmx clientInfo)', async () => {
    const { host, tmp } = await setupHost()
    const authTrace = join(tmp, 'auth-probe.json')
    const noAuthTrace = join(tmp, 'noauth-probe.json')

    const authRes = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_STATE_FILE: authTrace, FAKE_ACP_AUTH: '1', FAKE_ACP_GROK_META: '1' },
    })) as Record<string, unknown>
    assert.equal(authRes['ok'], true)
    assert.equal(authRes['agentVersion'], '1.2.3')
    const authEvents = readTrace(authTrace)
    assert.ok(authEvents.some((e) => e['event'] === 'authenticate'))
    const initEvt = authEvents.find((e) => e['event'] === 'initialize')!
    assert.equal((initEvt['clientInfo'] as Record<string, unknown>)['name'], 'helmx')

    const noAuthRes = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_STATE_FILE: noAuthTrace, FAKE_ACP_AUTH: '0' },
    })) as Record<string, unknown>
    assert.equal(noAuthRes['ok'], true)
    const noAuthEvents = readTrace(noAuthTrace)
    assert.equal(noAuthEvents.some((e) => e['event'] === 'authenticate'), false)
  })

  test('defaultCwd: save validation, pre-worktree cross-node fill, explicit nodeId alignment, no cross-node leak, restrictToCwd, probe cwd, and non-dirty update', async () => {
    const { host, tmp, pipes } = await setupHost({ strictRemoteCwd: true })
    const remoteRepoDir = join(tmp, 'remote-repo')
    const otherRepoDir = join(tmp, 'other-repo')
    const localPinnedDir = join(tmp, 'local-pinned')
    mkdirSync(remoteRepoDir, { recursive: true })
    mkdirSync(otherRepoDir, { recursive: true })
    mkdirSync(localPinnedDir, { recursive: true })

    await assert.rejects(
      saveFakeAgent(host, 'bad-cwd', { defaultNodeId: 'remote-1', defaultCwd: './relative/repo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    const savedRemote = (await saveFakeAgent(host, 'code2-agy', {
      defaultNodeId: 'remote-1',
      defaultCwd: remoteRepoDir,
    })) as { agent: { defaultCwd?: string }; parkedProcesses: number }
    assert.equal(savedRemote.agent.defaultCwd, remoteRepoDir)

    let observedAt200: { nodeId?: string; cwd?: string } = {}
    await host.register({
      id: 'test:worktree-cwd-observer',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(
          async (req, next) => {
            observedAt200 = { nodeId: req.nodeId, cwd: req.cwd }
            return next(req)
          },
          { priority: 200 },
        )
      },
    })

    // Cross-node spawn omitting nodeId and cwd fills defaultNodeId + defaultCwd
    await host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'cross-node', model: 'acp/code2-agy/fake-model-1' } satisfies AgentSpawnRequest,
      async () => 'ok',
    )
    assert.deepEqual(observedAt200, { nodeId: 'remote-1', cwd: remoteRepoDir })

    // Updating defaultCwd while idle does NOT park warm processes (non-dirty)
    const updatedRemote = (await saveFakeAgent(host, 'code2-agy', {
      defaultNodeId: 'remote-1',
      defaultCwd: otherRepoDir,
    })) as { agent: { defaultCwd?: string }; parkedProcesses: number }
    assert.equal(updatedRemote.agent.defaultCwd, otherRepoDir)
    assert.equal(updatedRemote.parkedProcesses, 0)

    // Explicit matching nodeId without cwd STILL fills defaultCwd
    observedAt200 = {}
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'matching node',
        model: 'acp/code2-agy/fake-model-1',
        nodeId: 'remote-1',
      } satisfies AgentSpawnRequest,
      async () => 'ok',
    )
    assert.deepEqual(observedAt200, { nodeId: 'remote-1', cwd: otherRepoDir })

    // Explicit nodeId !== defaultNodeId NEVER leaks defaultCwd across nodes
    observedAt200 = {}
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'different node',
        model: 'acp/code2-agy/fake-model-1',
        nodeId: 'remote-2',
      } satisfies AgentSpawnRequest,
      async () => 'ok',
    )
    assert.deepEqual(observedAt200, { nodeId: 'remote-2', cwd: undefined })

    // Probe validates optional cwd and reuses existing defaultCwd on matching node
    await assert.rejects(
      host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy', cwd: './bad' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    const beforeProbeCalls = pipes.openedInputs.length
    const probeRes = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy' })) as { ok: boolean }
    assert.equal(probeRes.ok, true)
    assert.equal(pipes.openedInputs[beforeProbeCalls]!.input.cwd, otherRepoDir)

    // Profile.restrictToCwd blocks defaultCwd outside parent workspace
    const restricted = await setupHost({ restrictToCwd: join(tmp, 'sandbox-only') })
    await saveFakeAgent(restricted.host, 'escaped-local', {
      defaultNodeId: 'local',
      defaultCwd: localPinnedDir,
    })
    await assert.rejects(
      restricted.host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'blocked',
          model: 'acp/escaped-local/fake-model-1',
        } satisfies AgentSpawnRequest,
        async () => 'ok',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
    )
  })

  test('conversation MCP: keeps warm slot across Plan Mode toggle (with session/set_mode + read-only prompt constraint), rebuilds with info notice on Profile skills change, records honest mcpStatus, revokes on park', async () => {
    let planMode = false
    const { host, tmp, issuedTokens, profileMap, emittedEvents, runProviderTurn } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant' },
      isPlanMode: () => planMode,
    })
    const traceFile = join(tmp, 'sub-mcp-trace.json')
    await saveFakeAgent(host, 'sub-mcp', {
      env: {
        FAKE_ACP_STATE_FILE: traceFile,
        FAKE_ACP_MCP_HTTP: '1',
        FAKE_ACP_RESUMABLE: '1',
        FAKE_ACP_MODES: '1',
      },
    })
    await saveFakeAgent(host, 'sub-no-http', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '0' },
    })

    // 1. Local supported agent -> mcpStatus: 'mounted', hxr~ token minted
    const m1 = await runProviderTurn({ conversationId: 1, agentId: 'sub-mcp', prompt: 'turn 1 with mcp' })
    assert.equal(m1.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1)
    assert.equal(issuedTokens[0]!.disposed, false)
    const rt1 = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc
    assert.equal(rt1.mcpStatus, 'mounted')
    assert.equal(rt1.processState, 'warm')

    // 2. Enter Plan Mode -> warm ACP slot & hxr~ token STAY ALIVE (zero process kill!),
    //    session/set_mode switches in-place to 'plan', and read-only constraint is prepended
    planMode = true
    const m2 = await runProviderTurn({
      conversationId: 1,
      agentId: 'sub-mcp',
      history: [{ role: 'user', content: 'turn 1 with mcp', timestamp: 1 }, m1],
      prompt: 'turn 2 in plan mode',
    })
    assert.equal(m2.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1, 'entering Plan Mode must NOT rotate hxr~ token or kill warm slot')
    assert.equal(issuedTokens[0]!.disposed, false)

    // 3. Exit Plan Mode -> SAME warm ACP slot stays alive, session/set_mode switches back to 'code'
    planMode = false
    const m3 = await runProviderTurn({
      conversationId: 1,
      agentId: 'sub-mcp',
      history: [
        { role: 'user', content: 'turn 1 with mcp', timestamp: 1 },
        m1,
        { role: 'user', content: 'turn 2 in plan mode', timestamp: 2 },
        m2,
      ],
      prompt: 'turn 3 back to normal',
    })
    assert.equal(m3.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1, 'exiting Plan Mode must keep the same warm slot & token')
    const eventsAfterPlanToggle = readTrace(traceFile)
    const sessionNewsBeforeSkillChange = eventsAfterPlanToggle.filter((e) => e['event'] === 'session/new')
    assert.equal(sessionNewsBeforeSkillChange.length, 1, 'expected exactly 1 session/new across Plan Mode ON->OFF')
    const setModes = eventsAfterPlanToggle.filter((e) => e['event'] === 'session/set_mode')
    assert.deepEqual(
      setModes.map((e) => e['modeId']),
      ['plan', 'code'],
      'expected in-place session/set_mode switch to plan and back to code',
    )
    const promptsAfterPlanToggle = eventsAfterPlanToggle.filter((e) => e['event'] === 'session/prompt')
    assert.equal(promptsAfterPlanToggle.length, 3)
    assert.equal(promptsAfterPlanToggle[0]!['sessionId'], promptsAfterPlanToggle[1]!['sessionId'])
    assert.equal(promptsAfterPlanToggle[1]!['sessionId'], promptsAfterPlanToggle[2]!['sessionId'])
    assert.ok(String(promptsAfterPlanToggle[1]!['promptText']).includes('<read_only_mode>'))
    assert.equal(String(promptsAfterPlanToggle[2]!['promptText']).includes('<read_only_mode>'), false)

    // 4. Changing Profile skills DOES change mcpAllowKey -> rebuilds session/new and emits info notice
    profileMap.set('assistant', { id: 'assistant', name: 'Assistant', skills: ['notes'] })
    const m4 = await runProviderTurn({
      conversationId: 1,
      agentId: 'sub-mcp',
      history: [
        { role: 'user', content: 'turn 1 with mcp', timestamp: 1 },
        m1,
        { role: 'user', content: 'turn 2 in plan mode', timestamp: 2 },
        m2,
        { role: 'user', content: 'turn 3 back to normal', timestamp: 3 },
        m3,
      ],
      prompt: 'turn 4 after skill change',
    })
    assert.equal(m4.stopReason, 'stop')
    assert.equal(issuedTokens.length, 2)
    assert.equal(issuedTokens[0]!.disposed, true)
    assert.equal(issuedTokens[1]!.disposed, false)
    const mcpNotice = emittedEvents.find(
      (ev) =>
        ev.type === 'notification' &&
        (ev.payload as { level?: string; body?: string })?.level === 'info' &&
        String((ev.payload as { body?: string })?.body ?? '').includes('MCP'),
    )
    assert.ok(mcpNotice !== undefined, 'expected info notice when mcpAllowKey triggers rebuild')

    // 5. Park revokes active token and flips runtime doc to standby
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'sub-mcp' })
    assert.equal(issuedTokens[1]!.disposed, true)
    const rtAfterPark = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc
    assert.equal(rtAfterPark.processState, 'standby')

    // 6. Agent lacking mcpCapabilities.http -> mcpStatus: 'unsupported' and unused token disposed
    const mNoHttp = await runProviderTurn({ conversationId: 2, agentId: 'sub-no-http', prompt: 'no http' })
    assert.equal(mNoHttp.stopReason, 'stop')
    assert.equal(issuedTokens[2]!.disposed, true)
    const rt2 = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 2).value as AcpSessionRuntimeDoc
    assert.equal(rt2.mcpStatus, 'unsupported')

    // 7. Remote node without hubUrl -> mcpStatus: 'hub_url_missing' (never falls back to 127.0.0.1!)
    const mRemoteNoHub = await runProviderTurn({
      conversationId: 3,
      agentId: 'sub-mcp',
      nodeId: 'remote-1',
      prompt: 'remote without hub url',
    })
    assert.equal(mRemoteNoHub.stopReason, 'stop')
    const rt3 = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 3).value as AcpSessionRuntimeDoc
    assert.equal(rt3.mcpStatus, 'hub_url_missing')

    // 8. Cold resume reporting read-only currentModeId ('plan') while in Plan Mode must still restore 'code' on exit
    const resumeModeTrace = join(tmp, 'resume-plan-mode-trace.json')
    await saveFakeAgent(host, 'resume-plan-mode', {
      env: {
        FAKE_ACP_STATE_FILE: resumeModeTrace,
        FAKE_ACP_RESUMABLE: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_INITIAL_MODE: 'plan',
      },
    })
    planMode = true
    const rm1 = await runProviderTurn({ conversationId: 4, agentId: 'resume-plan-mode', prompt: 'turn 1 in plan' })
    assert.equal(rm1.stopReason, 'stop')
    // Park to evict warm slot, then cold-resume while still in Plan Mode (upstream reports currentModeId: 'plan')
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'resume-plan-mode' })
    const rm2 = await runProviderTurn({
      conversationId: 4,
      agentId: 'resume-plan-mode',
      history: [{ role: 'user', content: 'turn 1 in plan', timestamp: 1 }, rm1],
      prompt: 'turn 2 cold resumed in plan',
    })
    assert.equal(rm2.stopReason, 'stop')
    // Now exit Plan Mode -> syncReadOnlyMode(slot, false) MUST call session/set_mode('code')
    planMode = false
    const rm3 = await runProviderTurn({
      conversationId: 4,
      agentId: 'resume-plan-mode',
      history: [
        { role: 'user', content: 'turn 1 in plan', timestamp: 1 },
        rm1,
        { role: 'user', content: 'turn 2 cold resumed in plan', timestamp: 2 },
        rm2,
      ],
      prompt: 'turn 3 exited plan mode',
    })
    assert.equal(rm3.stopReason, 'stop')
    const resumeEvents = readTrace(resumeModeTrace)
    assert.ok(resumeEvents.some((e) => e['event'] === 'session/resume'), 'expected cold session/resume')
    const resumeSetModes = resumeEvents.filter((e) => e['event'] === 'session/set_mode')
    assert.deepEqual(
      resumeSetModes.map((e) => e['modeId']),
      ['code'],
      'exiting Plan Mode after cold-resuming in plan mode must switch to non-read-only defaultModeId (code)',
    )
  })

  test('slot open failures dispose minted hxr~ token and release capacity reservation: initialize rejected, secret store down, queued abort', async () => {
    const { host, tmp, issuedTokens, secretFailures, runProviderTurn } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant' },
    })
    const traceFile = join(tmp, 'open-failure.json')
    const env = { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1' }
    const latestToken = () => issuedTokens[issuedTokens.length - 1]!

    // 1. initialize rejected -> error settled, token disposed, no session opened
    await saveFakeAgent(host, 'open-fail', { env: { ...env, FAKE_ACP_FAIL_INIT: '1' }, maxConcurrentSessions: 1 })
    const r1 = await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'init rejected' })
    assert.equal(r1.stopReason, 'error')
    assert.equal(issuedTokens.length, 1)
    assert.equal(latestToken().disposed, true)
    assert.equal(readTrace(traceFile).some((e) => e['event'] === 'session/new'), false)

    // 2. Secret store failure before launch -> token disposed, reservation released
    await saveFakeAgent(host, 'open-fail', { env, maxConcurrentSessions: 1, secretEnv: { API_KEY: 'sk-fail' } })
    secretFailures.add('env:open-fail:API_KEY')
    const r2 = await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'secrets down' })
    assert.equal(r2.stopReason, 'error')
    assert.equal(issuedTokens.length, 2)
    assert.equal(latestToken().disposed, true)
    secretFailures.clear()

    // Both failures released capacity reservation: with maxConcurrentSessions: 1 next turn succeeds!
    const r3 = await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'retry after failures' })
    assert.equal(r3.stopReason, 'stop')
    assert.ok(assistantTextOf(r3).includes('retry after failures'))
    assert.equal(latestToken().disposed, false)

    // 3. Queued waiter aborted while capacity is full -> token disposed while busy slot keeps its own
    await saveFakeAgent(host, 'open-fail', { env: { ...env, FAKE_ACP_HANG_MS: '400' }, maxConcurrentSessions: 1 })
    const occupying = runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'occupy only slot' })
    await waitFor(
      () => readTrace(traceFile).some((e) => e['event'] === 'session/prompt' && e['promptText'] === 'occupy only slot'),
      { timeoutMs: 5000 },
    )
    const busyToken = latestToken()
    const abortCtrl = new AbortController()
    const overCapTurn = runProviderTurn({
      conversationId: 2,
      agentId: 'open-fail',
      prompt: 'over capacity',
      signal: abortCtrl.signal,
    })
    await waitFor(() => issuedTokens.length === 4, { timeoutMs: 3000 })
    abortCtrl.abort()
    const overCap = await overCapTurn
    assert.equal(overCap.stopReason, 'aborted')
    assert.equal(latestToken().disposed, true)
    assert.equal(busyToken.disposed, false)
    await occupying
  })

  test('live activeTurn trace lives in ephemeral acp_runtime (zero mid-turn acp_turns writes) and redacts secrets during streaming and on failure', async () => {
    const { host, tmp, runProviderTurn } = await setupHost()
    const gateFile = join(tmp, 'live-inspect-gate.txt')
    const secretVal = 'sk-live-secret-99887766'
    await saveFakeAgent(host, 'live-inspect', {
      env: { FAKE_ACP_LIVE_GATE_FILE: gateFile },
      secretEnv: { MY_SECRET_KEY: secretVal },
    })

    let settled = false
    const turnPromise = runProviderTurn({
      conversationId: 1,
      agentId: 'live-inspect',
      reasoning: 'high',
      prompt: 'run live streaming turn',
    })

    try {
      await waitFor(() => {
        const rt = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc | null
        return (
          rt?.activeTurn?.status === 'running' &&
          rt.activeTurn.toolSteps.length > 0
        )
      }, { timeoutMs: 5000 })

      // Durable `acp_turns` MUST NOT be written mid-turn
      const midTurns = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, 1).value as AcpTurnsSessionDoc | null
      assert.equal(midTurns, null)

      const liveRt = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc
      const liveTurn = liveRt.activeTurn!
      assert.equal(liveTurn.status, 'running')
      assert.equal(liveTurn.thinkingLevel, 'high')
      assert.equal(JSON.stringify(liveTurn).includes(secretVal), false)
      assert.equal(liveTurn.toolSteps[0]!.callId, 'tc_live_1')
      assert.equal(liveTurn.toolSteps[0]!.toolName, 'read')
      assert.equal(liveTurn.toolSteps[0]!.afterContentIndex, 1)
      assert.deepEqual(liveTurn.toolSteps[0]!.input, { path: 'src/index.ts' })

      writeFileSync(gateFile, 'FAIL', 'utf8')
      settled = true
      const failedMsg = await turnPromise
      assert.equal(failedMsg.stopReason, 'error')
      assert.equal(JSON.stringify(failedMsg).includes(secretVal), false)

      const afterRt = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc
      assert.equal(afterRt.activeTurn, null)

      const afterDoc = host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, 1).value as AcpTurnsSessionDoc
      assert.equal('activeTurn' in afterDoc, false)
      assert.equal(afterDoc.turns.length, 1)
      assert.equal(afterDoc.turns[0]!.status, 'failed')
      assert.equal(afterDoc.turns[0]!.toolSteps[0]!.status, 'error')
      assert.equal(afterDoc.turns[0]!.toolSteps[0]!.isError, true)
      assert.ok(afterDoc.turns[0]!.lastError?.includes('Upstream boom'))
      assert.ok(afterDoc.turns[0]!.lastError?.includes('[REDACTED]'))
      assert.equal(JSON.stringify(afterDoc).includes(secretVal), false)
    } finally {
      if (!settled) {
        writeFileSync(gateFile, 'FAIL', 'utf8')
        await turnPromise.catch(() => {})
      }
    }
  })

  test('lazy on-demand auth: skips authenticate when logged in and prioritizes API key over chatgpt on -32000', async () => {
    const { host, tmp } = await setupHost()

    const loggedInTrace = join(tmp, 'codex-logged-in.json')
    const loggedInProbe = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      nodeId: 'local',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: {
        FAKE_ACP_STATE_FILE: loggedInTrace,
        FAKE_ACP_CODEX_AUTH: '1',
        FAKE_ACP_ALREADY_AUTH: '1',
      },
    })) as Record<string, unknown>
    assert.equal(loggedInProbe['ok'], true)
    assert.equal(readTrace(loggedInTrace).filter((e) => e['event'] === 'authenticate').length, 0)

    const unauthTrace = join(tmp, 'codex-unauth.json')
    const unauthProbe = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      nodeId: 'local',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: {
        FAKE_ACP_STATE_FILE: unauthTrace,
        FAKE_ACP_CODEX_AUTH: '1',
        FAKE_ACP_ALREADY_AUTH: '0',
      },
    })) as Record<string, unknown>
    assert.equal(unauthProbe['ok'], true)
    const authEvents = readTrace(unauthTrace).filter((e) => e['event'] === 'authenticate')
    assert.equal(authEvents.length, 1)
    assert.equal((authEvents[0]!['params'] as Record<string, unknown>)['methodId'], 'codex-api-key')
  })

  test('effort routing Path A/B/C: probe aggregation, inline suffix lock without downgrade, bare fallback, and dynamic configOptions refresh', async () => {
    const { host, tmp, runProviderTurn } = await setupHost()

    // 1. Probe flat_variants: collapses gemini-4-hydrogen-low/high into family, keeps gpt-oss-120b-medium locked,
    //    and attributes usage_update.size contextWindow to the aggregated family!
    const flatProbe = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      nodeId: 'local',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: {
        FAKE_ACP_EFFORT_MODE: 'flat_variants',
        FAKE_ACP_USAGE_WINDOW: '1000000',
      },
    })) as { availableModels: Array<Record<string, unknown>> }
    assert.deepEqual(
      flatProbe.availableModels.map((m) => m['id']),
      ['gemini-4-hydrogen', 'gpt-oss-120b-medium', 'claude-fast'],
    )
    const probedFamily = flatProbe.availableModels[0]!
    assert.deepEqual(probedFamily['effortModelIds'], {
      low: 'gemini-4-hydrogen-low',
      high: 'gemini-4-hydrogen-high',
    })
    assert.equal(probedFamily['defaultEffort'], 'high')
    assert.equal(probedFamily['contextWindow'], 1_000_000)
    assert.equal(flatProbe.availableModels[1]!['supportedThinkingValues'], undefined)

    // 2. Path A (effortModelIds family) + Path B (inline-suffixed locked model) against flat_variants CLI
    //    (flat_variants rejects ANY thought_level call with -32602!)
    const flatTrace = join(tmp, 'flat-variants-trace.json')
    await saveFakeAgent(host, 'flat-agent', {
      env: { FAKE_ACP_STATE_FILE: flatTrace, FAKE_ACP_EFFORT_MODE: 'flat_variants' },
      selectedModels: [
        {
          id: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          supportedThinkingValues: ['low', 'high'],
          effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' },
          defaultEffort: 'high',
        },
        {
          id: 'gemini-4-hydrogen-high',
          displayName: 'Gemini 4 Hydrogen (High)',
          // Simulate stale polluted saved config: must be stripped & ignored!
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high'],
        },
        {
          id: 'gpt-oss-120b-medium',
          displayName: 'GPT OSS 120B (Medium)',
        },
      ],
    })

    // Path A with 'off' -> falls back to defaultEffort ('high') -> selects gemini-4-hydrogen-high without thought_level
    const fa1 = await runProviderTurn({
      conversationId: 101,
      agentId: 'flat-agent',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'off',
      prompt: 'path A off fallback',
    })
    assert.equal(fa1.stopReason, 'stop')
    assert.ok(assistantTextOf(fa1).includes('model=gemini-4-hydrogen-high'))

    // Path A with 'low' -> selects gemini-4-hydrogen-low without thought_level
    const fa2 = await runProviderTurn({
      conversationId: 101,
      agentId: 'flat-agent',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'low',
      history: [{ role: 'user', content: 'path A off fallback', timestamp: 1 }, fa1],
      prompt: 'path A low',
    })
    assert.equal(fa2.stopReason, 'stop')
    assert.ok(assistantTextOf(fa2).includes('model=gemini-4-hydrogen-low'))

    // Path A with 'medium' -> closestEffort('medium', ['low', 'high']) = 'high' -> gemini-4-hydrogen-high
    const fa3 = await runProviderTurn({
      conversationId: 101,
      agentId: 'flat-agent',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'medium',
      history: [
        { role: 'user', content: 'path A off fallback', timestamp: 1 },
        fa1,
        { role: 'user', content: 'path A low', timestamp: 2 },
        fa2,
      ],
      prompt: 'path A closestEffort medium->high',
    })
    assert.equal(fa3.stopReason, 'stop')
    assert.ok(assistantTextOf(fa3).includes('model=gemini-4-hydrogen-high'))

    // Path B (locked inline-suffixed): conversation reasoning='medium' is IGNORED, no downgrade, no thought_level!
    const fb1 = await runProviderTurn({
      conversationId: 102,
      agentId: 'flat-agent',
      modelId: 'gemini-4-hydrogen-high',
      reasoning: 'medium',
      prompt: 'path B locked inline high',
    })
    assert.equal(fb1.stopReason, 'stop')
    assert.ok(assistantTextOf(fb1).includes('model=gemini-4-hydrogen-high'))
    assert.equal(fb1.providerThinkingLevel, undefined)

    const flatThoughtCalls = readTrace(flatTrace).filter(
      (e) =>
        e['event'] === 'session/set_config_option' &&
        (e['params'] as Record<string, unknown>)['configId'] === 'thought_level',
    )
    assert.equal(flatThoughtCalls.length, 0, 'flat_variants must never receive conflicting thought_level')

    // 3. Path A2 & Path B2 & Path C against bare_dynamic CLI (via RPC response refresh):
    //    - configOptions.model lists bare `gemini-4-hydrogen` + `claude-fast` (no suffixed variants)
    //    - switching to `claude-fast` REMOVES thought_level; sending thought_level to claude-fast fails with -32602!
    const dynRespTrace = join(tmp, 'dyn-resp-trace.json')
    await saveFakeAgent(host, 'dyn-resp', {
      env: {
        FAKE_ACP_STATE_FILE: dynRespTrace,
        FAKE_ACP_EFFORT_MODE: 'bare_dynamic',
        FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response',
      },
      selectedModels: [
        {
          id: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high'],
        },
        {
          id: 'gemini-4-hydrogen-high',
          displayName: 'Gemini 4 Hydrogen (High)',
        },
        {
          id: 'claude-fast',
          displayName: 'Claude Fast',
          // Pretend stale config still claims thinking support; live configOptions must override & skip!
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'high'],
        },
      ],
    })

    // Path A2: effortModelIds family when live configOptions.model lists bare baseId (`gemini-4-hydrogen`)
    await saveFakeAgent(host, 'dyn-family', {
      env: {
        FAKE_ACP_EFFORT_MODE: 'bare_dynamic',
        FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response',
      },
      selectedModels: [
        {
          id: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          supportedThinkingValues: ['low', 'high'],
          effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' },
          defaultEffort: 'high',
        },
      ],
    })
    const da2 = await runProviderTurn({
      conversationId: 206,
      agentId: 'dyn-family',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'off',
      prompt: 'path A2 bare baseId with defaultEffort high',
    })
    assert.equal(da2.stopReason, 'stop')
    assert.ok(assistantTextOf(da2).includes('model=gemini-4-hydrogen'))
    assert.ok(assistantTextOf(da2).includes('thinking=high'))

    // Path B2: inline-suffixed `gemini-4-hydrogen-high` falls back to bare `gemini-4-hydrogen` + thought_level='high'
    //          even when conversation passes reasoning='low' (MUST NOT downgrade 'high' to 'low'!)
    const db1 = await runProviderTurn({
      conversationId: 201,
      agentId: 'dyn-resp',
      modelId: 'gemini-4-hydrogen-high',
      reasoning: 'low',
      prompt: 'path B2 bare fallback with inlineEffort high',
    })
    assert.equal(db1.stopReason, 'stop')
    assert.ok(assistantTextOf(db1).includes('model=gemini-4-hydrogen'))
    assert.ok(assistantTextOf(db1).includes('thinking=high'))

    // Path C: bare `gemini-4-hydrogen` with reasoning='medium' -> closestEffort('medium', ['low', 'high']) = 'high'
    const dc1 = await runProviderTurn({
      conversationId: 202,
      agentId: 'dyn-resp',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'medium',
      prompt: 'path C closestEffort on live configOptions',
    })
    assert.equal(dc1.stopReason, 'stop')
    assert.ok(assistantTextOf(dc1).includes('model=gemini-4-hydrogen'))
    assert.ok(assistantTextOf(dc1).includes('thinking=high'))

    // Path C on same warm slot: switch to `claude-fast` (removes thought_level in response) with reasoning='high'
    // -> MUST silently skip thought_level (otherwise fake CLI throws -32602!)
    const dc2 = await runProviderTurn({
      conversationId: 202,
      agentId: 'dyn-resp',
      modelId: 'claude-fast',
      reasoning: 'high',
      history: [{ role: 'user', content: 'path C closestEffort on live configOptions', timestamp: 1 }, dc1],
      prompt: 'path C switched to model without thought_level',
    })
    assert.equal(dc2.stopReason, 'stop')
    assert.ok(assistantTextOf(dc2).includes('model=claude-fast'))
    assert.ok(assistantTextOf(dc2).includes('thinking= '))

    // 4. Dynamic `config_option_update` notifications in BOTH idle (on set_config_option) AND active turn handlers!
    const dynNotifTrace = join(tmp, 'dyn-notif-trace.json')
    await saveFakeAgent(host, 'dyn-notif', {
      env: {
        FAKE_ACP_STATE_FILE: dynNotifTrace,
        FAKE_ACP_EFFORT_MODE: 'bare_dynamic',
        FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'notification',
        FAKE_ACP_ACTIVE_TURN_CONFIG_UPDATE: '1',
      },
      selectedModels: [
        {
          id: 'gemini-4-hydrogen',
          displayName: 'Gemini 4 Hydrogen',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'claude-fast',
          displayName: 'Claude Fast',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'high'],
        },
      ],
    })

    // Turn 1: during active turn, fake CLI emits `config_option_update` changing thought_level to ['minimal', 'xhigh']
    const dn1 = await runProviderTurn({
      conversationId: 203,
      agentId: 'dyn-notif',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'high',
      prompt: 'turn 1 triggers active-turn config_option_update',
    })
    assert.equal(dn1.stopReason, 'stop')
    assert.ok(assistantTextOf(dn1).includes('thinking=high'))

    // Turn 2: warm reuse with reasoning='medium' -> refreshed active-turn options ['minimal', 'xhigh']
    //         -> closestEffort('medium', ['minimal', 'xhigh']) = 'xhigh' (dist 2 vs dist 2, tie breaks higher!)
    const dn2 = await runProviderTurn({
      conversationId: 203,
      agentId: 'dyn-notif',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'medium',
      history: [{ role: 'user', content: 'turn 1 triggers active-turn config_option_update', timestamp: 1 }, dn1],
      prompt: 'turn 2 uses updated active-turn options',
    })
    assert.equal(dn2.stopReason, 'stop')
    assert.ok(assistantTextOf(dn2).includes('thinking=xhigh'))

    // Turn 3: warm reuse switching to claude-fast via notification delivery -> silently skips thought_level!
    const dn3 = await runProviderTurn({
      conversationId: 203,
      agentId: 'dyn-notif',
      modelId: 'claude-fast',
      reasoning: 'high',
      history: [
        { role: 'user', content: 'turn 1 triggers active-turn config_option_update', timestamp: 1 },
        dn1,
        { role: 'user', content: 'turn 2 uses updated active-turn options', timestamp: 2 },
        dn2,
      ],
      prompt: 'turn 3 notification removes thought_level',
    })
    assert.equal(dn3.stopReason, 'stop')
    assert.ok(assistantTextOf(dn3).includes('model=claude-fast'))

    // 5. Legacy agent without configOptions: Path A3 & Path B3 fall back to `session/set_model` and skip `thought_level`
    const legacyTrace = join(tmp, 'legacy-trace.json')
    await saveFakeAgent(host, 'legacy-agent', {
      env: { FAKE_ACP_STATE_FILE: legacyTrace, FAKE_ACP_EFFORT_MODE: 'legacy_no_config' },
      selectedModels: [
        {
          id: 'gemini-4-hydrogen',
          supportedThinkingValues: ['low', 'high'],
          effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' },
          defaultEffort: 'high',
        },
        {
          id: 'gpt-oss-120b-medium',
        },
      ],
    })
    const leg1 = await runProviderTurn({
      conversationId: 204,
      agentId: 'legacy-agent',
      modelId: 'gemini-4-hydrogen',
      reasoning: 'low',
      prompt: 'legacy path A3',
    })
    assert.equal(leg1.stopReason, 'stop')
    assert.ok(assistantTextOf(leg1).includes('model=gemini-4-hydrogen-low'))

    const leg2 = await runProviderTurn({
      conversationId: 205,
      agentId: 'legacy-agent',
      modelId: 'gpt-oss-120b-medium',
      reasoning: 'high',
      prompt: 'legacy path B3',
    })
    assert.equal(leg2.stopReason, 'stop')
    assert.ok(assistantTextOf(leg2).includes('model=gpt-oss-120b-medium'))

    const legacyEvents = readTrace(legacyTrace)
    assert.ok(legacyEvents.some((e) => e['event'] === 'session/set_model'))
    assert.equal(
      legacyEvents.filter((e) => e['event'] === 'session/set_config_option').length,
      0,
    )

    // 6. Startup sanitization cleans stale lastProbe.availableModels & selectedModels in durable agentsDoc,
    //    and acp.save clears stale defaultThinkingLevel on locked inline-suffixed default models
    const staleSetup = await setupHost({
      initialAgentsDoc: {
        version: 1,
        agents: [
          {
            id: 'stale-agy',
            name: 'Stale AGY',
            enabled: true,
            defaultNodeId: 'local',
            command: process.execPath,
            args: [FAKE_CLI_PATH],
            env: {},
            secretEnvKeys: [],
            approvalMode: 'auto',
            idleTimeoutSec: 600,
            maxConcurrentSessions: 4,
            selectedModels: [
              {
                id: 'gemini-4-hydrogen-high',
                displayName: 'Gemini 4 Hydrogen (High)',
                thinkingOptionId: 'thought_level',
                supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
              },
            ],
            defaultModelId: 'gemini-4-hydrogen-high',
            defaultThinkingLevel: 'high',
            lastProbe: {
              at: 1700000000000,
              nodeId: 'local',
              ok: true,
              availableModels: [
                {
                  id: 'claude-sonnet-5-5-medium',
                  thinkingOptionId: 'thought_level',
                  supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
                },
                {
                  id: 'gemini-4-hydrogen-high',
                  thinkingOptionId: 'thought_level',
                  supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
                },
              ],
            },
          },
        ],
      },
    })
    const cleanedDoc = staleSetup.docStore.get<{
      agents: Array<{
        id: string
        selectedModels: Array<{ id: string; supportedThinkingValues?: string[]; thinkingOptionId?: string }>
        lastProbe?: { availableModels?: Array<{ id: string; supportedThinkingValues?: string[]; thinkingOptionId?: string }> }
      }>
    }>(`${ACP_PLUGIN_ID}:agents`, { agents: [] })
    assert.equal(cleanedDoc.agents[0]!.selectedModels[0]!.supportedThinkingValues, undefined)
    assert.equal(cleanedDoc.agents[0]!.selectedModels[0]!.thinkingOptionId, undefined)
    assert.equal(cleanedDoc.agents[0]!.lastProbe?.availableModels?.[0]?.supportedThinkingValues, undefined)
    assert.equal(cleanedDoc.agents[0]!.lastProbe?.availableModels?.[1]?.supportedThinkingValues, undefined)

    // acp.save clears stale defaultThinkingLevel when default model is locked inline-suffixed
    const saveOut = (await staleSetup.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'stale-agy',
      name: 'Stale AGY',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [
        {
          id: 'gemini-4-hydrogen-high',
          displayName: 'Gemini 4 Hydrogen (High)',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
      defaultModelId: 'gemini-4-hydrogen-high',
      defaultThinkingLevel: 'high',
    })) as { agent: { defaultThinkingLevel?: string; selectedModels: Array<{ supportedThinkingValues?: string[] }> } }
    assert.equal(saveOut.agent.defaultThinkingLevel, undefined)
    assert.equal(saveOut.agent.selectedModels[0]!.supportedThinkingValues, undefined)
  })

  test('probe discovers exact per-model thought_level via set_config_option (response & notification), skips redundant RPCs on _meta, and refreshes saved selectedModels capabilities', async () => {
    const tmp = await makeTempDir('acp-per-model-probe-')
    const { host } = await setupHost()

    const runProbe = (input: Record<string, unknown>) =>
      host.invokeAction(ACP_PLUGIN_ID, 'probe', input) as Promise<{
        ok: boolean
        availableModels: Array<{
          id: string
          displayName?: string
          thinkingOptionId?: string
          supportedThinkingValues?: string[]
          defaultEffort?: string
        }>
        diagnostics: string[]
      }>

    // 1. agy_matrix via RPC response: 4 canonical models (zero flat suffix duplicates) with exact per-model thought_level
    const respProbe = await runProbe({
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
    })
    assert.equal(respProbe.ok, true)
    assert.deepEqual(
      respProbe.availableModels.map((m) => ({
        id: m.id,
        supportedThinkingValues: m.supportedThinkingValues,
        defaultEffort: m.defaultEffort,
      })),
      [
        { id: 'gemini-4-neon', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'gemini-4-carbon', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'high' },
        { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
        { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
    )
    assert.ok(respProbe.diagnostics.includes('perModelProbed=3/3'))

    // 2. agy_matrix via `config_option_update` notification delivery produces identical exact per-model matrix
    const notifProbe = await runProbe({
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'notification' },
    })
    assert.deepEqual(notifProbe.availableModels, respProbe.availableModels)
    assert.ok(notifProbe.diagnostics.includes('perModelProbed=3/3'))

    // 3. Upstream providing `_meta.supportedThinkingValues` (including explicit `[]`) requires ZERO `set_config_option` probes
    const metaTrace = join(tmp, 'per-model-meta-trace.json')
    const metaProbe = await runProbe({
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_EFFORT_MODE: 'per_model_meta', FAKE_ACP_STATE_FILE: metaTrace },
    })
    assert.deepEqual(
      metaProbe.availableModels.map((m) => ({
        id: m.id,
        supportedThinkingValues: m.supportedThinkingValues,
        defaultEffort: m.defaultEffort,
      })),
      [
        { id: 'gemini-4-neon', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
      ],
    )
    const metaEvents = JSON.parse(readFileSync(metaTrace, 'utf8')) as Array<{ event: string }>
    assert.equal(metaEvents.filter((e) => e.event === 'session/set_config_option').length, 0)

    // 4. Static ACP server returning `{}` on `set_config_option` preserves `session/new` thinking values
    const staticProbe = await runProbe({
      command: process.execPath,
      args: [FAKE_CLI_PATH],
    })
    assert.deepEqual(
      staticProbe.availableModels.map((m) => ({
        id: m.id,
        supportedThinkingValues: m.supportedThinkingValues,
      })),
      [
        { id: 'fake-model-1', supportedThinkingValues: ['low', 'medium', 'high'] },
        { id: 'fake-model-2', supportedThinkingValues: ['low', 'medium', 'high'] },
      ],
    )

    // 5. Re-probing an existing agent by `id` refreshes capabilities of already-selected models & clears invalid defaultThinkingLevel
    await host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'agy-refresh',
      name: 'AGY Refresh',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
      selectedModels: [
        {
          id: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gemini-pro-orchestrator-neon',
          displayName: 'Orchestrator (Neon)',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
      defaultModelId: 'claude-opus-5-5',
      defaultThinkingLevel: 'xhigh',
    })
    await runProbe({ id: 'agy-refresh' })
    const listed = (await host.invokeAction(ACP_PLUGIN_ID, 'list', {})) as {
      agents: Array<{
        id: string
        defaultThinkingLevel?: string
        selectedModels: Array<{ id: string; supportedThinkingValues?: string[]; defaultEffort?: string }>
      }>
    }
    const refreshed = listed.agents.find((a) => a.id === 'agy-refresh')!
    // Never auto-enables unselected models (still 2 selected), but refreshes their exact probed capabilities
    assert.deepEqual(
      refreshed.selectedModels.map((m) => ({
        id: m.id,
        supportedThinkingValues: m.supportedThinkingValues,
        defaultEffort: m.defaultEffort,
      })),
      [
        { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
      ],
    )
    assert.equal(refreshed.defaultThinkingLevel, undefined, 'xhigh is no longer valid on claude-opus-5-5')
  })

  test('external-agent context capability passes live post-open MCP resolver, real turnCtx (nodeId, cwd), and isolates provider faults with redacted stderr warnings', async () => {
    const observedCalls: Array<{
      nodeId: string
      cwd: string
      isTopLevel: boolean
      readOnly: boolean
      mcpConnected: boolean
      notesTool: ReturnType<ExternalAgentContextInput['mcp']['resolveActionTool']>
      workflowTool: ReturnType<ExternalAgentContextInput['mcp']['resolveActionTool']>
    }> = []
    let failProviderMode: 'off' | 'error' | 'abort' = 'off'
    let turnConstraintTag = 'TURN_RULE_V1'

    const healthyPlugin: PluginDefinition = {
      id: 'test:healthy-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext(input) {
            const notesTool = input.mcp.resolveActionTool('builtin:notes.list_vaults')
            const workflowTool = input.mcp.resolveActionTool('builtin:workflow.run')
            observedCalls.push({
              nodeId: input.nodeId,
              cwd: input.cwd,
              isTopLevel: input.isTopLevel,
              readOnly: input.readOnly,
              mcpConnected: input.mcp.connected,
              notesTool,
              workflowTool,
            })
            const out: ExternalAgentContextContribution[] = [
              {
                id: 'session.info',
                scope: 'session_open',
                priority: 90,
                text: `<healthy_session mcp="${String(input.mcp.connected)}" tool="${notesTool?.kind === 'direct' ? notesTool.toolName : 'none'}" />`,
              },
              {
                id: 'turn.rule',
                scope: 'turn_constraint',
                priority: 70,
                text: `<healthy_turn>${turnConstraintTag}</healthy_turn>`,
              },
            ]
            return out
          },
        })
      },
    }

    const faultyPlugin: PluginDefinition = {
      id: 'test:faulty-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext() {
            if (failProviderMode === 'error') {
              throw new Error('provider boom token=SECRET_PROVIDER_LEAK_42')
            }
            if (failProviderMode === 'abort') {
              throw new HelmxError('aborted', 'context provider aborted', 499)
            }
            return []
          },
        })
      },
    }

    const { host, tmp, activeRedactions, runProviderTurn } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant', skills: ['notes'] },
      extraPlugins: [healthyPlugin, faultyPlugin],
    })
    activeRedactions.add('SECRET_PROVIDER_LEAK_42')

    const realTurnCwd = join(tmp, 'actual-worktree-cwd')
    mkdirSync(realTurnCwd, { recursive: true })

    const mcpOnTrace = join(tmp, 'ctx-mcp-on.json')
    const mcpOffTrace = join(tmp, 'ctx-mcp-off.json')
    await saveFakeAgent(host, 'ctx-mcp-on', {
      env: { FAKE_ACP_STATE_FILE: mcpOnTrace, FAKE_ACP_MCP_HTTP: '1' },
    })
    await saveFakeAgent(host, 'ctx-mcp-off', {
      env: { FAKE_ACP_STATE_FILE: mcpOffTrace, FAKE_ACP_MCP_HTTP: '0' },
    })

    // 1. Fresh open with MCP HTTP supported -> slot.mcpStatus === 'mounted' => mcp.connected === true,
    //    real turnCtx (nodeId, cwd) passed (distinct from conversation summary cwd), permitted action resolves
    const u1: Message = { role: 'user', content: 'turn 1 with mcp', timestamp: 1 }
    const m1 = await runProviderTurn({
      conversationId: 1,
      agentId: 'ctx-mcp-on',
      nodeId: 'local',
      cwd: realTurnCwd,
      prompt: 'turn 1 with mcp',
    })
    assert.equal(m1.stopReason, 'stop')
    assert.equal(observedCalls.length, 1)
    assert.equal(observedCalls[0]!.nodeId, 'local')
    assert.equal(observedCalls[0]!.cwd, realTurnCwd, 'must pass real turnCtx.cwd rather than conversation.cwd')
    assert.equal(observedCalls[0]!.isTopLevel, true)
    assert.equal(observedCalls[0]!.mcpConnected, true)
    assert.deepEqual(observedCalls[0]!.notesTool, { kind: 'direct', toolName: 'notes_list_vaults' })
    assert.equal(observedCalls[0]!.workflowTool, undefined, 'unpermitted plugin action must resolve to undefined')

    const onPrompts1 = readTrace(mcpOnTrace).filter((e) => e['event'] === 'session/prompt')
    assert.equal(onPrompts1.length, 1)
    const p1 = String(onPrompts1[0]!['promptText'])
    assert.ok(p1.includes('<helmx_session_context>'))
    assert.ok(p1.includes('<healthy_session mcp="true" tool="notes_list_vaults" />'))
    assert.ok(p1.includes('<healthy_turn>TURN_RULE_V1</healthy_turn>'))

    // 2. Warm turn on same slot + faulty provider throws -> fault isolated, redacted warning on stderr,
    //    turn_constraint refreshed, session_open NOT repeated!
    failProviderMode = 'error'
    turnConstraintTag = 'TURN_RULE_V2'
    const stderrChunks: string[] = []
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      return origStderrWrite(chunk as string, ...(rest as []))
    }) as typeof process.stderr.write

    let m2: AssistantMessage
    try {
      m2 = await runProviderTurn({
        conversationId: 1,
        agentId: 'ctx-mcp-on',
        nodeId: 'local',
        cwd: realTurnCwd,
        history: [u1, m1],
        prompt: 'turn 2 warm with faulty provider',
      })
    } finally {
      process.stderr.write = origStderrWrite
    }

    assert.equal(m2.stopReason, 'stop', 'failing context provider must not crash ACP turn')
    const stderrOut = stderrChunks.join('')
    assert.ok(stderrOut.includes('test:faulty-ctx'), 'stderr warning must identify failing provider')
    assert.ok(stderrOut.includes('[REDACTED]'), 'stderr warning must be redacted')
    assert.equal(stderrOut.includes('SECRET_PROVIDER_LEAK_42'), false, 'stderr warning must never leak secrets')

    const onPrompts2 = readTrace(mcpOnTrace).filter((e) => e['event'] === 'session/prompt')
    assert.equal(onPrompts2.length, 2)
    assert.equal(onPrompts2[1]!['sessionId'], onPrompts2[0]!['sessionId'], 'warm slot must stay alive')
    const p2 = String(onPrompts2[1]!['promptText'])
    assert.equal(p2.includes('<helmx_session_context>'), false, 'warm turn must not repeat session_open context')
    assert.ok(p2.includes('<healthy_turn>TURN_RULE_V2</healthy_turn>'), 'warm turn must collect fresh turn_constraint')

    // 3. Agent without MCP HTTP support -> slot.mcpStatus === 'unsupported' => mcp.connected === false
    failProviderMode = 'off'
    const m3 = await runProviderTurn({
      conversationId: 2,
      agentId: 'ctx-mcp-off',
      nodeId: 'local',
      cwd: realTurnCwd,
      prompt: 'turn on non-mcp agent',
    })
    assert.equal(m3.stopReason, 'stop')
    const offCall = observedCalls[observedCalls.length - 1]!
    assert.equal(offCall.mcpConnected, false)
    assert.equal(offCall.notesTool, undefined, 'when mcp.connected is false, resolveActionTool must return undefined')
    const offPrompts = readTrace(mcpOffTrace).filter((e) => e['event'] === 'session/prompt')
    assert.ok(String(offPrompts[0]!['promptText']).includes('<healthy_session mcp="false" tool="none" />'))

    // 4. Aborted provider error must NOT be swallowed by fault isolation -> turn settles aborted
    failProviderMode = 'abort'
    const m4 = await runProviderTurn({
      conversationId: 3,
      agentId: 'ctx-mcp-off',
      nodeId: 'local',
      cwd: realTurnCwd,
      prompt: 'turn with aborted provider',
    })
    assert.equal(m4.stopReason, 'aborted')
  })
})
