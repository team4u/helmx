/**
 * Integration tests for `builtin:acp` spawn runtime & Phase 2 Swarm member driver using a real
 * child-process Fake ACP CLI (`acp-fake-cli.mjs`):
 * - `priority: 250` pre-worktree `defaultNodeId` fill + `Profile.restrictToCwd` boundary enforcement;
 * - `priority: 100` `acp:<id>` spawn execution, streaming updates, `onResolved`, `inspect`;
 * - `request.gate` execution & `onGateResult` reporting;
 * - `request.schema` parsed JS return value + 1-shot corrective retry;
 * - `attachments` (image & UTF-8 text + unsupported rejection);
 * - Warm reuse vs `park` -> cold `session/resume` & `session/load` (replay filter) + unconditional model/thinking re-apply;
 * - `409 resume_cwd_conflict`, `409 resume_agent_mismatch`, `409 acp_session_unresumable`;
 * - `AbortSignal` -> `session/cancel`; `agy` soft-error extraction (`502 acp_upstream_error`);
 * - Phase 2 `helmx.swarm-member-driver`: `/api/mcp` HTTP injection, remote `hubUrl` guard,
 *   `mcpCapabilities.http` check, monotonic `stateChangeSeq`/`completionSeq`, `onSettled`,
 *   `switchModel`, `abort`, cold-resume token rotation, and `dispose`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  HelmxError,
  type AgentExecutionInfo,
  type AgentGateResult,
  type AgentSpawnRequest,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
} from '@helmx/protocol'
import {
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  type SwarmMemberDriverCapability,
  type SwarmMemberDriverSettledEvent,
} from '../src/contracts.js'
import {
  ACP_EXECUTIONS_KV,
  ACP_PLUGIN_ID,
  createAcpPlugin,
  type AcpExecutionRecord,
} from '../src/acp.js'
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

function createRealPipeProcessFactory() {
  const openChildren = new Set<ReturnType<typeof spawn>>()
  const openedInputs: Array<{ nodeId: string; input: OpenPipeProcessInput }> = []

  const openPipeProcess = async (
    nodeId: string,
    input: OpenPipeProcessInput,
  ): Promise<PipeProcessHandle> => {
    openedInputs.push({ nodeId, input })
    const child = spawn(input.command, [...(input.args ?? [])], {
      cwd: input.cwd,
      env: { ...process.env, ...(input.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    openChildren.add(child)

    const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
    child.once('exit', (code, signal) => {
      openChildren.delete(child)
      exitDef.resolve({ exitCode: code, signal })
    })
    child.once('error', (err) => {
      openChildren.delete(child)
      exitDef.reject(err)
    })

    return {
      pipeId: `test-pipe-${child.pid ?? Math.random()}`,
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
    for (const child of [...openChildren]) {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    openChildren.clear()
  }

  return { openPipeProcess, openedInputs, cleanupAll }
}

function readTrace(tracePath: string): Array<Record<string, unknown>> {
  try {
    return JSON.parse(readFileSync(tracePath, 'utf8')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

describe('builtin:acp spawn runtime & Phase 2 swarm driver', () => {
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
    parentProfile?: { id: string; name: string; skills?: string[] }
    isPlanMode?: () => boolean
    artifacts?: Map<string, { name: string; mimeType: string; bytes: Uint8Array }>
    gateResult?: { ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }
    pluginOpts?: Parameters<typeof createAcpPlugin>[0]
  }) {
    const tmp = await makeTempDir('acp-runtime-')
    const pipes = createRealPipeProcessFactory()
    const docStore = new MemoryDocStore()
    const configStore = new MemoryConfigStore()
    const kvStore = new MemoryKvStore()
    const secretsMap = new Map<string, string>()
    const secretFailures = new Set<string>()
    const activeRedactions = new Set<string>()
    const issuedTokens: Array<{ token: string; principal: string; allowActions: readonly string[]; disposed: boolean }> = []
    let tokenSeq = 0
    const gateCalls: Array<{ command: string; cwd?: string; nodeId?: string }> = []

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
      profiles: {
        ...baseFixture.profiles,
        get: async (id: string) =>
          overrides?.parentProfile && id === overrides.parentProfile.id
            ? overrides.parentProfile
            : undefined,
      },
      skills: {
        ...baseFixture.skills,
        ensureSkill: async () => {},
        list: async () => [
          { id: 'notes', name: 'Notes', description: 'Notes', managedByPlugin: 'builtin:notes' },
          { id: 'workflow', name: 'Workflow', description: 'Workflow', managedByPlugin: 'builtin:workflow' },
        ],
      },
      secrets: {
        get: async (_pluginId: string, key: string) => {
          if (secretFailures.has(key)) throw new HelmxError('internal', `secret store unavailable for ${key}`)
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
            `spawn targets remote node '${targetNode}' without a cwd (request.cwd, runtime default cwd, and same-node parent cwd are all unavailable; specify cwd explicitly)`,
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
      getConversation: () => makeConversationSummary({ id: 1, nodeId: 'local', cwd: tmp }),
      readArtifact: async (_convId: number, artifactId: string) => {
        const item = overrides?.artifacts?.get(artifactId)
        if (!item) throw new HelmxError('not_found', `artifact ${artifactId} not found`, 404)
        return {
          metadata: {
            id: artifactId,
            conversationId: 1,
            name: item.name,
            mimeType: item.mimeType,
            size: item.bytes.length,
            kind: 'upload' as const,
            createdAt: Date.now(),
          },
          bytes: item.bytes,
        }
      },
      runGate: async (
        command: string,
        opts?: { cwd?: string; nodeId?: string },
      ) => {
        gateCalls.push({ command, cwd: opts?.cwd, nodeId: opts?.nodeId })
        return overrides?.gateResult ?? { ok: true, exitCode: 0, output: 'PASS', timedOut: false }
      },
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
      onEvent: () => () => {},
      emitEvent: () => {},
    }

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

    const host = new PluginHost({
      dataDir: tmp,
      docs: docStore,
      config: configStore,
      kv: kvStore,
      buildProvider: createPluginBuildProvider(),
      host: hostBackend as never,
    })

    // Expose `issueScopedProcessToken` on `ctx.host` for pre-merge tests (mirrors Track 1 `host-api.ts` wiring).
    const def = createAcpPlugin(overrides?.pluginOpts)
    const wrappedDef = {
      ...def,
      definePlugin(ctx: Parameters<typeof def.definePlugin>[0]) {
        ;(ctx.host as unknown as Record<string, unknown>)['issueScopedProcessToken'] = issueScopedProcessToken
        return def.definePlugin(ctx)
      },
    }

    await host.register(wrappedDef, { enabled: true })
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
    await host.start()
    await host.reconcile()

    cleanups.push(async () => {
      await host.dispose()
      pipes.cleanupAll()
      await cleanupDir(tmp)
    })

    return { host, tmp, pipes, gateCalls, issuedTokens, secretsMap, secretFailures, activeRedactions, kvStore }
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
      selectedModels: [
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
      defaultModelId: 'fake-model-1',
      defaultThinkingLevel: 'medium',
    })
  }

  test('priority 250 fills defaultNodeId before downstream priority 200 worktree hook and enforces restrictToCwd', async () => {
    const { host, tmp } = await setupHost()
    await saveFakeAgent(host, 'remote-agy', { defaultNodeId: 'remote-1' })

    // Register a mock priority-200 worktree hook to observe what `nodeId` arrives
    let observedNodeAt200: string | undefined
    await host.register({
      id: 'test:worktree-observer',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(
          async (req, next) => {
            observedNodeAt200 = req.nodeId
            return next(req)
          },
          { priority: 200 },
        )
      },
    })

    const resolvedInfos: AgentExecutionInfo[] = []
    const result = await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'hello remote',
        agentType: 'acp:remote-agy',
        cwd: tmp,
        onResolved: (info) => resolvedInfos.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )

    assert.equal(observedNodeAt200, 'remote-1')
    assert.equal(resolvedInfos.length, 1)
    assert.equal(resolvedInfos[0]!.nodeId, 'remote-1')
    assert.ok(typeof result === 'string' && result.includes('hello remote'))

    // Now verify Profile.restrictToCwd blocks cross-node defaultNodeId at priority 250
    const restricted = await setupHost({ restrictToNode: 'local' })
    await saveFakeAgent(restricted.host, 'remote-only', { defaultNodeId: 'remote-1' })
    await assert.rejects(
      restricted.host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'blocked',
          agentType: 'acp:remote-only',
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace',
    )
  })

  test('warm reuse, park, cold session/resume & session/load (replay filtered) + model/thinking re-apply + conflict guards', async () => {
    const { host, tmp } = await setupHost()
    const traceFile = join(tmp, 'trace.json')
    await saveFakeAgent(host, 'fake', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1' },
    })

    const resolved: AgentExecutionInfo[] = []
    const r1 = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'first turn',
        agentType: 'acp:fake',
        model: 'fake-model-1',
        effort: 'low',
        onResolved: (info) => resolved.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(r1.includes('turn=1'))
    assert.ok(r1.includes('model=fake-model-1'))
    assert.ok(r1.includes('thinking=low'))
    const execId = resolved[0]!.executionId!
    assert.ok(execId.startsWith('acp_'))

    // Inspect shows trajectory, toolCalls, usage (non-double-counted: 100+20+10+50 = 180)
    const inspected = (await host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: execId })) as Record<string, unknown>
    assert.equal(inspected['status'], 'idle')
    assert.equal((inspected['usage'] as Record<string, unknown>)['totalTokens'], 180)
    assert.equal((inspected['toolCalls'] as unknown[]).length, 1)

    // Warm resume: reuses same PID
    const pidMatch1 = r1.match(/pid=(\d+)/)!
    const r2 = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'second warm turn',
        agentType: 'acp:fake',
        resume: execId,
        model: 'fake-model-2',
        effort: 'high',
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(r2.includes(`pid=${pidMatch1[1]}`))
    assert.ok(r2.includes('turn=2'))
    assert.ok(r2.includes('model=fake-model-2'))
    assert.ok(r2.includes('thinking=high'))

    // Tampering cwd or nodeId on resume throws 409 resume_cwd_conflict
    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'tamper cwd',
          agentType: 'acp:fake',
          resume: execId,
          cwd: '/some/other/dir',
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'resume_cwd_conflict',
    )

    // Park warm idle process, then cold resume via session/resume
    const parkRes = (await host.invokeAction(ACP_PLUGIN_ID, 'park', {})) as {
      parkedProcesses: number
      busySkipped: number
    }
    assert.equal(parkRes.parkedProcesses, 1)
    assert.equal(parkRes.busySkipped, 0)

    const r3 = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'third cold resume turn',
        agentType: 'acp:fake',
        resume: execId,
        model: 'fake-model-2',
        effort: 'high',
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    const pidMatch3 = r3.match(/pid=(\d+)/)!
    assert.notEqual(pidMatch3[1], pidMatch1[1])
    assert.ok(r3.includes('model=fake-model-2'))
    assert.ok(r3.includes('thinking=high'))
    const trace = readTrace(traceFile)
    assert.ok(trace.some((e) => e['event'] === 'session/resume'))

    // Now test session/load fallback (resumable=0, loadable=1) filters historical replay chunk
    await saveFakeAgent(host, 'load-only', {
      env: { FAKE_ACP_RESUMABLE: '0', FAKE_ACP_LOADABLE: '1' },
    })
    let loadExecId = ''
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'init load-only',
        agentType: 'acp:load-only',
        onResolved: (info) => {
          loadExecId = info.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'load-only' })
    const loadedReply = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'after load',
        agentType: 'acp:load-only',
        resume: loadExecId,
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(!loadedReply.includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'))
    assert.ok(loadedReply.includes('after load'))

    // Unresumable agent (resumable=0, loadable=0) -> 409 acp_session_unresumable
    await saveFakeAgent(host, 'no-resume', {
      env: { FAKE_ACP_RESUMABLE: '0', FAKE_ACP_LOADABLE: '0' },
    })
    let noResumeExecId = ''
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'init no-resume',
        agentType: 'acp:no-resume',
        onResolved: (info) => {
          noResumeExecId = info.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'no-resume' })
    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'cannot resume',
          agentType: 'acp:no-resume',
          resume: noResumeExecId,
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_session_unresumable',
    )
  })

  test('cold resume falls back to session/load when session/resume fails and never loads an agent without load support', async () => {
    const { host, tmp } = await setupHost()
    const fallbackTrace = join(tmp, 'load-fallback.json')
    const resumeOnlyTrace = join(tmp, 'resume-only.json')
    await saveFakeAgent(host, 'resume-fails', {
      env: { FAKE_ACP_STATE_FILE: fallbackTrace, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1', FAKE_ACP_FAIL_RESUME: '1' },
    })
    await saveFakeAgent(host, 'resume-only-fails', {
      env: { FAKE_ACP_STATE_FILE: resumeOnlyTrace, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '0', FAKE_ACP_FAIL_RESUME: '1' },
    })

    const executionIds: Record<string, string> = {}
    for (const id of ['resume-fails', 'resume-only-fails']) {
      await host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: `init ${id}`,
          agentType: `acp:${id}`,
          onResolved: (info) => {
            executionIds[id] = info.executionId!
          },
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      )
      await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: id })
    }

    // Rejected session/resume on a resumable+loadable agent -> session/load fallback with replay filtered
    const reply = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'after failed resume',
        agentType: 'acp:resume-fails',
        resume: executionIds['resume-fails']!,
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(reply.includes('after failed resume') && !reply.includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'), reply)
    const coldStartRpcs = readTrace(fallbackTrace)
      .map((e) => e['event'])
      .filter((event) => event === 'session/resume' || event === 'session/load')
    assert.deepEqual(coldStartRpcs, ['session/resume', 'session/load'])

    // Rejected session/resume on a resume-only agent -> 409 acp_session_unresumable carrying the resume error, no session/load
    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'cannot resume',
          agentType: 'acp:resume-only-fails',
          resume: executionIds['resume-only-fails']!,
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'acp_session_unresumable' &&
        err.status === 409 &&
        err.message.includes('session expired'),
    )
    assert.equal(readTrace(resumeOnlyTrace).some((e) => e['event'] === 'session/load'), false)
  })

  test('request.schema returns parsed JS value with 1-shot corrective retry & request.gate executes once', async () => {
    const { host, gateCalls } = await setupHost()
    await saveFakeAgent(host, 'schema-retry', {
      env: { FAKE_ACP_SCHEMA_RETRY: '1' },
    })

    const gateResults: AgentGateResult[] = []
    const schema = {
      type: 'object',
      properties: { status: { type: 'string' }, count: { type: 'integer' } },
      required: ['status', 'count'],
      additionalProperties: false,
    }
    const result = await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'return structured json',
        agentType: 'acp:schema-retry',
        schema,
        gate: 'echo ok',
        onGateResult: (g) => gateResults.push(g),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )

    assert.deepEqual(result, { status: 'ok', count: 42 })
    assert.equal(gateCalls.length, 1)
    assert.equal(gateCalls[0]!.command, 'echo ok')
    assert.equal(gateResults.length, 1)
    assert.equal(gateResults[0]!.ok, true)
  })

  test('attachments forward images & UTF-8 text and reject unsupported images', async () => {
    const artifacts = new Map([
      ['art-img', { name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }],
      ['art-txt', { name: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from('hello artifact text', 'utf8') }],
    ])
    const { host } = await setupHost({ artifacts })
    await saveFakeAgent(host, 'img-ok', { env: { FAKE_ACP_IMAGES: '1' } })
    await saveFakeAgent(host, 'img-no', { env: { FAKE_ACP_IMAGES: '0' } })

    const res = (await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'check attachments',
        agentType: 'acp:img-ok',
        attachments: ['art-img', 'art-txt'],
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )) as string
    assert.ok(res.includes('images=1'))

    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'reject image',
          agentType: 'acp:img-no',
          attachments: ['art-img'],
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_attachment_unsupported',
    )
  })

  test('AbortSignal sends session/cancel and agy soft-error throws 502 acp_upstream_error', async () => {
    const { host, tmp } = await setupHost({ pluginOpts: { cancelDrainMs: 150 } })
    const traceFile = join(tmp, 'cancel-trace.json')
    await saveFakeAgent(host, 'hang', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_HANG_MS: '5000' },
    })

    const ac = new AbortController()
    const runPromise = host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'slow work',
        agentType: 'acp:hang',
        signal: ac.signal,
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/prompt'), { timeoutMs: 3000 })
    ac.abort()

    await assert.rejects(
      runPromise,
      (err: unknown) => err instanceof HelmxError && err.code === 'aborted',
    )
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/cancel'), { timeoutMs: 3000 })

    // agy soft error detection via --log-file
    const softLogPath = join(tmp, 'agy-soft-err.log')
    await saveFakeAgent(host, 'agy-err', {
      args: [FAKE_CLI_PATH, '--log-file', softLogPath],
      env: { FAKE_ACP_SOFT_ERROR: '1', FAKE_ACP_LOG_SECRET: 'rate limit exceeded on backend' },
    })
    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'trigger soft error',
          agentType: 'acp:agy-err',
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => {
        assert.ok(err instanceof HelmxError)
        assert.equal(err.code, 'acp_upstream_error')
        assert.equal(err.status, 502)
        assert.ok(err.message.includes('rate limit exceeded on backend'))
        return true
      },
    )
  })

  test('Phase 2 SwarmMemberDriverCapability: MCP HTTP injection, remote hubUrl guard, CAS, onSettled, cold-resume token rotation', async () => {
    const { host, tmp, issuedTokens } = await setupHost()
    const traceFile = join(tmp, 'swarm-trace.json')
    await saveFakeAgent(host, 'swarm-worker', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_RESUMABLE: '1' },
    })
    await saveFakeAgent(host, 'no-mcp-http', {
      env: { FAKE_ACP_MCP_HTTP: '0' },
    })

    const provided = host.consumeCapability<SwarmMemberDriverCapability>(SWARM_MEMBER_DRIVER_CAPABILITY_ID)
    assert.equal(provided.length, 1)
    const driver = provided[0]!.impl
    assert.equal(driver.supportsAgentType('acp:swarm-worker'), true)
    assert.equal(driver.supportsAgentType('native-profile'), false)
    assert.deepEqual(driver.resolveDefaultTarget?.('acp:swarm-worker'), { nodeId: 'local' })
    await saveFakeAgent(host, 'remote-swarm-worker', {
      defaultNodeId: 'remote-1',
      defaultCwd: '/srv/remote-repo',
      env: { FAKE_ACP_MCP_HTTP: '1' },
    })
    assert.deepEqual(driver.resolveDefaultTarget?.('acp:remote-swarm-worker'), {
      nodeId: 'remote-1',
      cwd: '/srv/remote-repo',
    })

    // Remote node without hubUrl -> 409 acp_remote_hub_url_unconfigured (never falls back to 127.0.0.1!)
    await assert.rejects(
      driver.spawn({
        groupId: 'grp-1',
        memberName: 'coder',
        agentType: 'acp:swarm-worker',
        parentConversationId: 1,
        nodeId: 'remote-1',
        cwd: tmp,
        principal: 'plugin:builtin:swarm:grp-1:coder',
        allowActions: ['builtin:swarm.board_read', 'builtin:swarm.board_post'],
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_remote_hub_url_unconfigured',
    )

    // Agent without mcpCapabilities.http -> 400 acp_mcp_http_unsupported
    await assert.rejects(
      driver.spawn({
        groupId: 'grp-1',
        memberName: 'coder',
        agentType: 'acp:no-mcp-http',
        parentConversationId: 1,
        nodeId: 'local',
        cwd: tmp,
        principal: 'plugin:builtin:swarm:grp-1:coder',
        allowActions: ['builtin:swarm.board_read'],
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_mcp_http_unsupported',
    )
    // Failed spawn must dispose its issued token immediately!
    assert.equal(issuedTokens[issuedTokens.length - 1]!.disposed, true)

    // Valid local spawn
    const spawned = await driver.spawn({
      groupId: 'grp-1',
      memberName: 'coder',
      agentType: 'acp:swarm-worker',
      parentConversationId: 1,
      nodeId: 'local',
      cwd: tmp,
      principal: 'plugin:builtin:swarm:grp-1:coder',
      allowActions: ['builtin:swarm.board_read', 'builtin:swarm.board_post'],
      systemSection: '<active_swarm_group>rules</active_swarm_group>',
    })

    const initialSnap = driver.getLiveSnapshot(spawned.executionId)
    assert.equal(initialSnap?.status, 'idle')
    assert.equal(initialSnap?.stateChangeSeq, 0)
    assert.equal(initialSnap?.completionSeq, 0)

    // Verify /api/mcp HTTP server with Bearer hxr~ token was injected in session/new
    const traceAfterSpawn = readTrace(traceFile)
    const newEvt = traceAfterSpawn.find((e) => e['event'] === 'session/new')!
    const mcpServers = newEvt['mcpServers'] as Array<Record<string, unknown>>
    assert.equal(mcpServers.length, 1)
    assert.equal(mcpServers[0]!['type'], 'http')
    assert.equal(mcpServers[0]!['url'], 'http://127.0.0.1:3202/api/mcp')
    const firstToken = issuedTokens[issuedTokens.length - 1]!.token

    // CAS mismatch on deliverInput -> 409 state_seq_conflict
    await assert.rejects(
      driver.deliverInput(spawned.executionId, 'stale', { requestId: 'req-0', expectedStateSeq: 99 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'state_seq_conflict',
    )

    // Deliver initial brief and await settled event
    const settledEvents: SwarmMemberDriverSettledEvent[] = []
    const unsub = driver.onSettled((ev) => settledEvents.push(ev))
    await driver.deliverInput(spawned.executionId, 'implement feature X', {
      requestId: 'req-1',
      expectedStateSeq: 0,
    })

    await waitFor(() => settledEvents.length === 1, { timeoutMs: 5000 })
    assert.equal(settledEvents[0]!.outcome, 'completed')
    assert.equal(settledEvents[0]!.completionSeq, 1)
    assert.equal(settledEvents[0]!.stateChangeSeq, 2)
    assert.ok(settledEvents[0]!.lastReplySummary.includes('active_swarm_group'))

    // switchModel updates model and increments stateChangeSeq
    const switched = await driver.switchModel(spawned.executionId, { model: 'fake-model-2', effort: 'high' })
    assert.equal(switched.model, 'fake-model-2')
    assert.equal(switched.thinkingLevel, 'high')
    const snapAfterSwitch = driver.getLiveSnapshot(spawned.executionId)!
    assert.equal(snapAfterSwitch.stateChangeSeq, 3)

    // Park idle process -> cold resume on next deliverInput MUST rotate a brand-new hxr~ token into session/resume.mcpServers,
    // and MUST NOT duplicate systemSection when envelope already embeds it!
    await host.invokeAction(ACP_PLUGIN_ID, 'park', {})
    await driver.deliverInput(
      spawned.executionId,
      '<active_swarm_group>rules</active_swarm_group>\n\nfollow-up after restart',
      {
        requestId: 'req-2',
        expectedStateSeq: snapAfterSwitch.stateChangeSeq,
      },
    )
    await waitFor(() => settledEvents.length === 2, { timeoutMs: 5000 })
    const sectionOccurrences = settledEvents[1]!.lastReplySummary.split('<active_swarm_group>rules</active_swarm_group>').length - 1
    assert.equal(sectionOccurrences, 1, `systemSection must not be duplicated when already embedded in envelope: ${settledEvents[1]!.lastReplySummary}`)
    const secondToken = issuedTokens[issuedTokens.length - 1]!.token
    assert.notEqual(secondToken, firstToken)
    const resumeEvt = readTrace(traceFile).find((e) => e['event'] === 'session/resume')!
    const resumedServers = resumeEvt['mcpServers'] as Array<{ headers: Array<{ value: string }> }>
    assert.equal(resumedServers[0]!.headers[0]!.value, `Bearer ${secondToken}`)

    // inspect returns rich trajectory
    const inspected = await driver.inspect(spawned.executionId)
    assert.equal(inspected.agentType, 'acp:swarm-worker')
    assert.equal(inspected.completionSeq, 2)
    assert.ok(inspected.toolCalls.length >= 1)

    unsub()
    await driver.dispose(spawned.executionId)
    assert.equal(driver.getLiveSnapshot(spawned.executionId), undefined)
    assert.equal(issuedTokens[issuedTokens.length - 1]!.disposed, true)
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

  test('defaultCwd: save validation, pre-worktree cross-node fill, explicit nodeId alignment, no cross-node leak, Option A precedence, restrictToCwd, probe cwd, and non-dirty update', async () => {
    const { host, tmp, pipes } = await setupHost({ strictRemoteCwd: true })
    const remoteRepoDir = join(tmp, 'remote-repo')
    const otherRepoDir = join(tmp, 'other-repo')
    const localPinnedDir = join(tmp, 'local-pinned')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(remoteRepoDir, { recursive: true })
    mkdirSync(otherRepoDir, { recursive: true })
    mkdirSync(localPinnedDir, { recursive: true })

    // 1. save rejects relative defaultCwd
    await assert.rejects(
      saveFakeAgent(host, 'bad-cwd', { defaultNodeId: 'remote-1', defaultCwd: './relative/repo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // 2. save remote agent WITH defaultCwd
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

    // 3. Cross-node spawn omitting both nodeId and cwd succeeds using defaultNodeId + defaultCwd (observed at priority 200)
    const resolved1: AgentExecutionInfo[] = []
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'cross-node default cwd',
        agentType: 'acp:code2-agy',
        onResolved: (info) => resolved1.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.deepEqual(observedAt200, { nodeId: 'remote-1', cwd: remoteRepoDir })
    assert.equal(resolved1[0]!.nodeId, 'remote-1')
    assert.equal(resolved1[0]!.effectiveCwd, remoteRepoDir)

    // 4. Updating defaultCwd while a warm idle process exists does NOT park it (non-dirty)
    const updatedRemote = (await saveFakeAgent(host, 'code2-agy', {
      defaultNodeId: 'remote-1',
      defaultCwd: otherRepoDir,
    })) as { agent: { defaultCwd?: string }; parkedProcesses: number }
    assert.equal(updatedRemote.agent.defaultCwd, otherRepoDir)
    assert.equal(updatedRemote.parkedProcesses, 0)

    // 5. Explicit nodeId === defaultNodeId without cwd STILL fills defaultCwd (no early-return bug)
    observedAt200 = {}
    const resolved2: AgentExecutionInfo[] = []
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'explicit matching nodeId',
        agentType: 'acp:code2-agy',
        nodeId: 'remote-1',
        onResolved: (info) => resolved2.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.deepEqual(observedAt200, { nodeId: 'remote-1', cwd: otherRepoDir })
    assert.equal(resolved2[0]!.effectiveCwd, otherRepoDir)

    // 6. Explicit request.cwd always overrides defaultCwd
    const resolved3: AgentExecutionInfo[] = []
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'explicit cwd override',
        agentType: 'acp:code2-agy',
        cwd: remoteRepoDir,
        onResolved: (info) => resolved3.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.equal(resolved3[0]!.effectiveCwd, remoteRepoDir)

    // 7. Explicit nodeId !== defaultNodeId NEVER leaks defaultCwd across nodes (400 validation_error, no Profile.cwd)
    await assert.rejects(
      host.runHookAround(
        'agent_spawn',
        {
          parentConversationId: 1,
          prompt: 'different remote node without cwd',
          agentType: 'acp:code2-agy',
          nodeId: 'remote-2',
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'validation_error' &&
        err.status === 400 &&
        !err.message.includes('Profile.cwd'),
    )

    // 8. Option A same-node precedence: local agent with defaultCwd wins over parentCwd when request.cwd omitted
    await saveFakeAgent(host, 'local-pinned', {
      defaultNodeId: 'local',
      defaultCwd: localPinnedDir,
    })
    const resolvedLocal: AgentExecutionInfo[] = []
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'local pinned default cwd',
        agentType: 'acp:local-pinned',
        onResolved: (info) => resolvedLocal.push(info),
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.equal(resolvedLocal[0]!.effectiveCwd, localPinnedDir)

    // 9. Clearing defaultCwd with empty string removes it cleanly
    const cleared = (await saveFakeAgent(host, 'local-pinned', {
      defaultNodeId: 'local',
      defaultCwd: '',
    })) as { agent: { defaultCwd?: string } }
    assert.equal(cleared.agent.defaultCwd, undefined)

    // 10. probe validates optional cwd and reuses existing defaultCwd on matching node
    await assert.rejects(
      host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy', cwd: './bad' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    const beforeProbeCalls = pipes.openedInputs.length
    const probeRes = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy' })) as { ok: boolean }
    assert.equal(probeRes.ok, true)
    assert.equal(pipes.openedInputs[beforeProbeCalls]!.input.cwd, otherRepoDir)

    // 11. Profile.restrictToCwd blocks defaultCwd outside parent workspace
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
          prompt: 'should be blocked by restrictToCwd',
          agentType: 'acp:escaped-local',
        } satisfies AgentSpawnRequest,
        async () => 'fallback',
      ),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
    )
  })

  test('subagent MCP: injects hxr~ token for default assistant, enforces Plan Mode + warm-resume rotation, and gracefully skips unsupported HTTP MCP', async () => {
    let planMode = false
    const { host, tmp, issuedTokens } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant' },
      isPlanMode: () => planMode,
    })
    const traceFile = join(tmp, 'sub-mcp-trace.json')
    await saveFakeAgent(host, 'sub-mcp', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_RESUMABLE: '1' },
    })
    await saveFakeAgent(host, 'sub-no-http', {
      env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '0' },
    })

    // 1. Default assistant (skills: undefined) receives /api/mcp with builtin:notes.* (excluding builtin:workflow.run)
    let execId = ''
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'turn 1 with mcp',
        agentType: 'acp:sub-mcp',
        onResolved: (info) => {
          execId = info.executionId!
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.equal(issuedTokens.length, 1)
    assert.equal(issuedTokens[0]!.disposed, false)
    assert.deepEqual(issuedTokens[0]!.allowActions, ['builtin:notes.create_note', 'builtin:notes.list_vaults'])
    const newEvt = readTrace(traceFile).find((e) => e['event'] === 'session/new')!
    assert.equal((newEvt['mcpServers'] as unknown[]).length, 1)

    // 2. Parent enters Plan Mode -> warm resume detects allowActions shrinkage, disposes old token, rotates via session/resume with read-only allowActions
    planMode = true
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'turn 2 in plan mode',
        agentType: 'acp:sub-mcp',
        resume: execId,
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.equal(issuedTokens.length, 2)
    assert.equal(issuedTokens[0]!.disposed, true, 'old write-capable token must be disposed on Plan Mode rotation')
    assert.equal(issuedTokens[1]!.disposed, false)
    assert.deepEqual(issuedTokens[1]!.allowActions, ['builtin:notes.list_vaults'])
    const resumeEvt = readTrace(traceFile).find((e) => e['event'] === 'session/resume')!
    assert.equal((resumeEvt['mcpServers'] as unknown[]).length, 1)

    // 3. Park disposes active subagent token
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'sub-mcp' })
    assert.equal(issuedTokens[1]!.disposed, true)

    // 4. Agent with mcpCapabilities.http: false gracefully runs with mcpServers: [] and immediately disposes minted token
    await host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'run without http mcp',
        agentType: 'acp:sub-no-http',
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )
    assert.equal(issuedTokens.length, 3)
    assert.equal(issuedTokens[2]!.disposed, true, 'unused token must be disposed when agent lacks mcpCapabilities.http')
  })

  test('slot open failures dispose the minted hxr~ token and release the capacity reservation: initialize rejected, secret store down, 429, cold resume without persisted session', async () => {
    const { host, tmp, issuedTokens, secretFailures, kvStore } = await setupHost({
      parentProfile: { id: 'assistant', name: 'Assistant' },
    })
    const traceFile = join(tmp, 'open-failure.json')
    // maxConcurrentSessions: 1 turns a leaked `openingByAgent` reservation into a 429 on the retry below
    const env = { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1' }
    const spawn = (prompt: string, extra?: Partial<AgentSpawnRequest>) =>
      host.runHookAround(
        'agent_spawn',
        { parentConversationId: 1, prompt, agentType: 'acp:open-fail', ...extra } satisfies AgentSpawnRequest,
        async () => 'fallback',
      )
    const latestToken = () => issuedTokens[issuedTokens.length - 1]!

    // 1. initialize rejected -> 502 acp_rpc_error, token disposed, no session opened
    await saveFakeAgent(host, 'open-fail', { env: { ...env, FAKE_ACP_FAIL_INIT: '1' }, maxConcurrentSessions: 1 })
    await assert.rejects(
      spawn('init rejected'),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_rpc_error' && err.status === 502,
    )
    assert.equal(issuedTokens.length, 1)
    assert.equal(latestToken().disposed, true, 'minted token must be disposed when initialize is rejected')
    assert.equal(readTrace(traceFile).some((e) => e['event'] === 'session/new'), false)

    // 2. Secret store failure before launch -> token disposed, reservation released
    await saveFakeAgent(host, 'open-fail', { env, maxConcurrentSessions: 1, secretEnv: { API_KEY: 'sk-fail' } })
    secretFailures.add('env:open-fail:API_KEY')
    await assert.rejects(spawn('secrets down'), (err: unknown) => err instanceof HelmxError && err.code === 'internal')
    assert.equal(issuedTokens.length, 2)
    assert.equal(latestToken().disposed, true, 'minted token must be disposed when secrets cannot be loaded')
    secretFailures.clear()

    // Both failures released their reservation: with maxConcurrentSessions: 1 the next open still succeeds
    assert.ok(((await spawn('retry after failures')) as string).includes('retry after failures'))
    assert.equal(latestToken().disposed, false)

    // 3. Capacity exhausted (429 before any launch) -> token disposed while the busy slot keeps its own
    await saveFakeAgent(host, 'open-fail', { env: { ...env, FAKE_ACP_HANG_MS: '400' }, maxConcurrentSessions: 1 })
    const occupying = spawn('occupy the only slot')
    await waitFor(
      () => readTrace(traceFile).some((e) => e['event'] === 'session/prompt' && e['promptText'] === 'occupy the only slot'),
      { timeoutMs: 5000 },
    )
    const busyToken = latestToken()
    await assert.rejects(
      spawn('over capacity'),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_capacity_exhausted' && err.status === 429,
    )
    assert.equal(latestToken().disposed, true, 'minted token must be disposed when capacity rejects the open')
    assert.equal(busyToken.disposed, false)
    await occupying

    // 4. Cold resume of a record without a persisted acpSessionId -> 409 before any capacity check, token disposed
    kvStore.put(
      ACP_PLUGIN_ID,
      ACP_EXECUTIONS_KV,
      'acp_no_session',
      JSON.stringify({
        executionId: 'acp_no_session',
        agentId: 'open-fail',
        parentConversationId: 1,
        nodeId: 'local',
        cwd: tmp,
        model: 'fake-model-1',
        status: 'completed',
        toolCalls: [],
        outputPreview: '',
        createdAt: 1,
        updatedAt: Date.now(),
      } satisfies AcpExecutionRecord),
    )
    await assert.rejects(
      spawn('resume without session', { resume: 'acp_no_session' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_session_unresumable' && err.status === 409,
    )
    assert.equal(latestToken().disposed, true, 'minted token must be disposed when the record has no persisted session')
  })

  test('inspect: reads live in-flight trajectory with secret redaction, exposes thinkingLevel and redacted lastError on failure', async () => {
    const { host, tmp } = await setupHost()
    const gateFile = join(tmp, 'live-inspect-gate.txt')
    const secretVal = 'sk-live-secret-99887766'
    await saveFakeAgent(host, 'live-inspect', {
      env: { FAKE_ACP_LIVE_GATE_FILE: gateFile },
      secretEnv: { MY_SECRET_KEY: secretVal },
    })

    let execId = ''
    let settled = false
    const spawnPromise = host.runHookAround(
      'agent_spawn',
      {
        parentConversationId: 1,
        prompt: 'run live streaming turn',
        agentType: 'acp:live-inspect',
        effort: 'high',
        onResolved: (info) => {
          execId = info.executionId ?? ''
        },
      } satisfies AgentSpawnRequest,
      async () => 'fallback',
    )

    try {
      // Wait until executionId is resolved and live updates have arrived in slot.liveRecord
      await waitFor(async () => {
        if (!execId) return false
        try {
          const snap = (await host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: execId })) as Record<string, unknown>
          return (
            snap['status'] === 'running' &&
            Array.isArray(snap['toolCalls']) &&
            (snap['toolCalls'] as unknown[]).length > 0 &&
            typeof snap['outputPreview'] === 'string' &&
            (snap['outputPreview'] as string).includes('Partial answer')
          )
        } catch {
          return false
        }
      }, { timeoutMs: 5000 })

      const liveSnap = (await host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: execId })) as Record<string, unknown>
      assert.equal(liveSnap['status'], 'running')
      assert.equal(liveSnap['thinkingLevel'], 'high')
      const liveJson = JSON.stringify(liveSnap)
      assert.equal(liveJson.includes(secretVal), false, `live inspect must redact secrets: ${liveJson}`)
      assert.ok(String(liveSnap['thoughtSummary'] ?? '').includes('Live thinking'))
      assert.ok(String(liveSnap['thoughtSummary'] ?? '').includes('[REDACTED]'))
      assert.ok(String(liveSnap['outputPreview'] ?? '').includes('[REDACTED]'))
      const liveTool = (liveSnap['toolCalls'] as Array<Record<string, unknown>>)[0]!
      assert.equal(liveTool['toolCallId'], 'tc_live_1')
      assert.equal(liveTool['status'], 'running')
      assert.ok(String(liveTool['inputPreview'] ?? '').includes('src/index.ts'))
      assert.ok(String(liveTool['inputPreview'] ?? '').includes('[REDACTED]'))

      // Release gate with failure and verify lastError is persisted, exposed, and redacted
      writeFileSync(gateFile, 'FAIL', 'utf8')
      settled = true
      await assert.rejects(spawnPromise)

      const failedSnap = (await host.invokeAction(ACP_PLUGIN_ID, 'inspect', { executionId: execId })) as Record<string, unknown>
      assert.equal(failedSnap['thinkingLevel'], 'high')
      assert.ok(typeof failedSnap['lastError'] === 'string' && failedSnap['lastError'].includes('Upstream boom'))
      assert.ok(String(failedSnap['lastError']).includes('[REDACTED]'))
      assert.equal(JSON.stringify(failedSnap).includes(secretVal), false, 'failed inspect must redact secrets')
    } finally {
      if (!settled) {
        writeFileSync(gateFile, 'FAIL', 'utf8')
        await spawnPromise.catch(() => {})
      }
    }
  })

  test('lazy on-demand auth: skips authenticate when logged in and prioritizes API key over chatgpt on -32000', async () => {
    const { host, tmp } = await setupHost()

    // 1. Pre-authenticated codex-like server advertises [chatgpt, codex-api-key] -> probe skips authenticate completely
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
    assert.equal(
      readTrace(loggedInTrace).filter((e) => e['event'] === 'authenticate').length,
      0,
      'pre-authenticated agent must not invoke authenticate eagerly',
    )

    // 2. Unauthenticated codex-like server rejects session/new with -32000 -> authenticates with codex-api-key FIRST (never chatgpt)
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
})
