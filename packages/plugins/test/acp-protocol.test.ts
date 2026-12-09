/**
 * Unit tests for `builtin:acp` JSON-RPC 2.0 transport, 16 MiB frame ceiling,
 * launch preparation, non-double-counted usage settlement,
 * model/thinking resolution, JSON Schema extraction, and byte-constant prompt catalog.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'vitest'
import { HelmxError, type PipeProcessHandle } from '@helmx/protocol'
import { extractAndValidateJsonForSchema } from '../src/acp/ask-bridge.js'
import { renderAvailableAcpAgentsSection } from '../src/acp/catalog-prompt.js'
import {
  ACP_CLIENT_NAME,
  assertValidOptionalCwd,
  resolveAcpRequestedTarget,
  resolveAgentModelAndThinking,
  sanitizeAgentsDoc,
  type AcpAgentConfig,
} from '../src/acp/contracts.js'
import {
  AGY_SOFT_ERROR_MARKER,
  buildInitializeParams,
  extractAgySoftErrorDetail,
  isAgyCommand,
  isAgentConfigDirtyForPool,
  orderAuthMethodsForHeadless,
  parseInitializeResult,
  parseSessionOpenResult,
  prepareAcpLaunch,
  settleAcpUsage,
} from '../src/acp/dialects.js'
import { AcpJsonRpcTransport } from '../src/acp/protocol.js'
import { cleanupDir, deferred, makeTempDir } from './helpers/plugin-test-env.js'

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

    await assert.rejects(
      pending,
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_frame_too_large',
    )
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
    assert.throws(
      () => resolveAgentModelAndThinking({ ...sampleAgent, selectedModels: [] }, undefined, undefined),
      (err: unknown) => err instanceof HelmxError && err.code === 'acp_agent_no_models_configured',
    )
  })

  test('extractAndValidateJsonForSchema parses direct, fenced, and balanced JSON values', () => {
    const schema = {
      type: 'object',
      properties: { status: { type: 'string' }, count: { type: 'integer' } },
      required: ['status', 'count'],
      additionalProperties: false,
    }
    const r1 = extractAndValidateJsonForSchema('{"status":"ok","count":3}', schema)
    assert.equal(r1.ok, true)
    assert.deepEqual(r1.value, { status: 'ok', count: 3 })

    const r2 = extractAndValidateJsonForSchema('Here is the result:\n```json\n{"status":"ok","count":5}\n```', schema)
    assert.equal(r2.ok, true)
    assert.deepEqual(r2.value, { status: 'ok', count: 5 })

    const r3 = extractAndValidateJsonForSchema('{"status":"ok","count":"bad"}', schema)
    assert.equal(r3.ok, false)
  })

  test('renderAvailableAcpAgentsSection is strictly byte-constant, sorted by id, and omits disabled/empty', () => {
    assert.equal(renderAvailableAcpAgentsSection([]), undefined)
    assert.equal(renderAvailableAcpAgentsSection([{ ...sampleAgent, enabled: false }]), undefined)
    assert.equal(renderAvailableAcpAgentsSection([{ ...sampleAgent, selectedModels: [] }]), undefined)

    const agentB: AcpAgentConfig = {
      ...sampleAgent,
      id: 'codex',
      name: 'Codex',
      selectedModels: [{ id: 'gpt-5-codex' }],
      defaultModelId: 'gpt-5-codex',
      defaultThinkingLevel: undefined,
      lastProbe: { at: 111111, nodeId: 'local', ok: true },
    }

    const first = renderAvailableAcpAgentsSection([agentB, sampleAgent])
    const second = renderAvailableAcpAgentsSection([
      sampleAgent,
      { ...agentB, lastProbe: { at: 999999999, nodeId: 'local', ok: true } },
    ])
    assert.ok(first !== undefined)
    assert.equal(first, second)
    assert.ok(first.indexOf('acp:agy') < first.indexOf('acp:codex'))
    assert.ok(!first.includes('999999999'))

    // Remote agent with defaultCwd vs remote agent without defaultCwd
    const remoteWithCwd: AcpAgentConfig = {
      ...sampleAgent,
      id: 'code2-repo',
      defaultNodeId: 'code2',
      defaultCwd: '/srv/repo',
    }
    const remoteNoCwd: AcpAgentConfig = {
      ...sampleAgent,
      id: 'code2-raw',
      defaultNodeId: 'code2',
    }
    const localWithCwd: AcpAgentConfig = {
      ...sampleAgent,
      id: 'local-repo',
      defaultNodeId: 'local',
      defaultCwd: '/srv/local-repo',
    }
    const rendered = renderAvailableAcpAgentsSection([remoteNoCwd, remoteWithCwd, localWithCwd])!
    assert.ok(rendered.includes('defaultNode: "code2", defaultCwd: "/srv/repo"'))
    assert.ok(rendered.includes('defaultNode: "code2" (requires explicit cwd from other nodes)'))
    assert.ok(rendered.includes('defaultNode: "local", defaultCwd: "/srv/local-repo"'))
    assert.equal(rendered, renderAvailableAcpAgentsSection([localWithCwd, remoteWithCwd, remoteNoCwd]))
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
})
