/**
 * Unit tests for `builtin:acp` JSON-RPC 2.0 transport, 16 MiB frame ceiling,
 * launch preparation, non-double-counted usage settlement,
 * model/thinking resolution, and byte-constant prompt catalog.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'vitest'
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
  extractNonSystemMessages,
  extractSystemSections,
  type ResolvedExternalAgentContextContribution,
} from '../src/acp/cursor.js'
import {
  handleAcpInboundRequest,
  isStrictlyReadOnlyPermissionKind,
  parsePermissionRequest,
} from '../src/acp/ask-bridge.js'
import {
  formatNonRetryablePostDispatchError,
  projectAcpModels,
} from '../src/acp/provider.js'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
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
  extractAgySoftErrorDetail,
  extractConfigOptionsState,
  extractInlineModelEffort,
  findReadOnlySessionModeId,
  isAcpRetryNoiseChunk,
  isAcpSessionInvalidatedError,
  isAgyCommand,
  isAgentConfigDirtyForPool,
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
import { AcpJsonRpcTransport } from '../src/acp/protocol.js'
import { cleanupDir, deferred, makeTempDir,
  assertRejectsCode,
} from './helpers/plugin-test-env.js'

function createMemoryPipe(): {
  pipe: PipeProcessHandle
  pushStdout: (chunk: string) => void
  pushStderr: (chunk: string) => void
  sentFrames: () => Array<Record<string, unknown>>
  exitNow: (code: number | null, signal?: string | null) => void
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const exitDef = deferred<{ exitCode: number | null; signal: string | null }>()
  let stdinBuf = ''
  stdin.on('data', (chunk) => {
    stdinBuf += chunk.toString('utf8')
  })

  const pipe: PipeProcessHandle = {
    pipeId: 'mem-pipe-1',
    stdin,
    stdout,
    stderr,
    exited: exitDef.promise,
    kill: () => {
      exitDef.resolve({ exitCode: null, signal: 'SIGTERM' })
    },
    close: () => {
      stdin.end()
      stdout.end()
      stderr.end()
      exitDef.resolve({ exitCode: 0, signal: null })
    },
  }

  return {
    pipe,
    pushStdout: (chunk) => stdout.write(chunk),
    pushStderr: (chunk) => stderr.write(chunk),
    sentFrames: () =>
      stdinBuf
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    exitNow: (exitCode, signal = null) => exitDef.resolve({ exitCode, signal }),
  }
}

describe('acp JSON-RPC 2.0 transport', () => {
  test('correlates newline-delimited requests, CRLF frames, notifications, and inbound requests', async () => {
    const mem = createMemoryPipe()
    const notifications: Array<{ method: string; params: unknown }> = []
    const transport = new AcpJsonRpcTransport({
      pipe: mem.pipe,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: async (method, params) => {
        if (method === 'session/request_permission') {
          return { outcome: { outcome: 'selected', optionId: 'allow_once' }, echo: params }
        }
        return {}
      },
    })

    const reqPromise = transport.request('initialize', buildInitializeParams())
    const sent = mem.sentFrames()
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!['method'], 'initialize')
    // Compliance: honest clientInfo, NEVER zed spoofing
    const clientInfo = (sent[0]!['params'] as Record<string, unknown>)['clientInfo'] as Record<string, unknown>
    assert.equal(clientInfo['name'], ACP_CLIENT_NAME)
    assert.notEqual(clientInfo['name'], 'zed')

    // Send CRLF notification + response + inbound request in split chunks
    mem.pushStdout('{"jsonrpc":"2.0","method":"session/update","params":{"ok":1}}\r\n')
    mem.pushStdout(`{"jsonrpc":"2.0","id":${String(sent[0]!['id'])},"result":{"protocolVersion":1}}\n`)
    mem.pushStdout('{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"toolCallId":"tc1"}}\n')

    const initRes = await reqPromise
    assert.deepEqual(initRes, { protocolVersion: 1 })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.method, 'session/update')

    // Wait a microtask for inbound request response
    await new Promise((r) => setTimeout(r, 10))
    const allSent = mem.sentFrames()
    const inboundReply = allSent.find((f) => f['id'] === 99)
    assert.ok(inboundReply !== undefined)
    assert.deepEqual((inboundReply['result'] as Record<string, unknown>)['outcome'], {
      outcome: 'selected',
      optionId: 'allow_once',
    })
    transport.close()
  })

  test('enforces strict single-frame byte ceiling (16 MiB default, configurable for test)', async () => {
    const mem = createMemoryPipe()
    const transport = new AcpJsonRpcTransport({
      pipe: mem.pipe,
      maxLineBytes: 256,
    })

    const pending = transport.request('session/prompt', { sessionId: 's1', prompt: [] })
    mem.pushStdout('x'.repeat(300))

    await assertRejectsCode(() => pending, 'acp_frame_too_large')
    assert.equal(transport.isClosed, true)
  })

  test('rejects pending requests with redacted stderr tail when process exits unexpectedly', async () => {
    const mem = createMemoryPipe()
    const transport = new AcpJsonRpcTransport({
      pipe: mem.pipe,
      redact: (t) => t.replace(/SUPER_SECRET_123/g, '[REDACTED]'),
    })

    const pending = transport.request('session/new', { cwd: '/tmp', mcpServers: [] })
    mem.pushStderr('fatal crash: token=SUPER_SECRET_123\n')
    mem.exitNow(1)

    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'acp_process_exited')
      assert.ok(!err.message.includes('SUPER_SECRET_123'))
      assert.ok(err.message.includes('[REDACTED]'))
      return true
    })
  })
})

describe('acp launch preparation & usage settlement', () => {
  test('agy command auto-injects --log-file & AGY_CLI_DISABLE_AUTO_UPDATE, extracts soft error, and parses effort/grouped options', async () => {
    assert.equal(isAgyCommand('agy'), true)
    assert.equal(isAgyCommand('/usr/local/bin/agy'), true)
    assert.equal(isAgyCommand('claude-agent-acp'), false)
    assert.deepEqual(
      orderAuthMethodsForHeadless([
        { id: 'chatgpt', name: 'ChatGPT Login' },
        { id: 'custom-method', name: 'Custom' },
        { id: 'codex-api-key', name: 'Codex API Key' },
        { id: 'openai-api-key', name: 'OpenAI API Key' },
      ]).map((m) => m.id),
      ['codex-api-key', 'openai-api-key', 'custom-method', 'chatgpt'],
    )

    // Claude Agent ACP `id: 'effort'` + grouped ACP SessionConfigSelectOptions
    const claudeCatalog = parseSessionOpenResult({
      sessionId: 'sess_claude_1',
      configOptions: [
        {
          id: 'model',
          options: [
            {
              group: 'Anthropic',
              options: [
                { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
                { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
              ],
            },
          ],
        },
        {
          id: 'effort',
          options: [
            {
              group: 'Levels',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
                { value: 'max', name: 'Max' },
              ],
            },
          ],
        },
      ],
    })
    assert.equal(claudeCatalog.thinkingConfigOptionId, 'effort')
    assert.equal(claudeCatalog.modelConfigOptionId, 'model')
    assert.deepEqual(
      claudeCatalog.models.map((m) => ({
        id: m.id,
        thinkingOptionId: m.thinkingOptionId,
        supportedThinkingValues: m.supportedThinkingValues,
      })),
      [
        { id: 'claude-sonnet-4-5', thinkingOptionId: 'effort', supportedThinkingValues: ['low', 'high', 'max'] },
        { id: 'claude-opus-4-6', thinkingOptionId: 'effort', supportedThinkingValues: ['low', 'high', 'max'] },
      ],
    )

    const tmp = await makeTempDir('acp-launch-')
    try {
      const launch = prepareAcpLaunch({
        command: 'agy',
        args: ['acp'],
        env: {},
        secretEnv: {},
        nodeId: 'local',
        dataDir: tmp,
        logKey: 'exec_1',
      })
      assert.equal(launch.env['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
      assert.ok(launch.args.includes('--log-file'))
      assert.ok(launch.logFilePath !== undefined)

      // Non-agy command does not inject AGY_CLI_DISABLE_AUTO_UPDATE or --log-file unless explicitly passed
      const claudeLaunch = prepareAcpLaunch({
        command: 'claude-agent-acp',
        args: [],
        env: {},
        secretEnv: {},
        nodeId: 'local',
        dataDir: tmp,
        logKey: 'exec_2',
      })
      assert.equal(claudeLaunch.env['AGY_CLI_DISABLE_AUTO_UPDATE'], undefined)
      assert.equal(claudeLaunch.logFilePath, undefined)

      writeFileSync(launch.logFilePath, 'line1\nERROR backend key=SECRET_XYZ failed\n', 'utf8')
      const softErr = extractAgySoftErrorDetail(
        AGY_SOFT_ERROR_MARKER,
        undefined,
        launch.logFilePath,
        (s) => s.replace(/SECRET_XYZ/g, '[REDACTED]'),
      )
      assert.ok(softErr !== undefined)
      assert.ok(softErr.includes('[REDACTED]'))
      assert.ok(!softErr.includes('SECRET_XYZ'))

      // Does NOT false-trigger when valid usage is present
      const noSoftErr = extractAgySoftErrorDetail(
        `Summary mentions: ${AGY_SOFT_ERROR_MARKER}`,
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        launch.logFilePath,
        (s) => s,
      )
      assert.equal(noSoftErr, undefined)
      launch.cleanupLogFile?.()
    } finally {
      await cleanupDir(tmp)
    }
  })

  test('parses initialize._meta.modelState and session configOptions', () => {
    const init = parseInitializeResult({
      agentInfo: { name: 'grok', version: '2.0.0' },
      authMethods: [{ id: 'xai-key' }],
      agentCapabilities: {
        sessionCapabilities: { resume: {} },
        promptCapabilities: { image: true },
        mcpCapabilities: { http: true },
      },
      _meta: {
        modelState: {
          availableModels: [{ id: 'grok-code-fast', name: 'Grok Code Fast', contextWindow: 131072 }],
          thinkingLevels: ['low', 'high'],
        },
      },
    })
    assert.equal(init.agentVersion, '2.0.0')
    assert.equal(init.resumable, true)
    assert.equal(init.supportsImages, true)
    assert.equal(init.supportsMcpHttp, true)
    assert.equal(init.initModels.length, 1)
    assert.equal(init.initModels[0]!.id, 'grok-code-fast')
    assert.deepEqual(init.initModels[0]!.supportedThinkingValues, ['low', 'high'])

    const session = parseSessionOpenResult({ sessionId: 's_grok_1' }, init.initModels)
    assert.equal(session.sessionId, 's_grok_1')
    assert.equal(session.models.length, 1)
    assert.equal(session.models[0]!.contextWindow, 131072)
  })

  test('settleAcpUsage never double-counts thoughtTokens (outputTokens already includes thoughtTokens)', () => {
    const usage = settleAcpUsage({
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      outputTokens: 300,
      thoughtTokens: 180,
    })
    assert.deepEqual(usage, {
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      outputTokens: 300,
      thoughtTokens: 180,
      // 1000 + 200 + 50 + 300 = 1550 (NOT 1730!)
      totalTokens: 1550,
    })
  })
})

describe('acp model whitelist, schema extraction, and byte-constant catalog', () => {
  const sampleAgent: AcpAgentConfig = {
    id: 'agy',
    name: 'Antigravity',
    enabled: true,
    defaultNodeId: 'local',
    command: 'agy',
    args: ['acp'],
    env: {},
    secretEnvKeys: [],
    approvalMode: 'auto',
    idleTimeoutSec: 600,
    maxConcurrentSessions: 4,
    selectedModels: [
      { id: 'gemini-3-pro', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
      { id: 'claude-sonnet-4' },
    ],
    defaultModelId: 'gemini-3-pro',
    defaultThinkingLevel: 'medium',
  }

  test('rejects tier/* refs, non-whitelisted models, and invalid thinking levels', () => {
    const ok = resolveAgentModelAndThinking(sampleAgent, undefined, undefined)
    assert.equal(ok.modelOption.id, 'gemini-3-pro')
    assert.equal(ok.thinkingLevel, 'medium')

    const off = resolveAgentModelAndThinking(sampleAgent, 'gemini-3-pro', 'off')
    assert.equal(off.thinkingLevel, undefined)

    assert.throws(
      () => resolveAgentModelAndThinking(sampleAgent, 'tier/fast', undefined),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_model_not_allowed',
    )
    assert.throws(
      () => resolveAgentModelAndThinking(sampleAgent, 'unknown-model', undefined),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_model_not_allowed',
    )
    assert.throws(
      () => resolveAgentModelAndThinking(sampleAgent, 'gemini-3-pro', 'ultra'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    )
    // Empty selectedModels with probed models rejects as explicit opt-in whitelist empty
    assert.throws(
      () =>
        resolveAgentModelAndThinking(
          {
            ...sampleAgent,
            selectedModels: [],
            lastProbe: { at: 1, nodeId: 'local', ok: true, availableModels: [{ id: 'gemini-3-pro' }] },
          },
          undefined,
          undefined,
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_no_models_configured',
    )

    // Empty selectedModels with NO probed static model list resolves synthetic 'default'
    const synthetic = resolveAgentModelAndThinking(
      { ...sampleAgent, selectedModels: [], defaultModelId: undefined, defaultThinkingLevel: undefined },
      'default',
      undefined,
    )
    assert.equal(synthetic.modelOption.id, 'default')
    assert.equal(synthetic.isSyntheticDefault, true)
  })

  test('projectAcpModels maps enabled agents, thinkingLevels, helmxContextWindowKnown, location hints, and default fallback', () => {
    const projected = projectAcpModels([
      { ...sampleAgent, id: 'disabled-one', enabled: false },
      {
        ...sampleAgent,
        id: 'codex',
        name: 'Codex',
        defaultNodeId: 'remote-1',
        defaultCwd: '/srv/repo',
        selectedModels: [
          { id: 'm1', displayName: 'Model 1', supportedThinkingValues: ['low', 'high'] },
          { id: 'm2', contextWindow: 200_000 },
        ],
      },
      {
        ...sampleAgent,
        id: 'minimal-cli',
        name: 'Minimal CLI',
        defaultNodeId: 'local',
        selectedModels: [],
        defaultModelId: undefined,
      },
      {
        ...sampleAgent,
        id: 'unchecked-all',
        name: 'Unchecked All',
        defaultNodeId: 'local',
        selectedModels: [],
        defaultModelId: undefined,
        lastProbe: { at: 1, nodeId: 'local', ok: true, availableModels: [{ id: 'a' }] },
      },
    ])

    assert.deepEqual(
      projected.map((m) => m.id),
      ['codex/m1', 'codex/m2', 'minimal-cli/default'],
    )
    const m1 = projected[0]!
    assert.equal(m1.provider, 'acp')
    assert.equal(m1.helmxContextWindowKnown, false)
    assert.ok(m1.contextWindow > 0 && m1.maxTokens > 0)
    assert.equal(m1.helmxDefaultNodeId, 'remote-1')
    assert.equal(m1.helmxDefaultCwd, '/srv/repo')
    assert.deepEqual(getSupportedThinkingLevels(m1), ['off', 'low', 'high'])

    const m2 = projected[1]!
    assert.equal(m2.contextWindow, 200_000)
    assert.equal(m2.helmxContextWindowKnown, true)
    assert.deepEqual(getSupportedThinkingLevels(m2), ['off'])

    const def = projected[2]!
    assert.equal(def.id, 'minimal-cli/default')
    assert.equal(def.helmxContextWindowKnown, false)
  })

  test('cursor hashing ignores system messages, routes all 4 cases, enforces 32 KiB handoff & 2 KiB LLM summary, and scrubs retryable errors', () => {
    const sys1: Message = { role: 'system', content: 'sys v1', timestamp: 1 }
    const sys2: Message = { role: 'system', content: 'sys v2 changed dynamically', timestamp: 2 }
    const u1: Message = { role: 'user', content: 'hello', timestamp: 3 }
    const a1: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi there' }],
      api: 'acp-stdio',
      provider: 'acp',
      model: 'fake/m1',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: 4,
    }
    const u2: Message = { role: 'user', content: 'follow up', timestamp: 5 }

    const ns1 = extractNonSystemMessages([sys1, u1, a1, u2])
    const ns2 = extractNonSystemMessages([sys2, u1, a1, u2])
    assert.equal(computeNonSystemPrefixHash(ns1, 2), computeNonSystemPrefixHash(ns2, 2))

    const baseBinding = {
      agentId: 'fake',
      acpSessionId: 'sess_1',
      nodeId: 'local',
      cwd: '/repo',
      syncedNonSystemCount: 2,
      syncedNonSystemHash: computeNonSystemPrefixHash(ns1, 2),
      mcpAllowKey: 'k1',
      mcpStatus: 'mounted' as const,
      inFlight: false,
      resumable: true,
      loadable: false,
    }

    // Case 1a: warm reuse
    assert.equal(
      decideAcpTurnRoute({ binding: baseBinding, hasWarmSlot: true, agentId: 'fake', nodeId: 'local', cwd: '/repo', mcpAllowKey: 'k1', nonSystem: ns2 }).kind,
      'incremental_warm',
    )
    // Case 1b: cold resume
    assert.equal(
      decideAcpTurnRoute({ binding: baseBinding, hasWarmSlot: false, agentId: 'fake', nodeId: 'local', cwd: '/repo', mcpAllowKey: 'k1', nonSystem: ns2 }).kind,
      'incremental_cold_resume',
    )
    // Case 3: unresumable evicted rebuild
    assert.equal(
      decideAcpTurnRoute({ binding: { ...baseBinding, resumable: false, loadable: false }, hasWarmSlot: false, agentId: 'fake', nodeId: 'local', cwd: '/repo', mcpAllowKey: 'k1', nonSystem: ns2 }).kind,
      'unresumable_rebuild',
    )
    // Case 4: crash recovery when inFlight === true
    assert.equal(
      decideAcpTurnRoute({ binding: { ...baseBinding, inFlight: true }, hasWarmSlot: true, agentId: 'fake', nodeId: 'local', cwd: '/repo', mcpAllowKey: 'k1', nonSystem: ns2 }).kind,
      'crash_recovery',
    )
    // Case 2: LLM turn interleaved in tail -> fresh_new (never incremental!)
    const llmInterleaved = extractNonSystemMessages([sys2, u1, a1, u2, a1, { role: 'user', content: 'back to acp', timestamp: 6 }])
    assert.equal(
      decideAcpTurnRoute({ binding: baseBinding, hasWarmSlot: true, agentId: 'fake', nodeId: 'local', cwd: '/repo', mcpAllowKey: 'k1', nonSystem: llmInterleaved }).kind,
      'fresh_new',
    )

    // 32 KiB handoff truncation preserves head + tail + explicit omitted marker
    const hugeMessages = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? { role: 'user' as const, content: `msg-${i} ${'x'.repeat(2000)}`, timestamp: i }
        : {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: `reply-${i} ${'y'.repeat(2000)}` }],
            api: 'acp-stdio',
            provider: 'acp',
            model: 'fake/m1',
            usage: a1.usage,
            stopReason: 'stop' as const,
            timestamp: i,
          },
    )
    const handoff = buildConversationHistoryHandoff(hugeMessages)!
    assert.ok(Buffer.byteLength(handoff, 'utf8') <= ACP_HANDOFF_BUDGET_BYTES)
    assert.ok(handoff.includes('msg-0'))
    assert.ok(handoff.includes('reply-39'))
    assert.ok(handoff.includes('omitted to fit 32 KiB handoff budget'))

    // <= 2 KiB LLM switchback summary
    const bigSummary = buildAcpWorkspaceHandoffSummary(
      [
        {
          turnId: 't1',
          taskId: 1,
          attempt: 1,
          agentId: 'fake',
          agentName: 'Fake ACP',
          model: 'acp/fake/m1',
          upstreamModelId: 'm1',
          nodeId: 'local',
          cwd: '/repo',
          status: 'completed',
          toolSteps: Array.from({ length: 15 }, (_, i) => ({
            callId: `tc_${i}`,
            toolName: 'edit',
            status: 'done' as const,
            isError: false,
            input: { path: `src/file_${i}.ts`, extra: 'z'.repeat(120) },
            resultText: `exit=0 ok ${'w'.repeat(100)}`,
            afterContentIndex: i,
          })),
          mcpStatus: 'mounted',
          assistantTimestamp: 100,
          startedAt: 90,
          updatedAt: 100,
          finishedAt: 100,
        },
      ],
      (s) => s,
    )!
    assert.ok(Buffer.byteLength(bigSummary, 'utf8') <= ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES)
    assert.ok(bigSummary.includes('<acp_workspace_summary readonly="true">'))

    // Post-dispatch error formatting is strictly non-retryable even on retry-triggering substrings
    for (const rawErr of [
      new HelmxError('acp_transport_closed', '502 connection closed / process terminated timeout', 502),
      new Error('socket hang up ECONNRESET 503 overloaded'),
    ]) {
      const msg = formatNonRetryablePostDispatchError(rawErr, (s) => s)
      assert.equal(isRetryableAssistantError({ stopReason: 'error', errorMessage: msg } as AssistantMessage), false)
    }
  })

  test('defaultCwd validation, resolveAcpRequestedTarget single source, and pool dirty check', () => {
    assert.equal(assertValidOptionalCwd(undefined), undefined)
    assert.equal(assertValidOptionalCwd('   '), undefined)
    assert.equal(assertValidOptionalCwd(' /srv/repo '), '/srv/repo')
    assert.equal(assertValidOptionalCwd('C:\\work\\app'), 'C:\\work\\app')
    assert.equal(assertValidOptionalCwd('\\\\srv\\share\\repo'), '\\\\srv\\share\\repo')
    assert.throws(
      () => assertValidOptionalCwd('./relative'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () => assertValidOptionalCwd('~/repo'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    const sanitized = sanitizeAgentsDoc({
      version: 1,
      agents: [
        { ...sampleAgent, id: 'valid-cwd', defaultNodeId: 'code2', defaultCwd: ' /srv/repo ' },
        { ...sampleAgent, id: 'invalid-cwd', defaultNodeId: 'code2', defaultCwd: './bad' },
      ],
    })
    assert.equal(sanitized.agents.find((a) => a.id === 'valid-cwd')?.defaultCwd, '/srv/repo')
    assert.equal(sanitized.agents.find((a) => a.id === 'invalid-cwd')?.defaultCwd, undefined)

    const remoteAgent = { defaultNodeId: 'code2', defaultCwd: '/srv/repo' }
    assert.deepEqual(resolveAcpRequestedTarget(remoteAgent, {}), { nodeId: 'code2', cwd: '/srv/repo' })
    assert.deepEqual(resolveAcpRequestedTarget(remoteAgent, { nodeId: 'code2' }), { nodeId: 'code2', cwd: '/srv/repo' })
    assert.deepEqual(resolveAcpRequestedTarget(remoteAgent, { nodeId: 'other' }), { nodeId: 'other' })
    assert.deepEqual(resolveAcpRequestedTarget(remoteAgent, { cwd: '/srv/custom' }), { nodeId: 'code2', cwd: '/srv/custom' })

    // Changing defaultCwd does NOT mark warm pool dirty (only affects newly spawned sessions)
    assert.equal(
      isAgentConfigDirtyForPool(sampleAgent, { ...sampleAgent, defaultCwd: '/srv/new-dir' }, false),
      false,
    )
  })

  test('parseAcpContextOccupancy separates rolling context occupancy from billable usage and preserves agy soft-error detection', () => {
    // Top-level & nested forms
    assert.deepEqual(parseAcpContextOccupancy({ sessionUpdate: 'usage_update', used: 23000, size: 1_000_000 }), {
      used: 23000,
      size: 1_000_000,
    })
    assert.deepEqual(parseAcpContextOccupancy({ used: 0, size: 1_000_000 }), { used: 0, size: 1_000_000 })
    assert.deepEqual(parseAcpContextOccupancy({ used: 24500 }), { used: 24500 })
    assert.deepEqual(parseAcpContextOccupancy({ usage: { used: 12345, size: 200_000 } }), {
      used: 12345,
      size: 200_000,
    })
    // Invalid size omitted while valid used stays intact
    assert.deepEqual(parseAcpContextOccupancy({ used: 500, size: 0 }), { used: 500 })
    assert.deepEqual(parseAcpContextOccupancy({ used: 500, size: -10 }), { used: 500 })
    assert.deepEqual(parseAcpContextOccupancy({ used: 500, size: 1.5 }), { used: 500 })

    // Invalid inputs rejected
    for (const invalid of [null, undefined, 'bad', {}, { size: 1_000_000 }, { used: -1 }, { used: 1.5 }, { used: Number.NaN }, { used: '100' }]) {
      assert.equal(parseAcpContextOccupancy(invalid), undefined)
    }

    // Strict non-interference: settleAcpUsage NEVER reads used/size into billable usage
    const occupancyOnlyPayload = { sessionUpdate: 'usage_update', used: 25000, size: 1_000_000 }
    assert.equal(settleAcpUsage(occupancyOnlyPayload), undefined)
    assert.deepEqual(
      settleAcpUsage({ used: 25000, size: 1_000_000, inputTokens: 100, outputTokens: 50, thoughtTokens: 20 }),
      { inputTokens: 100, outputTokens: 50, thoughtTokens: 20, totalTokens: 150 },
    )

    // Agy turn 2+ soft error MUST still be caught when usage_update.used > 0 and no billable usage was settled
    const softErr = extractAgySoftErrorDetail(
      AGY_SOFT_ERROR_MARKER,
      settleAcpUsage(occupancyOnlyPayload),
      undefined,
      (s) => s,
    )
    assert.equal(softErr, AGY_SOFT_ERROR_MARKER)

    // Session catalog captures currentModelId from configOptions or models object
    const fromConfig = parseSessionOpenResult({
      sessionId: 's_cfg',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'm-active',
          options: [
            { value: 'm-active', name: 'Active' },
            { value: 'm-other', name: 'Other' },
          ],
        },
      ],
    })
    assert.equal(fromConfig.currentModelId, 'm-active')

    const fromModels = parseSessionOpenResult({
      sessionId: 's_mod',
      models: { currentModelId: 'm-beta', availableModels: [{ id: 'm-alpha' }, { id: 'm-beta' }] },
    })
    assert.equal(fromModels.currentModelId, 'm-beta')
  })

  test('SessionModeState parsing, ask-bridge read-only escalation, whitelisted <=8KiB session context, and handoff 1.5KiB + Executed polish', async () => {
    // 1. SessionModeState parsing & read-only mode matching
    const withModes = parseSessionOpenResult({
      sessionId: 's_modes',
      modes: {
        currentModeId: 'code',
        availableModes: [
          { id: 'code', name: 'Code' },
          { id: 'plan', name: 'Plan', description: 'Read-only planning' },
        ],
      },
    })
    assert.equal(withModes.currentModeId, 'code')
    assert.deepEqual(withModes.availableModes, [
      { id: 'code', name: 'Code' },
      { id: 'plan', name: 'Plan', description: 'Read-only planning' },
    ])
    assert.equal(findReadOnlySessionModeId(withModes.availableModes), 'plan')
    assert.equal(resolveDefaultSessionModeId(withModes.availableModes, 'code'), 'code')
    // Cold resume reporting read-only currentModeId ('plan') must still pick non-read-only defaultModeId ('code')
    assert.equal(resolveDefaultSessionModeId(withModes.availableModes, 'plan'), 'code')
    assert.equal(resolveDefaultSessionModeId([{ id: 'plan' }], 'plan'), 'plan')
    assert.equal(isReadOnlySessionModeId('read-only'), true)
    assert.equal(isReadOnlySessionModeId('read_only'), true)
    assert.equal(isReadOnlySessionModeId('architect'), true)
    assert.equal(isReadOnlySessionModeId('code'), false)

    // 2. ask-bridge: read-only mode keeps read/search/think auto-approved, escalates edit/execute/unknown to AskDoc
    assert.equal(isStrictlyReadOnlyPermissionKind('read'), true)
    assert.equal(isStrictlyReadOnlyPermissionKind('search'), true)
    assert.equal(isStrictlyReadOnlyPermissionKind('think'), true)
    assert.equal(isStrictlyReadOnlyPermissionKind('edit'), false)
    assert.equal(isStrictlyReadOnlyPermissionKind('execute'), false)
    assert.equal(isStrictlyReadOnlyPermissionKind(undefined), false)

    const parsedPerm = parsePermissionRequest({
      toolCall: { toolCallId: 'tc_1', title: 'Edit app.ts', kind: 'edit' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    assert.equal(parsedPerm.toolKind, 'edit')

    const createdAsks: Array<{ title: string; description?: string; kind: string }> = []
    const fakeHost = {
      redact: (s: string) => s,
      createAsk: async (spec: { title: string; description?: string; kind: string }) => {
        createdAsks.push(spec)
        return { askId: 'ask-1', status: 'answered', answers: { decision: 'reject_once' } }
      },
    } as never

    // Read tool auto-approves in read-only mode
    const readPermRes = await handleAcpInboundRequest(
      'session/request_permission',
      {
        toolCall: { toolCallId: 'tc_r', title: 'Read foo.ts', kind: 'read' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      {
        host: fakeHost,
        agentId: 'fake',
        parentConversationId: 1,
        approvalMode: 'auto',
        isReadOnly: () => true,
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )
    assert.deepEqual(readPermRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } })
    assert.equal(createdAsks.length, 0)

    // Edit tool in read-only mode disables approvalMode: 'auto' and escalates to AskDoc with read-only warning
    const editPermRes = await handleAcpInboundRequest(
      'session/request_permission',
      {
        toolCall: { toolCallId: 'tc_e', title: 'Edit foo.ts', kind: 'edit' },
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
      {
        host: fakeHost,
        agentId: 'fake',
        parentConversationId: 1,
        approvalMode: 'auto',
        isReadOnly: () => true,
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )
    assert.deepEqual(editPermRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } })
    assert.equal(createdAsks.length, 1)
    assert.equal(createdAsks[0]!.kind, 'approval')
    assert.ok(createdAsks[0]!.description?.toLowerCase().includes('read-only'))

    // 3. Pure plugin-agnostic <helmx_session_context> (<= 8 KiB) & buildAcpTurnConstraints (<= 4 KiB)
    assert.equal(ACP_SESSION_CONTEXT_BUDGET_BYTES, 8 * 1024)
    assert.equal(ACP_TURN_CONSTRAINTS_BUDGET_BYTES, 4 * 1024)

    // extractSystemSections still extracts role === 'system' sections cleanly for profile.system fallback
    const systemMsgs = [
      {
        role: 'system',
        content: 'base',
        sections: {
          'profile.system': 'You are a concise architect.',
        },
        timestamp: 1,
      },
    ] as unknown as Message[]
    assert.equal(extractSystemSections(systemMsgs).get('profile.system'), 'You are a concise architect.')

    // Empty / whitespace-only inputs produce undefined
    assert.equal(
      buildAcpSessionContextPrefix({
        profileSystemPrompt: '   ',
        contributions: [{ pluginId: 'builtin:a', id: 'blank', text: ' \n\t ' }],
      }),
      undefined,
    )

    // Deterministic sorting: (priority DESC (default 0), pluginId ASC, id ASC) + redaction + blank dropping
    const unsortedSessionContribs: ResolvedExternalAgentContextContribution[] = [
      { pluginId: 'plugin:z', id: 'default-prio', text: '<z_block>secret=TOK_1</z_block>' },
      { pluginId: 'plugin:b', id: 'b-id', priority: 80, text: '<b_second>B2</b_second>' },
      { pluginId: 'plugin:b', id: 'a-id', priority: 80, text: '<b_first>B1</b_first>' },
      { pluginId: 'plugin:a', id: 'z-id', priority: 80, text: '<a_first>A1</a_first>' },
      { pluginId: 'plugin:top', id: 'first', priority: 100, text: '<top_block>TOP secret=TOK_1</top_block>' },
      { pluginId: 'plugin:blank', id: 'empty', priority: 200, text: '   ' },
      { pluginId: 'plugin:low', id: 'neg', priority: -10, text: '<low_block>LOW</low_block>' },
    ]
    const sessionCtx = buildAcpSessionContextPrefix({
      profileSystemPrompt: 'Profile rule secret=TOK_1.',
      contributions: unsortedSessionContribs,
      redact: (s) => s.replace(/TOK_1/g, '[REDACTED]'),
    })!
    assert.ok(sessionCtx.startsWith('<helmx_session_context>\n'))
    assert.ok(sessionCtx.endsWith('\n</helmx_session_context>'))
    assert.equal(sessionCtx.includes('TOK_1'), false, 'all blocks must be redacted')
    assert.ok(sessionCtx.includes('<profile_instructions>\nProfile rule secret=[REDACTED].\n</profile_instructions>'))
    const orderedMarkers = [
      '<profile_instructions>',
      '<top_block>TOP secret=[REDACTED]</top_block>',
      '<a_first>A1</a_first>',
      '<b_first>B1</b_first>',
      '<b_second>B2</b_second>',
      '<z_block>secret=[REDACTED]</z_block>',
      '<low_block>LOW</low_block>',
    ]
    let lastPos = -1
    for (const marker of orderedMarkers) {
      const idx = sessionCtx.indexOf(marker)
      assert.ok(idx > lastPos, `expected '${marker}' in deterministic order`)
      lastPos = idx
    }
    assert.ok(Buffer.byteLength(sessionCtx, 'utf8') <= ACP_SESSION_CONTEXT_BUDGET_BYTES)

    // Fair UTF-8 budget allocation: huge profile + oversized contribution cannot crowd out small contribution,
    // and multi-byte CJK/emoji stays strictly <= 8 KiB
    const smallSessionBlock = '<small_rules>MUST_SURVIVE_INTACT</small_rules>'
    const hugeCtx = buildAcpSessionContextPrefix({
      profileSystemPrompt: '指令🚀'.repeat(4_000),
      contributions: [
        { pluginId: 'plugin:big', id: 'large', priority: 100, text: `<big>\n${'M'.repeat(12_000)}\n</big>` },
        { pluginId: 'plugin:small', id: 'keep', priority: 50, text: smallSessionBlock },
      ],
    })!
    assert.ok(Buffer.byteLength(hugeCtx, 'utf8') <= ACP_SESSION_CONTEXT_BUDGET_BYTES)
    assert.ok(hugeCtx.includes('<profile_instructions>'))
    assert.ok(hugeCtx.includes('<big>'))
    assert.ok(hugeCtx.includes(smallSessionBlock), 'fair budget must preserve small contribution intact')

    // buildAcpTurnConstraints: non-read-only empty -> undefined
    assert.equal(buildAcpTurnConstraints({ readOnly: false, contributions: [] }), undefined)
    assert.equal(
      buildAcpTurnConstraints({
        readOnly: false,
        contributions: [{ pluginId: 'plugin:x', id: 'empty', text: '  ' }],
      }),
      undefined,
    )

    // Non-read-only with contributions: sorted & redacted, NO <read_only_mode>
    const nonRoConstraints = buildAcpTurnConstraints({
      readOnly: false,
      contributions: [
        { pluginId: 'plugin:b', id: 'second', priority: 50, text: '<c2>secret=SEC</c2>' },
        { pluginId: 'plugin:a', id: 'first', priority: 80, text: '<c1>coord</c1>' },
      ],
      redact: (s) => s.replace(/SEC/g, '[REDACTED]'),
    })!
    assert.equal(nonRoConstraints.includes('<read_only_mode>'), false)
    assert.equal(nonRoConstraints.includes('SEC'), false)
    assert.ok(nonRoConstraints.indexOf('<c1>coord</c1>') < nonRoConstraints.indexOf('<c2>secret=[REDACTED]</c2>'))

    // Read-only safety guard: when NO non-empty contribution has coversReadOnly: true -> auto-include <read_only_mode>
    const roFallbackOnly = buildAcpTurnConstraints({ readOnly: true, contributions: [] })!
    assert.ok(roFallbackOnly.includes('<read_only_mode>'))
    const roFallbackWithBlankCover = buildAcpTurnConstraints({
      readOnly: true,
      contributions: [
        { pluginId: 'plugin:plan', id: 'mode', priority: 100, coversReadOnly: true, text: '   ' },
        { pluginId: 'plugin:coord', id: 'rules', priority: 80, text: '<coord>rules</coord>' },
      ],
    })!
    assert.ok(roFallbackWithBlankCover.includes('<read_only_mode>'), 'blank coversReadOnly contribution must still trigger fallback')
    assert.ok(roFallbackWithBlankCover.includes('<coord>rules</coord>'))

    // When a non-empty contribution sets coversReadOnly: true -> use it WITHOUT duplicating <read_only_mode>
    const roCovered = buildAcpTurnConstraints({
      readOnly: true,
      contributions: [
        { pluginId: 'plugin:plan', id: 'mode', priority: 100, coversReadOnly: true, text: '<plan_mode>Plan only.</plan_mode>' },
        { pluginId: 'plugin:coord', id: 'rules', priority: 80, text: '<coord>rules</coord>' },
      ],
    })!
    assert.ok(roCovered.includes('<plan_mode>Plan only.</plan_mode>'))
    assert.ok(roCovered.includes('<coord>rules</coord>'))
    assert.equal(roCovered.includes('<read_only_mode>'), false, 'coversReadOnly: true must suppress duplicate <read_only_mode>')

    // Turn constraints strictly obey 4 KiB UTF-8 ceiling with fair allocation
    const hugeConstraints = buildAcpTurnConstraints({
      readOnly: true,
      contributions: [
        { pluginId: 'plugin:a', id: 'big', priority: 100, text: `<huge>${'约束🔒'.repeat(2_000)}</huge>` },
        { pluginId: 'plugin:b', id: 'small', priority: 50, text: '<tiny>KEEP_ME</tiny>' },
      ],
    })!
    assert.ok(
      Buffer.byteLength(hugeConstraints, 'utf8') <= ACP_TURN_CONSTRAINTS_BUDGET_BYTES,
      `turn constraints must stay <= ${ACP_TURN_CONSTRAINTS_BUDGET_BYTES} bytes`,
    )
    assert.ok(hugeConstraints.includes('<read_only_mode>'))
    assert.ok(hugeConstraints.includes('<tiny>KEEP_ME</tiny>'))

    // 4. Handoff polish: 1536 B head+tail single toolResult cap + <= 300 B [Executed: ...] summary
    const hugeToolOutput = `HEAD_MARKER_${'a'.repeat(8000)}_TAIL_MARKER`
    const handoffMessages: Message[] = [
      { role: 'user', content: 'Check status and read huge log', timestamp: 10 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Checked repo and edited file.' }],
        api: 'acp-stdio',
        provider: 'acp',
        model: 'fake/m1',
        responseId: 'acp_turn_1_1_1',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: 20,
      },
      {
        role: 'toolResult',
        toolCallId: 'tc_big_read',
        toolName: 'read',
        isError: false,
        content: [{ type: 'text', text: hugeToolOutput }],
        timestamp: 30,
      },
      { role: 'user', content: 'Follow-up after huge read', timestamp: 40 },
    ]
    const handoffWithPolish = buildConversationHistoryHandoff(
      extractNonSystemMessages(handoffMessages),
      ACP_HANDOFF_BUDGET_BYTES,
      {
        archivedTurns: [
          {
            turnId: 'acp_turn_1_1_1',
            taskId: 1,
            attempt: 1,
            assistantTimestamp: 20,
            agentId: 'fake',
            agentName: 'Fake',
            model: 'acp/fake/m1',
            upstreamModelId: 'm1',
            nodeId: 'local',
            cwd: '/repo',
            status: 'completed',
            mcpStatus: 'mounted',
            startedAt: 15,
            updatedAt: 20,
            toolSteps: [
              { callId: 'c1', toolName: 'bash', status: 'done', isError: false, input: { command: 'git status' }, afterContentIndex: 0 },
              { callId: 'c2', toolName: 'edit', status: 'done', isError: false, input: { path: 'src/a.ts' }, afterContentIndex: 0 },
            ],
          },
        ],
      },
    )!
    assert.ok(handoffWithPolish.includes('HEAD_MARKER_'))
    assert.ok(handoffWithPolish.includes('_TAIL_MARKER'))
    assert.ok(handoffWithPolish.includes('omitted middle of tool output'))
    assert.ok(handoffWithPolish.includes('Follow-up after huge read'))
    const toolChunk = handoffWithPolish
      .split('\n\n')
      .find((part) => part.startsWith('[ToolResult: read (ok)]'))!
    assert.ok(
      Buffer.byteLength(toolChunk, 'utf8') <= ACP_HANDOFF_TOOL_RESULT_MAX_BYTES,
      `single toolResult must fit in ${ACP_HANDOFF_TOOL_RESULT_MAX_BYTES} bytes, got ${Buffer.byteLength(toolChunk, 'utf8')}`,
    )
    assert.ok(handoffWithPolish.includes('[Executed: bash(git status), edit(src/a.ts)]'))

    // Many executed steps stay strictly <= 300 UTF-8 bytes
    const manyStepsHandoff = buildConversationHistoryHandoff(
      extractNonSystemMessages(handoffMessages.slice(0, 2)),
      ACP_HANDOFF_BUDGET_BYTES,
      {
        archivedTurns: [
          {
            turnId: 'acp_turn_1_1_1',
            taskId: 1,
            attempt: 1,
            assistantTimestamp: 20,
            agentId: 'fake',
            agentName: 'Fake',
            model: 'acp/fake/m1',
            upstreamModelId: 'm1',
            nodeId: 'local',
            cwd: '/repo',
            status: 'completed',
            mcpStatus: 'mounted',
            startedAt: 15,
            updatedAt: 20,
            toolSteps: Array.from({ length: 20 }, (_, i) => ({
              callId: `c_${i}`,
              toolName: 'edit',
              status: 'done' as const,
              isError: false,
              input: { path: `packages/plugins/src/acp/very_long_module_name_${i}.ts` },
              afterContentIndex: 0,
            })),
          },
        ],
      },
    )!
    const execLine = manyStepsHandoff.split('\n').find((l) => l.startsWith('[Executed: '))!
    assert.ok(execLine !== undefined && execLine.endsWith(']'))
    assert.ok(
      Buffer.byteLength(execLine, 'utf8') <= ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES,
      `[Executed: ...] must be <= ${ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES} bytes, got ${Buffer.byteLength(execLine, 'utf8')}`,
    )

    // 5. decideAcpTurnRoute marks mcpAllowKey-only change with reason: 'mcp_allow_changed'
    const nonSys2 = extractNonSystemMessages(handoffMessages.slice(0, 2))
    const prefixHash = computeNonSystemPrefixHash(nonSys2)
    const nextNonSys = extractNonSystemMessages([
      ...handoffMessages.slice(0, 2),
      { role: 'user', content: 'next turn', timestamp: 50 },
    ])
    const mcpChangedRoute = decideAcpTurnRoute({
      binding: {
        agentId: 'fake',
        acpSessionId: 's1',
        nodeId: 'local',
        cwd: '/repo',
        syncedNonSystemCount: nonSys2.length,
        syncedNonSystemHash: prefixHash,
        mcpAllowKey: 'old-key',
        mcpStatus: 'mounted',
        inFlight: false,
        resumable: true,
        loadable: false,
      },
      hasWarmSlot: false,
      agentId: 'fake',
      nodeId: 'local',
      cwd: '/repo',
      mcpAllowKey: 'new-key',
      nonSystem: nextNonSys,
    })
    assert.equal(mcpChangedRoute.kind, 'fresh_new')
    assert.equal(mcpChangedRoute.reason, 'mcp_allow_changed')
  })
})

describe('acp inline effort suffix lock, family aggregation, and configOptions extraction', () => {
  test('extractInlineModelEffort & closestEffort handle case-insensitivity and tie-breaking toward higher effort', () => {
    assert.deepEqual(ACP_EFFORT_ORDER, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

    assert.deepEqual(extractInlineModelEffort('gemini-4-hydrogen-high'), {
      baseId: 'gemini-4-hydrogen',
      effort: 'high',
    })
    assert.deepEqual(extractInlineModelEffort('Gemini-4-Hydrogen-XHIGH'), {
      baseId: 'Gemini-4-Hydrogen',
      effort: 'xhigh',
    })
    assert.deepEqual(extractInlineModelEffort('gpt-oss-120b-medium'), {
      baseId: 'gpt-oss-120b',
      effort: 'medium',
    })
    assert.equal(extractInlineModelEffort('claude-opus-4-6'), undefined)
    assert.equal(extractInlineModelEffort('high'), undefined)
    assert.equal(extractInlineModelEffort('-high'), undefined)
    assert.equal(extractInlineModelEffort('   -low'), undefined)

    // Exact match preserves original casing
    assert.equal(closestEffort('high', ['low', 'HIGH']), 'HIGH')
    // Tie between low (idx 1) and high (idx 3) for medium (idx 2) breaks toward higher effort ('high')
    assert.equal(closestEffort('medium', ['low', 'high']), 'high')
    assert.equal(closestEffort('medium', ['high', 'low']), 'high')
    // Out-of-range clamps cleanly
    assert.equal(closestEffort('minimal', ['low', 'high']), 'low')
    assert.equal(closestEffort('max', ['low', 'medium', 'high']), 'high')
    assert.equal(closestEffort('xhigh', ['minimal', 'high']), 'high')
    // Unknown or empty returns undefined
    assert.equal(closestEffort('ultra', ['low', 'high']), undefined)
    assert.equal(closestEffort('', ['low', 'high']), undefined)
    assert.equal(closestEffort('high', []), undefined)
  })

  test('sanitizeModelOptions & projectAcpModels lock inline-suffixed models without effortModelIds to reasoning: false', () => {
    const pollutedSavedModels: AcpModelOption[] = [
      {
        id: 'gemini-4-hydrogen-high',
        displayName: 'Gemini 4 Hydrogen (High)',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'medium', 'high'],
        contextWindow: 1_000_000,
      },
      {
        id: 'gpt-oss-120b-medium',
        displayName: 'GPT OSS 120B (Medium)',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'medium', 'high'],
      },
      {
        id: 'gemini-4-argon',
        displayName: 'Gemini 4 Argon',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'high'],
      },
      {
        id: 'gemini-4-lithium',
        displayName: 'Gemini 4 Lithium',
        supportedThinkingValues: ['low', 'high'],
        effortModelIds: { low: 'gemini-4-lithium-low', high: 'gemini-4-lithium-high' },
        defaultEffort: 'high',
      },
    ]

    const sanitized = sanitizeModelOptions(pollutedSavedModels)
    assert.equal(sanitized[0]!.thinkingOptionId, undefined)
    assert.equal(sanitized[0]!.supportedThinkingValues, undefined)
    assert.equal(sanitized[0]!.contextWindow, 1_000_000)
    assert.equal(sanitized[1]!.thinkingOptionId, undefined)
    assert.equal(sanitized[1]!.supportedThinkingValues, undefined)
    assert.deepEqual(sanitized[2]!.supportedThinkingValues, ['low', 'high'])
    assert.deepEqual(sanitized[3]!.effortModelIds, {
      low: 'gemini-4-lithium-low',
      high: 'gemini-4-lithium-high',
    })
    assert.equal(sanitized[3]!.defaultEffort, 'high')

    // Even if an already-saved unsanitized config is projected directly, projectAcpModels enforces the lock
    const rawAgent: AcpAgentConfig = {
      id: 'ext',
      name: 'External',
      enabled: true,
      defaultNodeId: 'local',
      command: 'ext-cli',
      args: ['acp'],
      env: {},
      secretEnvKeys: [],
      approvalMode: 'auto',
      idleTimeoutSec: 600,
      maxConcurrentSessions: 4,
      selectedModels: pollutedSavedModels,
    }
    const projected = projectAcpModels([rawAgent])
    const hydro = projected.find((m) => m.id === 'ext/gemini-4-hydrogen-high')!
    const gptOss = projected.find((m) => m.id === 'ext/gpt-oss-120b-medium')!
    const argon = projected.find((m) => m.id === 'ext/gemini-4-argon')!
    const lithium = projected.find((m) => m.id === 'ext/gemini-4-lithium')!

    assert.equal(hydro.reasoning, false)
    assert.equal(hydro.thinkingLevelMap, undefined)
    assert.deepEqual(getSupportedThinkingLevels(hydro), ['off'])
    assert.equal(gptOss.reasoning, false)
    assert.equal(gptOss.thinkingLevelMap, undefined)
    assert.deepEqual(getSupportedThinkingLevels(gptOss), ['off'])
    assert.equal(argon.reasoning, true)
    assert.deepEqual(getSupportedThinkingLevels(argon), ['off', 'low', 'high'])
    assert.equal(lithium.reasoning, true)
    assert.deepEqual(getSupportedThinkingLevels(lithium), ['off', 'low', 'high'])

    // resolveAgentModelAndThinking ignores conversation default effort on locked inline-suffixed models
    const resolvedLocked = resolveAgentModelAndThinking(
      { ...rawAgent, selectedModels: sanitized, defaultThinkingLevel: 'medium' },
      'gemini-4-hydrogen-high',
      'medium',
    )
    assert.equal(resolvedLocked.modelOption.id, 'gemini-4-hydrogen-high')
    assert.equal(resolvedLocked.thinkingLevel, undefined)

    // resolveAgentModelAndThinking resolves closestEffort on effortModelIds families
    const resolvedFamily = resolveAgentModelAndThinking(
      { ...rawAgent, selectedModels: sanitized },
      'gemini-4-lithium',
      'medium',
    )
    assert.equal(resolvedFamily.modelOption.id, 'gemini-4-lithium')
    assert.equal(resolvedFamily.thinkingLevel, 'high')

    // sanitizeAgentsDoc also runs sanitizeModelOptions on lastProbe.availableModels
    const sanitizedDoc = sanitizeAgentsDoc({
      version: 1,
      agents: [
        {
          ...rawAgent,
          lastProbe: {
            at: 1700000000000,
            nodeId: 'local',
            ok: true,
            availableModels: pollutedSavedModels,
          },
        },
      ],
    })
    const probed = sanitizedDoc.agents[0]!.lastProbe?.availableModels ?? []
    assert.equal(probed.find((m) => m.id === 'gemini-4-hydrogen-high')?.supportedThinkingValues, undefined)
    assert.equal(probed.find((m) => m.id === 'gemini-4-hydrogen-high')?.thinkingOptionId, undefined)
    assert.equal(probed.find((m) => m.id === 'gpt-oss-120b-medium')?.supportedThinkingValues, undefined)
    assert.deepEqual(probed.find((m) => m.id === 'gemini-4-lithium')?.effortModelIds, {
      low: 'gemini-4-lithium-low',
      high: 'gemini-4-lithium-high',
    })
    assert.equal(probed.find((m) => m.id === 'gemini-4-lithium')?.defaultEffort, 'high')
  })

  test('parseSessionOpenResult & aggregateEffortModelFamilies avoid suffixed pollution, collapse multi-variant families, and lock standalone variants', () => {
    // 1. Bare family in configOptions.model is NOT polluted by suffixed variants in models.availableModels
    const bareCatalog = parseSessionOpenResult({
      sessionId: 'sess_bare_1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-argon',
          options: [
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
            { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-4-argon',
        availableModels: [
          { id: 'gemini-4-argon-low', contextWindow: 1_000_000 },
          { id: 'gemini-4-argon-high', contextWindow: 1_000_000 },
          { id: 'gpt-oss-120b-medium', contextWindow: 128_000 },
        ],
      },
    })
    assert.deepEqual(
      bareCatalog.models.map((m) => m.id),
      ['gemini-4-argon', 'gpt-oss-120b-medium'],
    )
    assert.deepEqual(bareCatalog.models[0]!.supportedThinkingValues, ['low', 'high'])
    assert.equal(bareCatalog.models[0]!.contextWindow, 1_000_000)
    // thought_level MUST NOT be broadcast onto inline-suffixed gpt-oss-120b-medium
    assert.equal(bareCatalog.models[1]!.supportedThinkingValues, undefined)
    assert.equal(bareCatalog.models[1]!.thinkingOptionId, undefined)
    assert.equal(bareCatalog.models[1]!.contextWindow, 128_000)

    // 2. Flat probed suffixed variants collapse into clean families (>= 2 distinct efforts, no bare baseId)
    const flatCatalog = parseSessionOpenResult({
      sessionId: 'sess_flat_1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-hydrogen-high',
          options: [
            { value: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
            { value: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
            { value: 'model-beta-low', name: 'Model Beta (Low)' },
            { value: 'model-beta-medium', name: 'Model Beta (Medium)' },
            { value: 'model-gamma-minimal', name: 'Model Gamma (Minimal)' },
            { value: 'model-gamma-xhigh', name: 'Model Gamma (XHigh)' },
            { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
          ],
        },
      ],
      models: {
        availableModels: [
          { id: 'gemini-4-hydrogen-high', contextWindow: 1_048_576 },
          { id: 'gemini-4-hydrogen-low', contextWindow: 1_048_576 },
        ],
      },
    })
    assert.deepEqual(
      flatCatalog.models.map((m) => m.id),
      ['gemini-4-hydrogen', 'model-beta', 'model-gamma', 'gpt-oss-120b-medium'],
    )
    const hydroFamily = flatCatalog.models[0]!
    assert.equal(hydroFamily.displayName, 'Gemini 4 Hydrogen')
    assert.deepEqual(hydroFamily.supportedThinkingValues, ['low', 'high'])
    assert.deepEqual(hydroFamily.effortModelIds, {
      low: 'gemini-4-hydrogen-low',
      high: 'gemini-4-hydrogen-high',
    })
    assert.equal(hydroFamily.defaultEffort, 'high')
    assert.equal(hydroFamily.contextWindow, 1_048_576)

    // defaultEffort preference: high > medium > last
    assert.equal(flatCatalog.models[1]!.defaultEffort, 'medium')
    assert.equal(flatCatalog.models[2]!.defaultEffort, 'xhigh')

    // Standalone single-variant suffixed model remains untouched and locked
    const standalone = flatCatalog.models[3]!
    assert.equal(standalone.id, 'gpt-oss-120b-medium')
    assert.equal(standalone.effortModelIds, undefined)
    assert.equal(standalone.supportedThinkingValues, undefined)

    // 3. aggregateEffortModelFamilies does not collapse when bare baseId is already present
    const withBare = aggregateEffortModelFamilies([
      { id: 'foo', displayName: 'Foo' },
      { id: 'foo-low', displayName: 'Foo (Low)' },
      { id: 'foo-high', displayName: 'Foo (High)' },
    ])
    assert.deepEqual(
      withBare.map((m) => m.id),
      ['foo', 'foo-low', 'foo-high'],
    )
  })

  test('extractConfigOptionsState extracts structured state and clears thought_level when omitted from updated options', () => {
    assert.equal(extractConfigOptionsState(undefined), undefined)
    assert.equal(extractConfigOptionsState({}), undefined)

    const full = extractConfigOptionsState({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'm1',
          options: [
            { group: 'G1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
          ],
        },
        {
          id: 'effort',
          category: 'thought_level',
          currentValue: 'high',
          options: [{ value: 'low' }, { value: 'high' }],
        },
      ],
    })
    assert.deepEqual(full, {
      modelConfigOptionId: 'model',
      modelOptionValues: ['m1', 'm2'],
      currentModelId: 'm1',
      thinkingConfigOptionId: 'effort',
      thinkingValues: ['low', 'high'],
      currentThinkingValue: 'high',
    })

    const withoutThought = extractConfigOptionsState([
      {
        id: 'model',
        category: 'model',
        currentValue: 'm2',
        options: [{ value: 'm1' }, { value: 'm2' }],
      },
    ])
    assert.deepEqual(withoutThought, {
      modelConfigOptionId: 'model',
      modelOptionValues: ['m1', 'm2'],
      currentModelId: 'm2',
    })
  })

  test('parseSessionOpenResult honors canonical configOptions over legacy models, parses _meta per-model capabilities, and clamps agent defaultThinkingLevel safely', () => {
    // 1. Canonical configOptions (8 models) + legacy flat suffixed models.availableModels (20+ entries) + mismatched currentModelId
    const agyLike = parseSessionOpenResult({
      sessionId: 'sess_agy_1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', contextWindow: 1_048_576 },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', contextWindow: 1_000_000 },
          { modelId: 'legacy-phantom-model', name: 'Legacy Phantom' },
        ],
      },
    })
    assert.equal(agyLike.currentModelId, 'gemini-4-neon')
    assert.deepEqual(
      agyLike.models.map((m) => m.id),
      ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5'],
    )
    assert.equal(agyLike.models[0]!.defaultEffort, 'high')
    assert.equal(agyLike.models[0]!.contextWindow, 1_048_576)
    assert.equal(agyLike.models[3]!.contextWindow, 1_000_000)
    assert.equal(agyLike.explicitThinkingModelIds, undefined)

    // 2. Per-model _meta metadata (including explicit empty [] suppressing session-level thought_level)
    const withMeta = parseSessionOpenResult({
      sessionId: 'sess_meta_1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            {
              value: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              _meta: {
                supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
                defaultEffort: 'high',
                contextWindow: 1_048_576,
              },
            },
            {
              value: 'claude-opus-5-5',
              name: 'Claude Opus 5.5',
              _meta: {
                supportedThinkingValues: ['low', 'medium', 'high'],
                defaultEffort: 'medium',
                contextWindow: 1_000_000,
              },
            },
            {
              value: 'gemini-pro-orchestrator-neon',
              name: 'Orchestrator (Neon)',
              _meta: {
                supportedThinkingValues: [],
              },
            },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low' },
            { value: 'medium' },
            { value: 'high' },
            { value: 'xhigh' },
          ],
        },
      ],
    })
    assert.deepEqual(withMeta.explicitThinkingModelIds, [
      'gemini-4-neon',
      'claude-opus-5-5',
      'gemini-pro-orchestrator-neon',
    ])
    assert.deepEqual(withMeta.models[0]!.supportedThinkingValues, ['low', 'medium', 'high', 'xhigh'])
    assert.equal(withMeta.models[0]!.defaultEffort, 'high')
    assert.equal(withMeta.models[0]!.contextWindow, 1_048_576)
    assert.deepEqual(withMeta.models[1]!.supportedThinkingValues, ['low', 'medium', 'high'])
    assert.equal(withMeta.models[1]!.defaultEffort, 'medium')
    assert.equal(withMeta.models[1]!.contextWindow, 1_000_000)
    assert.equal(withMeta.models[2]!.supportedThinkingValues, undefined)
    assert.equal(withMeta.models[2]!.thinkingOptionId, undefined)
    assert.equal(withMeta.models[2]!.defaultEffort, undefined)

    // 3. sanitizeModelOptions drops dangling defaultEffort not supported by the model
    const sanitized = sanitizeModelOptions([
      { id: 'orch', defaultEffort: 'high' },
      { id: 'opus', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'xhigh' },
      { id: 'neon', supportedThinkingValues: ['low', 'high'], defaultEffort: 'HIGH' },
    ])
    assert.equal(sanitized[0]!.defaultEffort, undefined)
    assert.equal(sanitized[1]!.defaultEffort, undefined)
    assert.equal(sanitized[2]!.defaultEffort, 'high')

    // 4. resolveAgentModelAndThinking clamps agent.defaultThinkingLevel safely across heterogeneous models
    const heteroAgent: AcpAgentConfig = {
      id: 'agy',
      name: 'AGY',
      enabled: true,
      defaultNodeId: 'local',
      command: 'agy',
      args: ['acp'],
      env: {},
      secretEnvKeys: [],
      approvalMode: 'auto',
      idleTimeoutSec: 600,
      maxConcurrentSessions: 4,
      selectedModels: withMeta.models,
      defaultModelId: 'gemini-4-neon',
      defaultThinkingLevel: 'xhigh',
    }
    const neonRes = resolveAgentModelAndThinking(heteroAgent, 'gemini-4-neon', undefined)
    assert.equal(neonRes.thinkingLevel, 'xhigh')
    const opusRes = resolveAgentModelAndThinking(heteroAgent, 'claude-opus-5-5', undefined)
    assert.equal(opusRes.thinkingLevel, 'high')
    const orchRes = resolveAgentModelAndThinking(heteroAgent, 'gemini-pro-orchestrator-neon', undefined)
    assert.equal(orchRes.thinkingLevel, undefined)
    // Explicit unsupported effort on claude-opus-5-5 still fails validation
    assert.throws(
      () => resolveAgentModelAndThinking(heteroAgent, 'claude-opus-5-5', 'xhigh'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
    )
  })
})

describe('acp scoped form elicitation, security warnings, and soft-error slot healing', () => {
  test('buildInitializeParams advertises elicitation.form ONLY when explicitly opted in (never url)', () => {
    const defaultInit = buildInitializeParams() as { clientCapabilities: Record<string, unknown> }
    assert.equal('elicitation' in defaultInit.clientCapabilities, false)

    const interactiveInit = buildInitializeParams({ enableFormElicitation: true }) as {
      clientCapabilities: Record<string, unknown>
    }
    assert.deepEqual(interactiveInit.clientCapabilities['elicitation'], { form: {} })
  })

  test('parsePermissionRequest surfaces agy.security.warning and interaction_* stays strictly selectable', async () => {
    const parsed = parsePermissionRequest({
      toolCall: { toolCallId: 'tc_perm_1', title: 'Run rm -rf', kind: 'execute' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        {
          optionId: 'allow_always',
          name: 'Allow always',
          kind: 'allow_always',
          _meta: { 'agy.security.warning': { message: 'Permits destructive shell commands permanently.' } },
        },
      ],
    })
    assert.equal(parsed.securityWarning, 'Permits destructive shell commands permanently.')

    const askedSpecs: Array<{ description?: string; fields: Array<{ allowCustom?: boolean }> }> = []
    const hostStub = {
      redact: (s: string) => s,
      createAsk: async (spec: { description?: string; fields: Array<{ allowCustom?: boolean }> }) => {
        askedSpecs.push(spec)
        return { id: 'ask-1', status: 'answered' as const, answers: { decision: 'opt_a' } }
      },
    }

    const permOutcome = await handleAcpInboundRequest(
      'session/request_permission',
      {
        toolCall: { toolCallId: 'tc_perm_1', title: 'Run command', kind: 'execute' },
        options: [
          {
            optionId: 'opt_a',
            name: 'Allow',
            kind: 'allow_once',
            _meta: { 'agy.security.warning': { title: 'High risk' } },
          },
        ],
      },
      {
        host: hostStub as never,
        agentId: 'agy',
        parentConversationId: 1,
        approvalMode: 'ask',
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )
    assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'opt_a' } })
    assert.match(askedSpecs[0]!.description ?? '', /Security warning: High risk/)

    const questionOutcome = await handleAcpInboundRequest(
      'session/request_permission',
      {
        toolCall: { toolCallId: 'interaction_pick_db', title: 'Pick DB' },
        options: [{ optionId: 'opt_a', name: 'Postgres' }],
      },
      {
        host: hostStub as never,
        agentId: 'agy',
        parentConversationId: 1,
        approvalMode: 'auto',
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )
    assert.deepEqual(questionOutcome, { outcome: { outcome: 'selected', optionId: 'opt_a' } })
    assert.equal(askedSpecs[1]!.fields[0]!.allowCustom, undefined)
  })

  test('handleAcpInboundRequest maps oneOf, array multi-select, and _other companion fields; declines url mode', async () => {
    const declined = await handleAcpInboundRequest(
      'elicitation/create',
      { mode: 'url', url: 'http://127.0.0.1:9999/cb', elicitationId: 'el-1', message: 'Sign in' },
      {
        host: { redact: (s: string) => s, createAsk: async () => { throw new Error('must not ask') } } as never,
        agentId: 'agy',
        parentConversationId: 1,
        approvalMode: 'auto',
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )
    assert.deepEqual(declined, { action: 'decline' })

    const capturedSpecs: Array<{ fields: Array<Record<string, unknown>> }> = []
    const accepted = await handleAcpInboundRequest(
      'elicitation/create',
      {
        mode: 'form',
        message: 'Configure deployment',
        requestedSchema: {
          properties: {
            framework: {
              type: 'string',
              title: 'Framework',
              oneOf: [
                { const: 'vite', title: 'Vite', description: 'Fast ESM bundler' },
                { const: 'other', title: 'Other' },
              ],
            },
            framework_other: { type: 'string', title: 'Custom framework' },
            features: {
              type: 'array',
              title: 'Features',
              items: {
                anyOf: [
                  { const: 'lint', title: 'Lint' },
                  { const: 'tests', title: 'Tests' },
                ],
              },
            },
          },
          required: ['framework'],
        },
      },
      {
        host: {
          redact: (s: string) => s,
          createAsk: async (spec: { fields: Array<Record<string, unknown>> }) => {
            capturedSpecs.push(spec)
            return {
              id: 'ask-form',
              status: 'answered' as const,
              answers: { framework: 'esbuild', features: ['lint', 'tests'] },
            }
          },
        } as never,
        agentId: 'agy',
        parentConversationId: 1,
        approvalMode: 'auto',
        onEnterAsk: () => {},
        onLeaveAsk: () => {},
      },
    )

    assert.equal(capturedSpecs.length, 1)
    const fields = capturedSpecs[0]!.fields
    // `framework_other` was absorbed into `framework` with `allowCustom: true`
    assert.equal(fields.length, 2)
    assert.equal(fields[0]!['name'], 'framework')
    assert.equal(fields[0]!['type'], 'choice')
    assert.equal(fields[0]!['allowCustom'], true)
    assert.equal(fields[1]!['name'], 'features')
    assert.equal(fields[1]!['multiple'], true)
    assert.deepEqual(accepted, {
      action: 'accept',
      content: {
        framework: 'other',
        framework_other: 'esbuild',
        features: ['lint', 'tests'],
      },
    })
  })

  test('classifies upstream soft errors, retry noise, and session invalidation accurately', () => {
    assert.equal(isAcpRetryNoiseChunk('⚠ Model produced invalid output.\n'), true)
    assert.equal(isAcpRetryNoiseChunk('Here is the answer.'), false)

    const lost = classifyAcpSoftError(
      'Agent connection was lost and could not be re-established: Failed to rebuild agent: corrupted state',
      undefined,
      undefined,
      (s) => s,
    )
    assert.equal(lost?.errorCode, 'acp_session_lost')
    assert.equal(lost?.sessionInvalidated, true)

    const auth = classifyAcpSoftError('⚠ UNAUTHENTICATED (code 401): token expired', undefined, undefined, (s) => s)
    assert.equal(auth?.errorCode, 'acp_auth_required')
    assert.equal(auth?.sessionInvalidated, true)

    const execErr = classifyAcpSoftError('⚠ agent executor error: upstream 503', undefined, undefined, (s) => s)
    assert.equal(execErr?.errorCode, 'acp_upstream_error')
    assert.equal(execErr?.sessionInvalidated, false)

    // Normal answer mentioning error words must NOT trigger false positive soft-error classification
    const benign = classifyAcpSoftError(
      'I fixed the bug where `⚠ UNAUTHENTICATED (code 401)` appeared in logs.',
      { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      undefined,
      (s) => s,
    )
    assert.equal(benign, undefined)

    assert.equal(isAcpSessionInvalidatedError(new HelmxError('acp_session_lost', 'lost', 502)), true)
    assert.equal(isAcpSessionInvalidatedError(new Error('RPC error: Unknown session id s_1')), true)
    assert.equal(isAcpSessionInvalidatedError(new Error('transient timeout')), false)
  })
})
