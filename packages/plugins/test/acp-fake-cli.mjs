#!/usr/bin/env node
/**
 * Deterministic Fake ACP JSON-RPC 2.0 CLI over stdio for `builtin:acp` tests.
 * Zero external network calls, zero real accounts; behavior controlled via env vars.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const env = process.env
const flag = (k) => env[k] === '1'
const numEnv = (k, fallback) => (env[k] !== undefined ? Number(env[k]) : fallback)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const resumable = env['FAKE_ACP_RESUMABLE'] !== '0'
const loadable = flag('FAKE_ACP_LOADABLE')
const supportsImages = env['FAKE_ACP_IMAGES'] !== '0'
const supportsMcpHttp = env['FAKE_ACP_MCP_HTTP'] !== '0'
const requireAuth = flag('FAKE_ACP_AUTH')
const codexAuthMode = flag('FAKE_ACP_CODEX_AUTH')
const alreadyAuth = flag('FAKE_ACP_ALREADY_AUTH')
const grokMeta = flag('FAKE_ACP_GROK_META')
const advertiseModes = flag('FAKE_ACP_MODES')
const stateFile = env['FAKE_ACP_STATE_FILE']
const usageWindow = numEnv('FAKE_ACP_USAGE_WINDOW', 0)
const effortMode = env['FAKE_ACP_EFFORT_MODE'] || ''
const configUpdateDelivery = env['FAKE_ACP_CONFIG_UPDATE_DELIVERY'] || 'response'
const activeTurnConfigUpdate = flag('FAKE_ACP_ACTIVE_TURN_CONFIG_UPDATE')
let dynamicThoughtValues = ['low', 'high']

const AGY_MATRIX = {
  'gemini-4-neon': { values: ['low', 'medium', 'high', 'xhigh'], defaultVal: 'high' },
  'gemini-4-carbon': { values: ['low', 'medium', 'high'], defaultVal: 'high' },
  'gemini-pro-orchestrator-neon': null,
  'claude-opus-5-5': { values: ['low', 'medium', 'high'], defaultVal: 'medium' },
}
const AGY_MODEL_OPTS = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
]
const BARE_MODEL_OPTS = [
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { value: 'claude-fast', name: 'Claude Fast' },
]
const sel = (id, currentValue, options) => ({ id, category: id, currentValue, options })
const thoughtSel = (currentValue, values) =>
  sel('thought_level', currentValue, values.map((v) => ({ value: v, name: v })))

const buildAgyMatrixOpts = (modelId, thinkingVal) => {
  const m = sel('model', modelId, AGY_MODEL_OPTS)
  const cap = AGY_MATRIX[modelId]
  return cap ? [m, thoughtSel(thinkingVal || cap.defaultVal, cap.values)] : [m]
}
const buildBareDynamicOpts = (modelId, thinkingVal) => {
  const m = sel('model', modelId, BARE_MODEL_OPTS)
  if (modelId === 'claude-fast') return [m]
  return [m, thoughtSel(thinkingVal || dynamicThoughtValues.at(-1) || 'high', dynamicThoughtValues)]
}

let logFilePath
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i] === '--log-file' && process.argv[i + 1]) logFilePath = process.argv[i + 1]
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

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
const notify = (method, params) => send({ jsonrpc: '2.0', method, params })
const emitUpdate = (sessionId, update) => notify('session/update', { sessionId, update })
const emitText = (sessionId, text, sessionUpdate = 'agent_message_chunk') =>
  emitUpdate(sessionId, { sessionUpdate, content: { type: 'text', text } })
const emitUsage = (sessionId, used, size = usageWindow) =>
  emitUpdate(sessionId, { sessionUpdate: 'usage_update', used, ...(Number.isSafeInteger(size) && size > 0 ? { size } : {}) })
const endTurn = (id, usage, stopReason = 'end_turn') => reply(id, usage ? { stopReason, usage } : { stopReason })
const modesPayload = () =>
  advertiseModes
    ? { modes: { currentModeId: currentMode, availableModes: [{ id: 'code', name: 'Code' }, { id: 'plan', name: 'Plan' }] } }
    : {}

function recordEvent(ev) {
  if (!stateFile) return
  try {
    let prev = []
    try { prev = JSON.parse(readFileSync(stateFile, 'utf8')) } catch {}
    prev.push({ pid: process.pid, ...ev })
    writeFileSync(stateFile, JSON.stringify(prev), 'utf8')
  } catch {}
}

function callClient(method, params) {
  const id = nextServerReqId++
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function sendConfigUpdate(id, sessionId, configOptions) {
  if (configUpdateDelivery === 'notification') {
    emitUpdate(sessionId, { sessionUpdate: 'config_option_update', configOptions })
    reply(id, {})
  } else {
    reply(id, { configOptions })
  }
}

async function openMcpSession(sessionId, missingMsg) {
  const sess = activeSessions.get(sessionId)
  const httpServer = (sess?.mcpServers ?? []).find((s) => s && s.type === 'http')
  if (!httpServer || !httpServer.url) throw new Error(missingMsg)
  const headers = { 'content-type': 'application/json' }
  for (const h of httpServer.headers ?? []) {
    if (h && typeof h.name === 'string' && typeof h.value === 'string') headers[h.name] = h.value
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
  const authHeader = headers['Authorization'] ?? headers['authorization'] ?? ''
  return { sess, url: httpServer.url, authHeader, initRes, listRes, tools, mcpCall }
}

function buildSessionNewResult(sessionId) {
  const base = { sessionId, ...modesPayload() }
  if (effortMode === 'flat_variants') {
    currentModel = 'gemini-4-hydrogen-high'
    currentThinking = ''
    return {
      ...base,
      configOptions: [sel('model', 'gemini-4-hydrogen-high', [
        { value: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
        { value: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
        { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
        { value: 'claude-fast', name: 'Claude Fast' },
      ])],
    }
  }
  if (effortMode === 'agy_matrix') {
    currentModel = 'gemini-4-neon'
    currentThinking = 'high'
    return {
      ...base,
      configOptions: buildAgyMatrixOpts(currentModel, currentThinking),
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          ['gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
          ['gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'], ['gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
          ['gemini-4-carbon-high', 'Gemini 4 Carbon (High)'], ['gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
          ['gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
          ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'], ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
          ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
        ].map(([modelId, name]) => ({ modelId, name })),
      },
    }
  }
  if (effortMode === 'per_model_meta') {
    currentModel = 'gemini-4-neon'
    currentThinking = 'high'
    return {
      ...base,
      configOptions: [
        sel('model', 'gemini-4-neon', [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon', _meta: { supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' } },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', _meta: { supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' } },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', _meta: { supportedThinkingValues: [] } },
        ]),
        thoughtSel('high', ['low', 'medium', 'high', 'xhigh']),
      ],
    }
  }
  if (effortMode === 'bare_dynamic') {
    currentModel = 'gemini-4-hydrogen'
    currentThinking = ''
    return {
      ...base,
      configOptions: buildBareDynamicOpts(currentModel, 'high'),
      models: {
        currentModelId: 'gemini-4-hydrogen',
        availableModels: [
          { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)', contextWindow: 1_000_000 },
          { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', contextWindow: 1_000_000 },
          { id: 'claude-fast', name: 'Claude Fast', contextWindow: 200_000 },
        ],
      },
    }
  }
  if (effortMode === 'legacy_no_config') {
    currentModel = 'gemini-4-hydrogen-high'
    currentThinking = ''
    return {
      ...base,
      models: {
        currentModelId: 'gemini-4-hydrogen-high',
        availableModels: [
          { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
          { id: 'gpt-oss-120b-medium', name: 'GPT OSS 120B (Medium)' },
        ],
      },
    }
  }
  if (flag('FAKE_ACP_NO_MODELS')) return { ...base, configOptions: [] }
  return {
    ...base,
    configOptions: [
      sel('model', 'fake-model-1', [
        { value: 'fake-model-1', name: 'Fake Model 1' },
        { value: 'fake-model-2', name: 'Fake Model 2' },
      ]),
      sel('thought_level', 'medium', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ]),
    ],
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  if ((typeof msg.id === 'number' || typeof msg.id === 'string') && !msg.method) {
    const entry = pendingClientResponses.get(msg.id)
    if (entry) {
      pendingClientResponses.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message || 'client error'))
      else entry.resolve(msg.result)
    }
    return
  }
  if (msg.id === undefined && msg.method) {
    if (msg.method === 'session/cancel') {
      cancelled = true
      recordEvent({ event: 'session/cancel', params: msg.params })
      for (const fn of cancelWaiters.splice(0)) fn()
    }
    return
  }
  void handleRequest(msg.id, msg.method, msg.params)
})

async function handleSetConfigOption(id, params) {
  recordEvent({ event: 'session/set_config_option', params })
  const cfgId = params?.configId
  const val = String(params?.value ?? '')
  if (effortMode === 'flat_variants') {
    if (cfgId === 'thought_level') return fail(id, -32602, 'thought_level not supported in flat_variants mode')
    if (cfgId === 'model') { currentModel = val; currentThinking = '' }
    return reply(id, {})
  }
  if (effortMode === 'agy_matrix') {
    if (cfgId === 'model') {
      currentModel = val
      currentThinking = AGY_MATRIX[currentModel]?.defaultVal ?? ''
      return sendConfigUpdate(id, params.sessionId, buildAgyMatrixOpts(currentModel, currentThinking))
    }
    if (cfgId === 'thought_level') {
      const cap = AGY_MATRIX[currentModel]
      if (!cap || !cap.values.includes(val)) return fail(id, -32602, `Invalid thought_level '${val}' for model '${currentModel}'`)
      currentThinking = val
      return reply(id, { configOptions: buildAgyMatrixOpts(currentModel, currentThinking) })
    }
  }
  if (effortMode === 'bare_dynamic') {
    if (cfgId === 'model') {
      currentModel = val
      currentThinking = ''
      return sendConfigUpdate(id, params.sessionId, buildBareDynamicOpts(currentModel, currentThinking))
    }
    if (cfgId === 'thought_level') {
      if (currentModel === 'claude-fast' || !dynamicThoughtValues.includes(val)) {
        return fail(id, -32602, `Invalid thought_level '${val}' for model '${currentModel}'`)
      }
      currentThinking = val
      return reply(id, { configOptions: buildBareDynamicOpts(currentModel, currentThinking) })
    }
  }
  if (effortMode === 'legacy_no_config' && cfgId === 'thought_level') {
    return fail(id, -32602, 'thought_level not supported in legacy_no_config mode')
  }
  if (cfgId === 'model') currentModel = val
  if (cfgId === 'thought_level') currentThinking = val
  reply(id, {})
}

async function handleMcpPrompt(id, sid, textPrompt) {
  if (flag('FAKE_ACP_MCP_SWARM')) {
    const { sess, url, authHeader, initRes, listRes, tools, mcpCall } =
      await openMcpSession(sid, 'Missing HTTP mcpServer in session/new or session/resume')
    const groupId = (textPrompt.match(/group="([^"]+)"/) ?? textPrompt.match(/id="([^"]+)"/))?.[1]
    const callRes = await mcpCall(3, 'tools/call', {
      name: 'swarm_board_post',
      arguments: { ...(groupId ? { groupId } : {}), kind: 'done', to: ['coordinator'], body: `ACP MCP turn ${turnCount} complete in ${sess?.cwd ?? ''}` },
    })
    recordEvent({
      event: 'mcp_swarm_flow', sessionId: sid, turnCount, url, authHeader,
      initStatus: initRes.status, listStatus: listRes.status, toolNames: tools.map((t) => t.name),
      callStatus: callRes.status, callResult: callRes.json,
    })
    emitText(sid, `mcp_ok tools=${tools.length} postStatus=${callRes.status}`)
    endTurn(id, { inputTokens: 40, outputTokens: 20 })
    return true
  }
  if (flag('FAKE_ACP_MCP_SUBAGENT')) {
    const { url, authHeader, initRes, listRes, tools, mcpCall } =
      await openMcpSession(sid, 'Missing HTTP mcpServer in subagent session/new or session/resume')
    const discoverRes = await mcpCall(3, 'tools/call', { name: 'helmx_action', arguments: { discover: true, pluginId: 'builtin:notes' } })
    const invokeRes = await mcpCall(4, 'tools/call', { name: 'helmx_action', arguments: { actionId: 'builtin:notes.vaults', input: {} } })
    recordEvent({
      event: 'mcp_subagent_flow', sessionId: sid, turnCount, url, authHeader,
      initStatus: initRes.status, listStatus: listRes.status,
      tools: tools.map((t) => ({ name: t.name, description: t.description })),
      discoverStatus: discoverRes.status, discoverText: discoverRes.json?.result?.content?.[0]?.text ?? '',
      invokeStatus: invokeRes.status, invokeResult: invokeRes.json,
    })
    emitText(sid, `subagent_mcp_ok turn=${turnCount} tools=${tools.map((t) => t.name).join(',')}`)
    endTurn(id, { inputTokens: 30, outputTokens: 15 })
    return true
  }
  if (flag('FAKE_ACP_MCP_TOPLEVEL')) {
    if (turnCount === 1) {
      const { url, authHeader, initRes, listRes, tools, mcpCall } =
        await openMcpSession(sid, 'Missing HTTP mcpServer in top-level session/new')
      const forbiddenRouteRes = await fetch(url.replace(/\/api\/mcp$/, '/api/conversations'), {
        method: 'GET', headers: { authorization: authHeader },
      })
      const forbiddenRouteText = await forbiddenRouteRes.text()
      const discoverWfRes = await mcpCall(3, 'tools/call', { name: 'helmx_action', arguments: { discover: true, pluginId: 'builtin:workflow' } })
      const discoverSwarmRes = await mcpCall(4, 'tools/call', { name: 'helmx_action', arguments: { discover: true, pluginId: 'builtin:swarm' } })
      const selfAbortRes = await mcpCall(5, 'tools/call', {
        name: 'helmx_action', arguments: { actionId: 'core:conversations.abort', input: { conversationId: numEnv('FAKE_ACP_SELF_CONV_ID', 1) } },
      })
      const subagentRes = await mcpCall(6, 'tools/call', {
        name: 'helmx_action',
        arguments: {
          actionId: 'builtin:workflow.subagent',
          input: { label: 'mcp-top-child', model: 'faux/faux-1', prompt: 'Reply with child-from-top-acp-mcp-done' },
        },
      })
      recordEvent({
        event: 'mcp_toplevel_flow', sessionId: sid, turnCount, url, authHeader,
        initStatus: initRes.status, listStatus: listRes.status,
        tools: tools.map((t) => ({ name: t.name, description: t.description })),
        forbiddenRouteStatus: forbiddenRouteRes.status, forbiddenRouteText,
        discoverWfText: discoverWfRes.json?.result?.content?.[0]?.text ?? '',
        discoverSwarmText: discoverSwarmRes.json?.result?.content?.[0]?.text ?? '',
        selfAbortResult: selfAbortRes.json, subagentResult: subagentRes.json,
      })
      emitText(sid, `toplevel_mcp_dispatched tools=${tools.map((t) => t.name).join(',')}`)
      endTurn(id, { inputTokens: 35, outputTokens: 18 })
    } else {
      recordEvent({ event: 'mcp_toplevel_wakeup', sessionId: sid, turnCount, promptText: textPrompt })
      emitText(sid, `toplevel_wakeup_ack turn=${turnCount}`)
      endTurn(id, { inputTokens: 20, outputTokens: 10 })
    }
    return true
  }
  return false
}

async function handleSpecialPrompt(id, sid, textPrompt) {
  if (flag('FAKE_ACP_CRASH_ON_PROMPT')) {
    const marker = env['FAKE_ACP_CRASH_ONCE_FILE']
    if (!marker || !existsSync(marker)) {
      if (marker) writeFileSync(marker, 'crashed', 'utf8')
      process.stderr.write('simulated crash during session/prompt (exit code 1)\n')
      process.exit(1)
    }
  }
  if (env['FAKE_ACP_HANG_MS']) {
    await sleep(Number(env['FAKE_ACP_HANG_MS']))
    if (cancelled) { endTurn(id, undefined, 'cancelled'); return true }
  }
  if (env['FAKE_ACP_STDERR_SECRET']) process.stderr.write(`debug leak: ${env['FAKE_ACP_STDERR_SECRET']}\n`)
  if (flag('FAKE_ACP_SESSION_LOST_ON_TURN_2') && turnCount === 2) {
    emitText(sid, 'Agent connection was lost and could not be re-established: Failed to rebuild agent: stale session')
    endTurn(id); return true
  }
  if (flag('FAKE_ACP_RETRY_NOISE')) emitText(sid, '⚠ Model produced invalid output.\n')
  if (flag('FAKE_ACP_SOFT_ERROR') || (flag('FAKE_ACP_SOFT_ERROR_ON_TURN_2') && turnCount >= 2)) {
    if (usageWindow > 0) emitUsage(sid, turnCount * 25000)
    if (logFilePath) appendFileSync(logFilePath, `ERROR upstream failed: ${env['FAKE_ACP_LOG_SECRET'] || 'quota exceeded'}\n`, 'utf8')
    emitText(sid, '⚠ Agent execution terminated due to error.')
    endTurn(id); return true
  }

  const permTurn = numEnv('FAKE_ACP_PERMISSION_ON_TURN', undefined)
  if (flag('FAKE_ACP_PERMISSION') && (permTurn === undefined || permTurn === turnCount)) {
    const kind = env['FAKE_ACP_PERMISSION_KIND'] || 'edit'
    const permResp = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: `tool_${kind}_${turnCount}`, title: kind === 'read' ? 'Read file foo.ts' : 'Write file foo.ts', kind },
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
    })
    recordEvent({ event: 'permission_result', turnCount, kind, permResp })
    if (cancelled) { endTurn(id, { inputTokens: 10, outputTokens: 2 }, 'cancelled'); return true }
    emitText(sid, `perm:${JSON.stringify(permResp.outcome)}`)
    endTurn(id, { inputTokens: 10, outputTokens: 5 }); return true
  }

  const interTurn = numEnv('FAKE_ACP_INTERACTION_ON_TURN', undefined)
  if (flag('FAKE_ACP_INTERACTION') && (interTurn === undefined || interTurn === turnCount)) {
    const qResp = await callClient('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId: 'interaction_ask_1', title: 'Which database should we use?' },
      options: [{ optionId: 'sqlite', name: 'SQLite' }, { optionId: 'postgres', name: 'PostgreSQL' }],
    })
    recordEvent({ event: 'interaction_result', qResp })
    if (cancelled) { endTurn(id, { inputTokens: 10, outputTokens: 2 }, 'cancelled'); return true }
    emitText(sid, `interaction:${JSON.stringify(qResp.outcome)}`)
    endTurn(id, { inputTokens: 10, outputTokens: 5 }); return true
  }

  if (flag('FAKE_ACP_ELICITATION')) {
    const elResp = await callClient('elicitation/create', {
      message: 'Confirm target environment',
      requestedSchema: {
        type: 'object',
        properties: { envName: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] } },
        required: ['envName'],
      },
    })
    recordEvent({ event: 'elicitation_result', elResp })
    emitText(sid, `elicitation:${JSON.stringify(elResp)}`)
    endTurn(id, { inputTokens: 10, outputTokens: 5 }); return true
  }

  if (flag('FAKE_ACP_SCHEMA_RETRY')) {
    emitText(sid, turnCount === 1 ? 'not valid json at all' : JSON.stringify({ status: 'ok', count: 42 }))
    endTurn(id, { inputTokens: 20, outputTokens: 10 }); return true
  }
  if (flag('FAKE_ACP_SCHEMA_DIRECT')) {
    const items = env['MY_SECRET_KEY'] ? ['a', `leaked=${env['MY_SECRET_KEY']}`] : ['a', 'b']
    emitText(sid, JSON.stringify({ status: 'direct', items }))
    endTurn(id, { inputTokens: 15, outputTokens: 8 }); return true
  }
  if (await handleMcpPrompt(id, sid, textPrompt)) return true

  const steerMode = env['FAKE_ACP_STEER_GATE_MODE']
  if (steerMode) {
    const gateTurn = numEnv('FAKE_ACP_STEER_GATE_TURN', 1)
    const hangOnce = env['FAKE_ACP_HANG_ONCE_FILE']
    if (turnCount === gateTurn && (!hangOnce || !existsSync(hangOnce))) {
      if (hangOnce && steerMode === 'hang') writeFileSync(hangOnce, String(process.pid), 'utf8')
      const secretTag = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
      emitText(sid, `Pre-steer thinking turn=${turnCount}${secretTag}`, 'agent_thought_chunk')
      emitUpdate(sid, {
        sessionUpdate: 'tool_call', toolCallId: `tc_steer_${turnCount}`,
        title: `Inspect repo turn ${turnCount}${secretTag}`, kind: 'read', status: 'running', rawInput: { path: 'src/before-steer.ts' },
      })
      emitText(sid, `PRE_STEER_PARTIAL_${turnCount}${secretTag}`)
      const gateFile = env['FAKE_ACP_LIVE_GATE_FILE']
      if (steerMode === 'hang') {
        while (!gateFile || !existsSync(gateFile)) await sleep(30)
      } else {
        await new Promise((resolve) => {
          if (cancelled || (gateFile && existsSync(gateFile))) return resolve()
          let timer
          const done = () => { if (timer !== undefined) clearInterval(timer); resolve() }
          cancelWaiters.push(done)
          if (gateFile) {
            timer = setInterval(() => { if (cancelled || existsSync(gateFile)) done() }, 15)
            timer.unref?.()
          }
        })
        if (cancelled) {
          const releaseFile = env['FAKE_ACP_CANCEL_RELEASE_FILE']
          if (releaseFile) { while (!existsSync(releaseFile)) await sleep(15) }
          else if (env['FAKE_ACP_CANCEL_SETTLE_DELAY_MS']) await sleep(Number(env['FAKE_ACP_CANCEL_SETTLE_DELAY_MS']))
          endTurn(id, { inputTokens: 15, outputTokens: 5 }, 'cancelled'); return true
        }
      }
      emitUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: `tc_steer_${turnCount}`, status: 'completed', rawOutput: { lines: 10 } })
      emitText(sid, ` GATE_COMPLETED_${turnCount}`)
      endTurn(id, { inputTokens: 20, outputTokens: 10 }); return true
    }
  }

  if (env['FAKE_ACP_LIVE_GATE_FILE']) {
    const gateFile = env['FAKE_ACP_LIVE_GATE_FILE']
    const secretTag = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
    emitText(sid, `Live thinking${secretTag}`, 'agent_thought_chunk')
    emitUpdate(sid, {
      sessionUpdate: 'tool_call', toolCallId: 'tc_live_1', title: `Inspect repo${secretTag}`,
      kind: 'read', status: 'running', rawInput: { token: env['MY_SECRET_KEY'] ?? 'none', file: 'src/index.ts' },
    })
    emitText(sid, `Partial answer${secretTag}`)
    if (usageWindow > 0) emitUsage(sid, 12000)
    while (!existsSync(gateFile)) await sleep(20)
    if (readFileSync(gateFile, 'utf8').trim().startsWith('FAIL')) {
      if (usageWindow > 0) emitUsage(sid, 19500)
      fail(id, -32000, `Upstream boom${secretTag}`); return true
    }
    if (usageWindow > 0) emitUsage(sid, 34000)
    emitUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc_live_1', status: 'completed', rawOutput: { lines: 42 } })
    endTurn(id, { inputTokens: 12, outputTokens: 8 }); return true
  }

  if (flag('FAKE_ACP_INTERLEAVED_TIMELINE')) {
    emitText(sid, 'Checking git status...', 'agent_thought_chunk')
    emitUpdate(sid, {
      sessionUpdate: 'tool_call', toolCallId: 'tc_interleaved_1', title: 'Run git status',
      kind: 'execute', status: 'running', rawInput: JSON.stringify({ CommandLine: 'git status --short' }),
    })
    await sleep(10)
    emitUpdate(sid, {
      sessionUpdate: 'tool_call_update', toolCallId: 'tc_interleaved_1', status: 'completed',
      rawOutput: JSON.stringify({ output: 'Command exited with code 0.\n\nCommand output:\nM src/app.ts\n' }),
    })
    emitText(sid, 'Now reading the modified file.')
    emitUpdate(sid, {
      sessionUpdate: 'tool_call', toolCallId: 'tc_interleaved_2', title: 'Read src/app.ts',
      kind: 'read', status: 'running', rawInput: { Path: 'src/app.ts', StartLine: 1 },
    })
    await sleep(10)
    emitUpdate(sid, {
      sessionUpdate: 'tool_call_update', toolCallId: 'tc_interleaved_2', status: 'completed',
      content: [{ type: 'text', text: 'export const app = 1\n' }],
    })
    emitText(sid, 'All done.')
    endTurn(id, { inputTokens: 80, outputTokens: 40 }); return true
  }
  return false
}

async function handleRequest(id, method, params) {
  try {
    if (method === 'initialize') {
      recordEvent({
        event: 'initialize', clientInfo: params?.clientInfo, clientCapabilities: params?.clientCapabilities,
        argv: process.argv.slice(2), disableAutoUpdate: env['AGY_CLI_DISABLE_AUTO_UPDATE'],
      })
      if (flag('FAKE_ACP_FAIL_INIT')) return fail(id, -32603, 'initialize rejected')
      return reply(id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '1.2.3' },
        authMethods: codexAuthMode
          ? [{ id: 'chatgpt', name: 'ChatGPT Login' }, { id: 'codex-api-key', name: 'Codex API Key' }]
          : requireAuth ? [{ id: 'api-key', name: 'API Key' }] : [],
        agentCapabilities: {
          loadSession: loadable,
          sessionCapabilities: { ...(resumable ? { resume: {} } : {}), ...(loadable ? { load: {} } : {}) },
          promptCapabilities: { image: supportsImages },
          mcpCapabilities: { http: supportsMcpHttp },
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
      })
    }
    if (method === 'authenticate') {
      recordEvent({ event: 'authenticate', params })
      if (codexAuthMode && params?.methodId === 'chatgpt') return fail(id, -32000, 'Interactive browser login disabled')
      authenticated = true
      return reply(id, {})
    }
    if (!authenticated) return fail(id, codexAuthMode ? -32000 : -32001, 'Authentication required')

    if (method === 'session/new') {
      const sid = `sess_${process.pid}_${++sessionCounter}`
      activeSessions.set(sid, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      recordEvent({ event: 'session/new', sessionId: sid, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      const hangOnce = env['FAKE_ACP_HANG_ONCE_FILE']
      const replacementGate = env['FAKE_ACP_REPLACEMENT_OPEN_GATE_FILE']
      if (hangOnce && existsSync(hangOnce) && replacementGate) {
        emitUsage(sid, 4, 0)
        while (!existsSync(replacementGate)) await sleep(30)
      } else if (usageWindow > 0 || env['FAKE_ACP_USAGE_NEW_USED'] !== undefined) {
        emitUsage(sid, numEnv('FAKE_ACP_USAGE_NEW_USED', 0))
      }
      return reply(id, buildSessionNewResult(sid))
    }
    if (method === 'session/resume') {
      recordEvent({ event: 'session/resume', sessionId: params?.sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      if (flag('FAKE_ACP_FAIL_RESUME')) return fail(id, -32002, 'session expired')
      activeSessions.set(params.sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      return reply(id, { sessionId: params.sessionId, ...modesPayload() })
    }
    if (method === 'session/load') {
      recordEvent({ event: 'session/load', sessionId: params?.sessionId, cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      if (flag('FAKE_ACP_FAIL_LOAD')) return fail(id, -32002, 'session load failed')
      emitText(params.sessionId, 'REPLAYED_HISTORY_SHOULD_NOT_APPEAR')
      if (usageWindow > 0 || env['FAKE_ACP_USAGE_LOAD_USED'] !== undefined) emitUsage(params.sessionId, numEnv('FAKE_ACP_USAGE_LOAD_USED', 15000))
      activeSessions.set(params.sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers ?? [] })
      return reply(id, { sessionId: params.sessionId, ...modesPayload() })
    }
    if (method === 'session/set_config_option') return await handleSetConfigOption(id, params)
    if (method === 'session/set_model') {
      recordEvent({ event: 'session/set_model', params })
      currentModel = String(params?.modelId ?? '')
      return reply(id, {})
    }
    if (method === 'session/set_mode') {
      recordEvent({ event: 'session/set_mode', sessionId: params?.sessionId, modeId: params?.modeId })
      currentMode = String(params?.modeId ?? '')
      return reply(id, {})
    }
    if (method === 'session/prompt') {
      cancelled = false
      turnCount += 1
      const sid = params.sessionId
      const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : []
      const textBlocks = promptBlocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
      const textPrompt = textBlocks.join('\n')
      const imageBlocks = promptBlocks.filter((b) => b && b.type === 'image')
      recordEvent({
        event: 'session/prompt', sessionId: sid, turnCount, model: currentModel, thinking: currentThinking,
        ...(advertiseModes ? { mode: currentMode } : {}), textLength: textPrompt.length, imageCount: imageBlocks.length, promptText: textPrompt,
      })
      if (await handleSpecialPrompt(id, sid, textPrompt)) return

      if (env['FAKE_ACP_DELAY_MS']) await sleep(Number(env['FAKE_ACP_DELAY_MS']))
      if (activeTurnConfigUpdate && effortMode === 'bare_dynamic' && turnCount === 1) {
        dynamicThoughtValues = ['minimal', 'xhigh']
        emitUpdate(sid, { sessionUpdate: 'config_option_update', configOptions: buildBareDynamicOpts(currentModel, currentThinking) })
      }
      emitText(sid, 'Analyzing request...', 'agent_thought_chunk')
      emitUpdate(sid, {
        sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'Read files', kind: 'read',
        status: 'completed', rawInput: { path: 'README.md' }, rawOutput: { ok: true },
      })
      const secretEcho = env['MY_SECRET_KEY'] ? ` secret=${env['MY_SECRET_KEY']}` : ''
      const lastText = textBlocks.at(-1) ?? ''
      const tailTag =
        (env['FAKE_ACP_STEER_GATE_MODE'] || textPrompt.includes('<steered_turn_context>')) &&
        lastText !== '' && !textPrompt.slice(0, 80).includes(lastText.slice(0, 40))
          ? ` tail=${lastText.slice(0, 120)}` : ''
      const text = `pid=${process.pid} turn=${turnCount} model=${currentModel} thinking=${currentThinking} images=${imageBlocks.length} echo=${textPrompt.slice(0, 80)}${tailTag}${secretEcho}`
      if (usageWindow > 0 || env['FAKE_ACP_USAGE_TURN_USED'] !== undefined) emitUsage(sid, numEnv('FAKE_ACP_USAGE_TURN_USED', turnCount * 23000))
      emitText(sid, text)
      endTurn(id, { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 10, outputTokens: 50, thoughtTokens: 30 })
      if (env['FAKE_ACP_IDLE_USAGE_USED'] !== undefined && turnCount === 1) {
        setTimeout(() => emitUsage(sid, Number(env['FAKE_ACP_IDLE_USAGE_USED'])), numEnv('FAKE_ACP_IDLE_USAGE_DELAY_MS', 40))
      }
      return
    }
    fail(id, -32601, `Method not found: ${method}`)
  } catch (err) {
    fail(id, -32000, err instanceof Error ? err.message : String(err))
  }
}
