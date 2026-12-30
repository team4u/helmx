/**
 * Unit tests for `builtin:acp` JSON-RPC 2.0 transport, 16 MiB frame ceiling,
 * launch preparation, non-double-counted usage settlement, model/thinking resolution,
 * cursor/handoff/context budgets, effort family aggregation, and inbound ask/elicitation handling.
 */
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, test } from 'vitest'
import { getSupportedThinkingLevels, type AssistantMessage, type Message } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import { HelmxError, type PipeProcessHandle } from '@helmx/protocol'
import {
  ACP_HANDOFF_BUDGET_BYTES,
  ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES,
  ACP_HANDOFF_TOOL_RESULT_MAX_BYTES,
  ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES,
  ACP_SESSION_CONTEXT_BUDGET_BYTES,
  ACP_TURN_CONSTRAINTS_BUDGET_BYTES,
  buildAcpSessionContextPrefix,
  buildAcpTurnConstraints,
  buildAcpWorkspaceHandoffSummary,
  buildConversationHistoryHandoff,
  computeNonSystemPrefixHash,
  decideAcpTurnRoute,
  selectTurnMessages,
  extractNonSystemMessages,
  extractSystemSections,
  type ResolvedExternalAgentContextContribution,
} from '../src/acp/cursor.js'
import { handleAcpInboundRequest, isStrictlyReadOnlyPermissionKind, parsePermissionRequest } from '../src/acp/ask-bridge.js'
import { formatNonRetryablePostDispatchError, projectAcpModels } from '../src/acp/provider.js'
import {
  ACP_CLIENT_NAME,
  ACP_EFFORT_ORDER,
  assertValidOptionalCwd,
  resolveAcpRequestedTarget,
  resolveAgentModelAndThinking,
  sanitizeAgentsDoc,
  type AcpAgentConfig,
  type AcpModelOption,
} from '../src/acp/contracts.js'
import {
  AGY_SOFT_ERROR_MARKER,
  aggregateEffortModelFamilies,
  buildInitializeParams,
  classifyAcpSoftError,
  closestEffort,
  extractConfigOptionsState,
  extractInlineModelEffort,
  findReadOnlySessionModeId,
  isAcpRetryNoiseChunk,
  isAcpSessionInvalidatedError,
  isAgentConfigDirtyForPool,
  isAgyCommand,
  isReadOnlySessionModeId,
  orderAuthMethodsForHeadless,
  parseAcpContextOccupancy,
  parseInitializeResult,
  parseSessionOpenResult,
  prepareAcpLaunch,
  resolveDefaultSessionModeId,
  sanitizeModelOptions,
  settleAcpUsage,
} from '../src/acp/dialects.js'
import { AcpProcessPool } from '../src/acp/pool.js'
import { AcpJsonRpcTransport } from '../src/acp/protocol.js'
import { assertRejectsCode, cleanupDir, deferred, makeTempDir } from './helpers/plugin-test-env.js'

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const makeAssistant = (text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant', content: [{ type: 'text', text }], api: 'acp-stdio', provider: 'acp', model: 'fake/m1',
  usage: ZERO_USAGE, stopReason: 'stop', timestamp: 4, ...extra,
})
const makeAgent = (overrides: Partial<AcpAgentConfig> = {}): AcpAgentConfig => ({
  id: 'agy', name: 'Antigravity', enabled: true, defaultNodeId: 'local', command: 'agy', args: ['acp'],
  env: {}, secretEnvKeys: [], approvalMode: 'auto', idleTimeoutSec: 600, maxConcurrentSessions: 4,
  selectedModels: [
    { id: 'gemini-3-pro', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-4' },
  ],
  defaultModelId: 'gemini-3-pro', defaultThinkingLevel: 'medium', ...overrides,
})
const expectThrowsCode = (fn: () => unknown, code: string, status?: number) =>
  assert.throws(fn, (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status))

function createMemoryPipe() {
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()]
  const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
  let stdinBuf = ''
  stdin.on('data', (chunk) => { stdinBuf += chunk.toString('utf8') })
  const pipe: PipeProcessHandle = {
    pipeId: 'mem-pipe-1', stdin, stdout, stderr, exited: exitDef.promise,
    kill: () => exitDef.resolve({ exitCode: null, signal: 'SIGTERM' }),
    close: () => { stdin.end(); stdout.end(); stderr.end(); exitDef.resolve({ exitCode: 0, signal: null }) },
  }
  return {
    pipe,
    pushStdout: (c: string | Uint8Array) => stdout.write(c),
    pushStderr: (c: string) => stderr.write(c),
    sentFrames: () => stdinBuf.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
    exitNow: (exitCode: number | null, signal: string | null = null) => exitDef.resolve({ exitCode, signal }),
  }
}

describe('acp JSON-RPC 2.0 transport', () => {
  test('reassembles split UTF-8 and stops dispatching at the first oversized line in a chunk', () => {
    const mem = createMemoryPipe()
    const received: unknown[] = []
    const frame = Buffer.from('{"method":"note","params":"中文"}\r\n')
    const transport = new AcpJsonRpcTransport({
      pipe: mem.pipe, maxLineBytes: frame.length - 1,
      onNotification: (_, params) => received.push(params),
    })
    const split = frame.indexOf('中') + 1
    mem.pushStdout(frame.subarray(0, split))
    mem.pushStdout(Buffer.concat([frame.subarray(split), Buffer.from(' '), frame, frame]))
    assert.deepEqual(received, ['中文'])
    assert.equal(transport.isClosed, true)
  })

  function memoryPool(maxConcurrentSessions = 4, closeAfter = 'session/prompt') {
    const mem = createMemoryPipe()
    const agent = makeAgent({ command: 'fake-acp', maxConcurrentSessions })
    const pool = new AcpProcessPool({
      ctx: { host: { openPipeProcess: async () => mem.pipe, redact: (text: string) => text } } as never,
      getAgent: () => agent, getAgents: () => [agent], statusDoc: { set() {} } as never,
    })
    mem.pipe.stdin.on('data', (chunk) => {
      const { id, method } = JSON.parse(chunk.toString())
      if (!method || (method === 'session/prompt' && closeAfter === 'manual')) return
      const result = method === 'session/new' ? { sessionId: 'session' } : { text: 'successful response' }
      mem.pushStdout(`${JSON.stringify({ id, result })}\n`)
      if (method === closeAfter) mem.pipe.stdout.emit('error', new Error('stream closed in the same read'))
    })
    const open = (conversationId: number, signal?: AbortSignal) => pool.openSlot({
      agent, conversationId, signal, assertRun: () => {}, nodeId: 'local', cwd: process.cwd(), modelOption: agent.selectedModels[0]!,
    })
    return { pool, agent, open, mem }
  }

  test('a process that already exited is retired before initialize is sent', async () => {
    const { open, pool, mem } = memoryPool(1)
    mem.exitNow(1)
    await assertRejectsCode(() => open(1), 'acp_process_exited', 502)
    assert.deepEqual(mem.sentFrames(), [])
    assert.deepEqual(pool.counts(), { active: 0, idle: 0 })
  })

  test('an exit in the model response frame cannot publish a dead slot', async () => {
    const { open, pool } = memoryPool(1, 'session/set_model')
    await assertRejectsCode(() => open(1), 'acp_transport_error', 502)
    assert.equal(pool.getConversationSlot(1), undefined)
    assert.deepEqual(pool.counts(), { active: 0, idle: 0 })
  })

  test('probe releases earlier redactions if registering the next secret fails', async () => {
    let active = 0
    const secrets = { addRedaction() {
      if (active) throw new Error('registration failed')
      active++
      return () => { active-- }
    } }
    const pool = new AcpProcessPool({
      ctx: { host: { secrets } } as never, getAgent: () => undefined, getAgents: () => [], statusDoc: { set() {} } as never,
    })
    await assert.rejects(pool.probe({ command: 'fake-acp', secretEnv: { FIRST: 'one', SECOND: 'two' } }, () => {}), /registration failed/)
    assert.equal(active, 0)
  })

  test('a late startup read cannot register redactions or publish after stop', async t => {
    const value = deferred<string>()
    let registered = 0, published = 0
    const secrets = { get: () => value.promise, addRedaction: () => { registered++; return () => { registered-- } } }
    const pool = new AcpProcessPool({
      ctx: { host: { secrets } } as never, getAgent: () => undefined,
      getAgents: () => [makeAgent({ secretEnvKeys: ['TEST_KEY'] })], statusDoc: { set() { published++ } } as never,
    })
    t.onTestFinished(() => pool.stop())
    const starting = pool.start()
    await pool.stop()
    const atStop = published
    value.resolve('late')
    await starting
    assert.deepEqual([registered, published], [0, atStop])
  })

  test('stopping a pool cancels its own opening probe and leaves the peer probe running', async () => {
    const a = memoryPool(), b = memoryPool()
    const probe = (pool: AcpProcessPool) => pool.probe({ command: 'fake-acp' }, () => {})
    const cancelled = assertRejectsCode(() => probe(a.pool), 'aborted', 499)
    const peer = probe(b.pool)
    await a.pool.stop()
    assert.equal(a.mem.pipe.stdin.writableEnded, true)
    await cancelled
    assert.equal((await peer).ok, true)
    assert.equal(a.mem.sentFrames().some(frame => frame.method === 'session/new'), false)
    await b.pool.stop()
  })

  test('a reserved slot cannot publish a warm process after pool shutdown', async () => {
    const { pool, open, mem } = memoryPool(1)
    const opening = open(1)
    await pool.stop()
    await assertRejectsCode(() => opening, 'aborted', 499)
    assert.deepEqual(pool.counts(), { active: 0, idle: 0 })
    assert.equal(mem.sentFrames().length, 0)
  })

  test('stop rejects remaining waiters in FIFO order after middle cancellation and releases listeners', async () => {
    const { pool, agent, open, mem } = memoryPool(1)
    await open(1)
    const order: number[] = []
    const controllers = [new AbortController(), new AbortController(), new AbortController()]
    const pending = controllers.map(async ({ signal }, index) => {
      const error = await assertRejectsCode(() => open(index + 2, signal), 'aborted', 499) as Error
      order.push(index + 2)
      assert.match(error.message, index === 1 ? /slot wait aborted/ : /pool stopped/)
      assert.equal(getEventListeners(signal, 'abort').length, 0)
    })
    controllers[1]!.abort()
    await pending[1]
    await pool.stop()
    await Promise.all(pending)
    assert.deepEqual(order, [3, 2, 4])
    assert.equal(pool.hasActiveExecutionsForAgent(agent.id), false)
    assert.equal(mem.sentFrames().filter(f => f.method === 'session/new').length, 1)
  })

  test.each(['abort', 'response', 'close'] as const)('RPC settles once when %s wins and drops the abort listener synchronously', async (first) => {
    const mem = createMemoryPipe()
    const transport = new AcpJsonRpcTransport({ pipe: mem.pipe })
    const controller = new AbortController()
    const pending = transport.request('test', {}, { signal: controller.signal, timeoutMs: 1000 })
    const reply = () => mem.pushStdout('{"id":1,"result":42}\n')
    if (first === 'response') reply()
    else if (first === 'abort') controller.abort()
    else transport.close()
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    controller.abort()
    if (!transport.isClosed) reply()
    transport.close()
    if (first === 'response') assert.equal(await pending, 42)
    else await assertRejectsCode(() => pending, first === 'abort' ? 'aborted' : 'acp_transport_closed')
  })

  test('prompt updates merge permission and tool frames in order, then settle text and usage exactly once', async (t) => {
    const { pool, agent, open, mem } = memoryPool(1, 'manual')
    t.onTestFinished(() => pool.stop())
    const slot = await open(1)
    const events: string[] = []
    slot.onContextOccupancyUpdate = ({ used }) => events.push(`used:${used}`)
    const send = (frame: unknown) => mem.pushStdout(`${JSON.stringify(frame)}\n`)
    const update = (kind: string, fields: Record<string, unknown>, sessionId = 'session') =>
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: kind, ...fields } } })
    const run = () => pool.runSessionPrompt({
      slot, agent, promptBlocks: [],
      onTextDelta: text => events.push(text),
      onUsageUpdate: usage => events.push(`tokens:${usage.totalTokens}`),
      onToolCallUpdate: calls => events.push(calls.map(call => call.status).join(',')),
    })
    const pending = run()
    const id = mem.sentFrames().at(-1)!.id
    update('message_chunk', { text: 'other' }, 'wrong-session')
    send({ method: 'session/update', params: { _meta: { isReplay: true }, type: 'message_chunk', text: 'old' } })
    update('agent_message_chunk', { text: 'streamed' })
    update('tool_call', { toolCallId: 'a', title: 'Read file', rawInput: { path: 'file' } })
    const approve = (toolCallId: string) => send({ id: toolCallId, method: 'session/request_permission', params: {
      toolCallId, title: 'Permission', options: [{ optionId: 'allow_once', kind: 'allow_once' }],
    } })
    approve('a')
    approve('b')
    update('tool_call_update', { id: 'a', status: 'completed', output: 'ok' })
    update('usage_update', { usage: { used: 11, inputTokens: 7 } })
    send({ id, result: { text: 'duplicate', _meta: { usage: { outputTokens: 9 } } } })
    const result = await pending
    assert.deepEqual(events, ['streamed', 'running', 'running', 'running,approved:allow_once', 'completed,approved:allow_once', 'used:11', 'tokens:7'])
    assert.equal(result.text, 'streamed')
    assert.equal(result.usage?.totalTokens, 9)
    assert.deepEqual(result.rawToolCalls.map(c => [c.toolCallId, c.title, c.rawInput, c.rawOutput]), [
      ['a', 'Read file', { path: 'file' }, 'ok'], ['b', 'Permission', undefined, undefined],
    ])

    update('usage', { used: 12 })
    assert.equal(events.at(-1), 'used:12')
    const next = run()
    send({ id: mem.sentFrames().at(-1)!.id, result: { content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] } })
    assert.deepEqual(await next, { text: 'onetwo', rawToolCalls: [], usage: undefined })
  })

  test('a transport error after the response frame wins before the prompt settles', async () => {
    const { pool, agent, open } = memoryPool()
    const slot = await open(1)
    try {
      await assertRejectsCode(() => pool.runSessionPrompt({ slot, agent, promptBlocks: [] }), 'acp_transport_error')
      assert.equal(pool.getConversationSlot(1), undefined)
    } finally {
      await pool.stop()
    }
  })

  test('correlates newline/CRLF frames, notifications, inbound requests; enforces frame ceiling and redacts crash stderr', async () => {
    const mem = createMemoryPipe()
    const notifications: Array<{ method: string; params: unknown }> = []
    const transport = new AcpJsonRpcTransport({
      pipe: mem.pipe,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: async (method, params) => method === 'session/request_permission'
        ? { outcome: { outcome: 'selected', optionId: 'allow_once' }, echo: params } : {},
    })

    const reqPromise = transport.request('initialize', buildInitializeParams())
    const sent = mem.sentFrames()
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!['method'], 'initialize')
    const clientInfo = (sent[0]!['params'] as Record<string, unknown>)['clientInfo'] as Record<string, unknown>
    assert.equal(clientInfo['name'], ACP_CLIENT_NAME)
    assert.notEqual(clientInfo['name'], 'zed')

    mem.pushStdout('{"jsonrpc":"2.0","method":"session/update","params":{"ok":1}}\r\n')
    mem.pushStdout(`{"jsonrpc":"2.0","id":${String(sent[0]!['id'])},"result":{"protocolVersion":1}}\n`)
    mem.pushStdout('{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"toolCallId":"tc1"}}\n')

    assert.deepEqual(await reqPromise, { protocolVersion: 1 })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.method, 'session/update')
    await new Promise((r) => setTimeout(r, 10))
    const inboundReply = mem.sentFrames().find((f) => f['id'] === 99)
    assert.deepEqual((inboundReply?.['result'] as Record<string, unknown>)?.['outcome'], { outcome: 'selected', optionId: 'allow_once' })
    transport.close()

    // Strict frame ceiling
    const mem2 = createMemoryPipe()
    const t2 = new AcpJsonRpcTransport({ pipe: mem2.pipe, maxLineBytes: 256 })
    const p2 = t2.request('session/prompt', { sessionId: 's1', prompt: [] })
    mem2.pushStdout('x'.repeat(300))
    await assertRejectsCode(() => p2, 'acp_frame_too_large')
    assert.equal(t2.isClosed, true)

    // Redacted stderr tail on unexpected exit
    const mem3 = createMemoryPipe()
    const t3 = new AcpJsonRpcTransport({ pipe: mem3.pipe, redact: (t) => t.replace(/SUPER_SECRET_123/g, '[REDACTED]') })
    const p3 = t3.request('session/new', { cwd: '/tmp', mcpServers: [] })
    mem3.pushStderr('fatal crash: token=SUPER_SECRET_123\n')
    mem3.exitNow(1)
    const err3 = (await assertRejectsCode(() => p3, 'acp_process_exited')) as Error
    assert.ok(!err3.message.includes('SUPER_SECRET_123') && err3.message.includes('[REDACTED]'))
  })
})

describe('acp launch preparation & usage settlement', () => {
  test('agy command detection, headless auth ordering, grouped configOptions, launch prep, soft error & usage settlement', async () => {
    assert.deepEqual([isAgyCommand('agy'), isAgyCommand('/usr/local/bin/agy'), isAgyCommand('claude-agent-acp')], [true, true, false])
    assert.deepEqual(
      orderAuthMethodsForHeadless([
        { id: 'chatgpt', name: 'ChatGPT Login' }, { id: 'custom-method', name: 'Custom' },
        { id: 'codex-api-key', name: 'Codex API Key' }, { id: 'openai-api-key', name: 'OpenAI API Key' },
      ]).map((m) => m.id),
      ['codex-api-key', 'openai-api-key', 'custom-method', 'chatgpt'],
    )

    const claudeCatalog = parseSessionOpenResult({
      sessionId: 'sess_claude_1',
      configOptions: [
        { id: 'model', options: [{ group: 'Anthropic', options: [{ value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }, { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] }] },
        { id: 'effort', options: [{ group: 'Levels', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] }] },
      ],
    })
    assert.deepEqual([claudeCatalog.thinkingConfigOptionId, claudeCatalog.modelConfigOptionId], ['effort', 'model'])
    assert.deepEqual(claudeCatalog.models.map(({ id, thinkingOptionId, supportedThinkingValues }) => ({ id, thinkingOptionId, supportedThinkingValues })), [
      { id: 'claude-sonnet-4-5', thinkingOptionId: 'effort', supportedThinkingValues: ['low', 'high', 'max'] },
      { id: 'claude-opus-4-6', thinkingOptionId: 'effort', supportedThinkingValues: ['low', 'high', 'max'] },
    ])

    const tmp = await makeTempDir('acp-launch-')
    try {
      const launch = prepareAcpLaunch({ command: 'agy', args: ['acp'], env: {}, secretEnv: {}, nodeId: 'local', dataDir: tmp, logKey: 'exec_1' })
      assert.equal(launch.env['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
      assert.ok(launch.args.includes('--log-file') && launch.logFilePath !== undefined)

      const claudeLaunch = prepareAcpLaunch({ command: 'claude-agent-acp', args: [], env: {}, secretEnv: {}, nodeId: 'local', dataDir: tmp, logKey: 'exec_2' })
      assert.equal(claudeLaunch.env['AGY_CLI_DISABLE_AUTO_UPDATE'], undefined)
      assert.equal(claudeLaunch.logFilePath, undefined)

      writeFileSync(launch.logFilePath, 'line1\nERROR backend key=SECRET_XYZ failed\n', 'utf8')
      const softErr = classifyAcpSoftError(AGY_SOFT_ERROR_MARKER, undefined, launch.logFilePath, (s) => s.replace(/SECRET_XYZ/g, '[REDACTED]'))?.message
      assert.ok(softErr !== undefined && softErr.includes('[REDACTED]') && !softErr.includes('SECRET_XYZ'))
      assert.equal(classifyAcpSoftError(`Summary mentions: ${AGY_SOFT_ERROR_MARKER}`, { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, launch.logFilePath, (s) => s), undefined)
      launch.cleanupLogFile?.()
    } finally {
      await cleanupDir(tmp)
    }

    // initialize._meta.modelState + non-double-counted usage settlement
    const init = parseInitializeResult({
      agentInfo: { name: 'grok', version: '2.0.0' }, authMethods: [{ id: 'xai-key' }],
      agentCapabilities: { sessionCapabilities: { resume: {} }, promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      _meta: { modelState: { availableModels: [{ id: 'grok-code-fast', name: 'Grok Code Fast', contextWindow: 131072 }], thinkingLevels: ['low', 'high'] } },
    })
    assert.deepEqual([init.agentVersion, init.resumable, init.supportsImages, init.supportsMcpHttp, init.initModels[0]?.id], ['2.0.0', true, true, true, 'grok-code-fast'])
    assert.deepEqual(init.initModels[0]!.supportedThinkingValues, ['low', 'high'])
    const session = parseSessionOpenResult({ sessionId: 's_grok_1' }, init.initModels)
    assert.deepEqual([session.sessionId, session.models.length, session.models[0]!.contextWindow], ['s_grok_1', 1, 131072])

    // 1000 + 200 + 50 + 300 = 1550 (thoughtTokens NOT double-counted)
    assert.deepEqual(settleAcpUsage({ inputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 300, thoughtTokens: 180 }), {
      inputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: 50, outputTokens: 300, thoughtTokens: 180, totalTokens: 1550,
    })
  })
})

describe('acp model whitelist, cursor routing, budgets, and read-only ask-bridge', () => {
  const sampleAgent = makeAgent()

  test('model/thinking whitelist, projectAcpModels, defaultCwd validation, and pool dirty check', () => {
    assert.deepEqual([resolveAgentModelAndThinking(sampleAgent, undefined, undefined).modelOption.id, resolveAgentModelAndThinking(sampleAgent, undefined, undefined).thinkingLevel], ['gemini-3-pro', 'medium'])
    assert.equal(resolveAgentModelAndThinking(sampleAgent, 'gemini-3-pro', 'off').thinkingLevel, undefined)

    expectThrowsCode(() => resolveAgentModelAndThinking(sampleAgent, 'tier/fast', undefined), 'acp_model_not_allowed')
    expectThrowsCode(() => resolveAgentModelAndThinking(sampleAgent, 'unknown-model', undefined), 'acp_model_not_allowed')
    expectThrowsCode(() => resolveAgentModelAndThinking(sampleAgent, 'gemini-3-pro', 'ultra'), 'validation_error')
    expectThrowsCode(() => resolveAgentModelAndThinking({ ...sampleAgent, selectedModels: [], lastProbe: { at: 1, nodeId: 'local', ok: true, availableModels: [{ id: 'gemini-3-pro' }] } }, undefined, undefined), 'acp_agent_no_models_configured')

    const synthetic = resolveAgentModelAndThinking({ ...sampleAgent, selectedModels: [], defaultModelId: undefined, defaultThinkingLevel: undefined }, 'default', undefined)
    assert.deepEqual([synthetic.modelOption.id, synthetic.isSyntheticDefault], ['default', true])

    const projected = projectAcpModels([
      makeAgent({ id: 'disabled-one', enabled: false }),
      makeAgent({ id: 'codex', name: 'Codex', defaultNodeId: 'remote-1', defaultCwd: '/srv/repo', selectedModels: [{ id: 'm1', displayName: 'Model 1', supportedThinkingValues: ['low', 'high'] }, { id: 'm2', contextWindow: 200_000 }] }),
      makeAgent({ id: 'minimal-cli', name: 'Minimal CLI', selectedModels: [], defaultModelId: undefined }),
      makeAgent({ id: 'unchecked-all', name: 'Unchecked All', selectedModels: [], defaultModelId: undefined, lastProbe: { at: 1, nodeId: 'local', ok: true, availableModels: [{ id: 'a' }] } }),
    ])
    assert.deepEqual(projected.map((m) => m.id), ['codex/m1', 'codex/m2', 'minimal-cli/default'])
    const [m1, m2, def] = projected as [typeof projected[0], typeof projected[1], typeof projected[2]]
    assert.deepEqual([m1.provider, m1.helmxContextWindowKnown, m1.helmxDefaultNodeId, m1.helmxDefaultCwd, getSupportedThinkingLevels(m1)], ['acp', false, 'remote-1', '/srv/repo', ['off', 'low', 'high']])
    assert.ok(m1.contextWindow > 0 && m1.maxTokens > 0)
    assert.deepEqual([m2.contextWindow, m2.helmxContextWindowKnown, getSupportedThinkingLevels(m2)], [200_000, true, ['off']])
    assert.deepEqual([def.id, def.helmxContextWindowKnown], ['minimal-cli/default', false])

    // defaultCwd validation, sanitizeAgentsDoc, resolveAcpRequestedTarget, pool dirty check
    for (const [inp, exp] of [[undefined, undefined], ['   ', undefined], [' /srv/repo ', '/srv/repo'], ['C:\\work\\app', 'C:\\work\\app'], ['\\\\srv\\share\\repo', '\\\\srv\\share\\repo']] as const) {
      assert.equal(assertValidOptionalCwd(inp), exp)
    }
    expectThrowsCode(() => assertValidOptionalCwd('./relative'), 'validation_error', 400)
    expectThrowsCode(() => assertValidOptionalCwd('~/repo'), 'validation_error', 400)

    const sanitized = sanitizeAgentsDoc({ version: 1, agents: [makeAgent({ id: 'valid-cwd', defaultNodeId: 'code2', defaultCwd: ' /srv/repo ' }), makeAgent({ id: 'invalid-cwd', defaultNodeId: 'code2', defaultCwd: './bad' })] })
    assert.equal(sanitized.agents.find((a) => a.id === 'valid-cwd')?.defaultCwd, '/srv/repo')
    assert.equal(sanitized.agents.find((a) => a.id === 'invalid-cwd')?.defaultCwd, undefined)

    const remote = { defaultNodeId: 'code2', defaultCwd: '/srv/repo' }
    assert.deepEqual(resolveAcpRequestedTarget(remote, {}), { nodeId: 'code2', cwd: '/srv/repo' })
    assert.deepEqual(resolveAcpRequestedTarget(remote, { nodeId: 'code2' }), { nodeId: 'code2', cwd: '/srv/repo' })
    assert.deepEqual(resolveAcpRequestedTarget(remote, { nodeId: 'other' }), { nodeId: 'other' })
    assert.deepEqual(resolveAcpRequestedTarget(remote, { cwd: '/srv/custom' }), { nodeId: 'code2', cwd: '/srv/custom' })
    assert.equal(isAgentConfigDirtyForPool(sampleAgent, { ...sampleAgent, defaultCwd: '/srv/new-dir' }, false), false)
  })

  test('cursor hashing, 5 route cases, 32 KiB handoff, 2 KiB LLM summary, non-retryable post-dispatch errors, and occupancy separation', () => {
    const sys1: Message = { role: 'system', content: 'sys v1', timestamp: 1 }
    const sys2: Message = { role: 'system', content: 'sys v2 changed dynamically', timestamp: 2 }
    const u1: Message = { role: 'user', content: 'hello', timestamp: 3 }
    const a1 = makeAssistant('hi there', { usage: { ...ZERO_USAGE, input: 1, output: 1, totalTokens: 2 } })
    const u2: Message = { role: 'user', content: 'follow up', timestamp: 5 }

    const ns1 = extractNonSystemMessages([sys1, u1, a1, u2])
    const ns2 = extractNonSystemMessages([sys2, u1, a1, u2])
    assert.equal(computeNonSystemPrefixHash(ns1, 2), computeNonSystemPrefixHash(ns2, 2))

    const baseBinding = {
      agentId: 'fake', acpSessionId: 'sess_1', nodeId: 'local', cwd: '/repo',
      syncedNonSystemCount: 2, syncedNonSystemHash: computeNonSystemPrefixHash(ns1, 2),
      sessionContextHash: 'opening', mcpAllowKey: 'k1', mcpStatus: 'mounted' as const, inFlight: false, resumable: true, loadable: false,
    }
    const llmInterleaved = extractNonSystemMessages([sys2, u1, a1, u2, a1, { role: 'user', content: 'back to acp', timestamp: 6 }])
    for (const [label, args, kind, reason] of [
      ['warm', { binding: baseBinding, hasWarmSlot: true, mcpAllowKey: 'k1', nonSystem: ns2 }, 'incremental_warm', undefined],
      ['cold', { binding: baseBinding, hasWarmSlot: false, mcpAllowKey: 'k1', nonSystem: ns2 }, 'incremental_cold_resume', undefined],
      ['unresumable', { binding: { ...baseBinding, resumable: false, loadable: false }, hasWarmSlot: false, mcpAllowKey: 'k1', nonSystem: ns2 }, 'unresumable_rebuild', undefined],
      ['crash', { binding: { ...baseBinding, inFlight: true }, hasWarmSlot: true, mcpAllowKey: 'k1', nonSystem: ns2 }, 'crash_recovery', undefined],
      ['llm-interleaved', { binding: baseBinding, hasWarmSlot: true, mcpAllowKey: 'k1', nonSystem: llmInterleaved }, 'fresh_new', undefined],
      ['mcp-changed', { binding: baseBinding, hasWarmSlot: false, mcpAllowKey: 'k2', nonSystem: ns2 }, 'fresh_new', 'mcp_allow_changed'],
    ] as const) {
      const route = decideAcpTurnRoute({ agentId: 'fake', nodeId: 'local', cwd: '/repo', sessionContextHash: 'opening', ...args })
      assert.equal(route.kind, kind, label)
      if (reason) assert.equal('reason' in route ? route.reason : undefined, reason, label)
    }

    for (const inFlight of [false, true]) {
      const route = decideAcpTurnRoute({
        ...baseBinding, binding: { ...baseBinding, inFlight }, sessionContextHash: 'changed', hasWarmSlot: true, nonSystem: ns2,
      })
      if (inFlight) assert.ok(route.kind === 'crash_recovery' && route.resume === undefined)
      else assert.equal(route.kind, 'fresh_new')
    }

    // Only the final user input is new, but a crash rebuild needs the entire trailing run.
    const messages = [u1, u2]
    for (const inFlight of [false, true]) {
      const binding = { ...baseBinding, syncedNonSystemCount: 1, syncedNonSystemHash: computeNonSystemPrefixHash(messages, 1), inFlight }
      const route = decideAcpTurnRoute({ ...baseBinding, binding, hasWarmSlot: false, nonSystem: messages })
      assert.equal(route.resume, binding)
      assert.deepEqual(selectTurnMessages(route, messages, false), { prior: [], currentUsers: [u2] })
      assert.deepEqual(selectTurnMessages(route, messages, true), inFlight ? { prior: [], currentUsers: messages } : { prior: [u1], currentUsers: [u2] })
    }

    const hugeMsgs = Array.from({ length: 40 }, (_, i) => i % 2 === 0
      ? { role: 'user' as const, content: `msg-${i} ${'x'.repeat(2000)}`, timestamp: i }
      : makeAssistant(`reply-${i} ${'y'.repeat(2000)}`, { timestamp: i }))
    const handoff = buildConversationHistoryHandoff(hugeMsgs)!
    assert.ok(Buffer.byteLength(handoff, 'utf8') <= ACP_HANDOFF_BUDGET_BYTES)
    assert.ok(handoff.includes('msg-0') && handoff.includes('reply-39') && handoff.includes('omitted to fit 32 KiB handoff budget'))

    const bigSummary = buildAcpWorkspaceHandoffSummary([{
      turnId: 't1', taskId: 1, attempt: 1, agentId: 'fake', agentName: 'Fake ACP', model: 'acp/fake/m1', upstreamModelId: 'm1',
      nodeId: 'local', cwd: '/repo', status: 'completed', mcpStatus: 'mounted', assistantTimestamp: 100, startedAt: 90, updatedAt: 100, finishedAt: 100,
      toolSteps: Array.from({ length: 15 }, (_, i) => ({ callId: `tc_${i}`, toolName: 'edit', status: 'done' as const, isError: false, input: { path: `src/file_${i}.ts`, extra: 'z'.repeat(120) }, resultText: `exit=0 ok ${'w'.repeat(100)}`, afterContentIndex: i })),
    }], (s) => s)!
    assert.ok(Buffer.byteLength(bigSummary, 'utf8') <= ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES && bigSummary.includes('<acp_workspace_summary readonly="true">'))

    for (const rawErr of [new HelmxError('acp_transport_closed', '502 connection closed / process terminated timeout', 502), new Error('socket hang up ECONNRESET 503 overloaded')]) {
      assert.equal(isRetryableAssistantError({ stopReason: 'error', errorMessage: formatNonRetryablePostDispatchError(rawErr, (s) => s) } as AssistantMessage), false)
    }

    // parseAcpContextOccupancy & separation from settleAcpUsage
    for (const [inp, exp] of [
      [{ sessionUpdate: 'usage_update', used: 23000, size: 1_000_000 }, { used: 23000, size: 1_000_000 }],
      [{ used: 0, size: 1_000_000 }, { used: 0, size: 1_000_000 }],
      [{ used: 24500 }, { used: 24500 }],
      [{ usage: { used: 12345, size: 200_000 } }, { used: 12345, size: 200_000 }],
      [{ used: 500, size: 0 }, { used: 500 }], [{ used: 500, size: -10 }, { used: 500 }], [{ used: 500, size: 1.5 }, { used: 500 }],
    ] as const) {
      assert.deepEqual(parseAcpContextOccupancy(inp), exp)
    }
    for (const bad of [null, undefined, 'bad', {}, { size: 1_000_000 }, { used: -1 }, { used: 1.5 }, { used: Number.NaN }, { used: '100' }]) {
      assert.equal(parseAcpContextOccupancy(bad), undefined)
    }
    const occOnly = { sessionUpdate: 'usage_update', used: 25000, size: 1_000_000 }
    assert.equal(settleAcpUsage(occOnly), undefined)
    assert.deepEqual(settleAcpUsage({ ...occOnly, inputTokens: 100, outputTokens: 50, thoughtTokens: 20 }), { inputTokens: 100, outputTokens: 50, thoughtTokens: 20, totalTokens: 150 })
    assert.equal(classifyAcpSoftError(AGY_SOFT_ERROR_MARKER, settleAcpUsage(occOnly), undefined, (s) => s)?.message, AGY_SOFT_ERROR_MARKER)

    assert.equal(parseSessionOpenResult({ sessionId: 's_cfg', configOptions: [{ id: 'model', category: 'model', currentValue: 'm-active', options: [{ value: 'm-active', name: 'Active' }, { value: 'm-other', name: 'Other' }] }] }).currentModelId, 'm-active')
    assert.equal(parseSessionOpenResult({ sessionId: 's_mod', models: { currentModelId: 'm-beta', availableModels: [{ id: 'm-alpha' }, { id: 'm-beta' }] } }).currentModelId, 'm-beta')
  })

  test('SessionModeState, ask-bridge read-only escalation, <=8KiB session context, <=4KiB turn constraints, and handoff 1.5KiB + Executed polish', async () => {
    const withModes = parseSessionOpenResult({
      sessionId: 's_modes',
      modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan', description: 'Read-only planning' }] },
    })
    assert.equal(withModes.currentModeId, 'code')
    assert.equal(findReadOnlySessionModeId(withModes.availableModes), 'plan')
    assert.equal(resolveDefaultSessionModeId(withModes.availableModes, 'code'), 'code')
    assert.equal(resolveDefaultSessionModeId(withModes.availableModes, 'plan'), 'code')
    assert.equal(resolveDefaultSessionModeId([{ id: 'plan' }], 'plan'), 'plan')
    for (const [m, exp] of [['read-only', true], ['read_only', true], ['architect', true], ['code', false]] as const) assert.equal(isReadOnlySessionModeId(m), exp)
    for (const [k, exp] of [['read', true], ['search', true], ['think', true], ['edit', false], ['execute', false], [undefined, false]] as const) assert.equal(isStrictlyReadOnlyPermissionKind(k), exp)

    assert.equal(parsePermissionRequest({ toolCall: { toolCallId: 'tc_1', title: 'Edit app.ts', kind: 'edit' }, options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }] }).toolKind, 'edit')

    const createdAsks: Array<{ title: string; description?: string; kind: string }> = []
    const roCtx = {
      host: { redact: (s: string) => s, createAsk: async (spec: { title: string; description?: string; kind: string }) => { createdAsks.push(spec); return { askId: 'ask-1', status: 'answered', decision: 'reject_once', answers: {} } } } as never,
      agentId: 'fake', parentConversationId: 1, approvalMode: 'auto' as const, isReadOnly: () => true, onEnterAsk: () => {}, onLeaveAsk: () => {},
    }
    assert.deepEqual(
      await handleAcpInboundRequest('session/request_permission', { toolCall: { toolCallId: 'tc_r', title: 'Read foo.ts', kind: 'read' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] }, roCtx),
      { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    )
    assert.equal(createdAsks.length, 0)
    assert.deepEqual(
      await handleAcpInboundRequest('session/request_permission', { toolCall: { toolCallId: 'tc_e', title: 'Edit foo.ts', kind: 'edit' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }] }, roCtx),
      { outcome: { outcome: 'selected', optionId: 'reject_once' } },
    )
    assert.equal(createdAsks.length, 1)
    assert.equal(createdAsks[0]!.kind, 'approval')
    assert.ok(createdAsks[0]!.description?.toLowerCase().includes('read-only'))

    // Session context & turn constraints
    assert.deepEqual([ACP_SESSION_CONTEXT_BUDGET_BYTES, ACP_TURN_CONSTRAINTS_BUDGET_BYTES], [8 * 1024, 4 * 1024])
    assert.equal(extractSystemSections([{ role: 'system', content: 'base', sections: { 'profile.system': 'You are a concise architect.' }, timestamp: 1 }] as unknown as Message[]).get('profile.system'), 'You are a concise architect.')
    assert.equal(buildAcpSessionContextPrefix({ profileSystemPrompt: '   ', contributions: [{ pluginId: 'builtin:a', id: 'blank', text: ' \n\t ' }] }), undefined)

    const unsorted: ResolvedExternalAgentContextContribution[] = [
      { pluginId: 'plugin:z', id: 'default-prio', text: '<z_block>secret=TOK_1</z_block>' },
      { pluginId: 'plugin:b', id: 'b-id', priority: 80, text: '<b_second>B2</b_second>' },
      { pluginId: 'plugin:b', id: 'a-id', priority: 80, text: '<b_first>B1</b_first>' },
      { pluginId: 'plugin:a', id: 'z-id', priority: 80, text: '<a_first>A1</a_first>' },
      { pluginId: 'plugin:top', id: 'first', priority: 100, text: '<top_block>TOP secret=TOK_1</top_block>' },
      { pluginId: 'plugin:blank', id: 'empty', priority: 200, text: '   ' },
      { pluginId: 'plugin:low', id: 'neg', priority: -10, text: '<low_block>LOW</low_block>' },
    ]
    const sessionCtx = buildAcpSessionContextPrefix({ profileSystemPrompt: 'Profile rule secret=TOK_1.', contributions: unsorted, redact: (s) => s.replace(/TOK_1/g, '[REDACTED]') })!
    assert.ok(sessionCtx.startsWith('<helmx_session_context>\n') && sessionCtx.endsWith('\n</helmx_session_context>') && !sessionCtx.includes('TOK_1'))
    const ordered = ['<profile_instructions>', '<top_block>TOP secret=[REDACTED]</top_block>', '<a_first>A1</a_first>', '<b_first>B1</b_first>', '<b_second>B2</b_second>', '<z_block>secret=[REDACTED]</z_block>', '<low_block>LOW</low_block>']
    ordered.reduce((prev, marker) => { const idx = sessionCtx.indexOf(marker); assert.ok(idx > prev, `order ${marker}`); return idx }, -1)
    assert.ok(Buffer.byteLength(sessionCtx, 'utf8') <= ACP_SESSION_CONTEXT_BUDGET_BYTES)

    const hugeCtx = buildAcpSessionContextPrefix({
      profileSystemPrompt: '指令🚀'.repeat(4_000),
      contributions: [
        { pluginId: 'plugin:big', id: 'large', priority: 100, text: `<big>\n${'M'.repeat(12_000)}\n</big>` },
        { pluginId: 'plugin:small', id: 'keep', priority: 50, text: '<small_rules>MUST_SURVIVE_INTACT</small_rules>' },
      ],
    })!
    assert.ok(Buffer.byteLength(hugeCtx, 'utf8') <= ACP_SESSION_CONTEXT_BUDGET_BYTES && hugeCtx.includes('<profile_instructions>') && hugeCtx.includes('<big>') && hugeCtx.includes('<small_rules>MUST_SURVIVE_INTACT</small_rules>'))

    assert.equal(buildAcpTurnConstraints({ readOnly: false, contributions: [] }), undefined)
    assert.equal(buildAcpTurnConstraints({ readOnly: false, contributions: [{ pluginId: 'plugin:x', id: 'empty', text: '  ' }] }), undefined)
    const nonRo = buildAcpTurnConstraints({
      readOnly: false,
      contributions: [{ pluginId: 'plugin:b', id: 'second', priority: 50, text: '<c2>secret=SEC</c2>' }, { pluginId: 'plugin:a', id: 'first', priority: 80, text: '<c1>coord</c1>' }],
      redact: (s) => s.replace(/SEC/g, '[REDACTED]'),
    })!
    assert.ok(!nonRo.includes('<read_only_mode>') && !nonRo.includes('SEC') && nonRo.indexOf('<c1>coord</c1>') < nonRo.indexOf('<c2>secret=[REDACTED]</c2>'))

    assert.ok(buildAcpTurnConstraints({ readOnly: true, contributions: [] })!.includes('<read_only_mode>'))
    const roBlank = buildAcpTurnConstraints({ readOnly: true, contributions: [{ pluginId: 'plugin:plan', id: 'mode', priority: 100, coversReadOnly: true, text: '   ' }, { pluginId: 'plugin:coord', id: 'rules', priority: 80, text: '<coord>rules</coord>' }] })!
    assert.ok(roBlank.includes('<read_only_mode>') && roBlank.includes('<coord>rules</coord>'))
    const roCovered = buildAcpTurnConstraints({ readOnly: true, contributions: [{ pluginId: 'plugin:plan', id: 'mode', priority: 100, coversReadOnly: true, text: '<plan_mode>Plan only.</plan_mode>' }, { pluginId: 'plugin:coord', id: 'rules', priority: 80, text: '<coord>rules</coord>' }] })!
    assert.ok(roCovered.includes('<plan_mode>Plan only.</plan_mode>') && roCovered.includes('<coord>rules</coord>') && !roCovered.includes('<read_only_mode>'))
    const hugeCon = buildAcpTurnConstraints({ readOnly: true, contributions: [{ pluginId: 'plugin:a', id: 'big', priority: 100, text: `<huge>${'约束🔒'.repeat(2_000)}</huge>` }, { pluginId: 'plugin:b', id: 'small', priority: 50, text: '<tiny>KEEP_ME</tiny>' }] })!
    assert.ok(Buffer.byteLength(hugeCon, 'utf8') <= ACP_TURN_CONSTRAINTS_BUDGET_BYTES && hugeCon.includes('<read_only_mode>') && hugeCon.includes('<tiny>KEEP_ME</tiny>'))

    // Handoff 1536 B toolResult cap + <= 300 B [Executed: ...] summary
    const handoffMsgs: Message[] = [
      { role: 'user', content: 'Check status and read huge log', timestamp: 10 },
      makeAssistant('Checked repo and edited file.', { responseId: 'acp_turn_1_1_1', timestamp: 20 }),
      { role: 'toolResult', toolCallId: 'tc_big_read', toolName: 'read', isError: false, content: [{ type: 'text', text: `HEAD_MARKER_${'a'.repeat(8000)}_TAIL_MARKER` }], timestamp: 30 },
      { role: 'user', content: 'Follow-up after huge read', timestamp: 40 },
    ]
    const baseArchived = { turnId: 'acp_turn_1_1_1', taskId: 1, attempt: 1, assistantTimestamp: 20, agentId: 'fake', agentName: 'Fake', model: 'acp/fake/m1', upstreamModelId: 'm1', nodeId: 'local', cwd: '/repo', status: 'completed' as const, mcpStatus: 'mounted' as const, startedAt: 15, updatedAt: 20 }
    const polished = buildConversationHistoryHandoff(extractNonSystemMessages(handoffMsgs), ACP_HANDOFF_BUDGET_BYTES, {
      archivedTurns: [{ ...baseArchived, toolSteps: [{ callId: 'c1', toolName: 'bash', status: 'done', isError: false, input: { command: 'git status' }, afterContentIndex: 0 }, { callId: 'c2', toolName: 'edit', status: 'done', isError: false, input: { path: 'src/a.ts' }, afterContentIndex: 0 }] }],
    })!
    assert.ok(polished.includes('HEAD_MARKER_') && polished.includes('_TAIL_MARKER') && polished.includes('omitted middle of tool output') && polished.includes('[Executed: bash(git status), edit(src/a.ts)]'))
    const toolChunk = polished.split('\n\n').find((p) => p.startsWith('[ToolResult: read (ok)]'))!
    assert.ok(Buffer.byteLength(toolChunk, 'utf8') <= ACP_HANDOFF_TOOL_RESULT_MAX_BYTES)

    const manyExec = buildConversationHistoryHandoff(extractNonSystemMessages(handoffMsgs.slice(0, 2)), ACP_HANDOFF_BUDGET_BYTES, {
      archivedTurns: [{ ...baseArchived, toolSteps: Array.from({ length: 20 }, (_, i) => ({ callId: `c_${i}`, toolName: 'edit', status: 'done' as const, isError: false, input: { path: `packages/plugins/src/acp/very_long_module_name_${i}.ts` }, afterContentIndex: 0 })) }],
    })!
    const execLine = manyExec.split('\n').find((l) => l.startsWith('[Executed: '))!
    assert.ok(execLine.endsWith(']') && Buffer.byteLength(execLine, 'utf8') <= ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES)
  })
})

describe('acp inline effort suffix lock, family aggregation, configOptions & _meta capabilities', () => {
  test('extractInlineModelEffort, closestEffort, sanitizeModelOptions, and projectAcpModels lock inline-suffixed models', () => {
    assert.deepEqual(ACP_EFFORT_ORDER, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    for (const [id, exp] of [
      ['gemini-4-hydrogen-high', { baseId: 'gemini-4-hydrogen', effort: 'high' }],
      ['Gemini-4-Hydrogen-XHIGH', { baseId: 'Gemini-4-Hydrogen', effort: 'xhigh' }],
      ['gpt-oss-120b-medium', { baseId: 'gpt-oss-120b', effort: 'medium' }],
      ['claude-opus-4-6', undefined], ['high', undefined], ['-high', undefined], ['   -low', undefined],
    ] as const) {
      assert.deepEqual(extractInlineModelEffort(id), exp)
    }
    for (const [target, avail, exp] of [
      ['high', ['low', 'HIGH'], 'HIGH'], ['medium', ['low', 'high'], 'high'], ['medium', ['high', 'low'], 'high'],
      ['minimal', ['low', 'high'], 'low'], ['max', ['low', 'medium', 'high'], 'high'], ['xhigh', ['minimal', 'high'], 'high'],
      ['ultra', ['low', 'high'], undefined], ['', ['low', 'high'], undefined], ['high', [], undefined],
    ] as const) {
      assert.equal(closestEffort(target, avail), exp)
    }

    const polluted: AcpModelOption[] = [
      { id: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'], contextWindow: 1_000_000 },
      { id: 'gpt-oss-120b-medium', displayName: 'GPT OSS 120B (Medium)', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
      { id: 'gemini-4-argon', displayName: 'Gemini 4 Argon', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
      { id: 'gemini-4-lithium', displayName: 'Gemini 4 Lithium', supportedThinkingValues: ['low', 'high'], effortModelIds: { low: 'gemini-4-lithium-low', high: 'gemini-4-lithium-high' }, defaultEffort: 'high' },
    ]
    const sanitized = sanitizeModelOptions(polluted)
    assert.deepEqual([sanitized[0]!.thinkingOptionId, sanitized[0]!.supportedThinkingValues, sanitized[0]!.contextWindow], [undefined, undefined, 1_000_000])
    assert.deepEqual([sanitized[1]!.thinkingOptionId, sanitized[1]!.supportedThinkingValues], [undefined, undefined])
    assert.deepEqual(sanitized[2]!.supportedThinkingValues, ['low', 'high'])
    assert.deepEqual([sanitized[3]!.effortModelIds, sanitized[3]!.defaultEffort], [{ low: 'gemini-4-lithium-low', high: 'gemini-4-lithium-high' }, 'high'])

    const rawAgent = makeAgent({ id: 'ext', name: 'External', command: 'ext-cli', selectedModels: polluted, defaultModelId: undefined, defaultThinkingLevel: undefined })
    const projected = projectAcpModels([rawAgent])
    for (const [id, reasoning, levels] of [
      ['ext/gemini-4-hydrogen-high', false, ['off']],
      ['ext/gpt-oss-120b-medium', false, ['off']],
      ['ext/gemini-4-argon', true, ['off', 'low', 'high']],
      ['ext/gemini-4-lithium', true, ['off', 'low', 'high']],
    ] as const) {
      const m = projected.find((x) => x.id === id)!
      assert.equal(m.reasoning, reasoning)
      assert.deepEqual(getSupportedThinkingLevels(m), levels)
      if (!reasoning) assert.equal(m.thinkingLevelMap, undefined)
    }

    assert.equal(resolveAgentModelAndThinking({ ...rawAgent, selectedModels: sanitized, defaultThinkingLevel: 'medium' }, 'gemini-4-hydrogen-high', 'medium').thinkingLevel, undefined)
    assert.equal(resolveAgentModelAndThinking({ ...rawAgent, selectedModels: sanitized }, 'gemini-4-lithium', 'medium').thinkingLevel, 'high')

    const probed = sanitizeAgentsDoc({ version: 1, agents: [{ ...rawAgent, lastProbe: { at: 1700000000000, nodeId: 'local', ok: true, availableModels: polluted } }] }).agents[0]!.lastProbe?.availableModels ?? []
    assert.equal(probed.find((m) => m.id === 'gemini-4-hydrogen-high')?.supportedThinkingValues, undefined)
    assert.equal(probed.find((m) => m.id === 'gpt-oss-120b-medium')?.supportedThinkingValues, undefined)
    assert.deepEqual(probed.find((m) => m.id === 'gemini-4-lithium')?.effortModelIds, { low: 'gemini-4-lithium-low', high: 'gemini-4-lithium-high' })
  })

  test('parseSessionOpenResult, aggregateEffortModelFamilies, extractConfigOptionsState, and per-model _meta capabilities', () => {
    const bare = parseSessionOpenResult({
      sessionId: 'sess_bare_1',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'gemini-4-argon', options: [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }, { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      ],
      models: { currentModelId: 'gemini-4-argon', availableModels: [{ id: 'gemini-4-argon-low', contextWindow: 1_000_000 }, { id: 'gemini-4-argon-high', contextWindow: 1_000_000 }, { id: 'gpt-oss-120b-medium', contextWindow: 128_000 }] },
    })
    assert.deepEqual(bare.models.map((m) => m.id), ['gemini-4-argon', 'gpt-oss-120b-medium'])
    assert.deepEqual([bare.models[0]!.supportedThinkingValues, bare.models[0]!.contextWindow], [['low', 'high'], 1_000_000])
    assert.deepEqual([bare.models[1]!.supportedThinkingValues, bare.models[1]!.thinkingOptionId, bare.models[1]!.contextWindow], [undefined, undefined, 128_000])

    const flat = parseSessionOpenResult({
      sessionId: 'sess_flat_1',
      configOptions: [{
        id: 'model', category: 'model', currentValue: 'gemini-4-hydrogen-high',
        options: [
          { value: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }, { value: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          { value: 'model-beta-low', name: 'Model Beta (Low)' }, { value: 'model-beta-medium', name: 'Model Beta (Medium)' },
          { value: 'model-gamma-minimal', name: 'Model Gamma (Minimal)' }, { value: 'model-gamma-xhigh', name: 'Model Gamma (XHigh)' },
          { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
        ],
      }],
      models: { availableModels: [{ id: 'gemini-4-hydrogen-high', contextWindow: 1_048_576 }, { id: 'gemini-4-hydrogen-low', contextWindow: 1_048_576 }] },
    })
    assert.deepEqual(flat.models.map((m) => m.id), ['gemini-4-hydrogen', 'model-beta', 'model-gamma', 'gpt-oss-120b-medium'])
    assert.deepEqual([flat.models[0]!.displayName, flat.models[0]!.supportedThinkingValues, flat.models[0]!.effortModelIds, flat.models[0]!.defaultEffort, flat.models[0]!.contextWindow], ['Gemini 4 Hydrogen', ['low', 'high'], { low: 'gemini-4-hydrogen-low', high: 'gemini-4-hydrogen-high' }, 'high', 1_048_576])
    assert.deepEqual([flat.models[1]!.defaultEffort, flat.models[2]!.defaultEffort, flat.models[3]!.effortModelIds, flat.models[3]!.supportedThinkingValues], ['medium', 'xhigh', undefined, undefined])
    assert.deepEqual(aggregateEffortModelFamilies([{ id: 'foo', displayName: 'Foo' }, { id: 'foo-low', displayName: 'Foo (Low)' }, { id: 'foo-high', displayName: 'Foo (High)' }]).map((m) => m.id), ['foo', 'foo-low', 'foo-high'])

    // extractConfigOptionsState
    assert.equal(extractConfigOptionsState(undefined), undefined)
    assert.equal(extractConfigOptionsState({}), undefined)
    assert.deepEqual(extractConfigOptionsState({
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'm1', options: [{ group: 'G1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] }] },
        { id: 'effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    }), { modelConfigOptionId: 'model', modelOptionValues: ['m1', 'm2'], currentModelId: 'm1', thinkingConfigOptionId: 'effort', thinkingValues: ['low', 'high'], currentThinkingValue: 'high' })
    assert.deepEqual(extractConfigOptionsState([{ id: 'model', category: 'model', currentValue: 'm2', options: [{ value: 'm1' }, { value: 'm2' }] }]), { modelConfigOptionId: 'model', modelOptionValues: ['m1', 'm2'], currentModelId: 'm2' })

    // Canonical configOptions over legacy models + per-model _meta + heterogeneous defaultThinkingLevel clamping
    const agyLike = parseSessionOpenResult({
      sessionId: 'sess_agy_1',
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }, { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })) },
      ],
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', contextWindow: 1_048_576 },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', contextWindow: 1_000_000 },
          { modelId: 'legacy-phantom-model', name: 'Legacy Phantom' },
        ],
      },
    })
    assert.equal(agyLike.currentModelId, 'gemini-4-neon')
    assert.deepEqual(agyLike.models.map((m) => m.id), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5'])
    assert.deepEqual([agyLike.models[0]!.defaultEffort, agyLike.models[0]!.contextWindow, agyLike.models[3]!.contextWindow, agyLike.explicitThinkingModelIds], ['high', 1_048_576, 1_000_000, undefined])

    const withMeta = parseSessionOpenResult({
      sessionId: 'sess_meta_1',
      configOptions: [
        {
          id: 'model', category: 'model', currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon', _meta: { supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', contextWindow: 1_048_576 } },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', _meta: { supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium', contextWindow: 1_000_000 } },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', _meta: { supportedThinkingValues: [] } },
          ],
        },
        { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value })) },
      ],
    })
    assert.deepEqual(withMeta.explicitThinkingModelIds, ['gemini-4-neon', 'claude-opus-5-5', 'gemini-pro-orchestrator-neon'])
    assert.deepEqual([withMeta.models[0]!.supportedThinkingValues, withMeta.models[0]!.defaultEffort, withMeta.models[0]!.contextWindow], [['low', 'medium', 'high', 'xhigh'], 'high', 1_048_576])
    assert.deepEqual([withMeta.models[1]!.supportedThinkingValues, withMeta.models[1]!.defaultEffort, withMeta.models[1]!.contextWindow], [['low', 'medium', 'high'], 'medium', 1_000_000])
    assert.deepEqual([withMeta.models[2]!.supportedThinkingValues, withMeta.models[2]!.thinkingOptionId, withMeta.models[2]!.defaultEffort], [undefined, undefined, undefined])

    const san = sanitizeModelOptions([{ id: 'orch', defaultEffort: 'high' }, { id: 'opus', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'xhigh' }, { id: 'neon', supportedThinkingValues: ['low', 'high'], defaultEffort: 'HIGH' }])
    assert.deepEqual(san.map((m) => m.defaultEffort), [undefined, undefined, 'high'])

    const hetero = makeAgent({ selectedModels: withMeta.models, defaultModelId: 'gemini-4-neon', defaultThinkingLevel: 'xhigh' })
    assert.equal(resolveAgentModelAndThinking(hetero, 'gemini-4-neon', undefined).thinkingLevel, 'xhigh')
    assert.equal(resolveAgentModelAndThinking(hetero, 'claude-opus-5-5', undefined).thinkingLevel, 'high')
    assert.equal(resolveAgentModelAndThinking(hetero, 'gemini-pro-orchestrator-neon', undefined).thinkingLevel, undefined)
    expectThrowsCode(() => resolveAgentModelAndThinking(hetero, 'claude-opus-5-5', 'xhigh'), 'validation_error')
  })
})

describe('acp scoped form elicitation, security warnings, and soft-error slot healing', () => {
  test('elicitation advertisement, security warning, _other/multi-select schema mapping, and soft-error classification', async () => {
    const defaultInit = buildInitializeParams() as { clientCapabilities: Record<string, unknown> }
    assert.equal('elicitation' in defaultInit.clientCapabilities, false)
    assert.deepEqual((buildInitializeParams({ enableFormElicitation: true }) as { clientCapabilities: Record<string, unknown> }).clientCapabilities['elicitation'], { form: {} })

    assert.equal(
      parsePermissionRequest({
        toolCall: { toolCallId: 'tc_perm_1', title: 'Run rm -rf', kind: 'execute' },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always', _meta: { 'agy.security.warning': { message: 'Permits destructive shell commands permanently.' } } }],
      }).securityWarning,
      'Permits destructive shell commands permanently.',
    )

    const askedSpecs: Array<import('@helmx/protocol').AskCreateSpec> = []
    const mkCtx = (approvalMode: 'auto' | 'ask', answers: Record<string, unknown>, decision?: string) => ({
      host: { redact: (s: string) => s, createAsk: async (spec: import('@helmx/protocol').AskCreateSpec) => { askedSpecs.push(spec); return { id: 'ask-1', status: 'answered' as const, answers, decision } } } as never,
      agentId: 'agy', parentConversationId: 1, approvalMode, onEnterAsk: () => {}, onLeaveAsk: () => {},
    })

    assert.deepEqual(
      await handleAcpInboundRequest('session/request_permission', { toolCall: { toolCallId: 'tc_perm_1', title: 'Run command', kind: 'execute' }, options: [{ optionId: 'opt_a', name: 'Allow', kind: 'allow_once', _meta: { 'agy.security.warning': { title: 'High risk' } } }] }, mkCtx('ask', {}, 'opt_a')),
      { outcome: { outcome: 'selected', optionId: 'opt_a' } },
    )
    assert.match(String(askedSpecs[0]!.description ?? ''), /Security warning: High risk/)

    assert.deepEqual(
      await handleAcpInboundRequest('session/request_permission', { toolCall: { toolCallId: 'interaction_pick_db', title: 'Pick DB' }, options: [{ optionId: 'opt_a', name: 'Postgres' }] }, mkCtx('auto', {}, 'opt_a')),
      { outcome: { outcome: 'selected', optionId: 'opt_a' } },
    )
    assert.deepEqual(askedSpecs[1]!.decisions, [{ value: 'opt_a', label: 'Postgres', validateAnswers: true }])

    // Elicitation url declined; form maps oneOf + _other + array anyOf
    assert.deepEqual(
      await handleAcpInboundRequest('elicitation/create', { mode: 'url', url: 'http://127.0.0.1:9999/cb', elicitationId: 'el-1', message: 'Sign in' }, { host: { redact: (s: string) => s, createAsk: async () => { throw new Error('must not ask') } } as never, agentId: 'agy', parentConversationId: 1, approvalMode: 'auto', onEnterAsk: () => {}, onLeaveAsk: () => {} }),
      { action: 'decline' },
    )

    const accepted = await handleAcpInboundRequest(
      'elicitation/create',
      {
        mode: 'form', message: 'Configure deployment',
        requestedSchema: {
          properties: {
            framework: { type: 'string', title: 'Framework', oneOf: [{ const: 'vite', title: 'Vite', description: 'Fast ESM bundler' }, { const: 'other', title: 'Other' }] },
            framework_other: { type: 'string', title: 'Custom framework' },
            features: { type: 'array', title: 'Features', items: { anyOf: [{ const: 'lint', title: 'Lint' }, { const: 'tests', title: 'Tests' }] } },
          },
          required: ['framework'],
        },
      },
      mkCtx('auto', { framework: 'esbuild', features: ['lint', 'tests'] }),
    )
    const properties = askedSpecs[2]!.inputSchema['properties'] as Record<string, Record<string, unknown>>
    assert.deepEqual(Object.keys(properties), ['framework', 'features'])
    assert.ok(Array.isArray(properties['framework']?.['anyOf']))
    assert.equal(properties['features']?.['type'], 'array')
    assert.deepEqual(accepted, { action: 'accept', content: { framework: 'other', framework_other: 'esbuild', features: ['lint', 'tests'] } })

    // Retry noise, soft errors, and session invalidation
    assert.deepEqual([isAcpRetryNoiseChunk('⚠ Model produced invalid output.\n'), isAcpRetryNoiseChunk('Here is the answer.')], [true, false])
    for (const [text, usage, expected] of [
      ['Agent connection was lost and could not be re-established: Failed to rebuild agent: corrupted state', undefined, { errorCode: 'acp_session_lost', sessionInvalidated: true }],
      ['⚠ UNAUTHENTICATED (code 401): token expired', undefined, { errorCode: 'acp_auth_required', sessionInvalidated: true }],
      ['⚠ agent executor error: upstream 503', undefined, { errorCode: 'acp_upstream_error', sessionInvalidated: false }],
      ['I fixed the bug where `⚠ UNAUTHENTICATED (code 401)` appeared in logs.', { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, undefined],
    ] as const) {
      const res = classifyAcpSoftError(text, usage, undefined, (s) => s)
      assert.deepEqual(res ? { errorCode: res.errorCode, sessionInvalidated: res.sessionInvalidated } : undefined, expected)
    }
    assert.equal(isAcpSessionInvalidatedError(new HelmxError('acp_session_lost', 'lost', 502)), true)
    assert.equal(isAcpSessionInvalidatedError(new Error('RPC error: Unknown session id s_1')), true)
    assert.equal(isAcpSessionInvalidatedError(new Error('transient timeout')), false)
  })
})
