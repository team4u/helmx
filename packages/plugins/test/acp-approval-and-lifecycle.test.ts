/**
 * Approval, security, prompt-catalog, capacity, and lifecycle tests for `builtin:acp`:
 * - `approvalMode: 'auto'` auto-approves regular permissions, NEVER auto-approves `interaction_*` or `elicitation`;
 * - `approvalMode: 'ask'` forwards regular permissions to parent `AskDoc` (`kind: 'approval'`);
 * - 120s inactivity watchdog (overridden short for test) pauses during `awaiting_ask` and fires `504 acp_turn_timeout` when silent;
 * - `403 acp_secret_context_forbidden` when `conversationId !== undefined` and non-empty `secretEnv` passed to `save`/`probe`;
 * - Full-lifecycle `addRedaction` (redacts secret from stderr/errors/inspect, never stored in `agents` doc or `list` output);
 * - `before_turn`: 0 agents -> zero injection; enabled agents with `subagent` -> byte-constant `<available_acp_agents>`; absent `subagent` -> zero injection;
 * - `service.liveTasks()` blocks `PluginHost.disable` with `409 plugin_has_live_tasks`, warm idle allows clean disable & cleanup;
 * - `409 acp_agent_busy` blocks `remove` / dirty `save` during active execution;
 * - `maxConcurrentSessions` LRU idle eviction & `429 acp_agent_capacity_exhausted`;
 * - `conversation.deleted` incremental cleanup + `reconcile()` orphan/TTL/deleted-agent cleanup on `ctx.kv('executions')`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  HelmxError,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type AskCreateSpec,
  type AskResult,
  type BeforeTurnHookPayload,
  type ConversationSummary,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
} from '@helmx/protocol'
import {
  ACP_AGENTS_DOC,
  ACP_CATALOG_SECTION_ID,
  ACP_EXECUTIONS_KV,
  ACP_PLUGIN_ID,
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  createAcpPlugin,
  type AcpExecutionRecord,
  type SwarmMemberDriverCapability,
} from '../src/acp.js'
import { ACP_EXECUTION_MAX_ENTRIES } from '../src/acp/contracts.js'
import {
  MemoryConfigStore,
  MemoryDocStore,
  MemoryKvStore,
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

describe('builtin:acp approval, security, prompt-catalog, and lifecycle', () => {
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
      config: configStore,
      kv: kvStore,
      buildProvider: createPluginBuildProvider(),
      host: {
        ...hostBackend,
        nodeIpc: {
          isOnline: () => true,
          getNodeHubUrl: (nodeId: string) => (nodeId === 'local' ? 'http://127.0.0.1:3202' : undefined),
        },
      } as never,
    })
    const def = createAcpPlugin(opts?.pluginOpts)
    await host.register(
      {
        ...def,
        definePlugin(ctx) {
          ;(ctx.host as unknown as Record<string, unknown>)['issueScopedProcessToken'] = issueScopedProcessToken
          return def.definePlugin(ctx)
        },
      },
      { enabled: true },
    )
    await host.start()
    await host.reconcile()

    cleanups.push(async () => {
      await host.dispose()
      pipes.cleanupAll()
      await cleanupDir(tmp)
    })

    return {
      host,
      tmp,
      docStore,
      kvStore,
      secretsMap,
      activeRedactions,
      askSpecs,
      conversations,
      emitHostEvent,
      issuedTokens,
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
    const autoReply = (await env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'edit', agentType: 'acp:auto-perm' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(autoReply.includes('"optionId":"allow_once"'))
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
    const interactReply = (await env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'ask db', agentType: 'acp:auto-interact' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.equal(env.askSpecs.length, 1)
    assert.equal(env.askSpecs[0]!.kind, 'question')
    assert.ok(interactReply.includes('"optionId":"postgres"'))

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
    const elicitReply = (await env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'confirm env', agentType: 'acp:auto-elicit' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.equal(env.askSpecs.length, 2)
    assert.equal(env.askSpecs[1]!.kind, 'question')
    assert.ok(elicitReply.includes('"envName":"staging"'))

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
    const askReply = (await env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'edit guarded', agentType: 'acp:ask-perm' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.equal(env.askSpecs.length, 3)
    assert.equal(env.askSpecs[2]!.kind, 'approval')
    assert.ok(askReply.includes('"optionId":"reject_once"'))
  })

  test('inactivity watchdog pauses during AskDoc wait and fires 504 acp_turn_timeout when silent in running state', async () => {
    const askGate = deferred<AskResult>()
    const env = await setup({
      pluginOpts: { inactivityTimeoutMs: 250, cancelDrainMs: 80 },
      onAsk: async () => askGate.promise,
    })

    // 1. AskDoc wait longer than inactivityTimeoutMs (400ms > 250ms) MUST NOT time out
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
    const p = env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'wait ask', agentType: 'acp:ask-slow' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    await waitFor(() => env.askSpecs.length === 1, { timeoutMs: 3000 })
    // Verify awaiting_ask is reported in liveTasks & blocks plugin disable with 409 plugin_has_live_tasks!
    await assert.rejects(
      env.host.disable(ACP_PLUGIN_ID),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks',
    )
    await new Promise((r) => setTimeout(r, 380))
    askGate.resolve({ id: 'ask-1', status: 'answered', answers: { decision: 'allow_once' } })
    const res = (await p) as string
    assert.ok(res.includes('"optionId":"allow_once"'))

    // 2. Silent hang > 250ms in running state fires 504 acp_turn_timeout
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
    await assert.rejects(
      env.host.runHookAround(
        'agent_spawn',
        { parentConversationId: 1, prompt: 'hang forever', agentType: 'acp:silent-hang' } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_turn_timeout' && err.status === 504,
    )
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

    // Even if the child CLI echoes the secret back, output & inspect are redacted!
    let execId = ''
    const reply = (await env.host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'echo secret',
        agentType: 'acp:sec-agent',
        onResolved: (info: AgentExecutionInfo) => {
          execId = info.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(!reply.includes('TOP_SECRET_VALUE_999'))
    assert.ok(reply.includes('[REDACTED]'))
    const inspected = JSON.stringify(await env.host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: execId }))
    assert.ok(!inspected.includes('TOP_SECRET_VALUE_999'))

    // Structured JSON output (`request.schema`) must ALSO redact registered secrets!
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'sec-schema',
      name: 'Secret Schema Agent',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      env: { FAKE_ACP_SCHEMA_DIRECT: '1' },
      secretEnv: { MY_SECRET_KEY: 'TOP_SECRET_VALUE_999' },
      selectedModels: [{ id: 'fake-model-1' }],
    })
    const structured = (await env.host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'return secret json',
        agentType: 'acp:sec-schema',
        schema: {
          type: 'object',
          properties: { status: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } },
          required: ['status', 'items'],
          additionalProperties: false,
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as { status: string; items: string[] }
    assert.equal(structured.status, 'direct')
    assert.ok(!JSON.stringify(structured).includes('TOP_SECRET_VALUE_999'))
    assert.deepEqual(structured.items, ['a', 'leaked=[REDACTED]'])
  })

  test('before_turn zero noise when 0 agents, byte-constant <available_acp_agents> when enabled with subagent tool', async () => {
    const env = await setup()
    const makePayload = (hasSubagent: boolean): BeforeTurnHookPayload => ({
      conversation: makeConversationSummary({ id: 1 }),
      inputs: [],
      tools: hasSubagent
        ? [{ name: 'subagent', description: 'spawn', inputSchema: { type: 'object' }, execute: async () => '' }]
        : [],
      sections: [],
      messages: [],
    })

    const runBeforeTurn = async (hasSubagent: boolean): Promise<BeforeTurnHookPayload> => {
      const input = makePayload(hasSubagent)
      const res = await env.host.runHook('before_turn', input)
      return res.action === 'transform' ? res.value : input
    }

    // 0 agents -> zero injection
    const emptyTurn = await runBeforeTurn(true)
    assert.equal(emptyTurn.sections.length, 0)

    // Save two agents in reverse alphabetical order
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'codex',
      name: 'Codex',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'gpt-5-codex' }],
    })
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'agy',
      name: 'Antigravity',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1', supportedThinkingValues: ['low', 'high'] }],
    })

    // Without `subagent` tool -> zero injection
    const noSubagentTurn = await runBeforeTurn(false)
    assert.equal(noSubagentTurn.sections.length, 0)

    // With `subagent` tool -> injected & strictly byte-constant before vs after execution
    const beforeExec = await runBeforeTurn(true)
    const sec1 = beforeExec.sections.find((s) => s.id === ACP_CATALOG_SECTION_ID)
    assert.ok(sec1 !== undefined)
    assert.ok(sec1.text.indexOf('acp:agy') < sec1.text.indexOf('acp:codex'))

    await env.host.runHookAround(
      'agent_spawn',
      { parentConversationId: 1, prompt: 'run once', agentType: 'acp:agy' } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )

    const afterExec = await runBeforeTurn(true)
    const sec2 = afterExec.sections.find((s) => s.id === ACP_CATALOG_SECTION_ID)
    assert.equal(sec2?.text, sec1.text)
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

    // Start one active execution -> 2nd concurrent fails with 429, remove fails with 409 acp_agent_busy
    let exec1 = ''
    const firstTurn = env.host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'slot 1',
        agentType: 'acp:cap1',
        onResolved: (i) => {
          exec1 = i.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    await waitFor(() => exec1 !== '', { timeoutMs: 3000 })

    await assert.rejects(
      env.host.runHookAround(
        'agent_spawn',
        { parentConversationId: 2, prompt: 'slot 2', agentType: 'acp:cap1' } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_capacity_exhausted' && err.status === 429,
    )

    await assert.rejects(
      env.host.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'cap1' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_busy' && err.status === 409,
    )

    await firstTurn

    // Now slot 1 is idle -> spawning slot 2 evicts idle slot 1 via LRU and succeeds!
    let exec2 = ''
    await env.host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 2,
        prompt: 'slot 2 after idle',
        agentType: 'acp:cap1',
        onResolved: (i) => {
          exec2 = i.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.ok(exec2 !== '' && exec2 !== exec1)

    // conversation.deleted incrementally removes KV records for conversation 1
    await env.emitHostEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
    await assert.rejects(
      env.host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: exec1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
    )

    // Warm idle processes do NOT block plugin disable!
    await env.host.disable(ACP_PLUGIN_ID)
    assert.equal(env.host.list().find((p) => p.id === ACP_PLUGIN_ID)?.enabled, false)

    // Seed an expired KV entry and remove conversation 2 -> hot-enable runs prepare -> start -> reconcile() and sweeps both!
    const expiredRec: AcpExecutionRecord = {
      executionId: 'acp_expired_old',
      agentId: 'cap1',
      parentConversationId: 2,
      nodeId: 'local',
      cwd: env.tmp,
      model: 'fake-model-1',
      status: 'completed',
      toolCalls: [],
      outputPreview: '',
      createdAt: 1,
      updatedAt: 1,
    }
    env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, expiredRec.executionId, JSON.stringify(expiredRec))
    env.kvStore.put(
      ACP_PLUGIN_ID,
      'swarm_members',
      'acp_orphan_swarm',
      JSON.stringify({
        executionId: 'acp_orphan_swarm',
        groupId: 'grp-orphan',
        memberName: 'ghost',
        agentId: 'cap1',
        agentType: 'acp:cap1',
        parentConversationId: 2,
        nodeId: 'local',
        cwd: env.tmp,
        model: 'fake-model-1',
        principal: 'plugin:builtin:swarm:grp-orphan:ghost',
        allowActions: ['builtin:swarm.board_read'],
        stateChangeSeq: 0,
        completionSeq: 0,
        runDurationMs: 0,
        updatedAt: Date.now(),
      }),
    )
    env.conversations.delete(2)
    await env.host.enable(ACP_PLUGIN_ID)

    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, 'acp_expired_old'), undefined)
    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, exec2), undefined)
    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, 'swarm_members', 'acp_orphan_swarm'), undefined)

    // Also verify `conversation.deleted` disposes active Swarm member token and cleans `swarm_members` KV!
    const driver = env.host.consumeCapability<SwarmMemberDriverCapability>(SWARM_MEMBER_DRIVER_CAPABILITY_ID)[0]!.impl
    const spawnedMember = await driver.spawn({
      groupId: 'grp-live',
      memberName: 'worker',
      agentType: 'acp:cap1',
      parentConversationId: 1,
      nodeId: 'local',
      cwd: env.tmp,
      principal: 'plugin:builtin:swarm:grp-live:worker',
      allowActions: ['builtin:swarm.board_read'],
    })
    assert.ok(env.kvStore.get(ACP_PLUGIN_ID, 'swarm_members', spawnedMember.executionId) !== undefined)
    assert.equal(env.issuedTokens[env.issuedTokens.length - 1]!.disposed, false)

    await env.emitHostEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
    assert.equal(env.kvStore.get(ACP_PLUGIN_ID, 'swarm_members', spawnedMember.executionId), undefined)
    assert.equal(driver.getLiveSnapshot(spawnedMember.executionId), undefined)
    assert.equal(env.issuedTokens[env.issuedTokens.length - 1]!.disposed, true)
  })

  test('reconcile bounds executions KV to ACP_EXECUTION_MAX_ENTRIES by dropping the stalest records first', async () => {
    const env = await setup()
    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      id: 'bulk',
      name: 'Bulk',
      enabled: true,
      command: process.execPath,
      args: [FAKE_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1' }],
    })
    // Records must reference a configured agent and a live conversation to survive the orphan/TTL sweep.
    const base = Date.now() - ACP_EXECUTION_MAX_ENTRIES
    for (let i = 0; i < ACP_EXECUTION_MAX_ENTRIES + 2; i += 1) {
      const rec: AcpExecutionRecord = {
        executionId: `acp_bulk_${String(i).padStart(4, '0')}`,
        agentId: 'bulk',
        parentConversationId: 1,
        nodeId: 'local',
        cwd: env.tmp,
        model: 'fake-model-1',
        status: 'completed',
        toolCalls: [],
        outputPreview: '',
        createdAt: base,
        updatedAt: base + i,
      }
      env.kvStore.put(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV, rec.executionId, JSON.stringify(rec))
    }
    // Hot-enable runs prepare -> start -> reconcile()
    await env.host.disable(ACP_PLUGIN_ID)
    await env.host.enable(ACP_PLUGIN_ID)

    const survivors = env.kvStore.list(ACP_PLUGIN_ID, ACP_EXECUTIONS_KV).items.map((item) => item.key)
    assert.equal(survivors.length, ACP_EXECUTION_MAX_ENTRIES)
    assert.equal(survivors.includes('acp_bulk_0000'), false, 'stalest record must be dropped')
    assert.equal(survivors.includes('acp_bulk_0001'), false, 'second stalest record must be dropped')
    assert.equal(survivors.includes('acp_bulk_0002'), true, 'third record must survive')
  })
})
