/**
 * Runtime tests for `builtin:acp` provider, `priority: 250` model-inheritance target alignment,
 * `probe`, MCP `hxr~` token lifecycle, `MODEL_MCP_READINESS_CAPABILITY_ID`, cancellable FIFO
 * capacity queue, idle slot park on archive, slot failure cleanup, effort routing, and live trace redaction.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'vitest'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  type AgentSpawnRequest,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalAgentContextInput,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
  MODEL_MCP_READINESS_CAPABILITY_ID,
  type ExternalMcpExtraActionsCapability,
  type ModelMcpReadinessCapability,
} from '../src/contracts.js'
import { ACP_PLUGIN_ID } from '../src/acp.js'
import { assertRejectsCode, makeConversationSummary, waitFor } from './helpers/plugin-test-env.js'
import {
  FAKE_ACP_CLI_PATH,
  assistantTextOf,
  createAcpHostHarness,
  readAcpTrace as readTrace,
  type AcpHostHarnessOptions,
  type SaveFakeAcpAgentInput,
} from './helpers/acp-test-harness.js'

const DEFAULT_TWO_MODELS = [
  { id: 'fake-model-1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
  { id: 'fake-model-2', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
]

describe('builtin:acp provider runtime, priority:250 inheritance, MCP readiness & FIFO queue', () => {
  async function setupHost(t: TestContext, overrides?: Omit<AcpHostHarnessOptions, 'isReadOnly'> & { isPlanMode?: () => boolean }) {
    const h = await createAcpHostHarness({ prefix: 'acp-runtime-', ...overrides, t, isReadOnly: overrides?.isPlanMode })
    const save = (id: string, extra?: Omit<SaveFakeAcpAgentInput, 'id'>) =>
      h.saveAgent({
        id,
        selectedModels: extra?.selectedModels ?? DEFAULT_TWO_MODELS,
        ...(extra?.selectedModels === undefined ? { defaultModelId: 'fake-model-1', defaultThinkingLevel: 'medium' } : {}),
        ...extra,
      })
    return { ...h, save }
  }

  test('priority 250 resolves full model inheritance chain (explicit, Profile, fork, global default, tier/*) and enforces restrictToCwd', async (t) => {
    const { host, tmp, save } = await setupHost(t, {
      defaultModel: 'tier/coding',
      modelTiers: [{ id: 'coding', model: 'acp/remote-agy/fake-model-1', available: true }],
      extraProfiles: [{ id: 'coder', name: 'Coder', model: 'acp/profile-agy/fake-model-1' }],
    })
    const remoteRepo = join(tmp, 'remote-repo')
    const profileRepo = join(tmp, 'profile-repo')
    mkdirSync(remoteRepo, { recursive: true })
    mkdirSync(profileRepo, { recursive: true })
    await save('remote-agy', { defaultNodeId: 'remote-1', defaultCwd: remoteRepo })
    await save('profile-agy', { defaultNodeId: 'remote-1', defaultCwd: profileRepo })

    const observedAt200: Array<{ nodeId?: string; cwd?: string }> = []
    await host.register({
      id: 'test:worktree-observer',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(async (req, next) => { observedAt200.push({ nodeId: req.nodeId, cwd: req.cwd }); return next(req) }, { priority: 200 })
      },
    })

    await host.runHookAround('agent_spawn', { parentConversationId: 1, prompt: 'via global tier' } satisfies AgentSpawnRequest, async () => 'ok')
    assert.deepEqual(observedAt200[0], { nodeId: 'remote-1', cwd: remoteRepo })

    await host.runHookAround('agent_spawn', { parentConversationId: 1, agentType: 'coder', prompt: 'via profile' } satisfies AgentSpawnRequest, async () => 'ok')
    assert.deepEqual(observedAt200[1], { nodeId: 'remote-1', cwd: profileRepo })

    const restricted = await setupHost(t, { restrictToNode: 'local' })
    await restricted.save('remote-only', { defaultNodeId: 'remote-1' })
    await assertRejectsCode(
      () => restricted.host.runHookAround('agent_spawn', { parentConversationId: 1, prompt: 'blocked', model: 'acp/remote-only/fake-model-1' } satisfies AgentSpawnRequest, async () => 'ok'),
      'path_outside_workspace',
    )
  })

  test('同一 agent 和会话 ID 的 ACP 进程池独立挂载 MCP，停用一端不回收另一端的热进程', async t => {
    const first = async (localHubUrl: string) => {
      const env = await setupHost(t, { localHubUrl, parentProfile: { id: 'assistant', name: 'Assistant' } })
      const trace = join(env.tmp, 'trace.json')
      await env.save('shared', { env: { FAKE_ACP_STATE_FILE: trace } })
      const message = await env.runProviderTurn({ conversationId: 1, agentId: 'shared', prompt: 'first' })
      assert.equal(message.stopReason, 'stop')
      const servers = readTrace(trace).find(e => e.event === 'session/new')?.mcpServers as Array<{ url: string }>
      assert.deepEqual(servers.map(s => s.url), localHubUrl ? [`${localHubUrl}/api/mcp`] : [])
      const pid = assistantTextOf(message).match(/pid=(\d+)/)?.[1]
      assert.ok(pid)
      return { ...env, message, pid }
    }
    const [a, b] = await Promise.all([first('http://127.0.0.1:45201'), first('http://127.0.0.1:45202')])
    assert.notEqual(a.tmp, b.tmp)
    assert.notEqual(a.pid, b.pid)
    await a.host.disable(ACP_PLUGIN_ID)
    assert.deepEqual([a.issuedTokens[0]?.disposed, b.issuedTokens[0]?.disposed], [true, false])
    const next = await b.runProviderTurn({ conversationId: 1, agentId: 'shared', prompt: 'again',
      history: [{ role: 'user', content: 'first', timestamp: 1 }, b.message] })
    assert.ok(assistantTextOf(next).includes(`pid=${b.pid}`) && assistantTextOf(next).includes('turn=2'))
    const missing = await first('')
    assert.equal(missing.getRuntime(1)?.mcpStatus, 'hub_url_missing')
    assert.equal(missing.issuedTokens.length, 0)
  })

  test('warm reuse, park, cold session/resume & session/load fallback (replay filtered) + model/thinking re-apply', async (t) => {
    const { host, tmp, save, runProviderTurn } = await setupHost(t)
    const traceFile = join(tmp, 'trace.json')
    await save('fake', { env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1' } })

    const u1: Message = { role: 'user', content: 'first turn', timestamp: 1 }
    const m1 = await runProviderTurn({ conversationId: 1, agentId: 'fake', modelId: 'fake-model-1', reasoning: 'low', prompt: 'first turn' })
    assert.equal(m1.stopReason, 'stop')
    const t1 = assistantTextOf(m1)
    assert.ok(t1.includes('turn=1') && t1.includes('model=fake-model-1') && t1.includes('thinking=low'))
    assert.equal(m1.usage.totalTokens, 180)
    const pid1 = t1.match(/pid=(\d+)/)![1]

    const m2 = await runProviderTurn({ conversationId: 1, agentId: 'fake', modelId: 'fake-model-2', reasoning: 'high', history: [u1, m1], prompt: 'second warm turn' })
    assert.equal(m2.stopReason, 'stop')
    const t2 = assistantTextOf(m2)
    assert.ok(t2.includes(`pid=${pid1}`) && t2.includes('turn=2') && t2.includes('model=fake-model-2') && t2.includes('thinking=high'))

    const parkRes = (await host.invokeAction(ACP_PLUGIN_ID, 'park', {})) as { parkedProcesses: number; busySkipped: number }
    assert.deepEqual(parkRes, { parkedProcesses: 1, busySkipped: 0 })

    const u2: Message = { role: 'user', content: 'second warm turn', timestamp: 2 }
    const m3 = await runProviderTurn({ conversationId: 1, agentId: 'fake', modelId: 'fake-model-2', reasoning: 'high', history: [u1, m1, u2, m2], prompt: 'third cold resume turn' })
    assert.equal(m3.stopReason, 'stop')
    const t3 = assistantTextOf(m3)
    assert.notEqual(t3.match(/pid=(\d+)/)![1], pid1)
    assert.ok(t3.includes('model=fake-model-2') && t3.includes('thinking=high'))
    assert.ok(readTrace(traceFile).some((e) => e['event'] === 'session/resume'))

    // session/resume failure falls back to session/load with historical replay filtered
    const fallbackTrace = join(tmp, 'load-fallback.json')
    await save('resume-fails', { env: { FAKE_ACP_STATE_FILE: fallbackTrace, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1', FAKE_ACP_FAIL_RESUME: '1' } })
    const lm1 = await runProviderTurn({ conversationId: 2, agentId: 'resume-fails', prompt: 'init load' })
    assert.equal(lm1.stopReason, 'stop')
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'resume-fails' })

    const lm2 = await runProviderTurn({ conversationId: 2, agentId: 'resume-fails', history: [{ role: 'user', content: 'init load', timestamp: 1 }, lm1], prompt: 'after failed resume' })
    assert.equal(lm2.stopReason, 'stop')
    const lt2 = assistantTextOf(lm2)
    assert.ok(lt2.includes('after failed resume') && !lt2.includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'))
    assert.deepEqual(
      readTrace(fallbackTrace).map((e) => e['event']).filter((ev) => ev === 'session/resume' || ev === 'session/load'),
      ['session/resume', 'session/load'],
    )
  })

  test('image blocks forward/degrade, AbortSignal sends session/cancel, and agy soft-error settles error with redacted log tail', async (t) => {
    const { tmp, save, runProviderTurn } = await setupHost(t, { pluginOpts: { cancelDrainMs: 150 } })
    const imagePrompt = [
      { type: 'text' as const, text: 'check image' },
      { type: 'image' as const, data: Buffer.from([137, 80, 78, 71]).toString('base64'), mimeType: 'image/png' },
    ]
    for (const [agentId, conversationId, imageCount] of [['img-ok', 1, '1'], ['img-no', 2, '0']] as const) {
      await save(agentId, { env: { FAKE_ACP_IMAGES: imageCount } })
      const result = await runProviderTurn({ conversationId, agentId, prompt: imagePrompt })
      assert.equal(result.stopReason, 'stop')
      assert.ok(assistantTextOf(result).includes(`images=${imageCount}`), agentId)
    }

    const traceFile = join(tmp, 'cancel-trace.json')
    await save('hang', { env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_HANG_MS: '5000' } })
    const ac = new AbortController()
    const turnPromise = runProviderTurn({ conversationId: 3, agentId: 'hang', prompt: 'slow work', signal: ac.signal })
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/prompt'), { timeoutMs: 3000 })
    ac.abort()
    assert.equal((await turnPromise).stopReason, 'aborted')
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/cancel'), { timeoutMs: 3000 })

    const softLogPath = join(tmp, 'agy-soft-err.log')
    await save('agy-err', { args: [FAKE_ACP_CLI_PATH, '--log-file', softLogPath], env: { FAKE_ACP_SOFT_ERROR: '1', FAKE_ACP_LOG_SECRET: 'custom upstream fault detail' } })
    const softErrMsg = await runProviderTurn({ conversationId: 4, agentId: 'agy-err', prompt: 'trigger soft error' })
    assert.equal(softErrMsg.stopReason, 'error')
    assert.ok(softErrMsg.errorMessage?.includes('acp_upstream_error') && softErrMsg.errorMessage?.includes('custom upstream fault detail'))
  })

  test('MODEL_MCP_READINESS_CAPABILITY_ID validates acp/* & tier/* models, supportsMcpHttp, and remote hubUrl', async (t) => {
    const { host, save } = await setupHost(t, {
      modelTiers: [
        { id: 'coding', model: 'acp/no-mcp-http/fake-model-1', available: true },
        { id: 'chat', model: 'faux/faux-1', available: true },
        { id: 'acp-ok', model: 'acp/mcp-ok/fake-model-1', available: true },
      ],
    })
    await save('mcp-ok', { env: { FAKE_ACP_MCP_HTTP: '1' } })
    await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'mcp-ok' })
    await save('no-mcp-http', { env: { FAKE_ACP_MCP_HTTP: '0' } })
    await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'no-mcp-http' })
    await save('disabled-agent', { enabled: false, selectedModels: [{ id: 'fake-model-1' }] })

    const provided = host.consumeCapability<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID)
    assert.equal(provided.length, 1)
    const readiness = provided[0]!.impl

    for (const okReq of [
      { modelRef: 'faux/faux-1', nodeId: 'remote-1' },
      { modelRef: 'tier/chat', nodeId: 'remote-1' },
      { modelRef: 'acp/mcp-ok/fake-model-1', nodeId: 'local' },
      { modelRef: 'tier/acp-ok', nodeId: 'local' },
    ]) {
      await readiness.assertConversationMcpReady(okReq)
    }

    for (const [modelRef, nodeId, code, status] of [
      ['acp/ghost/m1', 'local', 'acp_agent_not_found', 404],
      ['acp/disabled-agent/fake-model-1', 'local', 'acp_agent_disabled', 409],
      ['acp/no-mcp-http/fake-model-1', 'local', 'acp_mcp_http_unsupported', 409],
      ['tier/coding', 'local', 'acp_mcp_http_unsupported', 409],
      ['acp/mcp-ok/fake-model-1', 'remote-1', 'acp_remote_hub_url_missing', 409],
      ['tier/acp-ok', 'remote-1', 'acp_remote_hub_url_missing', 409],
    ] as const) {
      await assertRejectsCode(async () => { await readiness.assertConversationMcpReady({ modelRef, nodeId }) }, code, status)
    }

    const withRemoteHub = await setupHost(t, { remoteHubUrl: 'https://hub.example.test' })
    await withRemoteHub.save('mcp-remote-ok', { env: { FAKE_ACP_MCP_HTTP: '1' } })
    await withRemoteHub.host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'mcp-remote-ok' })
    const remoteReadiness = withRemoteHub.host.consumeCapability<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID)[0]!.impl
    await remoteReadiness.assertConversationMcpReady({ modelRef: 'acp/mcp-remote-ok/fake-model-1', nodeId: 'remote-1' })
  })

  test('cancellable FIFO capacity waiter queue serves concurrent async/child conversations in order, cancels on abort, and parks idle slots on archive', async (t) => {
    const { host, tmp, issuedTokens, emitHostEvent, save, runProviderTurn, getRuntime } = await setupHost(t, {
      parentProfile: { id: 'assistant', name: 'Assistant' },
    })
    const traceFile = join(tmp, 'fifo-trace.json')
    const gateFile = join(tmp, 'fifo-gate.txt')
    await save('fifo-agent', { maxConcurrentSessions: 1, env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_LIVE_GATE_FILE: gateFile } })

    const turn1 = runProviderTurn({ conversationId: 1, agentId: 'fifo-agent', prompt: 'first-in-slot' })
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/prompt' && e['promptText'] === 'first-in-slot'), { timeoutMs: 5000 })

    const completionOrder: number[] = []
    const turn2 = runProviderTurn({ conversationId: 2, parentConversationId: 1, agentId: 'fifo-agent', prompt: 'fifo-waiter-2' }).then((m) => { completionOrder.push(2); return m })
    await new Promise((r) => setTimeout(r, 20))
    const abortCtrl4 = new AbortController()
    const turn4 = runProviderTurn({ conversationId: 4, parentConversationId: 1, agentId: 'fifo-agent', prompt: 'fifo-aborted-4', signal: abortCtrl4.signal })
    await new Promise((r) => setTimeout(r, 20))
    const turn3 = runProviderTurn({ conversationId: 3, parentConversationId: 1, agentId: 'fifo-agent', prompt: 'fifo-waiter-3' }).then((m) => { completionOrder.push(3); return m })
    await new Promise((r) => setTimeout(r, 20))

    abortCtrl4.abort()
    assert.equal((await turn4).stopReason, 'aborted')

    writeFileSync(gateFile, 'OK', 'utf8')
    const [msg1, msg2, msg3] = await Promise.all([turn1, turn2, turn3])
    assert.deepEqual([msg1.stopReason, msg2.stopReason, msg3.stopReason], ['stop', 'stop', 'stop'])
    assert.deepEqual(completionOrder, [2, 3])
    assert.deepEqual(readTrace(traceFile).filter((e) => e['event'] === 'session/prompt').map((e) => e['promptText']), ['first-in-slot', 'fifo-waiter-2', 'fifo-waiter-3'])

    // Generic EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID loss parks idle slot & revokes hxr~ token
    let extraActive = true
    await host.register({
      id: 'test:extra-mcp-actions',
      definePlugin(ctx) {
        ctx.provide<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, {
          resolveExtraActions: ({ conversationId }) => (extraActive && conversationId === 30 ? ['builtin:notes.list_vaults'] : []),
        })
      },
    })
    await save('archive-agent', { env: { FAKE_ACP_MCP_HTTP: '1' } })
    const tokensBefore = issuedTokens.length
    assert.equal((await runProviderTurn({ conversationId: 30, parentConversationId: 1, agentId: 'archive-agent', prompt: 'active extra mcp worker' })).stopReason, 'stop')
    assert.equal(issuedTokens.length, tokensBefore + 1)
    const workerToken = issuedTokens.at(-1)!
    assert.equal(workerToken.disposed, false)

    await emitHostEvent('conversation.upsert', { type: 'conversation.upsert', conversation: makeConversationSummary({ id: 30, completionSeq: 1, tags: ['swarm-worker'] }) })
    assert.equal(workerToken.disposed, false)

    extraActive = false
    await emitHostEvent('conversation.upsert', { type: 'conversation.upsert', conversation: makeConversationSummary({ id: 30, completionSeq: 1, tags: [] }) })
    assert.equal(workerToken.disposed, true)
    assert.equal(getRuntime(30)?.processState, 'standby')
  })

  test('probe auth flows: _meta.modelState on-demand auth, honest helmx clientInfo, and headless API key priority over chatgpt', async (t) => {
    const { host, tmp } = await setupHost(t)
    for (const [name, env, expectedAuth] of [
      ['auth-grok', { FAKE_ACP_AUTH: '1', FAKE_ACP_GROK_META: '1' }, true],
      ['noauth', { FAKE_ACP_AUTH: '0' }, false],
      ['codex-in', { FAKE_ACP_CODEX_AUTH: '1', FAKE_ACP_ALREADY_AUTH: '1' }, false],
      ['codex-out', { FAKE_ACP_CODEX_AUTH: '1', FAKE_ACP_ALREADY_AUTH: '0' }, true],
    ] as const) {
      const trace = join(tmp, `${name}.json`)
      const result = await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
        nodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_STATE_FILE: trace, ...env },
      }) as { ok: boolean; agentVersion?: string }
      const events = readTrace(trace)
      const auths = events.filter(e => e['event'] === 'authenticate')
      assert.equal(result.ok, true, name)
      assert.equal(auths.length, Number(expectedAuth), name)
      if (name === 'codex-out') assert.equal((auths[0]!['params'] as Record<string, unknown>)['methodId'], 'codex-api-key')
      if (name === 'auth-grok') {
        assert.equal(result.agentVersion, '1.2.3')
        assert.equal((events.find(e => e['event'] === 'initialize')!['clientInfo'] as Record<string, unknown>)['name'], 'helmx')
      }
    }
  })

  test('defaultCwd: save validation, pre-worktree cross-node fill, explicit nodeId alignment, no cross-node leak, restrictToCwd, probe cwd, and non-dirty update', async (t) => {
    const { host, tmp, pipes, save } = await setupHost(t, { strictRemoteCwd: true })
    const [remoteRepoDir, otherRepoDir, localPinnedDir] = ['remote-repo', 'other-repo', 'local-pinned'].map((d) => {
      const p = join(tmp, d); mkdirSync(p, { recursive: true }); return p
    }) as [string, string, string]

    await assertRejectsCode(() => save('bad-cwd', { defaultNodeId: 'remote-1', defaultCwd: './relative/repo' }), 'validation_error', 400)
    const saved = (await save('code2-agy', { defaultNodeId: 'remote-1', defaultCwd: remoteRepoDir })) as { agent: { defaultCwd?: string } }
    assert.equal(saved.agent.defaultCwd, remoteRepoDir)

    let observedAt200: { nodeId?: string; cwd?: string } = {}
    await host.register({
      id: 'test:worktree-cwd-observer',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(async (req, next) => { observedAt200 = { nodeId: req.nodeId, cwd: req.cwd }; return next(req) }, { priority: 200 })
      },
    })

    const spawnCheck = async (req: AgentSpawnRequest, expected: { nodeId?: string; cwd?: string }) => {
      observedAt200 = {}
      await host.runHookAround('agent_spawn', req, async () => 'ok')
      assert.deepEqual(observedAt200, expected)
    }
    await spawnCheck({ parentConversationId: 1, prompt: 'cross-node', model: 'acp/code2-agy/fake-model-1' }, { nodeId: 'remote-1', cwd: remoteRepoDir })

    const updated = (await save('code2-agy', { defaultNodeId: 'remote-1', defaultCwd: otherRepoDir })) as { agent: { defaultCwd?: string }; parkedProcesses: number }
    assert.equal(updated.agent.defaultCwd, otherRepoDir)
    assert.equal(updated.parkedProcesses, 0)

    await spawnCheck({ parentConversationId: 1, prompt: 'matching node', model: 'acp/code2-agy/fake-model-1', nodeId: 'remote-1' }, { nodeId: 'remote-1', cwd: otherRepoDir })
    await spawnCheck({ parentConversationId: 1, prompt: 'different node', model: 'acp/code2-agy/fake-model-1', nodeId: 'remote-2' }, { nodeId: 'remote-2', cwd: undefined })

    await assertRejectsCode(() => host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy', cwd: './bad' }), 'validation_error', 400)
    const beforeCalls = pipes.openedInputs.length
    assert.equal(((await host.invokeAction(ACP_PLUGIN_ID, 'probe', { id: 'code2-agy' })) as { ok: boolean }).ok, true)
    assert.equal(pipes.openedInputs[beforeCalls]!.input.cwd, otherRepoDir)

    const restricted = await setupHost(t, { restrictToCwd: join(tmp, 'sandbox-only') })
    await restricted.save('escaped-local', { defaultNodeId: 'local', defaultCwd: localPinnedDir })
    await assertRejectsCode(
      () => restricted.host.runHookAround('agent_spawn', { parentConversationId: 1, prompt: 'blocked', model: 'acp/escaped-local/fake-model-1' } satisfies AgentSpawnRequest, async () => 'ok'),
      'path_outside_workspace', 403,
    )
  })

  test('conversation MCP: Plan Mode warm survival, Profile skills rebuild notice, honest mcpStatus, park revoke, and cold-resume plan exit', async (t) => {
    let planMode = false
    const { host, tmp, issuedTokens, profileMap, emittedEvents, save, runProviderTurn, getRuntime } = await setupHost(t, {
      parentProfile: { id: 'assistant', name: 'Assistant' },
      isPlanMode: () => planMode,
    })
    const traceFile = join(tmp, 'sub-mcp-trace.json')
    await save('sub-mcp', { env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_RESUMABLE: '1', FAKE_ACP_MODES: '1' } })
    await save('sub-no-http', { env: { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '0' } })

    const m1 = await runProviderTurn({ conversationId: 1, agentId: 'sub-mcp', prompt: 'turn 1 with mcp' })
    assert.equal(m1.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1)
    assert.equal(issuedTokens[0]!.disposed, false)
    assert.equal(getRuntime(1)?.mcpStatus, 'mounted')
    assert.equal(getRuntime(1)?.processState, 'warm')

    planMode = true
    const hist: Message[] = [{ role: 'user', content: 'turn 1 with mcp', timestamp: 1 }, m1]
    const m2 = await runProviderTurn({ conversationId: 1, agentId: 'sub-mcp', history: hist, prompt: 'turn 2 in plan mode' })
    assert.equal(m2.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1)

    planMode = false
    hist.push({ role: 'user', content: 'turn 2 in plan mode', timestamp: 2 }, m2)
    const m3 = await runProviderTurn({ conversationId: 1, agentId: 'sub-mcp', history: hist, prompt: 'turn 3 back to normal' })
    assert.equal(m3.stopReason, 'stop')
    assert.equal(issuedTokens.length, 1)

    const evs = readTrace(traceFile)
    assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1)
    assert.deepEqual(evs.filter((e) => e['event'] === 'session/set_mode').map((e) => e['modeId']), ['plan', 'code'])
    const prompts = evs.filter((e) => e['event'] === 'session/prompt')
    assert.equal(prompts.length, 3)
    assert.equal(prompts[0]!['sessionId'], prompts[1]!['sessionId'])
    assert.equal(prompts[1]!['sessionId'], prompts[2]!['sessionId'])
    assert.ok(String(prompts[1]!['promptText']).includes('<read_only_mode>'))
    assert.equal(String(prompts[2]!['promptText']).includes('<read_only_mode>'), false)

    // Profile skills change rotates token & emits info notice
    profileMap.set('assistant', { id: 'assistant', name: 'Assistant', skills: ['notes'] })
    hist.push({ role: 'user', content: 'turn 3 back to normal', timestamp: 3 }, m3)
    assert.equal((await runProviderTurn({ conversationId: 1, agentId: 'sub-mcp', history: hist, prompt: 'turn 4 after skill change' })).stopReason, 'stop')
    assert.equal(issuedTokens.length, 2)
    assert.equal(issuedTokens[0]!.disposed, true)
    assert.equal(issuedTokens[1]!.disposed, false)
    assert.ok(emittedEvents.some((ev) => ev.type === 'notification' && (ev.payload as { level?: string; body?: string })?.level === 'info' && String((ev.payload as { body?: string })?.body ?? '').includes('MCP')))

    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'sub-mcp' })
    assert.equal(issuedTokens[1]!.disposed, true)
    assert.equal(getRuntime(1)?.processState, 'standby')

    assert.equal((await runProviderTurn({ conversationId: 2, agentId: 'sub-no-http', prompt: 'no http' })).stopReason, 'stop')
    assert.equal(issuedTokens[2]!.disposed, true)
    assert.equal(getRuntime(2)?.mcpStatus, 'unsupported')

    assert.equal((await runProviderTurn({ conversationId: 3, agentId: 'sub-mcp', nodeId: 'remote-1', prompt: 'remote without hub url' })).stopReason, 'stop')
    assert.equal(getRuntime(3)?.mcpStatus, 'hub_url_missing')

    // Cold resume reporting read-only currentModeId ('plan') still restores 'code' on exit
    const resumeModeTrace = join(tmp, 'resume-plan-mode-trace.json')
    await save('resume-plan-mode', { env: { FAKE_ACP_STATE_FILE: resumeModeTrace, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_MODES: '1', FAKE_ACP_INITIAL_MODE: 'plan' } })
    planMode = true
    const rm1 = await runProviderTurn({ conversationId: 4, agentId: 'resume-plan-mode', prompt: 'turn 1 in plan' })
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'resume-plan-mode' })
    const rm2 = await runProviderTurn({ conversationId: 4, agentId: 'resume-plan-mode', history: [{ role: 'user', content: 'turn 1 in plan', timestamp: 1 }, rm1], prompt: 'turn 2 cold resumed in plan' })
    planMode = false
    const rm3 = await runProviderTurn({
      conversationId: 4, agentId: 'resume-plan-mode',
      history: [{ role: 'user', content: 'turn 1 in plan', timestamp: 1 }, rm1, { role: 'user', content: 'turn 2 cold resumed in plan', timestamp: 2 }, rm2],
      prompt: 'turn 3 exited plan mode',
    })
    assert.deepEqual([rm1.stopReason, rm2.stopReason, rm3.stopReason], ['stop', 'stop', 'stop'])
    const rEvs = readTrace(resumeModeTrace)
    assert.ok(rEvs.some((e) => e['event'] === 'session/resume'))
    assert.deepEqual(rEvs.filter((e) => e['event'] === 'session/set_mode').map((e) => e['modeId']), ['code'])
  })

  test('slot open failures dispose minted hxr~ token & release capacity; live activeTurn redacts secrets with zero mid-turn acp_turns writes', async (t) => {
    const { tmp, issuedTokens, secretFailures, save, runProviderTurn, getRuntime, getTurns } = await setupHost(t, {
      parentProfile: { id: 'assistant', name: 'Assistant' },
    })
    const traceFile = join(tmp, 'open-failure.json')
    const env = { FAKE_ACP_STATE_FILE: traceFile, FAKE_ACP_MCP_HTTP: '1' }
    const latestToken = () => issuedTokens.at(-1)!

    await save('open-fail', { env: { ...env, FAKE_ACP_FAIL_INIT: '1' }, maxConcurrentSessions: 1 })
    assert.equal((await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'init rejected' })).stopReason, 'error')
    assert.equal(issuedTokens.length, 1)
    assert.equal(latestToken().disposed, true)
    assert.equal(readTrace(traceFile).some((e) => e['event'] === 'session/new'), false)

    await save('open-fail', { env, maxConcurrentSessions: 1, secretEnv: { API_KEY: 'sk-fail' } })
    secretFailures.add('env:open-fail:API_KEY')
    assert.equal((await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'secrets down' })).stopReason, 'error')
    assert.equal(issuedTokens.length, 2)
    assert.equal(latestToken().disposed, true)
    secretFailures.clear()

    const r3 = await runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'retry after failures' })
    assert.equal(r3.stopReason, 'stop')
    assert.ok(assistantTextOf(r3).includes('retry after failures'))
    assert.equal(latestToken().disposed, false)

    // Queued waiter aborted disposes its token without affecting busy slot
    await save('open-fail', { env: { ...env, FAKE_ACP_HANG_MS: '400' }, maxConcurrentSessions: 1 })
    const occupying = runProviderTurn({ conversationId: 1, agentId: 'open-fail', prompt: 'occupy only slot' })
    await waitFor(() => readTrace(traceFile).some((e) => e['event'] === 'session/prompt' && e['promptText'] === 'occupy only slot'), { timeoutMs: 5000 })
    const busyToken = latestToken()
    const abortCtrl = new AbortController()
    const overCapTurn = runProviderTurn({ conversationId: 2, agentId: 'open-fail', prompt: 'over capacity', signal: abortCtrl.signal })
    await waitFor(() => latestToken() !== busyToken, { timeoutMs: 3000 })
    abortCtrl.abort()
    assert.equal((await overCapTurn).stopReason, 'aborted')
    assert.equal(latestToken().disposed, true)
    assert.equal(busyToken.disposed, false)
    await occupying

    // Live activeTurn trace lives in ephemeral acp_runtime and redacts secrets during streaming & failure
    const gateFile = join(tmp, 'live-inspect-gate.txt')
    const secretVal = 'sk-live-secret-99887766'
    await save('live-inspect', { env: { FAKE_ACP_LIVE_GATE_FILE: gateFile }, secretEnv: { MY_SECRET_KEY: secretVal } })
    let settled = false
    const turnPromise = runProviderTurn({ conversationId: 5, agentId: 'live-inspect', reasoning: 'high', prompt: 'run live streaming turn' })
    try {
      await waitFor(() => getRuntime(5)?.activeTurn?.status === 'running' && (getRuntime(5)?.activeTurn?.toolSteps.length ?? 0) > 0, { timeoutMs: 5000 })
      assert.equal(getTurns(5), null)
      const liveTurn = getRuntime(5)!.activeTurn!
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
      assert.equal(getRuntime(5)?.activeTurn, null)

      const afterDoc = getTurns(5)!
      assert.equal('activeTurn' in afterDoc, false)
      assert.equal(afterDoc.turns.length, 1)
      assert.equal(afterDoc.turns[0]!.status, 'failed')
      assert.equal(afterDoc.turns[0]!.toolSteps[0]!.status, 'error')
      assert.equal(afterDoc.turns[0]!.toolSteps[0]!.isError, true)
      assert.ok(afterDoc.turns[0]!.lastError?.includes('Upstream boom') && afterDoc.turns[0]!.lastError?.includes('[REDACTED]'))
      assert.equal(JSON.stringify(afterDoc).includes(secretVal), false)
    } finally {
      if (!settled) { writeFileSync(gateFile, 'FAIL', 'utf8'); await turnPromise.catch(() => {}) }
    }
  })

  test('effort routing Path A/B/C: probe aggregation, inline suffix lock without downgrade, bare fallback, dynamic configOptions, legacy set_model, and startup sanitization', async (t) => {
    const { host, tmp, save, runProviderTurn } = await setupHost(t)

    type Turn = Omit<Parameters<typeof runProviderTurn>[0], 'agentId' | 'conversationId' | 'history' | 'prompt'> & {
      prompt: string
      contains: string[]
    }
    const runTurns = async (agentId: string, conversationId: number, turns: Turn[]) => {
      const history: Message[] = []
      let last: AssistantMessage | undefined
      for (const { contains, ...input } of turns) {
        last = await runProviderTurn({ agentId, conversationId, ...input, history })
        const text = assistantTextOf(last)
        for (const expected of contains) assert.ok(text.includes(expected), `${input.prompt}: ${expected}`)
        history.push({ role: 'user', content: input.prompt, timestamp: history.length / 2 + 1 }, last)
      }
      return last
    }

    // 1. Probe flat_variants
    const flatProbe = (await host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      nodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH],
      env: { FAKE_ACP_EFFORT_MODE: 'flat_variants', FAKE_ACP_USAGE_WINDOW: '1000000' },
    })) as { availableModels: Array<Record<string, unknown>> }
    assert.deepEqual(flatProbe.availableModels.map((m) => m['id']), ['gemini-4-hydrogen', 'gpt-oss-120b-medium', 'claude-fast'])
    assert.deepEqual(flatProbe.availableModels[0]!['effortModelIds'], { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' })
    assert.equal(flatProbe.availableModels[0]!['defaultEffort'], 'high')
    assert.equal(flatProbe.availableModels[0]!['contextWindow'], 1_000_000)
    assert.equal(flatProbe.availableModels[1]!['supportedThinkingValues'], undefined)

    // 2. Path A + Path B against flat_variants
    const flatTrace = join(tmp, 'flat-variants-trace.json')
    await save('flat-agent', {
      env: { FAKE_ACP_STATE_FILE: flatTrace, FAKE_ACP_EFFORT_MODE: 'flat_variants' },
      selectedModels: [
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedThinkingValues: ['low', 'high'], effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' }, defaultEffort: 'high' },
        { id: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
        { id: 'gpt-oss-120b-medium', displayName: 'GPT OSS 120B (Medium)' },
      ],
    })
    await runTurns('flat-agent', 101, [
      { modelId: 'gemini-4-hydrogen', reasoning: 'off', prompt: 'path A off', contains: ['model=gemini-4-hydrogen-high'] },
      { modelId: 'gemini-4-hydrogen', reasoning: 'low', prompt: 'path A low', contains: ['model=gemini-4-hydrogen-low'] },
      { modelId: 'gemini-4-hydrogen', reasoning: 'medium', prompt: 'path A med', contains: ['model=gemini-4-hydrogen-high'] },
    ])
    const locked = await runTurns('flat-agent', 102, [
      { modelId: 'gemini-4-hydrogen-high', reasoning: 'medium', prompt: 'path B locked', contains: ['model=gemini-4-hydrogen-high'] },
    ])
    assert.ok(locked)
    assert.equal(locked.providerThinkingLevel, undefined)
    assert.equal(readTrace(flatTrace).filter((e) => e['event'] === 'session/set_config_option' && (e['params'] as Record<string, unknown>)['configId'] === 'thought_level').length, 0)

    // 3. Path A2, B2, C against bare_dynamic (response delivery)
    await save('dyn-resp', {
      env: { FAKE_ACP_EFFORT_MODE: 'bare_dynamic', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
      selectedModels: [
        { id: 'gemini-4-hydrogen', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
        { id: 'gemini-4-hydrogen-high' },
        { id: 'claude-fast', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
      ],
    })
    await save('dyn-family', {
      env: { FAKE_ACP_EFFORT_MODE: 'bare_dynamic', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
      selectedModels: [{ id: 'gemini-4-hydrogen', supportedThinkingValues: ['low', 'high'], effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' }, defaultEffort: 'high' }],
    })
    await runTurns('dyn-family', 206, [{ modelId: 'gemini-4-hydrogen', reasoning: 'off', prompt: 'A2', contains: ['model=gemini-4-hydrogen', 'thinking=high'] }])
    await runTurns('dyn-resp', 201, [{ modelId: 'gemini-4-hydrogen-high', reasoning: 'low', prompt: 'B2', contains: ['model=gemini-4-hydrogen', 'thinking=high'] }])
    await runTurns('dyn-resp', 202, [
      { modelId: 'gemini-4-hydrogen', reasoning: 'medium', prompt: 'C1', contains: ['model=gemini-4-hydrogen', 'thinking=high'] },
      { modelId: 'claude-fast', reasoning: 'high', prompt: 'C2', contains: ['model=claude-fast', 'thinking= '] },
    ])

    // 4. Dynamic config_option_update notifications (active turn + idle)
    await save('dyn-notif', {
      env: { FAKE_ACP_EFFORT_MODE: 'bare_dynamic', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'notification', FAKE_ACP_ACTIVE_TURN_CONFIG_UPDATE: '1' },
      selectedModels: [
        { id: 'gemini-4-hydrogen', thinkingOptionId: 'thought_level', supportedThinkingValues: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-fast', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
      ],
    })
    await runTurns('dyn-notif', 203, [
      { modelId: 'gemini-4-hydrogen', reasoning: 'high', prompt: 'dn1', contains: ['thinking=high'] },
      { modelId: 'gemini-4-hydrogen', reasoning: 'medium', prompt: 'dn2', contains: ['thinking=xhigh'] },
      { modelId: 'claude-fast', reasoning: 'high', prompt: 'dn3', contains: ['model=claude-fast'] },
    ])

    // 5. Legacy agent without configOptions -> session/set_model
    const legacyTrace = join(tmp, 'legacy-trace.json')
    await save('legacy-agent', {
      env: { FAKE_ACP_STATE_FILE: legacyTrace, FAKE_ACP_EFFORT_MODE: 'legacy_no_config' },
      selectedModels: [
        { id: 'gemini-4-hydrogen', supportedThinkingValues: ['low', 'high'], effortModelIds: { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' }, defaultEffort: 'high' },
        { id: 'gpt-oss-120b-medium' },
      ],
    })
    assert.ok(assistantTextOf(await runProviderTurn({ conversationId: 204, agentId: 'legacy-agent', modelId: 'gemini-4-hydrogen', reasoning: 'low', prompt: 'A3' })).includes('model=gemini-4-hydrogen-low'))
    assert.ok(assistantTextOf(await runProviderTurn({ conversationId: 205, agentId: 'legacy-agent', modelId: 'gpt-oss-120b-medium', reasoning: 'high', prompt: 'B3' })).includes('model=gpt-oss-120b-medium'))
    const legacyEvs = readTrace(legacyTrace)
    assert.ok(legacyEvs.some((e) => e['event'] === 'session/set_model'))
    assert.equal(legacyEvs.filter((e) => e['event'] === 'session/set_config_option').length, 0)

    // 6. Startup sanitization + acp.save clears stale defaultThinkingLevel on locked models
    const polluted = (id: string) => ({ id, thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'] })
    const staleSetup = await setupHost(t, {
      initialAgentsDoc: {
        version: 1,
        agents: [{
          id: 'stale-agy', name: 'Stale AGY', enabled: true, defaultNodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH],
          env: {}, secretEnvKeys: [], approvalMode: 'auto', idleTimeoutSec: 600, maxConcurrentSessions: 4,
          selectedModels: [polluted('gemini-4-hydrogen-high')], defaultModelId: 'gemini-4-hydrogen-high', defaultThinkingLevel: 'high',
          lastProbe: { at: 1700000000000, nodeId: 'local', ok: true, availableModels: [polluted('claude-sonnet-5-5-medium'), polluted('gemini-4-hydrogen-high')] },
        }],
      },
    })
    const cleaned = staleSetup.docStore.get<{ agents: Array<{ selectedModels: Array<{ supportedThinkingValues?: string[]; thinkingOptionId?: string }>; lastProbe?: { availableModels?: Array<{ supportedThinkingValues?: string[] }> } }> }>(`${ACP_PLUGIN_ID}:agents`, { agents: [] })
    assert.equal(cleaned.agents[0]!.selectedModels[0]!.supportedThinkingValues, undefined)
    assert.equal(cleaned.agents[0]!.selectedModels[0]!.thinkingOptionId, undefined)
    assert.equal(cleaned.agents[0]!.lastProbe?.availableModels?.[0]?.supportedThinkingValues, undefined)
    assert.equal(cleaned.agents[0]!.lastProbe?.availableModels?.[1]?.supportedThinkingValues, undefined)

    const saveOut = (await staleSetup.save('stale-agy', {
      selectedModels: [polluted('gemini-4-hydrogen-high')], defaultModelId: 'gemini-4-hydrogen-high', defaultThinkingLevel: 'high',
    })) as { agent: { defaultThinkingLevel?: string; selectedModels: Array<{ supportedThinkingValues?: string[] }> } }
    assert.equal(saveOut.agent.defaultThinkingLevel, undefined)
    assert.equal(saveOut.agent.selectedModels[0]!.supportedThinkingValues, undefined)
  })

  test('probe discovers exact per-model thought_level via set_config_option (response & notification), skips redundant RPCs on _meta, and refreshes saved selectedModels capabilities', async (t) => {
    const { host, tmp, save } = await setupHost(t)
    type ProbeRes = { ok: boolean; availableModels: Array<{ id: string; supportedThinkingValues?: string[]; defaultEffort?: string }>; diagnostics: string[] }
    const runProbe = (input: Record<string, unknown>) => host.invokeAction(ACP_PLUGIN_ID, 'probe', input) as Promise<ProbeRes>
    const summarize = (models: ProbeRes['availableModels']) => models.map(({ id, supportedThinkingValues, defaultEffort }) => ({ id, supportedThinkingValues, defaultEffort }))

    const expectedMatrix = [
      { id: 'gemini-4-neon', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
      { id: 'gemini-4-carbon', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
      { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]
    const respProbe = await runProbe({ command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' } })
    assert.equal(respProbe.ok, true)
    assert.deepEqual(summarize(respProbe.availableModels), expectedMatrix)
    assert.ok(respProbe.diagnostics.includes('perModelProbed=3/3'))

    const notifProbe = await runProbe({ command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'notification' } })
    assert.deepEqual(notifProbe.availableModels, respProbe.availableModels)
    assert.ok(notifProbe.diagnostics.includes('perModelProbed=3/3'))

    const metaTrace = join(tmp, 'per-model-meta-trace.json')
    const metaProbe = await runProbe({ command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_EFFORT_MODE: 'per_model_meta', FAKE_ACP_STATE_FILE: metaTrace } })
    assert.deepEqual(summarize(metaProbe.availableModels), [expectedMatrix[0]!, expectedMatrix[3]!, expectedMatrix[2]!])
    assert.equal(readTrace(metaTrace).filter((e) => e['event'] === 'session/set_config_option').length, 0)

    const staticProbe = await runProbe({ command: process.execPath, args: [FAKE_ACP_CLI_PATH] })
    assert.deepEqual(staticProbe.availableModels.map(({ id, supportedThinkingValues }) => ({ id, supportedThinkingValues })), [
      { id: 'fake-model-1', supportedThinkingValues: ['low', 'medium', 'high'] },
      { id: 'fake-model-2', supportedThinkingValues: ['low', 'medium', 'high'] },
    ])

    await save('agy-refresh', {
      env: { FAKE_ACP_EFFORT_MODE: 'agy_matrix', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
      selectedModels: [
        { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'] },
      ],
      defaultModelId: 'claude-opus-5-5', defaultThinkingLevel: 'xhigh',
    })
    await runProbe({ id: 'agy-refresh' })
    const refreshed = ((await host.invokeAction(ACP_PLUGIN_ID, 'list', {})) as { agents: Array<{ id: string; defaultThinkingLevel?: string; selectedModels: ProbeRes['availableModels'] }> }).agents.find((a) => a.id === 'agy-refresh')!
    assert.deepEqual(summarize(refreshed.selectedModels), [expectedMatrix[3]!, expectedMatrix[2]!])
    assert.equal(refreshed.defaultThinkingLevel, undefined)
  })

  test('external-agent context capability passes live post-open MCP resolver, real turnCtx (nodeId, cwd), and isolates provider faults with redacted stderr warnings', async (t) => {
    const observedCalls: Array<{
      nodeId: string; cwd: string; isTopLevel: boolean; readOnly: boolean; mcpConnected: boolean
      notesTool: ReturnType<ExternalAgentContextInput['mcp']['resolveActionTool']>
      workflowTool: ReturnType<ExternalAgentContextInput['mcp']['resolveActionTool']>
    }> = []
    let failMode: 'off' | 'error' | 'abort' = 'off'
    let turnTag = 'TURN_RULE_V1'

    const healthyPlugin: PluginDefinition = {
      id: 'test:healthy-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext(input) {
            const notesTool = input.mcp.resolveActionTool('builtin:notes.list_vaults')
            const workflowTool = input.mcp.resolveActionTool('builtin:workflow.run')
            observedCalls.push({ nodeId: input.nodeId, cwd: input.cwd, isTopLevel: input.isTopLevel, readOnly: input.readOnly, mcpConnected: input.mcp.connected, notesTool, workflowTool })
            return [
              { id: 'session.info', scope: 'session_open', priority: 90, text: `<healthy_session mcp="${String(input.mcp.connected)}" tool="${notesTool?.kind === 'direct' ? notesTool.toolName : 'none'}" />` },
              { id: 'turn.rule', scope: 'turn_constraint', priority: 70, text: `<healthy_turn>${turnTag}</healthy_turn>` },
            ] satisfies ExternalAgentContextContribution[]
          },
        })
      },
    }
    const faultyPlugin: PluginDefinition = {
      id: 'test:faulty-ctx',
      definePlugin(ctx) {
        ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
          buildContext() {
            if (failMode === 'error') throw new Error('provider boom token=SECRET_PROVIDER_LEAK_42')
            if (failMode === 'abort') throw new HelmxError('aborted', 'context provider aborted', 499)
            return []
          },
        })
      },
    }

    const { host, tmp, activeRedactions, save, runProviderTurn } = await setupHost(t, {
      parentProfile: { id: 'assistant', name: 'Assistant', skills: ['notes'] },
      extraPlugins: [healthyPlugin, faultyPlugin],
    })
    activeRedactions.add('SECRET_PROVIDER_LEAK_42')
    const realTurnCwd = join(tmp, 'actual-worktree-cwd')
    mkdirSync(realTurnCwd, { recursive: true })
    const mcpOnTrace = join(tmp, 'ctx-mcp-on.json')
    const mcpOffTrace = join(tmp, 'ctx-mcp-off.json')
    await save('ctx-mcp-on', { env: { FAKE_ACP_STATE_FILE: mcpOnTrace, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_RESUMABLE: '1' } })
    await save('ctx-mcp-off', { env: { FAKE_ACP_STATE_FILE: mcpOffTrace, FAKE_ACP_MCP_HTTP: '0' } })

    const u1: Message = { role: 'user', content: 'turn 1 with mcp', timestamp: 1 }
    const m1 = await runProviderTurn({ conversationId: 1, agentId: 'ctx-mcp-on', nodeId: 'local', cwd: realTurnCwd, prompt: 'turn 1 with mcp' })
    assert.equal(m1.stopReason, 'stop')
    assert.deepEqual(observedCalls[0], {
      nodeId: 'local', cwd: realTurnCwd, isTopLevel: true, readOnly: false, mcpConnected: true,
      notesTool: { kind: 'direct', toolName: 'notes_list_vaults' }, workflowTool: undefined,
    })
    const p1 = String(readTrace(mcpOnTrace).find((e) => e['event'] === 'session/prompt')!['promptText'])
    assert.ok(p1.includes('<helmx_session_context>') && p1.includes('<healthy_session mcp="true" tool="notes_list_vaults" />') && p1.includes('<healthy_turn>TURN_RULE_V1</healthy_turn>'))

    // Faulty provider throws -> isolated with redacted stderr warning; warm turn refreshes turn_constraint without repeating session_open
    failMode = 'error'
    turnTag = 'TURN_RULE_V2'
    const stderrChunks: string[] = []
    const origWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
      return origWrite(chunk as string, ...(rest as []))
    }) as typeof process.stderr.write
    let m2: AssistantMessage
    try {
      m2 = await runProviderTurn({ conversationId: 1, agentId: 'ctx-mcp-on', nodeId: 'local', cwd: realTurnCwd, history: [u1, m1], prompt: 'turn 2 warm' })
    } finally {
      process.stderr.write = origWrite
    }
    assert.equal(m2.stopReason, 'stop')
    const stderrOut = stderrChunks.join('')
    assert.ok(stderrOut.includes('test:faulty-ctx') && stderrOut.includes('[REDACTED]') && !stderrOut.includes('SECRET_PROVIDER_LEAK_42'))
    const onPrompts2 = readTrace(mcpOnTrace).filter((e) => e['event'] === 'session/prompt')
    assert.equal(onPrompts2.length, 2)
    assert.equal(onPrompts2[1]!['sessionId'], onPrompts2[0]!['sessionId'])
    const p2 = String(onPrompts2[1]!['promptText'])
    assert.ok(!p2.includes('<helmx_session_context>') && p2.includes('<healthy_turn>TURN_RULE_V2</healthy_turn>'))

    // MCP unsupported -> mcp.connected === false
    failMode = 'off'
    assert.equal((await runProviderTurn({ conversationId: 2, agentId: 'ctx-mcp-off', nodeId: 'local', cwd: realTurnCwd, prompt: 'non-mcp' })).stopReason, 'stop')
    assert.equal(observedCalls.at(-1)!.mcpConnected, false)
    assert.equal(observedCalls.at(-1)!.notesTool, undefined)
    assert.ok(String(readTrace(mcpOffTrace).find((e) => e['event'] === 'session/prompt')!['promptText']).includes('<healthy_session mcp="false" tool="none" />'))

    // A new process may report different MCP support even when the allowlist has not changed.
    await host.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'ctx-mcp-on' })
    await save('ctx-mcp-on', { env: { FAKE_ACP_STATE_FILE: mcpOnTrace, FAKE_ACP_MCP_HTTP: '0', FAKE_ACP_RESUMABLE: '1' } })
    const history: Message[] = [u1, m1, { role: 'user', content: 'turn 2 warm', timestamp: 2 }, m2]
    const m3 = await runProviderTurn({ agentId: 'ctx-mcp-on', cwd: realTurnCwd, history, prompt: 'turn 3 after park' })
    assert.equal(m3.stopReason, 'stop')
    const events = readTrace(mcpOnTrace)
    assert.deepEqual(events.filter(e => e['event'] === 'session/resume' || e['event'] === 'session/load'), [])
    const p3 = String(events.filter(e => e['event'] === 'session/prompt').at(-1)!['promptText'])
    assert.ok(p3.includes('<healthy_session mcp="false" tool="none" />') && p3.includes('<conversation_history_handoff>'))

    // Aborted provider error must NOT be swallowed
    failMode = 'abort'
    assert.equal((await runProviderTurn({ conversationId: 3, agentId: 'ctx-mcp-off', nodeId: 'local', cwd: realTurnCwd, prompt: 'aborted ctx' })).stopReason, 'aborted')
  })
})
