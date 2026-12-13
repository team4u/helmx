/**
 * Unit & component tests for ACP In-Run Steer Relay (standard ACP v1 `session/cancel` + warm slot continuation):
 * - `cursor.ts`: `buildSteeredTurnContextPrefix` (<= 3 KiB budget, redaction, tool/text/request formatting) &
 *   `buildAcpPromptBlocksFromUsers` integration;
 * - `pool.ts`: `runSessionPrompt` with `steerCancelSignal` (fast settle keeping warm slot alive, hung-cancel drain
 *   timeout destroying slot with `slotSurvived: false`, external hard abort winning over in-progress steer cancel);
 * - `provider.ts`: single `streamSimple` in-run steer relay loop against real `acp-fake-cli.mjs`:
 *   - mid-turn steer keeps warm slot, emits monotonic `partial.content`, anchors live + archived `steeredInputs`,
 *     preserves distinct pre/post-steer `toolSteps`, and updates `acp_session` cursor so next turn hits `incremental_warm`;
 *   - rapid multi-steer during cancel drain batches into one continuation prompt at the same `afterContentIndex`;
 *   - withdraw during cancel drain finishes cleanly without swallowing withdrawn input and releases warm slot to idle;
 *   - hung `session/cancel` timeout transparently opens a fresh slot + 32 KiB handoff inside the SAME `streamSimple` run;
 *   - `awaiting_ask` + steer supersedes pending ask and pivots cleanly on the warm slot;
 *   - Plan Mode toggled ON mid-turn switches mode via `session/set_mode` and prepends `<read_only_mode>` on steer relay;
 *   - explicit external abort during steer relay still settles `aborted` without swallowing abort.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import type { AssistantMessage, Message, Provider, SimpleStreamOptions, TranscriptContext, UserMessage } from '@earendil-works/pi-ai'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  type AskCreateSpec,
  type AskResult,
  type ConsumedTurnSteer,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalTurnToolStep,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
  type PluginDefinition,
  type QueuedTurnSteer,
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
} from '../src/acp.js'
import {
  ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES,
  buildAcpPromptBlocksFromUsers,
  buildSteeredTurnContextPrefix,
} from '../src/acp/cursor.js'
import { AcpProcessPool } from '../src/acp/pool.js'
import type { AcpAgentConfig, AcpListOutput, AcpModelOption, AcpStatusDoc } from '../src/acp/contracts.js'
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

const FAKE_CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), 'acp-fake-cli.mjs')

function readStateEvents(stateFile: string): Array<Record<string, unknown>> {
  if (!existsSync(stateFile)) return []
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

function createRealPipes() {
  const children = new Set<ReturnType<typeof spawn>>()
  const openPipeProcess = async (
    _nodeId: string,
    input: OpenPipeProcessInput,
  ): Promise<PipeProcessHandle> => {
    const child = spawn(input.command, [...(input.args ?? [])], {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.add(child)
    const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
    child.once('exit', (exitCode, signal) => {
      children.delete(child)
      exitDef.resolve({ exitCode, signal })
    })
    return {
      pipeId: `pipe-${child.pid ?? Math.random()}`,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited: exitDef.promise,
      kill: (sig) => {
        try {
          child.kill(sig ?? 'SIGTERM')
        } catch {
          // ignore
        }
      },
      close: () => {
        try {
          child.stdin.end()
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
      },
    }
  }
  const cleanupAll = (): void => {
    for (const c of [...children]) {
      try {
        c.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    children.clear()
  }
  return { openPipeProcess, cleanupAll }
}

function assistantTextOf(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

/** Deterministic in-memory steer queue simulator matching the `@helmx/protocol` `TurnRequestContext` contract. */
function createSteerQueueSim(startEntryId = 200) {
  let nextSubId = 1
  let nextEntryId = startEntryId
  const queued: QueuedTurnSteer[] = []
  const consumedAll: ConsumedTurnSteer[] = []
  const listeners = new Set<() => void>()

  const enqueue = (text: string, origin: QueuedTurnSteer['origin'] = 'human'): QueuedTurnSteer => {
    const item: QueuedTurnSteer = {
      submissionId: nextSubId++,
      content: text,
      text,
      origin,
      createdAt: Date.now(),
    }
    queued.push(item)
    for (const listener of [...listeners]) {
      listener()
    }
    return item
  }

  const withdraw = (submissionId: number): boolean => {
    const idx = queued.findIndex((q) => q.submissionId === submissionId)
    if (idx === -1) return false
    queued.splice(idx, 1)
    return true
  }

  const hooks: Pick<
    TurnRequestContext,
    'onSteerAvailable' | 'peekQueuedSteers' | 'consumeQueuedSteers'
  > = {
    onSteerAvailable: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    peekQueuedSteers: () => [...queued],
    consumeQueuedSteers: async (submissionIds) => {
      const idSet = submissionIds ? new Set(submissionIds) : undefined
      const taken: ConsumedTurnSteer[] = []
      const remaining: QueuedTurnSteer[] = []
      for (const item of queued) {
        if (!idSet || idSet.has(item.submissionId)) {
          const consumed: ConsumedTurnSteer = {
            ...item,
            entryId: nextEntryId++,
            timestamp: Date.now(),
          }
          taken.push(consumed)
          consumedAll.push(consumed)
        } else {
          remaining.push(item)
        }
      }
      queued.length = 0
      queued.push(...remaining)
      return taken
    },
  }

  return {
    enqueue,
    withdraw,
    hooks,
    consumedAll,
    getQueued: () => [...queued],
  }
}

describe('ACP cursor steered turn context (<steered_turn_context>)', () => {
  test('formats request, tools, and partial assistant tail with secret redaction and <= 3 KiB ceiling', () => {
    const users: UserMessage[] = [
      {
        role: 'user',
        content: 'Refactor auth module with secret=TOP_SECRET_TOKEN_999 and check tests',
        timestamp: 1000,
      },
    ]
    const toolSteps: ExternalTurnToolStep[] = [
      {
        callId: 'tc_1',
        toolName: 'read',
        input: { path: 'src/auth.ts' },
        status: 'done',
      },
      {
        callId: 'tc_2',
        toolName: 'bash',
        input: { command: 'pnpm test --token TOP_SECRET_TOKEN_999' },
        status: 'error',
        isError: true,
      },
    ]
    const prefix = buildSteeredTurnContextPrefix({
      interruptedUsers: users,
      partialAssistantText: 'First half output... leak=TOP_SECRET_TOKEN_999 TAIL_MARKER_END',
      toolSteps,
      redact: (s) => s.replace(/TOP_SECRET_TOKEN_999/g, '[REDACTED]'),
    })

    assert.ok(prefix !== undefined)
    assert.ok(prefix.startsWith('<steered_turn_context>\n'))
    assert.ok(prefix.endsWith('\n</steered_turn_context>'))
    assert.ok(prefix.includes('Original request:'))
    assert.ok(prefix.includes('read(src/auth.ts) [done]'))
    assert.ok(prefix.includes('bash(pnpm test --token [REDACTED]) [cancelled/error]'))
    assert.ok(prefix.includes('TAIL_MARKER_END'))
    assert.equal(prefix.includes('TOP_SECRET_TOKEN_999'), false, 'must redact all secrets')
    assert.ok(Buffer.byteLength(prefix, 'utf8') <= ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES)

    // Oversized multi-byte CJK + emoji inputs must still obey the 3 KiB byte ceiling strictly
    const huge = buildSteeredTurnContextPrefix({
      interruptedUsers: [{ role: 'user', content: '重构模块🚀'.repeat(2000), timestamp: 1000 }],
      partialAssistantText: '中间输出内容'.repeat(2000) + 'FINAL_TAIL_ANCHOR',
      toolSteps: Array.from({ length: 20 }, (_, i) => ({
        callId: `tc_${i}`,
        toolName: 'edit',
        input: { path: `src/file_${i}_长路径.ts` },
        status: i % 2 === 0 ? ('done' as const) : ('error' as const),
      })),
    })
    assert.ok(huge !== undefined)
    assert.ok(
      Buffer.byteLength(huge, 'utf8') <= ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES,
      `expected <= ${ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES} bytes, got ${Buffer.byteLength(huge, 'utf8')}`,
    )
    assert.ok(huge.includes('FINAL_TAIL_ANCHOR'), 'must preserve tail of partial assistant output')

    // Empty inputs yield undefined
    assert.equal(buildSteeredTurnContextPrefix({ interruptedUsers: [] }), undefined)

    // Prompt block integration with turnConstraint and redaction
    const blocks = buildAcpPromptBlocksFromUsers(
      [{ role: 'user', content: 'pivot to sqlite instead', timestamp: 2000 }],
      {
        supportsImages: true,
        steeredTurnContext: prefix,
        turnConstraint: '<read_only_mode>RO</read_only_mode>',
        redact: (s) => s.replace(/TOP_SECRET_TOKEN_999/g, '[REDACTED]'),
      },
    )
    assert.equal(blocks.length, 2)
    const prefixBlockText = String(blocks[0]!['text'])
    assert.ok(prefixBlockText.includes('<steered_turn_context>'))
    assert.ok(prefixBlockText.includes('<read_only_mode>'))
    assert.equal(blocks[1]!['text'], 'pivot to sqlite instead')
  })
})

describe('AcpProcessPool.runSessionPrompt steerCancelSignal', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function makePool(opts?: { cancelDrainMs?: number; env?: Record<string, string> }) {
    const tmp = await makeTempDir('acp-pool-steer-')
    const pipes = createRealPipes()
    const statusDoc = {
      value: { byAgent: {} } as AcpStatusDoc,
      get() {
        return this.value
      },
      set(v: AcpStatusDoc) {
        this.value = v
      },
      flush: async () => {},
    }
    const agent: AcpAgentConfig = {
      id: 'fake-steer',
      name: 'Fake Steer',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: opts?.env ?? {},
      secretEnvKeys: [],
      approvalMode: 'auto',
      maxConcurrentSessions: 2,
      idleTimeoutSec: 300,
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
    }
    const pool = new AcpProcessPool({
      ctx: {
        dataDir: tmp,
        host: {
          redact: (s: string) => s,
          openPipeProcess: pipes.openPipeProcess,
          secrets: {
            get: async () => undefined,
            addRedaction: () => () => {},
          },
        },
      } as never,
      getAgents: () => [agent],
      getAgent: (id) => (id === agent.id ? agent : undefined),
      statusDoc: statusDoc as never,
      cancelDrainMs: opts?.cancelDrainMs ?? 300,
    })
    await pool.start()
    cleanups.push(async () => {
      await pool.stop()
      pipes.cleanupAll()
      await cleanupDir(tmp)
    })
    return { tmp, pool, agent }
  }

  test('fast session/cancel settles within cancelDrainMs, keeps warm slot alive, and supports continuation prompt', async () => {
    const tmp = await makeTempDir('acp-pool-fast-state-')
    cleanups.push(() => cleanupDir(tmp))
    const stateFile = join(tmp, 'state.json')
    const { pool, agent } = await makePool({
      cancelDrainMs: 1000,
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_STEER_GATE_MODE: 'fast',
      },
    })

    const slot = await pool.openFreshSlot({
      agent,
      executionId: 'conv_1',
      conversationId: 1,
      parentConversationId: 1,
      nodeId: 'local',
      cwd: tmp,
      modelOption: agent.selectedModels[0]!,
      dedicated: false,
      mcpServers: [],
    })

    const steerCancel = new AbortController()
    const run1Promise = pool.runSessionPrompt({
      slot,
      agent,
      promptBlocks: [{ type: 'text', text: 'initial slow task' }],
      parentConversationId: 1,
      steerCancelSignal: steerCancel.signal,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerCancel.abort()

    const res1 = await run1Promise
    assert.equal(res1.cancelledForSteer, true)
    assert.equal(res1.slotSurvived, true)
    assert.ok(res1.text.includes('PRE_STEER_PARTIAL_1'))
    assert.equal(slot.transport.isClosed, false, 'warm slot transport must stay open')
    assert.equal(slot.status, 'idle')

    // Run continuation prompt on the exact same warm slot
    const res2 = await pool.runSessionPrompt({
      slot,
      agent,
      promptBlocks: [{ type: 'text', text: 'steered follow-on instruction' }],
      parentConversationId: 1,
    })
    assert.equal(res2.cancelledForSteer, undefined)
    assert.ok(res2.text.includes('turn=2'))
    assert.ok(res2.text.includes('steered follow-on instruction'))
  })

  test('hung session/cancel exceeds cancelDrainMs -> destroys slot and returns slotSurvived=false', async () => {
    const tmp = await makeTempDir('acp-pool-hang-state-')
    cleanups.push(() => cleanupDir(tmp))
    const stateFile = join(tmp, 'state.json')
    const { pool, agent } = await makePool({
      cancelDrainMs: 150,
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_STEER_GATE_MODE: 'hang',
      },
    })

    const slot = await pool.openFreshSlot({
      agent,
      executionId: 'conv_2',
      conversationId: 2,
      parentConversationId: 2,
      nodeId: 'local',
      cwd: tmp,
      modelOption: agent.selectedModels[0]!,
      dedicated: false,
      mcpServers: [],
    })

    const steerCancel = new AbortController()
    const runPromise = pool.runSessionPrompt({
      slot,
      agent,
      promptBlocks: [{ type: 'text', text: 'hung task' }],
      parentConversationId: 2,
      steerCancelSignal: steerCancel.signal,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerCancel.abort()

    const res = await runPromise
    assert.equal(res.cancelledForSteer, true)
    assert.equal(res.slotSurvived, false)
    assert.equal(slot.transport.isClosed, true, 'hung slot must be destroyed after cancelDrainMs')
    assert.equal(pool.getSlot('conv_2'), undefined)
  })

  test('external hard signal abort wins over an in-progress steer cancel drain and throws aborted', async () => {
    const tmp = await makeTempDir('acp-pool-abort-wins-')
    cleanups.push(() => cleanupDir(tmp))
    const stateFile = join(tmp, 'state.json')
    const releaseFile = join(tmp, 'cancel-release.txt')
    const { pool, agent } = await makePool({
      cancelDrainMs: 250,
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_STEER_GATE_MODE: 'fast',
        FAKE_ACP_CANCEL_RELEASE_FILE: releaseFile,
      },
    })

    const slot = await pool.openFreshSlot({
      agent,
      executionId: 'conv_3',
      conversationId: 3,
      parentConversationId: 3,
      nodeId: 'local',
      cwd: tmp,
      modelOption: agent.selectedModels[0]!,
      dedicated: false,
      mcpServers: [],
    })

    const externalAbort = new AbortController()
    const steerCancel = new AbortController()
    const runPromise = pool.runSessionPrompt({
      slot,
      agent,
      promptBlocks: [{ type: 'text', text: 'abort during steer drain' }],
      parentConversationId: 3,
      signal: externalAbort.signal,
      steerCancelSignal: steerCancel.signal,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerCancel.abort()
    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/cancel'))
    // External hard abort arrives while steer cancel drain is still in progress
    externalAbort.abort()

    await assert.rejects(
      runPromise,
      (err: unknown) => err instanceof HelmxError && err.code === 'aborted',
    )
    assert.equal(slot.transport.isClosed, true, 'hard abort must destroy slot on drain timeout')
  })
})

describe('builtin:acp provider in-run steer relay loop', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setupProviderHarness(opts?: {
    cancelDrainMs?: number
    onAsk?: (spec: AskCreateSpec) => Promise<AskResult>
    isReadOnly?: () => boolean
    extraPlugins?: readonly PluginDefinition[]
  }) {
    const tmp = await makeTempDir('acp-provider-steer-')
    const pipes = createRealPipes()
    const docStore = new MemoryDocStore()
    const sessionDocs = new MemorySessionDocStore()
    const configStore = new MemoryConfigStore()
    const kvStore = new MemoryKvStore()
    const secretsMap = new Map<string, string>()
    const conversations = new Map<number, ConversationSummary>([
      [1, makeConversationSummary({ id: 1, nodeId: 'local', cwd: tmp })],
    ])
    const turnCtxBySignal = new WeakMap<AbortSignal, TurnRequestContext>()
    let registeredProvider: Provider | undefined
    let taskSeq = 0

    const baseFixture = createPluginHostBackendFixture()
    const hostBackend = {
      ...baseFixture,
      skills: {
        ...baseFixture.skills,
        ensureSkill: async () => {},
      },
      secrets: {
        get: async (_pluginId: string, key: string) => secretsMap.get(key),
        set: async (_pluginId: string, key: string, value: string) => {
          secretsMap.set(key, value)
        },
        delete: async (_pluginId: string, key: string) => {
          secretsMap.delete(key)
        },
        addRedaction: () => () => {},
      },
      redact: (s: string) => s,
      openPipeProcess: pipes.openPipeProcess,
      resolveTurnRequest: (signal?: AbortSignal) => (signal ? turnCtxBySignal.get(signal) : undefined),
      getConversation: (id: number) => {
        const c = conversations.get(id)
        if (!c) throw new HelmxError('not_found', `Conversation ${id} not found`, 404)
        return c
      },
      createAsk: async (spec: AskCreateSpec): Promise<AskResult> => {
        if (opts?.onAsk) return opts.onAsk(spec)
        return { id: 'ask-default', status: 'answered', answers: { decision: 'allow_once' } }
      },
      onEvent: () => () => {},
      emitEvent: () => {},
      nodeIpc: {
        isOnline: () => true,
        getNodeHubUrl: () => 'http://127.0.0.1:3202',
      },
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

    if (opts?.isReadOnly) {
      const readOnlyGuardPlugin: PluginDefinition = {
        id: 'test:ro-guard',
        definePlugin(ctx) {
          ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
            assertActionAllowed: () => {
              if (opts.isReadOnly?.()) {
                throw new HelmxError('action_read_only_violation', 'Read-only mode active', 403)
              }
            },
          })
        },
      }
      await host.register(readOnlyGuardPlugin, { enabled: true })
    }

    for (const plugin of opts?.extraPlugins ?? []) {
      await host.register(plugin, { enabled: true })
    }

    await host.register(
      createAcpPlugin({
        cancelDrainMs: opts?.cancelDrainMs ?? 500,
      }),
      { enabled: true },
    )
    await host.start()

    cleanups.push(async () => {
      await host.stop()
      pipes.cleanupAll()
      await cleanupDir(tmp)
    })

    const saveAgent = async (
      id: string,
      env: Record<string, string>,
      approvalMode: 'auto' | 'ask' = 'auto',
      selectedModels: AcpModelOption[] = [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
    ) => {
      await host.invokeAction(ACP_PLUGIN_ID, 'save', {
        id,
        name: `Agent ${id}`,
        enabled: true,
        defaultNodeId: 'local',
        command: process.execPath,
        args: [FAKE_CLI_PATH],
        env,
        approvalMode,
        maxConcurrentSessions: 2,
        selectedModels,
      })
    }

    const setConversation = (patch: Partial<ConversationSummary>) => {
      const prev = conversations.get(1) ?? makeConversationSummary({ id: 1, nodeId: 'local', cwd: tmp })
      conversations.set(1, { ...prev, ...patch })
    }

    const startTurn = (input: {
      agentId: string
      modelId?: string
      messages: Message[]
      steerSim?: ReturnType<typeof createSteerQueueSim>
      controller?: AbortController
      reasoning?: SimpleStreamOptions['reasoning']
      syncConversationModel?: boolean
    }) => {
      assert.ok(registeredProvider !== undefined)
      const targetModelId = input.modelId ?? 'fake-model-1'
      const model = registeredProvider.getModels().find((m) => m.id === `${input.agentId}/${targetModelId}`)
      assert.ok(model !== undefined, `Expected model ${input.agentId}/${targetModelId}`)
      if (input.syncConversationModel !== false) {
        setConversation({
          model: `acp/${model.id}`,
          thinkingLevel: typeof input.reasoning === 'string' ? input.reasoning : '',
        })
      }
      const controller = input.controller ?? new AbortController()
      const taskId = ++taskSeq
      turnCtxBySignal.set(controller.signal, {
        conversationId: 1,
        taskId,
        attempt: 1,
        nodeId: 'local',
        cwd: tmp,
        profileId: 'assistant',
        ownedBy: 'human',
        ...(input.steerSim?.hooks ?? {}),
      })
      const ctx = { messages: input.messages } as TranscriptContext
      const stream = registeredProvider.streamSimple(model, ctx, {
        signal: controller.signal,
        ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
      })
      return { stream, controller }
    }

    const getRuntime = () =>
      host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc | null
    const getTurns = () =>
      host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, 1).value as AcpTurnsSessionDoc | null
    const getBinding = () =>
      sessionDocs.getParsed<AcpConversationBinding | null>(ACP_PLUGIN_ID, ACP_SESSION_DOC, 1) ?? null
    const listStatus = async () =>
      (await host.invokeAction(ACP_PLUGIN_ID, 'list', {})) as AcpListOutput

    return { tmp, host, saveAgent, setConversation, startTurn, getRuntime, getTurns, getBinding, listStatus }
  }

  test('mid-turn steer keeps warm slot, anchors live+archived steeredInputs, preserves cumulative tools, and next turn hits incremental_warm', async () => {
    const h = await setupProviderHarness()
    const stateFile = join(h.tmp, 'warm-steer.json')
    await h.saveAgent('warm', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
    })

    const steerSim = createSteerQueueSim(301)
    const initialUser: UserMessage = { role: 'user', content: 'original task alpha', timestamp: 1000 }
    const { stream } = h.startTurn({ agentId: 'warm', messages: [initialUser], steerSim })

    // Wait until segment 1 has emitted pre-steer text + tool call and is active in runtimeDoc
    await waitFor(() => {
      const rt = h.getRuntime()
      return rt?.activeTurn?.status === 'running' && (rt.activeTurn.toolSteps.length ?? 0) >= 1
    })

    // Fire mid-turn steer
    steerSim.enqueue('pivot to beta right now')

    const observedLiveSteerAnchors: Array<{ entryId: string; afterContentIndex: number }> = []
    const events: string[] = []
    for await (const ev of stream) {
      events.push(ev.type)
      const liveSteered = h.getRuntime()?.activeTurn?.steeredInputs
      if (liveSteered && liveSteered.length > 0 && observedLiveSteerAnchors.length === 0) {
        observedLiveSteerAnchors.push(...liveSteered)
      }
    }
    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    const fullText = assistantTextOf(finalMsg)
    assert.ok(fullText.includes('PRE_STEER_PARTIAL_1'), 'pre-steer text must be preserved monotonically')
    assert.ok(fullText.includes('pivot to beta right now'), 'final answer must contain post-steer response')
    assert.ok(events.includes('done') && !events.includes('error'))

    // Live runtimeDoc published steeredInputs mid-turn before settlement
    assert.equal(observedLiveSteerAnchors.length, 1)
    assert.equal(observedLiveSteerAnchors[0]!.entryId, '301')
    assert.ok(observedLiveSteerAnchors[0]!.afterContentIndex > 0)

    // Archived turn contains exact steeredInputs + cumulative toolSteps from BOTH segments
    const turns = h.getTurns()
    assert.equal(turns?.turns.length, 1)
    const archived = turns!.turns[0]!
    assert.deepEqual(archived.steeredInputs, [{ entryId: '301', afterContentIndex: observedLiveSteerAnchors[0]!.afterContentIndex }])
    assert.equal(archived.toolSteps.length, 2, 'must preserve pre-steer + post-steer tool steps')
    assert.equal(archived.toolSteps[0]!.status, 'error', 'interrupted running pre-steer tool marked error/cancelled')
    assert.equal(archived.toolSteps[1]!.status, 'done', 'post-steer tool completed')
    assert.ok(archived.toolSteps[0]!.callId !== archived.toolSteps[1]!.callId)
    assert.ok(
      (archived.toolSteps[0]!.afterContentIndex ?? 0) <= observedLiveSteerAnchors[0]!.afterContentIndex,
      'pre-steer tool anchored before steer',
    )
    assert.ok(
      (archived.toolSteps[1]!.afterContentIndex ?? 0) >= observedLiveSteerAnchors[0]!.afterContentIndex,
      'post-steer tool anchored at/after steer',
    )

    // Verify warm slot was reused (1 session/new, 1 session/cancel, 2 session/prompts with <steered_turn_context>)
    const evs1 = readStateEvents(stateFile)
    assert.equal(evs1.filter((e) => e['event'] === 'session/new').length, 1)
    assert.equal(evs1.filter((e) => e['event'] === 'session/cancel').length, 1)
    const prompts1 = evs1.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts1.length, 2)
    assert.equal(prompts1[0]!['sessionId'], prompts1[1]!['sessionId'])
    const steerPromptText = String(prompts1[1]!['promptText'])
    assert.ok(steerPromptText.includes('<steered_turn_context>'))
    assert.ok(steerPromptText.includes('original task alpha'))
    assert.ok(steerPromptText.includes('PRE_STEER_PARTIAL_1'))
    assert.ok(steerPromptText.includes('pivot to beta right now'))

    // Verify settledBinding cursor matches [initialUser, consumedSteerUser, finalMsg] so NEXT normal turn hits incremental_warm!
    const binding = h.getBinding()
    assert.ok(binding !== null && binding !== undefined)
    assert.equal(binding.inFlight, false)
    assert.equal(binding.syncedNonSystemCount, 3)

    const steeredUser: UserMessage = {
      role: 'user',
      content: 'pivot to beta right now',
      timestamp: steerSim.consumedAll[0]!.timestamp,
    }
    const nextUser: UserMessage = { role: 'user', content: 'third normal turn', timestamp: 5000 }
    const turn2 = h.startTurn({
      agentId: 'warm',
      messages: [initialUser, steeredUser, finalMsg, nextUser],
    })
    const turn2Msg = await turn2.stream.result()
    assert.equal(turn2Msg.stopReason, 'stop')

    const evs2 = readStateEvents(stateFile)
    assert.equal(evs2.filter((e) => e['event'] === 'session/new').length, 1, 'next normal turn must hit incremental_warm (no rebuild)')
    const prompts2 = evs2.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts2.length, 3)
    assert.equal(prompts2[2]!['sessionId'], prompts2[0]!['sessionId'])
    assert.equal(prompts2[2]!['promptText'], 'third normal turn', 'warm turn sends strictly incremental user prompt')
  })

  test('rapid multi-steer during cancel drain batches into one continuation prompt at the same afterContentIndex', async () => {
    const h = await setupProviderHarness({ cancelDrainMs: 3_000 })
    const stateFile = join(h.tmp, 'batch-steer.json')
    const cancelReleaseFile = join(h.tmp, 'batch-cancel-release.txt')
    await h.saveAgent('batch', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
      FAKE_ACP_CANCEL_RELEASE_FILE: cancelReleaseFile,
    })

    const steerSim = createSteerQueueSim(401)
    const { stream } = h.startTurn({
      agentId: 'batch',
      messages: [{ role: 'user', content: 'initial batch task', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerSim.enqueue('steer one')
    // Wait until session/cancel was received and CLI is holding at cancelReleaseFile
    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/cancel'))
    // Enqueue second steer while cancel is still draining
    steerSim.enqueue('steer two')
    // Now release the cancelled prompt response
    writeFileSync(cancelReleaseFile, 'RELEASE', 'utf8')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')

    const evs = readStateEvents(stateFile)
    assert.equal(evs.filter((e) => e['event'] === 'session/cancel').length, 1, 'rapid steers must coalesce into one cancel')
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2, 'both steers must batch into ONE continuation prompt')
    const p2 = String(prompts[1]!['promptText'])
    assert.ok(p2.includes('steer one') && p2.includes('steer two'))

    const archived = h.getTurns()!.turns[0]!
    assert.equal(archived.steeredInputs?.length, 2)
    assert.equal(archived.steeredInputs![0]!.entryId, '401')
    assert.equal(archived.steeredInputs![1]!.entryId, '402')
    assert.equal(
      archived.steeredInputs![0]!.afterContentIndex,
      archived.steeredInputs![1]!.afterContentIndex,
      'batched steers share the same afterContentIndex',
    )
  })

  test('withdraw during cancel drain does not swallow withdrawn steer and settles cleanly', async () => {
    const h = await setupProviderHarness({ cancelDrainMs: 3_000 })
    const stateFile = join(h.tmp, 'withdraw-steer.json')
    const cancelReleaseFile = join(h.tmp, 'withdraw-cancel-release.txt')
    await h.saveAgent('withdraw', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
      FAKE_ACP_CANCEL_RELEASE_FILE: cancelReleaseFile,
    })

    const steerSim = createSteerQueueSim(501)
    const { stream } = h.startTurn({
      agentId: 'withdraw',
      messages: [{ role: 'user', content: 'task before withdraw', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    const queued = steerSim.enqueue('actually never mind')
    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/cancel'))
    // User withdraws steer while cancel is still draining
    assert.equal(steerSim.withdraw(queued.submissionId), true)
    writeFileSync(cancelReleaseFile, 'RELEASE', 'utf8')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    assert.ok(assistantTextOf(finalMsg).includes('PRE_STEER_PARTIAL_1'))
    assert.equal(assistantTextOf(finalMsg).includes('actually never mind'), false)
    assert.equal(steerSim.consumedAll.length, 0)

    const prompts = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 1, 'no continuation prompt should be sent after withdraw')
    assert.equal(h.getTurns()!.turns[0]!.steeredInputs, undefined)
    assert.equal(h.getRuntime()?.processState, 'warm', 'surviving warm slot returned to idle/warm')
  })

  test('hung session/cancel timeout falls back to fresh slot + 32 KiB handoff inside the SAME run', async () => {
    const h = await setupProviderHarness({ cancelDrainMs: 180 })
    const stateFile = join(h.tmp, 'hung-steer.json')
    const hangOnceFile = join(h.tmp, 'hang-once.flag')
    await h.saveAgent('hung', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'hang',
      FAKE_ACP_HANG_ONCE_FILE: hangOnceFile,
    })

    const steerSim = createSteerQueueSim(601)
    const { stream } = h.startTurn({
      agentId: 'hung',
      messages: [{ role: 'user', content: 'hung original task', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerSim.enqueue('recover on fresh slot')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    const text = assistantTextOf(finalMsg)
    assert.ok(text.includes('PRE_STEER_PARTIAL_1'))
    assert.ok(text.includes('recover on fresh slot'))

    const evs = readStateEvents(stateFile)
    const news = evs.filter((e) => e['event'] === 'session/new')
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(news.length, 2, 'must open a fresh slot after hung cancel drain timeout')
    assert.notEqual(news[0]!['sessionId'], news[1]!['sessionId'])
    assert.equal(prompts.length, 2)
    const p2 = String(prompts[1]!['promptText'])
    assert.ok(p2.includes('<conversation_history_handoff>'), 'fallback fresh slot must receive full history handoff')
    assert.ok(p2.includes('hung original task'))
    assert.ok(p2.includes('PRE_STEER_PARTIAL_1'))
    assert.ok(p2.includes('recover on fresh slot'))

    const archived = h.getTurns()!.turns[0]!
    assert.equal(archived.steeredInputs?.length, 1)
    assert.equal(archived.steeredInputs![0]!.entryId, '601')
  })

  test('awaiting_ask + steer supersedes ask and pivots cleanly on the warm slot', async () => {
    const askDeferred = deferred<AskResult>()
    let askCreated = false
    const h = await setupProviderHarness({
      onAsk: async () => {
        askCreated = true
        return askDeferred.promise
      },
    })
    const stateFile = join(h.tmp, 'ask-steer.json')
    await h.saveAgent(
      'ask-agent',
      {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_PERMISSION: '1',
        FAKE_ACP_PERMISSION_ON_TURN: '1',
      },
      'ask',
    )

    const steerSim = createSteerQueueSim(701)
    const { stream } = h.startTurn({
      agentId: 'ask-agent',
      messages: [{ role: 'user', content: 'write risky file', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => askCreated && h.getRuntime()?.activeTurn?.status === 'awaiting_ask')

    // Simulate kernel `whenPendingAsk: 'supersede'` + steer arrival
    askDeferred.resolve({ id: 'ask-1', status: 'superseded', answers: {} })
    steerSim.enqueue('stop editing, just explain the design')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    assert.ok(assistantTextOf(finalMsg).includes('stop editing, just explain the design'))

    const evs = readStateEvents(stateFile)
    assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1, 'warm slot survives ask supersede + steer')
    assert.equal(evs.filter((e) => e['event'] === 'session/prompt').length, 2)
    assert.equal(h.getTurns()!.turns[0]!.steeredInputs?.[0]?.entryId, '701')
  })

  test('Plan Mode toggled ON mid-turn syncs session/set_mode and injects read-only constraint on steer continuation', async () => {
    let readOnly = false
    const h = await setupProviderHarness({ isReadOnly: () => readOnly })
    const stateFile = join(h.tmp, 'plan-steer.json')
    await h.saveAgent('plan-steer', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
      FAKE_ACP_MODES: '1',
    })

    const steerSim = createSteerQueueSim(801)
    const { stream } = h.startTurn({
      agentId: 'plan-steer',
      messages: [{ role: 'user', content: 'start coding', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    // Toggle read-only mode ON before steering
    readOnly = true
    steerSim.enqueue('switch to read-only review only')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')

    const evs = readStateEvents(stateFile)
    const setModes = evs.filter((e) => e['event'] === 'session/set_mode')
    assert.deepEqual(
      setModes.map((e) => e['modeId']),
      ['plan'],
      'steer continuation must sync session/set_mode to plan',
    )
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.ok(String(prompts[1]!['promptText']).includes('<read_only_mode>'))
  })

  test('explicit external abort during steer relay settles aborted', async () => {
    const h = await setupProviderHarness({ cancelDrainMs: 250 })
    const stateFile = join(h.tmp, 'abort-steer.json')
    const cancelReleaseFile = join(h.tmp, 'abort-cancel-release.txt')
    await h.saveAgent('abort-steer', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
      FAKE_ACP_CANCEL_RELEASE_FILE: cancelReleaseFile,
    })

    const steerSim = createSteerQueueSim(901)
    const { stream, controller } = h.startTurn({
      agentId: 'abort-steer',
      messages: [{ role: 'user', content: 'abort me mid-relay', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerSim.enqueue('queued steer before hard abort')
    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/cancel'))
    // Explicit hard abort fires before cancel settles
    controller.abort()

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'aborted')
    assert.equal(h.getTurns()!.turns[0]!.status, 'aborted')
  })

  test('mid-turn model switch (ACP A -> ACP B and ACP A -> ordinary LLM) + steer leaves steer unconsumed and returns warm slot to idle', async () => {
    // 1) ACP A -> ACP B
    const hAcp = await setupProviderHarness()
    const stateAcp = join(hAcp.tmp, 'switch-acp.json')
    await hAcp.saveAgent('switch-a', {
      FAKE_ACP_STATE_FILE: stateAcp,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
    })

    const steerAcp = createSteerQueueSim(1001)
    const { stream: streamAcp } = hAcp.startTurn({
      agentId: 'switch-a',
      messages: [{ role: 'user', content: 'start on model A', timestamp: 1000 }],
      steerSim: steerAcp,
    })

    await waitFor(() => {
      const rt = hAcp.getRuntime()
      return rt?.activeTurn?.status === 'running' && (rt.activeTurn.toolSteps.length ?? 0) >= 1
    })

    // User switches conversation model to ACP B mid-turn, then presses Enter (steer)
    hAcp.setConversation({ model: 'acp/switch-b/fake-model-2' })
    steerAcp.enqueue('continue on model B instead')

    const msgAcp = await streamAcp.result()
    assert.equal(msgAcp.stopReason, 'stop')
    assert.ok(assistantTextOf(msgAcp).includes('PRE_STEER_PARTIAL_1'))
    assert.equal(assistantTextOf(msgAcp).includes('continue on model B instead'), false)

    // Steer must NOT be consumed so pi-durable starts a fresh GenerationTask on ACP B
    assert.equal(steerAcp.consumedAll.length, 0, 'consumeQueuedSteers must not be called on mid-turn model switch')
    assert.equal(steerAcp.getQueued().length, 1, 'queued steer must remain untouched in inbox')

    // Only one prompt dispatched on switch-a; interrupted tool finalized as error; warm slot returned to idle
    const evsAcp = readStateEvents(stateAcp)
    assert.equal(evsAcp.filter((e) => e['event'] === 'session/cancel').length, 1)
    assert.equal(evsAcp.filter((e) => e['event'] === 'session/prompt').length, 1)
    const archivedAcp = hAcp.getTurns()!.turns[0]!
    assert.equal(archivedAcp.status, 'completed')
    assert.equal(archivedAcp.steeredInputs, undefined)
    assert.equal(archivedAcp.toolSteps.length, 1)
    assert.equal(archivedAcp.toolSteps[0]!.status, 'error', 'interrupted tool must be finalized cleanly')
    assert.equal(hAcp.getRuntime()?.processState, 'warm')
    assert.equal(hAcp.getRuntime()?.activeTurn, null)
    const statusAcp = await hAcp.listStatus()
    assert.equal(statusAcp.activeExecutions, 0, 'warm slot must not leak as running')
    assert.equal(statusAcp.warmIdleProcesses, 1, 'surviving warm slot must return to idle')

    // 2) ACP A -> ordinary LLM
    const hLlm = await setupProviderHarness()
    const stateLlm = join(hLlm.tmp, 'switch-llm.json')
    await hLlm.saveAgent('switch-llm', {
      FAKE_ACP_STATE_FILE: stateLlm,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
    })

    const steerLlm = createSteerQueueSim(1101)
    const { stream: streamLlm } = hLlm.startTurn({
      agentId: 'switch-llm',
      messages: [{ role: 'user', content: 'start on ACP before LLM switch', timestamp: 1000 }],
      steerSim: steerLlm,
    })

    await waitFor(() => readStateEvents(stateLlm).some((e) => e['event'] === 'session/prompt'))
    hLlm.setConversation({ model: 'openai/gpt-5' })
    steerLlm.enqueue('finish this on ordinary LLM')

    const msgLlm = await streamLlm.result()
    assert.equal(msgLlm.stopReason, 'stop')
    assert.ok(assistantTextOf(msgLlm).includes('PRE_STEER_PARTIAL_1'))
    assert.equal(assistantTextOf(msgLlm).includes('finish this on ordinary LLM'), false)
    assert.equal(steerLlm.consumedAll.length, 0)
    assert.equal(steerLlm.getQueued().length, 1)
    assert.equal(readStateEvents(stateLlm).filter((e) => e['event'] === 'session/prompt').length, 1)
    assert.equal(hLlm.getRuntime()?.processState, 'warm')
    const statusLlm = await hLlm.listStatus()
    assert.equal(statusLlm.activeExecutions, 0, 'warm slot must return to idle on switch to ordinary LLM')
    assert.equal(statusLlm.warmIdleProcesses, 1)
  })

  test('mid-turn thinkingLevel change on same ACP model stays in warm run and applies updated thinkingLevel before steered prompt', async () => {
    const h = await setupProviderHarness()
    const stateFile = join(h.tmp, 'thinking-warm-steer.json')
    await h.saveAgent(
      'think-warm',
      {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_STEER_GATE_MODE: 'fast',
      },
      'auto',
      [
        {
          id: 'fake-model-1',
          displayName: 'Fake Model 1',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high'],
        },
      ],
    )

    const steerSim = createSteerQueueSim(1201)
    const { stream } = h.startTurn({
      agentId: 'think-warm',
      messages: [{ role: 'user', content: 'initial low thinking task', timestamp: 1000 }],
      steerSim,
      reasoning: 'low',
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    // Switch thinkingLevel from low -> high on the same model mid-turn, then steer
    h.setConversation({ model: 'acp/think-warm/fake-model-1', thinkingLevel: 'high' })
    steerSim.enqueue('now reason deeply on high')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    assert.equal(finalMsg.providerThinkingLevel, 'high')
    assert.ok(assistantTextOf(finalMsg).includes('PRE_STEER_PARTIAL_1'))
    assert.ok(assistantTextOf(finalMsg).includes('thinking=high'))
    assert.ok(assistantTextOf(finalMsg).includes('now reason deeply on high'))
    assert.equal(steerSim.consumedAll.length, 1, 'thinkingLevel change on same model must stay in same run')

    const evs = readStateEvents(stateFile)
    assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1, 'warm slot must be reused')
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.equal(prompts[0]!['thinking'], 'low')
    assert.equal(prompts[1]!['thinking'], 'high')

    const configOpts = evs.filter((e) => e['event'] === 'session/set_config_option')
    const thoughtUpdates = configOpts
      .map((e) => e['params'] as { configId?: string; value?: string } | undefined)
      .filter((p) => p?.configId === 'thought_level')
      .map((p) => p?.value)
    assert.deepEqual(thoughtUpdates, ['low', 'high'])

    const archived = h.getTurns()!.turns[0]!
    assert.equal(archived.thinkingLevel, 'high')
    assert.equal(archived.steeredInputs?.length, 1)
  })

  test('mid-turn thinkingLevel change propagates to fresh fallback slot when hung cancel destroys warm slot', async () => {
    const h = await setupProviderHarness({ cancelDrainMs: 180 })
    const stateFile = join(h.tmp, 'thinking-hung-steer.json')
    const hangOnceFile = join(h.tmp, 'thinking-hang-once.flag')
    await h.saveAgent(
      'think-hung',
      {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_STEER_GATE_MODE: 'hang',
        FAKE_ACP_HANG_ONCE_FILE: hangOnceFile,
      },
      'auto',
      [
        {
          id: 'fake-model-1',
          displayName: 'Fake Model 1',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high'],
        },
      ],
    )

    const steerSim = createSteerQueueSim(1301)
    const { stream } = h.startTurn({
      agentId: 'think-hung',
      messages: [{ role: 'user', content: 'hung low thinking task', timestamp: 1000 }],
      steerSim,
      reasoning: 'low',
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    h.setConversation({ model: 'acp/think-hung/fake-model-1', thinkingLevel: 'high' })
    steerSim.enqueue('recover on fresh slot with high thinking')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    assert.equal(finalMsg.providerThinkingLevel, 'high')
    assert.ok(assistantTextOf(finalMsg).includes('thinking=high'))

    const evs = readStateEvents(stateFile)
    assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 2)
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2)
    assert.equal(prompts[0]!['thinking'], 'low')
    assert.equal(prompts[1]!['thinking'], 'high')
    assert.equal(h.getTurns()!.turns[0]!.thinkingLevel, 'high')
  })

  test('empty conversation model in minimal host mock treats model as unchanged and relays steer normally', async () => {
    const h = await setupProviderHarness()
    const stateFile = join(h.tmp, 'empty-summary-steer.json')
    await h.saveAgent('empty-sum', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
    })
    h.setConversation({ model: '', thinkingLevel: '' })

    const steerSim = createSteerQueueSim(1401)
    const { stream } = h.startTurn({
      agentId: 'empty-sum',
      messages: [{ role: 'user', content: 'task with empty summary model', timestamp: 1000 }],
      steerSim,
      syncConversationModel: false,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    steerSim.enqueue('relay normally with empty summary')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')
    assert.equal(steerSim.consumedAll.length, 1)
    assert.ok(assistantTextOf(finalMsg).includes('relay normally with empty summary'))
  })

  test('steer relay recomputes external-agent turn_constraint live without repeating session_open context', async () => {
    let readOnly = false
    let dynamicRuleActive = false
    const observedReadOnlyCalls: boolean[] = []

    const dynamicContextPlugin: PluginDefinition = {
      id: 'test:dynamic-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext(input) {
            observedReadOnlyCalls.push(input.readOnly)
            const out: ExternalAgentContextContribution[] = [
              {
                id: 'session.banner',
                scope: 'session_open',
                priority: 90,
                text: '<session_banner>OPEN_ONCE_ONLY</session_banner>',
              },
            ]
            if (input.readOnly) {
              out.push({
                id: 'custom.ro',
                scope: 'turn_constraint',
                priority: 100,
                coversReadOnly: true,
                text: '<custom_plan_guard>STRICT_PLAN_ONLY</custom_plan_guard>',
              })
            }
            if (dynamicRuleActive) {
              out.push({
                id: 'dynamic.rule',
                scope: 'turn_constraint',
                priority: 80,
                text: '<dynamic_coord_rule>COORDINATE_NOW</dynamic_coord_rule>',
              })
            }
            return out
          },
        })
      },
    }

    const h = await setupProviderHarness({
      isReadOnly: () => readOnly,
      extraPlugins: [dynamicContextPlugin],
    })
    const stateFile = join(h.tmp, 'steer-ctx-refresh.json')
    await h.saveAgent('steer-ctx', {
      FAKE_ACP_STATE_FILE: stateFile,
      FAKE_ACP_STEER_GATE_MODE: 'fast',
      FAKE_ACP_MODES: '1',
    })

    const steerSim = createSteerQueueSim(1501)
    const { stream } = h.startTurn({
      agentId: 'steer-ctx',
      messages: [{ role: 'user', content: 'start normal work', timestamp: 1000 }],
      steerSim,
    })

    await waitFor(() => readStateEvents(stateFile).some((e) => e['event'] === 'session/prompt'))
    // Toggle both read-only and dynamic turn constraint ON before steering
    readOnly = true
    dynamicRuleActive = true
    steerSim.enqueue('review only and coordinate')

    const finalMsg = await stream.result()
    assert.equal(finalMsg.stopReason, 'stop')

    assert.deepEqual(observedReadOnlyCalls, [false, true])
    const prompts = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 2)

    const p1 = String(prompts[0]!['promptText'])
    assert.ok(p1.includes('<helmx_session_context>'))
    assert.ok(p1.includes('OPEN_ONCE_ONLY'))
    assert.equal(p1.includes('STRICT_PLAN_ONLY'), false)
    assert.equal(p1.includes('COORDINATE_NOW'), false)

    const p2 = String(prompts[1]!['promptText'])
    assert.equal(p2.includes('<helmx_session_context>'), false, 'warm steer must not repeat session_open context')
    assert.equal(p2.includes('OPEN_ONCE_ONLY'), false)
    assert.ok(p2.includes('<custom_plan_guard>STRICT_PLAN_ONLY</custom_plan_guard>'))
    assert.ok(p2.includes('<dynamic_coord_rule>COORDINATE_NOW</dynamic_coord_rule>'))
    assert.equal(p2.includes('<read_only_mode>'), false, 'coversReadOnly: true must suppress generic fallback')
  })
})
