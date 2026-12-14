#!/usr/bin/env node
/**
 * Deterministic Fake ACP JSON-RPC 2.0 CLI over stdio for `builtin:acp` tests.
 * Zero external network calls, zero real accounts; behavior controlled via env vars.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const env = process.env
const resumable = env['FAKE_ACP_RESUMABLE'] !== '0'
const loadable = env['FAKE_ACP_LOADABLE'] === '1'
const supportsImages = env['FAKE_ACP_IMAGES'] !== '0'
const supportsMcpHttp = env['FAKE_ACP_MCP_HTTP'] !== '0'
const requireAuth = env['FAKE_ACP_AUTH'] === '1'
const codexAuthMode = env['FAKE_ACP_CODEX_AUTH'] === '1'
const alreadyAuth = env['FAKE_ACP_ALREADY_AUTH'] === '1'
const grokMeta = env['FAKE_ACP_GROK_META'] === '1'
const advertiseModes = env['FAKE_ACP_MODES'] === '1'
const stateFile = env['FAKE_ACP_STATE_FILE']
const usageWindow = env['FAKE_ACP_USAGE_WINDOW'] ? Number(env['FAKE_ACP_USAGE_WINDOW']) : 0
const effortMode = env['FAKE_ACP_EFFORT_MODE'] || ''
const configUpdateDelivery = env['FAKE_ACP_CONFIG_UPDATE_DELIVERY'] || 'response'
const activeTurnConfigUpdate = env['FAKE_ACP_ACTIVE_TURN_CONFIG_UPDATE'] === '1'
let dynamicThoughtValues = ['low', 'high']

const AGY_MATRIX_CAPABILITIES = {
  'gemini-4-neon': { values: ['low', 'medium', 'high', 'xhigh'], defaultVal: 'high' },
  'gemini-4-carbon': { values: ['low', 'medium', 'high'], defaultVal: 'high' },
  'gemini-pro-orchestrator-neon': null,
  'claude-opus-5-5': { values: ['low', 'medium', 'high'], defaultVal: 'medium' },
}

function buildAgyMatrixConfigOptions(modelId, thinkingVal) {
  const modelOpt = {
    id: 'model',
    category: 'model',
    currentValue: modelId,
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
  }
  const cap = AGY_MATRIX_CAPABILITIES[modelId]
  if (!cap) return [modelOpt]
  return [
    modelOpt,
    {
      id: 'thought_level',
      category: 'thought_level',
      currentValue: thinkingVal || cap.defaultVal,
      options: cap.values.map((v) => ({ value: v, name: v })),
    },
  ]
}

function buildBareDynamicConfigOptions(modelId, thinkingVal) {
  const modelOpt = {
    id: 'model',
    category: 'model',
    currentValue: modelId,
    options: [
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'claude-fast', name: 'Claude Fast' },
    ],
  }
  if (modelId === 'claude-fast') {
    return [modelOpt]
  }
  const thoughtOpt = {
    id: 'thought_level',
    category: 'thought_level',
    currentValue: thinkingVal || dynamicThoughtValues[dynamicThoughtValues.length - 1] || 'high',
    options: dynamicThoughtValues.map((v) => ({ value: v, name: v })),
  }
  return [modelOpt, thoughtOpt]
}

function emitUsageUpdate(sessionId, used, size = usageWindow) {
  const update = {
    sessionUpdate: 'usage_update',
    used,
    ...(Number.isSafeInteger(size) && size > 0 ? { size } : {}),
  }
  notify('session/update', { sessionId, update })
}

let logFilePath
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--log-file' && process.argv[i + 1]) {
    logFilePath = process.argv[i + 1]
  }
}

let authenticated = codexAuthMode ? alreadyAuth : !requireAuth
let currentModel = 'fake-model-1'
let currentThinking = ''
let currentMode = advertiseModes ? (env['FAKE_ACP_INITIAL_MODE'] || 'code') : ''
let sessionCounter = 0
let turnCount = 0
let cancelled = false
const cancelWaiters = []
let nextServerReqId = 1000
const pendingClientResponses = new Map()
const activeSessions = new Map()

function recordEvent(ev) {
  if (!stateFile) return
  try {
    const prev = (() => {
      try {
        return JSON.parse(readFileSync(stateFile, 'utf8'))
      } catch {
        return []
      }
    })()
    prev.push({ pid: process.pid, ...ev })
    writeFileSync(stateFile, JSON.stringify(prev), 'utf8')
  } catch {
    // Ignore test trace write errors.
  }
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

function callClient(method, params) {
  const id = nextServerReqId++
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  // Response to our server-to-client request
  if ((typeof msg.id === 'number' || typeof msg.id === 'string') && !msg.method) {
    const entry = pendingClientResponses.get(msg.id)
    if (entry) {
      pendingClientResponses.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message || 'client error'))
      else entry.resolve(msg.result)
    }
    return
  }

  // Notification from client
  if (msg.id === undefined && msg.method) {
    if (msg.method === 'session/cancel') {
      cancelled = true
      recordEvent({ event: 'session/cancel', params: msg.params })
      const waiters = cancelWaiters.splice(0, cancelWaiters.length)
      for (const fn of waiters) fn()
    }
    return
  }

  void handleRequest(msg.id, msg.method, msg.params)
})

async function handleRequest(id, method, params) {
  try {
    if (method === 'initialize') {
      recordEvent({
        event: 'initialize',
        clientInfo: params?.clientInfo,
        clientCapabilities: params?.clientCapabilities,
        argv: process.argv.slice(2),
        disableAutoUpdate: env['AGY_CLI_DISABLE_AUTO_UPDATE'],
      })
      if (env['FAKE_ACP_FAIL_INIT'] === '1') {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'initialize rejected' } })
        return
      }
      const result = {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '1.2.3' },
        authMethods: codexAuthMode
          ? [
              { id: 'chatgpt', name: 'ChatGPT Login' },
              { id: 'codex-api-key', name: 'Codex API Key' },
            ]
          : requireAuth
            ? [{ id: 'api-key', name: 'API Key' }]
            : [],
        agentCapabilities: {
          loadSession: loadable,
          sessionCapabilities: {
            ...(resumable ? { resume: {} } : {}),
            ...(loadable ? { load: {} } : {}),
          },
          promptCapabilities: {
            image: supportsImages,
          },
          mcpCapabilities: {
            http: supportsMcpHttp,
          },
        },
        ...(grokMeta
          ? {
              _meta: {
                modelState: {
                  availableModels: [
                    { id: 'grok-code-fast', name: 'Grok Code Fast', contextWindow: 131072 },
                    { id: 'grok-4', name: 'Grok 4', contextWindow: 262144 },
                  ],
                  thinkingLevels: ['low', 'high'],
                },
              },
            }
          : {}),
      }
      send({ jsonrpc: '2.0', id, result })
      return
    }

    if (method === 'authenticate') {
      recordEvent({ event: 'authenticate', params })
      if (codexAuthMode && params?.methodId === 'chatgpt') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Interactive browser login disabled' } })
        return
      }
      authenticated = true
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (!authenticated) {
      send({ jsonrpc: '2.0', id, error: { code: codexAuthMode ? -32000 : -32001, message: 'Authentication required' } })
      return
    }

    if (method === 'session/new') {
      const sessionId = `sess_${process.pid}_${++sessionCounter}`
      activeSessions.set(sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      recordEvent({ event: 'session/new', sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      if (usageWindow > 0 || env['FAKE_ACP_USAGE_NEW_USED'] !== undefined) {
        const initUsed = env['FAKE_ACP_USAGE_NEW_USED'] !== undefined ? Number(env['FAKE_ACP_USAGE_NEW_USED']) : 0
        emitUsageUpdate(sessionId, initUsed, usageWindow)
      }
      const modesPayload = advertiseModes
        ? {
            modes: {
              currentModeId: currentMode,
              availableModes: [
                { id: 'code', name: 'Code' },
                { id: 'plan', name: 'Plan' },
              ],
            },
          }
        : {}
      if (effortMode === 'flat_variants') {
        currentModel = 'gemini-4-hydrogen-high'
        currentThinking = ''
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            ...modesPayload,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-hydrogen-high',
                options: [
                  { value: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
                  { value: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
                  { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
                  { value: 'claude-fast', name: 'Claude Fast' },
                ],
              },
            ],
          },
        })
        return
      }
      if (effortMode === 'agy_matrix') {
        currentModel = 'gemini-4-neon'
        currentThinking = 'high'
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            ...modesPayload,
            configOptions: buildAgyMatrixConfigOptions(currentModel, currentThinking),
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
                { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
                { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
                { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
                { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
                { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
                { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
                { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
                { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
              ],
            },
          },
        })
        return
      }
      if (effortMode === 'per_model_meta') {
        currentModel = 'gemini-4-neon'
        currentThinking = 'high'
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            ...modesPayload,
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
                    },
                  },
                  {
                    value: 'claude-opus-5-5',
                    name: 'Claude Opus 5.5',
                    _meta: {
                      supportedThinkingValues: ['low', 'medium', 'high'],
                      defaultEffort: 'medium',
                    },
                  },
                  {
                    value: 'gemini-pro-orchestrator-neon',
                    name: 'Orchestrator (Neon)',
                    _meta: { supportedThinkingValues: [] },
                  },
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
          },
        })
        return
      }
      if (effortMode === 'bare_dynamic') {
        currentModel = 'gemini-4-hydrogen'
        currentThinking = ''
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            ...modesPayload,
            configOptions: buildBareDynamicConfigOptions(currentModel, 'high'),
            models: {
              currentModelId: 'gemini-4-hydrogen',
              availableModels: [
                { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', contextWindow: 1_000_000 },
                { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', contextWindow: 1_000_000 },
                { id: 'claude-fast', name: 'Claude Fast', contextWindow: 200_000 },
              ],
            },
          },
        })
        return
      }
      if (effortMode === 'legacy_no_config') {
        currentModel = 'gemini-4-hydrogen-high'
        currentThinking = ''
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId,
            ...modesPayload,
            models: {
              currentModelId: 'gemini-4-hydrogen-high',
              availableModels: [
                { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
                { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
                { id: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
              ],
            },
          },
        })
        return
      }
      if (env['FAKE_ACP_NO_MODELS'] === '1') {
        send({
          jsonrpc: '2.0',
          id,
          result: { sessionId, configOptions: [], ...modesPayload },
        })
        return
      }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId,
          ...modesPayload,
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'fake-model-1',
              options: [
                { value: 'fake-model-1', name: 'Fake Model 1' },
                { value: 'fake-model-2', name: 'Fake Model 2' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      })
      return
    }

    if (method === 'session/resume') {
      recordEvent({ event: 'session/resume', sessionId: params?.sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      if (env['FAKE_ACP_FAIL_RESUME'] === '1') {
        send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'session expired' } })
        return
      }
      activeSessions.set(params.sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: params.sessionId,
          ...(advertiseModes
            ? {
                modes: {
                  currentModeId: currentMode,
                  availableModes: [
                    { id: 'code', name: 'Code' },
                    { id: 'plan', name: 'Plan' },
                  ],
                },
              }
            : {}),
        },
      })
      return
    }

    if (method === 'session/load') {
      recordEvent({ event: 'session/load', sessionId: params?.sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      if (env['FAKE_ACP_FAIL_LOAD'] === '1') {
        send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'session load failed' } })
        return
      }
      // Emit historical replay chunk during load (client must suppress while loading=true!)
      notify('session/update', {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'REPLAYED_HISTORY_SHOULD_NOT_APPEAR' },
        },
      })
      if (usageWindow > 0 || env['FAKE_ACP_USAGE_LOAD_USED'] !== undefined) {
        const loadUsed = env['FAKE_ACP_USAGE_LOAD_USED'] !== undefined ? Number(env['FAKE_ACP_USAGE_LOAD_USED']) : 15000
        emitUsageUpdate(params.sessionId, loadUsed, usageWindow)
      }
      activeSessions.set(params.sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: params.sessionId,
          ...(advertiseModes
            ? {
                modes: {
                  currentModeId: currentMode,
                  availableModes: [
                    { id: 'code', name: 'Code' },
                    { id: 'plan', name: 'Plan' },
                  ],
                },
              }
            : {}),
        },
      })
      return
    }

    if (method === 'session/set_config_option') {
      recordEvent({ event: 'session/set_config_option', params })
      if (effortMode === 'flat_variants') {
        if (params?.configId === 'thought_level') {
          send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'thought_level not supported in flat_variants mode' } })
          return
        }
        if (params?.configId === 'model') {
          currentModel = String(params.value)
          currentThinking = ''
        }
        send({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (effortMode === 'agy_matrix') {
        if (params?.configId === 'model') {
          currentModel = String(params.value)
          const cap = AGY_MATRIX_CAPABILITIES[currentModel]
          currentThinking = cap ? cap.defaultVal : ''
          const nextOpts = buildAgyMatrixConfigOptions(currentModel, currentThinking)
          if (configUpdateDelivery === 'notification') {
            notify('session/update', {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'config_option_update', configOptions: nextOpts },
            })
            send({ jsonrpc: '2.0', id, result: {} })
          } else {
            send({ jsonrpc: '2.0', id, result: { configOptions: nextOpts } })
          }
          return
        }
        if (params?.configId === 'thought_level') {
          const val = String(params.value)
          const cap = AGY_MATRIX_CAPABILITIES[currentModel]
          if (!cap || !cap.values.includes(val)) {
            send({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Invalid thought_level '${val}' for model '${currentModel}'` },
            })
            return
          }
          currentThinking = val
          send({ jsonrpc: '2.0', id, result: { configOptions: buildAgyMatrixConfigOptions(currentModel, currentThinking) } })
          return
        }
      }
      if (effortMode === 'bare_dynamic') {
        if (params?.configId === 'model') {
          currentModel = String(params.value)
          currentThinking = ''
          const nextOpts = buildBareDynamicConfigOptions(currentModel, currentThinking)
          if (configUpdateDelivery === 'notification') {
            notify('session/update', {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'config_option_update', configOptions: nextOpts },
            })
            send({ jsonrpc: '2.0', id, result: {} })
          } else {
            send({ jsonrpc: '2.0', id, result: { configOptions: nextOpts } })
          }
          return
        }
        if (params?.configId === 'thought_level') {
          const val = String(params.value)
          if (currentModel === 'claude-fast' || !dynamicThoughtValues.includes(val)) {
            send({
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Invalid thought_level '${val}' for model '${currentModel}'` },
            })
            return
          }
          currentThinking = val
          const nextOpts = buildBareDynamicConfigOptions(currentModel, currentThinking)
          send({ jsonrpc: '2.0', id, result: { configOptions: nextOpts } })
          return
        }
      }
      if (effortMode === 'legacy_no_config' && params?.configId === 'thought_level') {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'thought_level not supported in legacy_no_config mode' } })
        return
      }
      if (params?.configId === 'model') currentModel = String(params.value)
      if (params?.configId === 'thought_level') currentThinking = String(params.value)
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'session/set_model') {
      recordEvent({ event: 'session/set_model', params })
      currentModel = String(params?.modelId ?? '')
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'session/set_mode') {
      recordEvent({ event: 'session/set_mode', sessionId: params?.sessionId, modeId: params?.modeId })
      currentMode = String(params?.modeId ?? '')
      send({ jsonrpc: '2.0', id, result: {} })
      return
    }

    if (method === 'session/prompt') {
      cancelled = false
      turnCount += 1
      const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : []
      const textPrompt = promptBlocks
        .filter((b) => b && b.type === 'text')
        .map((b) => b.text)
        .join('\n')
      const imageBlocks = promptBlocks.filter((b) => b && b.type === 'image')
      recordEvent({
        event: 'session/prompt',
        sessionId: params?.sessionId,
        turnCount,
        model: currentModel,
        thinking: currentThinking,
        ...(advertiseModes ? { mode: currentMode } : {}),
        textLength: textPrompt.length,
        imageCount: imageBlocks.length,
        promptText: textPrompt,
      })

      if (env['FAKE_ACP_CRASH_ON_PROMPT'] === '1') {
        const markerFile = env['FAKE_ACP_CRASH_ONCE_FILE']
        const shouldCrash = !markerFile || !existsSync(markerFile)
        if (shouldCrash) {
          if (markerFile) {
            writeFileSync(markerFile, 'crashed', 'utf8')
          }
          process.stderr.write('simulated crash during session/prompt (exit code 1)\n')
          process.exit(1)
        }
      }

      if (env['FAKE_ACP_HANG_MS']) {
        const hangMs = Number(env['FAKE_ACP_HANG_MS'])
        await new Promise((r) => setTimeout(r, hangMs))
        if (cancelled) {
          send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
          return
        }
      }

      if (env['FAKE_ACP_STDERR_SECRET']) {
        process.stderr.write(`debug leak: ${env['FAKE_ACP_STDERR_SECRET']}\n`)
      }

      if (env['FAKE_ACP_SESSION_LOST_ON_TURN_2'] === '1' && turnCount === 2) {
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Agent connection was lost and could not be re-established: Failed to rebuild agent: stale session',
            },
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      if (env['FAKE_ACP_RETRY_NOISE'] === '1') {
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ Model produced invalid output.\n' },
          },
        })
      }

      if (env['FAKE_ACP_SOFT_ERROR'] === '1' || (env['FAKE_ACP_SOFT_ERROR_ON_TURN_2'] === '1' && turnCount >= 2)) {
        if (usageWindow > 0) {
          emitUsageUpdate(params.sessionId, turnCount * 25000, usageWindow)
        }
        if (logFilePath) {
          appendFileSync(
            logFilePath,
            `ERROR upstream failed: ${env['FAKE_ACP_LOG_SECRET'] || 'quota exceeded'}\n`,
            'utf8',
          )
        }
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '⚠ Agent execution terminated due to error.' },
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        return
      }

      const permissionOnTurn = env['FAKE_ACP_PERMISSION_ON_TURN']
        ? Number(env['FAKE_ACP_PERMISSION_ON_TURN'])
        : undefined
      if (
        env['FAKE_ACP_PERMISSION'] === '1' &&
        (permissionOnTurn === undefined || permissionOnTurn === turnCount)
      ) {
        const permKind = env['FAKE_ACP_PERMISSION_KIND'] || 'edit'
        const permResp = await callClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: `tool_${permKind}_${turnCount}`,
            title: permKind === 'read' ? 'Read file foo.ts' : 'Write file foo.ts',
            kind: permKind,
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        })
        recordEvent({ event: 'permission_result', turnCount, kind: permKind, permResp })
        if (cancelled) {
          send({
            jsonrpc: '2.0',
            id,
            result: { stopReason: 'cancelled', usage: { inputTokens: 10, outputTokens: 2 } },
          })
          return
        }
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `perm:${JSON.stringify(permResp.outcome)}` },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
        })
        return
      }

      if (env['FAKE_ACP_INTERACTION'] === '1') {
        const interactionOnTurn = env['FAKE_ACP_INTERACTION_ON_TURN']
          ? Number(env['FAKE_ACP_INTERACTION_ON_TURN'])
          : undefined
        if (interactionOnTurn === undefined || interactionOnTurn === turnCount) {
          const qResp = await callClient('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'interaction_ask_1', title: 'Which database should we use?' },
            options: [
              { optionId: 'sqlite', name: 'SQLite' },
              { optionId: 'postgres', name: 'PostgreSQL' },
            ],
          })
          recordEvent({ event: 'interaction_result', qResp })
          if (cancelled) {
            send({
              jsonrpc: '2.0',
              id,
              result: { stopReason: 'cancelled', usage: { inputTokens: 10, outputTokens: 2 } },
            })
            return
          }
          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `interaction:${JSON.stringify(qResp.outcome)}` },
            },
          })
          send({
            jsonrpc: '2.0',
            id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
          })
          return
        }
      }

      if (env['FAKE_ACP_ELICITATION'] === '1') {
        const elResp = await callClient('elicitation/create', {
          message: 'Confirm target environment',
          requestedSchema: {
            type: 'object',
            properties: {
              envName: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
            },
            required: ['envName'],
          },
        })
        recordEvent({ event: 'elicitation_result', elResp })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `elicitation:${JSON.stringify(elResp)}` },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } },
        })
        return
      }

      if (env['FAKE_ACP_SCHEMA_RETRY'] === '1') {
        const reply = turnCount === 1
          ? 'not valid json at all'
          : JSON.stringify({ status: 'ok', count: 42 })
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
        })
        return
      }

      if (env['FAKE_ACP_SCHEMA_DIRECT'] === '1') {
        const items = env['MY_SECRET_KEY'] ? ['a', `leaked=${env['MY_SECRET_KEY']}`] : ['a', 'b']
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify({ status: 'direct', items }) },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 15, outputTokens: 8 } },
        })
        return
      }

      if (env['FAKE_ACP_MCP_SWARM'] === '1') {
        const sess = activeSessions.get(params.sessionId)
        const httpServer = (sess?.mcpServers ?? []).find((s) => s && s.type === 'http')
        if (!httpServer || !httpServer.url) {
          throw new Error('Missing HTTP mcpServer in session/new or session/resume')
        }
        const headers = { 'content-type': 'application/json' }
        for (const h of httpServer.headers ?? []) {
          if (h && typeof h.name === 'string' && typeof h.value === 'string') {
            headers[h.name] = h.value
          }
        }
        const mcpCall = async (rpcId, rpcMethod, rpcParams) => {
          const res = await fetch(httpServer.url, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              jsonrpc: '2.0',
              ...(rpcId !== undefined ? { id: rpcId } : {}),
              method: rpcMethod,
              ...(rpcParams !== undefined ? { params: rpcParams } : {}),
            }),
          })
          const text = await res.text()
          return { status: res.status, json: text ? JSON.parse(text) : null }
        }

        const initRes = await mcpCall(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-acp-cli', version: '1.2.3' },
        })
        await mcpCall(undefined, 'notifications/initialized', {})
        const listRes = await mcpCall(2, 'tools/list', {})
        const tools = listRes.json?.result?.tools ?? []
        const groupMatch = textPrompt.match(/group="([^"]+)"/) ?? textPrompt.match(/id="([^"]+)"/)
        const groupId = groupMatch ? groupMatch[1] : undefined
        const callRes = await mcpCall(3, 'tools/call', {
          name: 'swarm_board_post',
          arguments: {
            ...(groupId ? { groupId } : {}),
            kind: 'done',
            to: ['coordinator'],
            body: `ACP MCP turn ${turnCount} complete in ${sess?.cwd ?? ''}`,
          },
        })
        recordEvent({
          event: 'mcp_swarm_flow',
          sessionId: params.sessionId,
          turnCount,
          url: httpServer.url,
          authHeader: headers['Authorization'] ?? headers['authorization'] ?? '',
          initStatus: initRes.status,
          listStatus: listRes.status,
          toolNames: tools.map((t) => t.name),
          callStatus: callRes.status,
          callResult: callRes.json,
        })
        const summaryText = `mcp_ok tools=${tools.length} postStatus=${callRes.status}`
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summaryText } },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 20 } },
        })
        return
      }

      if (env['FAKE_ACP_MCP_SUBAGENT'] === '1') {
        const sess = activeSessions.get(params.sessionId)
        const httpServer = (sess?.mcpServers ?? []).find((s) => s && s.type === 'http')
        if (!httpServer || !httpServer.url) {
          throw new Error('Missing HTTP mcpServer in subagent session/new or session/resume')
        }
        const headers = { 'content-type': 'application/json' }
        for (const h of httpServer.headers ?? []) {
          if (h && typeof h.name === 'string' && typeof h.value === 'string') {
            headers[h.name] = h.value
          }
        }
        const mcpCall = async (rpcId, rpcMethod, rpcParams) => {
          const res = await fetch(httpServer.url, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              jsonrpc: '2.0',
              ...(rpcId !== undefined ? { id: rpcId } : {}),
              method: rpcMethod,
              ...(rpcParams !== undefined ? { params: rpcParams } : {}),
            }),
          })
          const text = await res.text()
          return { status: res.status, json: text ? JSON.parse(text) : null }
        }

        const initRes = await mcpCall(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-acp-cli', version: '1.2.3' },
        })
        await mcpCall(undefined, 'notifications/initialized', {})
        const listRes = await mcpCall(2, 'tools/list', {})
        const tools = listRes.json?.result?.tools ?? []
        const discoverRes = await mcpCall(3, 'tools/call', {
          name: 'helmx_action',
          arguments: { discover: true, pluginId: 'builtin:notes' },
        })
        const invokeRes = await mcpCall(4, 'tools/call', {
          name: 'helmx_action',
          arguments: { actionId: 'builtin:notes.vaults', input: {} },
        })
        recordEvent({
          event: 'mcp_subagent_flow',
          sessionId: params.sessionId,
          turnCount,
          url: httpServer.url,
          authHeader: headers['Authorization'] ?? headers['authorization'] ?? '',
          initStatus: initRes.status,
          listStatus: listRes.status,
          tools: tools.map((t) => ({ name: t.name, description: t.description })),
          discoverStatus: discoverRes.status,
          discoverText: discoverRes.json?.result?.content?.[0]?.text ?? '',
          invokeStatus: invokeRes.status,
          invokeResult: invokeRes.json,
        })
        const summaryText = `subagent_mcp_ok turn=${turnCount} tools=${tools.map((t) => t.name).join(',')}`
        notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summaryText } },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15 } },
        })
        return
      }

      if (env['FAKE_ACP_MCP_TOPLEVEL'] === '1') {
        if (turnCount === 1) {
          const sess = activeSessions.get(params.sessionId)
          const httpServer = (sess?.mcpServers ?? []).find((s) => s && s.type === 'http')
          if (!httpServer || !httpServer.url) {
            throw new Error('Missing HTTP mcpServer in top-level session/new')
          }
          const headers = { 'content-type': 'application/json' }
          for (const h of httpServer.headers ?? []) {
            if (h && typeof h.name === 'string' && typeof h.value === 'string') {
              headers[h.name] = h.value
            }
          }
          const mcpCall = async (rpcId, rpcMethod, rpcParams) => {
            const res = await fetch(httpServer.url, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                jsonrpc: '2.0',
                ...(rpcId !== undefined ? { id: rpcId } : {}),
                method: rpcMethod,
                ...(rpcParams !== undefined ? { params: rpcParams } : {}),
              }),
            })
            const text = await res.text()
            return { status: res.status, json: text ? JSON.parse(text) : null }
          }

          const initRes = await mcpCall(1, 'initialize', {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'fake-acp-cli', version: '1.2.3' },
          })
          await mcpCall(undefined, 'notifications/initialized', {})
          const listRes = await mcpCall(2, 'tools/list', {})
          const tools = listRes.json?.result?.tools ?? []

          // Check non-whitelisted HTTP route is blocked with 403 for hxr~ token
          const convListUrl = httpServer.url.replace(/\/api\/mcp$/, '/api/conversations')
          const forbiddenRouteRes = await fetch(convListUrl, {
            method: 'GET',
            headers: { authorization: headers['Authorization'] ?? headers['authorization'] ?? '' },
          })
          const forbiddenRouteText = await forbiddenRouteRes.text()

          // Discover workflow & swarm actions via helmx_action
          const discoverWfRes = await mcpCall(3, 'tools/call', {
            name: 'helmx_action',
            arguments: { discover: true, pluginId: 'builtin:workflow' },
          })
          const discoverSwarmRes = await mcpCall(4, 'tools/call', {
            name: 'helmx_action',
            arguments: { discover: true, pluginId: 'builtin:swarm' },
          })

          // Attempt self-mutation on own conversationId -> must be blocked with 409 self_mutation_forbidden
          const selfConvId = Number(env['FAKE_ACP_SELF_CONV_ID'] ?? '1')
          const selfAbortRes = await mcpCall(5, 'tools/call', {
            name: 'helmx_action',
            arguments: { actionId: 'core:conversations.abort', input: { conversationId: selfConvId } },
          })

          // Dispatch a child subagent via builtin:workflow.subagent (human top-level defaults to background)
          const subagentRes = await mcpCall(6, 'tools/call', {
            name: 'helmx_action',
            arguments: {
              actionId: 'builtin:workflow.subagent',
              input: {
                label: 'mcp-top-child',
                model: 'faux/faux-1',
                prompt: 'Reply with child-from-top-acp-mcp-done',
              },
            },
          })

          recordEvent({
            event: 'mcp_toplevel_flow',
            sessionId: params.sessionId,
            turnCount,
            url: httpServer.url,
            authHeader: headers['Authorization'] ?? headers['authorization'] ?? '',
            initStatus: initRes.status,
            listStatus: listRes.status,
            tools: tools.map((t) => ({ name: t.name, description: t.description })),
            forbiddenRouteStatus: forbiddenRouteRes.status,
            forbiddenRouteText,
            discoverWfText: discoverWfRes.json?.result?.content?.[0]?.text ?? '',
            discoverSwarmText: discoverSwarmRes.json?.result?.content?.[0]?.text ?? '',
            selfAbortResult: selfAbortRes.json,
            subagentResult: subagentRes.json,
          })

          const summaryText = `toplevel_mcp_dispatched tools=${tools.map((t) => t.name).join(',')}`
          notify('session/update', {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summaryText } },
          })
          send({
            jsonrpc: '2.0',
            id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 35, outputTokens: 18 } },
          })
          return
        }

        // Subsequent turns (e.g. automatic background subagent report wakeup) echo the prompt
        recordEvent({
          event: 'mcp_toplevel_wakeup',
          sessionId: params.sessionId,
          turnCount,
          promptText: textPrompt,
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `toplevel_wakeup_ack turn=${turnCount}` },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
        })
        return
      }

      if (env['FAKE_ACP_STEER_GATE_MODE']) {
        const steerMode = env['FAKE_ACP_STEER_GATE_MODE']
        const gateTurn = env['FAKE_ACP_STEER_GATE_TURN'] ? Number(env['FAKE_ACP_STEER_GATE_TURN']) : 1
        const hangOnceFile = env['FAKE_ACP_HANG_ONCE_FILE']
        const shouldGate =
          turnCount === gateTurn &&
          (!hangOnceFile || !existsSync(hangOnceFile))

        if (shouldGate) {
          if (hangOnceFile && steerMode === 'hang') {
            writeFileSync(hangOnceFile, String(process.pid), 'utf8')
          }
          const secretTag = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: `Pre-steer thinking turn=${turnCount}${secretTag}` },
            },
          })
          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `tc_steer_${turnCount}`,
              title: `Inspect repo turn ${turnCount}${secretTag}`,
              kind: 'read',
              status: 'running',
              rawInput: { path: 'src/before-steer.ts' },
            },
          })
          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `PRE_STEER_PARTIAL_${turnCount}${secretTag}` },
            },
          })

          const gateFile = env['FAKE_ACP_LIVE_GATE_FILE']
          if (steerMode === 'hang') {
            // Deliberately ignore `session/cancel` so caller's `cancelDrainMs` expires and destroys this slot.
            while (!gateFile || !existsSync(gateFile)) {
              await new Promise((r) => setTimeout(r, 30))
            }
          } else {
            // Fast / controlled cancel mode: wake immediately on `session/cancel` or `gateFile`.
            await new Promise((resolve) => {
              if (cancelled || (gateFile && existsSync(gateFile))) {
                resolve()
                return
              }
              let pollTimer
              const done = () => {
                if (pollTimer !== undefined) clearInterval(pollTimer)
                resolve()
              }
              cancelWaiters.push(done)
              if (gateFile) {
                pollTimer = setInterval(() => {
                  if (cancelled || existsSync(gateFile)) done()
                }, 15)
                pollTimer.unref?.()
              }
            })

            if (cancelled) {
              const releaseFile = env['FAKE_ACP_CANCEL_RELEASE_FILE']
              if (releaseFile) {
                while (!existsSync(releaseFile)) {
                  await new Promise((r) => setTimeout(r, 15))
                }
              } else if (env['FAKE_ACP_CANCEL_SETTLE_DELAY_MS']) {
                await new Promise((r) => setTimeout(r, Number(env['FAKE_ACP_CANCEL_SETTLE_DELAY_MS'])))
              }
              send({
                jsonrpc: '2.0',
                id,
                result: { stopReason: 'cancelled', usage: { inputTokens: 15, outputTokens: 5 } },
              })
              return
            }
          }

          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `tc_steer_${turnCount}`,
              status: 'completed',
              rawOutput: { lines: 10 },
            },
          })
          notify('session/update', {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: ` GATE_COMPLETED_${turnCount}` },
            },
          })
          send({
            jsonrpc: '2.0',
            id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10 } },
          })
          return
        }
      }

      if (env['FAKE_ACP_LIVE_GATE_FILE']) {
        const gateFile = env['FAKE_ACP_LIVE_GATE_FILE']
        const secretTag = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: `Live thinking${secretTag}` },
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_live_1',
            title: `Inspect repo${secretTag}`,
            kind: 'read',
            status: 'running',
            rawInput: { token: env['MY_SECRET_KEY'] ?? 'none', file: 'src/index.ts' },
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Partial answer${secretTag}` },
          },
        })
        if (usageWindow > 0) {
          emitUsageUpdate(params.sessionId, 12000, usageWindow)
        }
        while (!existsSync(gateFile)) {
          await new Promise((r) => setTimeout(r, 20))
        }
        const gateContent = readFileSync(gateFile, 'utf8').trim()
        if (gateContent.startsWith('FAIL')) {
          if (usageWindow > 0) {
            emitUsageUpdate(params.sessionId, 19500, usageWindow)
          }
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: `Upstream boom${secretTag}` },
          })
          return
        }
        if (usageWindow > 0) {
          emitUsageUpdate(params.sessionId, 34000, usageWindow)
        }
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_live_1',
            status: 'completed',
            rawOutput: { lines: 42 },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } },
        })
        return
      }

      if (env['FAKE_ACP_INTERLEAVED_TIMELINE'] === '1') {
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Checking git status...' },
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_interleaved_1',
            title: 'Run git status',
            kind: 'execute',
            status: 'running',
            rawInput: JSON.stringify({ CommandLine: 'git status --short' }),
          },
        })
        await new Promise((r) => setTimeout(r, 10))
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_interleaved_1',
            status: 'completed',
            rawOutput: JSON.stringify({
              output: 'Command exited with code 0.\n\nCommand output:\nM src/app.ts\n',
            }),
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Now reading the modified file.' },
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_interleaved_2',
            title: 'Read src/app.ts',
            kind: 'read',
            status: 'running',
            rawInput: { Path: 'src/app.ts', StartLine: 1 },
          },
        })
        await new Promise((r) => setTimeout(r, 10))
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_interleaved_2',
            status: 'completed',
            content: [{ type: 'text', text: 'export const app = 1\n' }],
          },
        })
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'All done.' },
          },
        })
        send({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 40 } },
        })
        return
      }

      if (env['FAKE_ACP_DELAY_MS']) {
        const ms = Number(env['FAKE_ACP_DELAY_MS'])
        await new Promise((r) => setTimeout(r, ms))
      }

      if (activeTurnConfigUpdate && effortMode === 'bare_dynamic' && turnCount === 1) {
        dynamicThoughtValues = ['minimal', 'xhigh']
        notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: buildBareDynamicConfigOptions(currentModel, currentThinking),
          },
        })
      }

      notify('session/update', {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Analyzing request...' },
        },
      })
      notify('session/update', {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_1',
          title: 'Read files',
          kind: 'read',
          status: 'completed',
          rawInput: { path: 'README.md' },
          rawOutput: { ok: true },
        },
      })
      const secretEcho = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
      const lastTextBlock = promptBlocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .slice(-1)[0] ?? ''
      const tailTag =
        (env['FAKE_ACP_STEER_GATE_MODE'] || textPrompt.includes('<steered_turn_context>')) &&
        lastTextBlock !== '' &&
        !textPrompt.slice(0, 80).includes(lastTextBlock.slice(0, 40))
          ? ` tail=${lastTextBlock.slice(0, 120)}`
          : ''
      const reply = `pid=${process.pid} turn=${turnCount} model=${currentModel} thinking=${currentThinking} images=${imageBlocks.length} echo=${textPrompt.slice(0, 80)}${tailTag}${secretEcho}`
      if (usageWindow > 0 || env['FAKE_ACP_USAGE_TURN_USED'] !== undefined) {
        const turnUsed = env['FAKE_ACP_USAGE_TURN_USED'] !== undefined
          ? Number(env['FAKE_ACP_USAGE_TURN_USED'])
          : turnCount * 23000
        emitUsageUpdate(params.sessionId, turnUsed, usageWindow)
      }
      notify('session/update', {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      })
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 100,
            cacheReadTokens: 20,
            cacheWriteTokens: 10,
            outputTokens: 50,
            thoughtTokens: 30,
          },
        },
      })
      if (env['FAKE_ACP_IDLE_USAGE_USED'] !== undefined && turnCount === 1) {
        const idleUsed = Number(env['FAKE_ACP_IDLE_USAGE_USED'])
        const delayMs = Number(env['FAKE_ACP_IDLE_USAGE_DELAY_MS'] ?? '40')
        const idleSid = params.sessionId
        setTimeout(() => {
          emitUsageUpdate(idleSid, idleUsed, usageWindow)
        }, delayMs)
      }
      return
    }

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } })
  }
}
