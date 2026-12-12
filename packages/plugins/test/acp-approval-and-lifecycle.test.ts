/**
 * Approval, security, LLM-switchback handoff, capacity, and lifecycle tests for `builtin:acp`:
 * - `approvalMode: 'auto'` auto-approves regular permissions, NEVER auto-approves `interaction_*` or `elicitation`;
 * - `approvalMode: 'ask'` forwards regular permissions to conversation `AskDoc` (`kind: 'approval'`);
 * - 120s inactivity watchdog (overridden short for test) pauses during `awaiting_ask` and fires `acp_turn_timeout` when silent;
 * - `403 acp_secret_context_forbidden` when `conversationId !== undefined` and non-empty `secretEnv` passed to `save`/`probe`;
 * - Full-lifecycle `addRedaction` (redacts secret from stderr/errors/output/turns doc, never stored in `agents` doc or `list` output);
 * - `before_turn`: ZERO `<available_acp_agents>` catalog injection; injects `<= 2 KiB` `<acp_workspace_summary>` ONLY when switching to a non-ACP LLM with unsynced `acp_turns`;
 * - `service.liveTasks()` blocks `PluginHost.disable` with `409 plugin_has_live_tasks`, warm idle allows clean disable & cleanup;
 * - `409 acp_agent_busy` blocks `remove` / `save` during active execution;
 * - `maxConcurrentSessions` LRU idle eviction & `429 acp_agent_capacity_exhausted`;
 * - `conversation.deleted` incremental cleanup + `reconcile()` orphan/TTL/deleted-agent cleanup on `ctx.kv('executions')`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import type { AssistantMessage, Message, Provider, TranscriptContext } from '@earendil-works/pi-ai'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  HelmxError,
  type AskCreateSpec,
  type AskResult,
  type BeforeTurnHookPayload,
  type ConversationSummary,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  ACP_AGENTS_DOC,
  ACP_EXECUTIONS_KV,
  ACP_PLUGIN_ID,
  ACP_RUNTIME_DOC,
  ACP_TURNS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  createAcpPlugin,
  type AcpExecutionRecord,
  type AcpSessionRuntimeDoc,
  type AcpTurnsSessionDoc,
  type SwarmMemberDriverCapability,
} from '../src/acp.js'
import { ACP_EXECUTION_MAX_ENTRIES } from '../src/acp/contracts.js'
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

describe('builtin:acp approval, security, LLM handoff, and lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup(opts?: {
    onAsk?: (spec: AskCreateSpec) => Promise<AskResult>
    pluginOpts?: Parameters<typeof createAcpPlugin>[0]
  }) {
    const tmp = await makeTempDir('acp-lifecycle-')
    const pipes = createRealPipes()
    const docStore = new MemoryDocStore()
    const sessionDocs = new MemorySessionDocStore()
    const configStore = new MemoryConfigStore()
    const kvStore = new MemoryKvStore()
    const secretsMap = new Map<string, string>()
    const activeRedactions = new Set<string>()
    const askSpecs: AskCreateSpec[] = []
    const conversations = new Map<number, ConversationSummary>([
      [1, makeConversationSummary({ id: 1, nodeId: 'local', cwd: tmp })],
      [2, makeConversationSummary({ id: 2, nodeId: 'local', cwd: tmp })],
    ])
    const eventListeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()
    const turnCtxBySignal = new WeakMap<AbortSignal, TurnRequestContext>()
    let registeredProvider: Provider | undefined
    let taskSeq = 0

    const redact = (text: string): string => {
      let out = text
      for (const secret of activeRedactions) {
        if (secret) out = out.split(secret).join('[REDACTED]')
      }
      return out
    }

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
      resolveSpawnTarget: async (input: { requestNodeId?: string; requestCwd?: string }) => ({
        nodeId: input.requestNodeId ?? 'local',
        sourceCwd: input.requestCwd ?? tmp,
        parentCwd: tmp,
      }),
      getConversation: (id: number) => {
        const c = conversations.get(id)
        if (!c) throw new HelmxError('not_found', `Conversation ${id} not found`, 404)
        return c
      },
      createAsk: async (spec: AskCreateSpec): Promise<AskResult> => {
        askSpecs.push(spec)
        if (opts?.onAsk) return opts.onAsk(spec)
        return { id: 'ask-default', status: 'answered', answers: { decision: 'allow_once' } }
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
      emitEvent: () => {},
      nodeIpc: {
        isOnline: () => true,
        getNodeHubUrl: (nodeId: string) => (nodeId === 'local' ? 'http://127.0.0.1:3202' : undefined),
      },
    }

    const emitHostEvent = async (type: string, payload: unknown): Promise<void> => {
      for (const listener of [...(eventListeners.get(type) ?? [])]) {
        await listener(payload)
      }
    }

    const issuedTokens: Array<{ token: string; principal: string; disposed: boolean }> = []
    let tokSeq = 0
    const issueScopedProcessToken = (scope: { nodeId: string; principal?: string }) => {
      const entry = {
        token: `hxr~lc${++tokSeq}~sig`,
        principal: scope.principal ?? `plugin:builtin:acp:lc${tokSeq}`,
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
      host: {
        ...hostBackend,
        issueScopedProcessToken,
      } as never,
    })
    await host.register(createAcpPlugin(opts?.pluginOpts), { enabled: true })
    await host.start()
    await host.reconcile()

    const runProviderTurn = async (params: {
      conversationId: number
      agentId: string
      modelId?: string
      prompt: string
      history?: Message[]
      signal?: AbortSignal
    }): Promise<AssistantMessage> => {
      assert.ok(registeredProvider !== undefined, 'ACP provider should be registered')
      const targetModelId = `${params.agentId}/${params.modelId ?? 'fake-model-1'}`
      const model = registeredProvider.getModels().find((m) => m.id === targetModelId)
      assert.ok(model !== undefined, `Expected projected model ${targetModelId}`)
      const ctrl = new AbortController()
      if (params.signal) {
        if (params.signal.aborted) ctrl.abort()
        else params.signal.addEventListener('abort', () => ctrl.abort(), { once: true })
      }
      const conv = conversations.get(params.conversationId)!
      turnCtxBySignal.set(ctrl.signal, {
        conversationId: params.conversationId,
        taskId: ++taskSeq,
        attempt: 1,
        nodeId: conv.nodeId ?? 'local',
        cwd: conv.cwd,
        profileId: conv.profileId,
        ownedBy: 'human',
      })
      const messages: Message[] = [
        ...(params.history ?? []),
        { role: 'user', content: params.prompt, timestamp: Date.now() },
      ]
      const stream = registeredProvider.streamSimple(
        model,
        { messages } as unknown as TranscriptContext,
        { signal: ctrl.signal },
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
      docStore,
      sessionDocs,
      kvStore,
      secretsMap,
      activeRedactions,
      askSpecs,
      conversations,
      emitHostEvent,
      issuedTokens,
      runProviderTurn,
    }
  }

  test('approvalMode auto approves tool permissions, NEVER auto-approves interaction_* or elicitation; approvalMode ask uses AskDoc', async () => {
    const env = await setup({
      onAsk: async (spec): Promise<AskResult> => {
        if (spec.kind === 'question' && spec.fields[0]?.name === 'decision') {
          return { id: 'ask-q', status: 'answered', answers: { decision: 'postgres' } }
        }
        if (spec.kind === 'question' && spec.fields[0]?.name === 'envName') {
          return { id: 'ask-el', status: 'answered', answers: { envName: 'staging' } }
        }
        return { id: 'ask-app', status: 'answered', answers: { decision: 'reject_once' } }
      },
    })

    // 1. approvalMode: 'auto' + regular permission -> NO AskDoc created
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'auto-perm',
      name: 'Auto Perm',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_PERMISSION: '1' },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const autoMsg = await env.runProviderTurn({ conversationId: 1, agentId: 'auto-perm', prompt: 'edit' })
    assert.equal(autoMsg.stopReason, 'stop')
    assert.ok(assistantTextOf(autoMsg).includes('"optionId":"allow_once"'))
    assert.equal(env.askSpecs.length, 0)

    // 2. approvalMode: 'auto' + interaction_* -> MUST route to AskDoc (kind: 'question')!
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'auto-interact',
      name: 'Auto Interact',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_INTERACTION: '1' },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const interactMsg = await env.runProviderTurn({ conversationId: 1, agentId: 'auto-interact', prompt: 'ask db' })
    assert.equal(interactMsg.stopReason, 'stop')
    assert.equal(env.askSpecs.length, 1)
    assert.equal(env.askSpecs[0]!.kind, 'question')
    assert.ok(assistantTextOf(interactMsg).includes('"optionId":"postgres"'))

    // 3. approvalMode: 'auto' + elicitation -> MUST route to AskDoc (kind: 'question')!
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'auto-elicit',
      name: 'Auto Elicit',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_ELICITATION: '1' },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const elicitMsg = await env.runProviderTurn({ conversationId: 1, agentId: 'auto-elicit', prompt: 'confirm env' })
    assert.equal(elicitMsg.stopReason, 'stop')
    assert.equal(env.askSpecs.length, 2)
    assert.equal(env.askSpecs[1]!.kind, 'question')
    assert.ok(assistantTextOf(elicitMsg).includes('"envName":"staging"'))

    // 4. approvalMode: 'ask' + regular permission -> AskDoc (kind: 'approval')
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'ask-perm',
      name: 'Ask Perm',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_PERMISSION: '1' },
      approvalMode: 'ask',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const askMsg = await env.runProviderTurn({ conversationId: 1, agentId: 'ask-perm', prompt: 'edit guarded' })
    assert.equal(askMsg.stopReason, 'stop')
    assert.equal(env.askSpecs.length, 3)
    assert.equal(env.askSpecs[2]!.kind, 'approval')
    assert.ok(assistantTextOf(askMsg).includes('"optionId":"reject_once"'))
  })

  test('inactivity watchdog pauses during AskDoc wait (blocking disable with 409) and settles acp_turn_timeout when silent', async () => {
    const askGate = deferred<AskResult>()
    const env = await setup({
      pluginOpts: { inactivityTimeoutMs: 250, cancelDrainMs: 80 },
      onAsk: async () => askGate.promise,
    })

    // 1. AskDoc wait longer than inactivityTimeoutMs (380ms > 250ms) MUST NOT time out
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'ask-slow',
      name: 'Ask Slow',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_PERMISSION: '1' },
      approvalMode: 'ask',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const p = env.runProviderTurn({ conversationId: 1, agentId: 'ask-slow', prompt: 'wait ask' })
    await waitFor(() => env.askSpecs.length === 1, { timeoutMs: 3000 })
    // Verify awaiting_ask is reported in liveTasks & blocks plugin disable with 409 plugin_has_live_tasks!
    await assert.rejects(
      env.host.disable(ACP_PLUGIN_ID),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks',
    )
    await new Promise((r) => setTimeout(r, 380))
    askGate.resolve({ id: 'ask-1', status: 'answered', answers: { decision: 'allow_once' } })
    const res = await p
    assert.equal(res.stopReason, 'stop')
    assert.ok(assistantTextOf(res).includes('"optionId":"allow_once"'))

    // 2. Silent hang > 250ms in running state settles as error with acp_turn_timeout
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'silent-hang',
      name: 'Silent Hang',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_HANG_MS: '5000' },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const timedOut = await env.runProviderTurn({ conversationId: 1, agentId: 'silent-hang', prompt: 'hang forever' })
    assert.equal(timedOut.stopReason, 'error')
    assert.ok(timedOut.errorMessage?.includes('ACP turn halted after side-effect dispatch'))
  })

  test('blocks plaintext secretEnv from conversation context (403) and redacts secrets everywhere', async () => {
    const env = await setup()

    // Rejected when conversationId !== undefined (Agent run_action context)
    await assert.rejects(
      env.host.invokeAction(
        ACP_PLUGIN_ID,
        'save',
        {
          id: 'sec-agent',
          name: 'Secret Agent',
          command: process.execPath,
          args: [FAKE_CLI_PATH],
          secretEnv: { MY_SECRET_KEY: 'TOP_SECRET_VALUE_999' },
          selectedModels: [{ id: 'fake-model-1' }],
        },
        { conversationId: 1 },
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_secret_context_forbidden' && err.status === 403,
    )

    await assert.rejects(
      env.host.invokeAction(
        ACP_PLUGIN_ID,
        'probe',
        {
          command: process.execPath,
          args: [FAKE_CLI_PATH],
          secretEnv: { MY_SECRET_KEY: 'TOP_SECRET_VALUE_999' },
        },
        { conversationId: 1 },
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_secret_context_forbidden' && err.status === 403,
    )

    // Allowed from Web/CLI context (conversationId === undefined)
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'sec-agent',
      name: 'Secret Agent',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      secretEnv: { MY_SECRET_KEY: 'TOP_SECRET_VALUE_999' },
      selectedModels: [{ id: 'fake-model-1' }],
    })

    // Stored in ctx.host.secrets, NEVER in durable agents doc or list output!
    assert.equal(env.secretsMap.get('env:sec-agent:MY_SECRET_KEY'), 'TOP_SECRET_VALUE_999')
    assert.ok(env.activeRedactions.has('TOP_SECRET_VALUE_999'))
    const rawDoc = JSON.stringify(env.docStore.peek(`${ACP_PLUGIN_ID}:${ACP_AGENTS_DOC}`))
    assert.ok(!rawDoc.includes('TOP_SECRET_VALUE_999'))
    const listed = JSON.stringify(await env.host.invokeAction(ACP_PLUGIN_ID, 'list', {}))
    assert.ok(!listed.includes('TOP_SECRET_VALUE_999'))
    assert.ok(listed.includes('MY_SECRET_KEY'))

    // Even if the child CLI echoes the secret back, streamed AssistantMessage & acp_turns doc are redacted!
    const msg = await env.runProviderTurn({ conversationId: 1, agentId: 'sec-agent', prompt: 'echo secret' })
    const reply = assistantTextOf(msg)
    assert.ok(!reply.includes('TOP_SECRET_VALUE_999'))
    assert.ok(reply.includes('[REDACTED]'))

    const turnsDoc = env.host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, 1).value as AcpTurnsSessionDoc
    assert.ok(!JSON.stringify(turnsDoc).includes('TOP_SECRET_VALUE_999'))
  })

  test('before_turn injects zero legacy catalog and injects <=2 KiB workspace summary ONLY on non-ACP LLM switchback', async () => {
    const env = await setup()
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'agy',
      name: 'Antigravity',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1', supportedThinkingValues: ['low', 'high'] }],
    })

    const runBeforeTurn = async (model: string): Promise<BeforeTurnHookPayload> => {
      const input: BeforeTurnHookPayload = {
        conversation: makeConversationSummary({ id: 1, model }),
        inputs: [],
        tools: [{ name: 'subagent', description: 'spawn', inputSchema: { type: 'object' }, execute: async () => '' }],
        sections: [],
        messages: [],
      }
      const res = await env.host.runHook('before_turn', input)
      return res.action === 'transform' ? res.value : input
    }

    // No ACP turns yet -> zero injection for both LLM and ACP (no legacy <available_acp_agents>)
    assert.equal((await runBeforeTurn('faux/faux-1')).sections.length, 0)
    assert.equal((await runBeforeTurn('acp/agy/fake-model-1')).sections.length, 0)

    // Run one ACP turn (records tool calls in acp_turns)
    const msg = await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'inspect repo' })
    assert.equal(msg.stopReason, 'stop')

    // Staying on ACP -> ZERO injection
    assert.equal((await runBeforeTurn('acp/agy/fake-model-1')).sections.length, 0)

    // Switching to ordinary LLM -> injects concise <= 2 KiB workspace handoff summary
    const llmTurn = await runBeforeTurn('faux/faux-1')
    const sec = llmTurn.sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)
    assert.ok(sec !== undefined)
    assert.ok(Buffer.byteLength(sec.text, 'utf8') <= 2048)
    assert.ok(sec.text.includes('read') && sec.text.includes('README.md'))
  })

  test('workspace hand-off is recorded before the summary leaves and is derived from the archive alone', async () => {
    const env = await setup()
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'agy',
      name: 'Antigravity',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const handoffFor = async (conversationId: number, completionSeq: number): Promise<string | undefined> => {
      const payload: BeforeTurnHookPayload = {
        conversation: makeConversationSummary({ id: conversationId, completionSeq }),
        inputs: [],
        tools: [],
        sections: [],
        messages: [],
      }
      const res = await env.host.runHook('before_turn', payload)
      return (res.action === 'transform' ? res.value : payload).sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)?.text
    }
    /** The run that received each archived turn (`undefined` = not handed over yet), read from the durable archive. */
    const handedTo = (conversationId: number): Array<number | undefined> =>
      (env.sessionDocs.getParsed<AcpTurnsSessionDoc>(ACP_PLUGIN_ID, ACP_TURNS_DOC, conversationId)?.turns ?? []).map(
        (turn) => turn.llmHandedOverAt,
      )

    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'inspect repo' })
    assert.deepEqual(handedTo(1), [undefined])
    const first = await handoffFor(1, 3)
    assert.ok(first !== undefined, 'the first LLM run after ACP receives the summary')
    assert.deepEqual(handedTo(1), [3], 'recorded before the summary leaves, so no later run can repeat it')
    assert.equal(await handoffFor(1, 3), first, 'the receiving run keeps the same summary on every model request')
    assert.equal(await handoffFor(1, 4), undefined, 'the next run, however soon it starts, gets nothing twice')

    // Nothing is kept in memory: a reloaded plugin (or a restarted Hub) derives the same answers from the archive.
    await env.host.disable(ACP_PLUGIN_ID)
    await env.host.enable(ACP_PLUGIN_ID)
    assert.equal(await handoffFor(1, 3), first, 'the run that received the summary keeps it after a reload')
    assert.equal(await handoffFor(1, 4), undefined)

    // Only turns archived since are handed over; the first one is not repeated.
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'second look' })
    assert.deepEqual(handedTo(1), [3, undefined])
    assert.ok((await handoffFor(1, 5)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5])

    // A full archive cannot record the hand-over: nothing is evicted, the run still gets the summary and a
    // later run in the same process does not repeat it.
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'third look' })
    const put = env.sessionDocs.put.bind(env.sessionDocs)
    let archiveFull = true
    env.sessionDocs.put = (pluginId, name, conversationId, valueJson) => {
      if (archiveFull && name === ACP_TURNS_DOC && valueJson.includes('llmHandedOverAt')) {
        throw new HelmxError('plugin_doc_too_large', 'archive is full', 413)
      }
      put(pluginId, name, conversationId, valueJson)
    }
    assert.ok((await handoffFor(1, 7)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5, undefined], 'the archive is unchanged, nothing was evicted')
    assert.ok((await handoffFor(1, 7)) !== undefined, 'the same run keeps it')
    assert.equal(await handoffFor(1, 8), undefined, 'a later run does not repeat it either')
    archiveFull = false

    // A rewind keeps the archived turns and with them their in-memory hand-over.
    await env.emitHostEvent('conversation.entry', {
      type: 'conversation.entry',
      conversationId: 1,
      entry: { kind: 'helmx.rewind', data: { omittedEntryIds: [] } },
    })
    assert.equal(await handoffFor(1, 8), undefined, 'retained ACP turns are not handed over again after a rewind')

    // Any other write failure is reported, not hidden behind the in-memory fallback.
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'fourth look' })
    let diskFailing = true
    env.sessionDocs.put = (pluginId, name, conversationId, valueJson) => {
      if (diskFailing && name === ACP_TURNS_DOC && valueJson.includes('llmHandedOverAt')) {
        throw new HelmxError('store_flush_failed', 'disk is failing', 500)
      }
      put(pluginId, name, conversationId, valueJson)
    }
    assert.ok((await handoffFor(1, 9)) !== undefined, 'the summary still goes out')
    assert.deepEqual(handedTo(1), [3, 5, undefined, undefined], 'nothing was recorded, neither durably nor in memory')
    diskFailing = false
    assert.ok((await handoffFor(1, 9)) !== undefined, 'so the same run is handed over again once it can be recorded')
    assert.deepEqual(handedTo(1), [3, 5, undefined, 9])

    // A fork inherits the turns without any ACP binding and records its own hand-over the same way.
    const fork = env.conversations.get(2)!
    await env.emitHostEvent('conversation.upsert', {
      type: 'conversation.upsert',
      conversation: { ...fork, completionSeq: 0, forkedFrom: { conversationId: 1 } },
    })
    assert.deepEqual(handedTo(2), [undefined, undefined, undefined, undefined], 'an inherited turn starts unannounced for the fork')
    assert.ok((await handoffFor(2, 0)) !== undefined)
    assert.deepEqual(handedTo(2), [0, 0, 0, 0])
    assert.equal(await handoffFor(2, 1), undefined)
  })

  test('capacity LRU idle eviction, 429 exhaustion, 409 acp_agent_busy, conversation.deleted & reconcile cleanup', async () => {
    const env = await setup()
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'cap1',
      name: 'Cap 1',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_DELAY_MS: '250' },
      maxConcurrentSessions: 1,
      selectedModels: [{ id: 'fake-model-1' }],
    })

    // Start one active turn on conv 1 -> 2nd concurrent on conv 2 fails with 429, remove & save fail with 409 acp_agent_busy
    const firstTurn = env.runProviderTurn({ conversationId: 1, agentId: 'cap1', prompt: 'slot 1' })
    await waitFor(
      () => {
        const rt = env.host.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, 1).value as AcpSessionRuntimeDoc | null
        return rt?.activeTurn?.status === 'running'
      },
      { timeoutMs: 3000 },
    )

    const secondDuringBusy = await env.runProviderTurn({ conversationId: 2, agentId: 'cap1', prompt: 'slot 2' })
    assert.equal(secondDuringBusy.stopReason, 'error')
    assert.ok(secondDuringBusy.errorMessage?.includes('maxConcurrentSessions'))

    await assert.rejects(
      env.host.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'cap1' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_busy' && err.status === 409,
    )
    await assert.rejects(
      env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
        id: 'cap1',
        name: 'Cap 1 Renamed',
        enabled: true,
        command: process.execPath,
        args: [FAKE_CLI_PATH],
        maxConcurrentSessions: 2,
        selectedModels: [{ id: 'fake-model-1' }],
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_busy' && err.status === 409,
    )

    const firstResult = await firstTurn
    assert.equal(firstResult.stopReason, 'stop')

    // Now slot 1 is idle -> conv 2 evicts idle slot 1 via LRU and succeeds!
    const secondAfterIdle = await env.runProviderTurn({
      conversationId: 2,
      agentId: 'cap1',
      prompt: 'slot 2 after idle',
    })
    assert.equal(secondAfterIdle.stopReason, 'stop')

    // Warm idle processes do NOT block plugin disable!
    await env.host.disable(ACP_PLUGIN_ID)
    assert.equal(env.host.list().find((p) => p.id === ACP_PLUGIN_ID)?.enabled, false)

    // Re-enable and verify reconcile cleans orphan/TTL/deleted-agent records in executions KV
    await env.host.enable(ACP_PLUGIN_ID)
    const now = Date.now()
    const makeRec = (overrides: Partial<AcpExecutionRecord>): AcpExecutionRecord => ({
      executionId: 'acp_rec',
      agentId: 'cap1',
      parentConversationId: 2,
      nodeId: 'local',
      cwd: env.tmp,
      model: 'fake-model-1',
      status: 'completed',
      toolCalls: [],
      outputPreview: '',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })

    // Seed KV directly to simulate pre-restart persisted state:
    // 1) deleted conversation, 2) deleted agent, 3) expired TTL (>7d), 4) surviving 'running' -> converted to 'idle'
    env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_orphan_conv', JSON.stringify(makeRec({ executionId: 'acp_orphan_conv', parentConversationId: 999 })))
    env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_orphan_agent', JSON.stringify(makeRec({ executionId: 'acp_orphan_agent', agentId: 'removed-agent' })))
    env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_expired', JSON.stringify(makeRec({ executionId: 'acp_expired', updatedAt: now - 8 * 24 * 60 * 60 * 1000 })))
    env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_crashed_run', JSON.stringify(makeRec({ executionId: 'acp_crashed_run', status: 'running' })))

    // Restart plugin to re-hydrate KV and run reconcile()
    await env.host.disable(ACP_PLUGIN_ID)
    await env.host.enable(ACP_PLUGIN_ID)

    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_orphan_conv'), undefined)
    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_orphan_agent'), undefined)
    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_expired'), undefined)
    const crashedInspected = (await env.host.invokeAction(ACP_PLUGIN_ID, 'inspect', {
      executionId: 'acp_crashed_run',
    })) as { status: string }
    assert.equal(crashedInspected.status, 'idle')

    // conversation.deleted incrementally removes KV records for conversation 2
    await env.emitHostEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 2 })
    await assert.rejects(
      env.host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: 'acp_crashed_run' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
    )

    // Verify Swarm driver active turn ALSO blocks disable via liveTasks()
    const swarmCap = env.host.consumeCapability<SwarmMemberDriverCapability>(SWARM_MEMBER_DRIVER_CAPABILITY_ID)[0]!.impl
    const spawned = await swarmCap.spawn({
      groupId: 'grp-lc',
      memberName: 'w1',
      agentType: 'acp:cap1',
      parentConversationId: 1,
      nodeId: 'local',
      cwd: env.tmp,
      model: 'fake-model-1',
      principal: 'plugin:builtin:swarm:grp-lc:w1',
      allowActions: ['builtin:swarm.board_read'],
    })
    const settled = deferred<void>()
    swarmCap.onSettled(() => settled.resolve())
    await swarmCap.deliverInput(spawned.executionId, 'swarm work', { requestId: 'req-lc-1' })
    await assert.rejects(
      env.host.disable(ACP_PLUGIN_ID),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks',
    )
    await settled.promise
    await swarmCap.dispose(spawned.executionId)
    await env.host.disable(ACP_PLUGIN_ID)
  })

  test('reconcile bounds executions KV to ACP_EXECUTION_MAX_ENTRIES by dropping the stalest records first', async () => {
    const env = await setup()
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'cap-ovf',
      name: 'Cap Overflow',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1' }],
    })

    const now = Date.now()
    const total = ACP_EXECUTION_MAX_ENTRIES + 5
    for (let i = 0; i < total; i += 1) {
      const id = `acp_ovf_${String(i).padStart(4, '0')}`
      const rec: AcpExecutionRecord = {
        executionId: id,
        agentId: 'cap-ovf',
        parentConversationId: 1,
        nodeId: 'local',
        cwd: env.tmp,
        model: 'fake-model-1',
        status: 'completed',
        toolCalls: [],
        outputPreview: '',
        createdAt: now - (total - i) * 1000,
        updatedAt: now - (total - i) * 1000,
      }
      env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, id, JSON.stringify(rec))
    }

    await env.host.disable(ACP_PLUGIN_ID)
    await env.host.enable(ACP_PLUGIN_ID)

    const remaining = env.kvStore.list(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV).items
    assert.equal(remaining.length, ACP_EXECUTION_MAX_ENTRIES)
    for (let i = 0; i < 5; i += 1) {
      assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, `acp_ovf_${String(i).padStart(4, '0')}`), undefined)
    }
    assert.ok(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, `acp_ovf_${String(total - 1).padStart(4, '0')}`) !== undefined)
  })
})
