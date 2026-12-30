/**
 * Streamable HTTP `/api/mcp` & scoped `hxr~` process-token HTTP enforcement tests:
 * method/auth/Origin guards, JSON-RPC 2.0 protocol, scoped `hxr~` whitelists & redaction,
 * two-tier direct/hybrid/meta tool projection, and live `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` enforcement.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CONVERSATION_ACTION_GUARD_CAPABILITY_ID, CONVERSATION_TOOL_POLICY_CAPABILITY_ID, type ConversationToolPolicyCapability, HelmxError, type PluginActionContext, type PluginDefinition } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { createHubHandler, MCP_DIRECT_TOOL_LIMIT, MCP_META_TOOL_NAME } from '../src/index.js'
import { createHttpTestKernel, hubRequest, expectHttpError, createPluginHostHarness, type PluginHostHttpHarness, type McpOptions } from './helpers/mock-kernel.js'

const ANY_OBJ = { type: 'object', additionalProperties: true } as const
const EMPTY_OBJ = { type: 'object', properties: {}, additionalProperties: false } as const

type ToolResult = { _meta?: Record<string, unknown>; content: Array<{ type: string; text: string }>; isError?: boolean }

function makeMcpHarness(
  t: { onTestFinished: (fn: () => void | Promise<void>) => void },
  plugins: PluginDefinition[],
  extraCoreActions?: (host: PluginHost) => void,
): Promise<PluginHostHttpHarness> {
  return createPluginHostHarness(t, plugins, {
    prefix: 'helmx-mcp-route-',
    token: 'user-token',
    extraCoreActions,
    productRoutes: async (req) => (new URL(req.url).pathname === '/api/product-secret' ? Response.json({ product: true }) : undefined),
  })
}

type Tool = { name: string; description: string; annotations: { readOnlyHint: boolean } }
type DiscoveryItem = { actionId: string; idempotent: boolean }
type RpcResult<T> = { id: number; result: T } | { id: number; error: { code: number } }

let nextRpcId = 1
async function mcpJson<T>(env: PluginHostHttpHarness, method: string, params?: unknown, opts?: McpOptions) {
  const id = nextRpcId++
  const res = await env.postMcp({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }, opts)
  assert.equal(res.status, 200)
  const reply = await res.json() as RpcResult<T>
  assert.equal(reply.id, id)
  return reply
}

async function listTools(env: PluginHostHttpHarness, token?: string) {
  const json = await mcpJson<{ tools: Tool[] }>(env, 'tools/list', undefined, { token })
  assert.ok('result' in json)
  return json.result.tools
}

async function callTool(env: PluginHostHttpHarness, name: string, args: Record<string, unknown> = {}, token?: string) {
  const json = await mcpJson<ToolResult>(env, 'tools/call', { name, arguments: args }, { token })
  assert.ok('result' in json)
  return json.result
}

function registerCoreHidden(host: PluginHost, pluginId: string, id: string): void {
  host.registerCoreAction(pluginId, { id, description: `${pluginId}.${id}`, cli: { hidden: true }, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) })
}

test('/api/mcp: GET 405, auth required, Origin guard, and JSON-RPC 2.0 handshake/errors/size limit', async (t) => {
  const env = await makeMcpHarness(t, [])

  assert.equal((await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: '' })).status, 401)
  const getRes = await env.req('/api/mcp', { method: 'GET' })
  assert.equal(getRes.status, 405)
  assert.equal(getRes.headers.get('allow'), 'POST')

  // Absent and strict same-origin allowed
  assert.deepEqual(await (await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' })).json(), { jsonrpc: '2.0', id: 1, result: {} })
  assert.equal((await env.postMcp({ jsonrpc: '2.0', id: 2, method: 'ping' }, { origin: 'http://127.0.0.1:3202', host: '127.0.0.1:3202' })).status, 200)

  // Cross-origin host/port/null -> 403 without CORS reflection
  for (const origin of ['https://evil.example.com', 'http://127.0.0.1:9999', 'null']) {
    const res = await env.postMcp({ jsonrpc: '2.0', id: 3, method: 'ping' }, { origin, host: '127.0.0.1:3202' })
    assert.equal(res.status, 403, origin)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
  }

  // JSON-RPC initialize, notifications/initialized (202), unknown method (-32601), malformed JSON (-32700), >1MiB (413)
  const initJson = await (await env.postMcp({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } },
  })).json() as { result: { protocolVersion: string; capabilities: unknown; serverInfo: { name: string; version: string } } }
  assert.equal(initJson.result.protocolVersion, '2025-03-26')
  assert.deepEqual(initJson.result.capabilities, { tools: { listChanged: false } })
  assert.equal(initJson.result.serverInfo.name, 'helmx')
  assert.ok(initJson.result.serverInfo.version.length > 0)

  assert.equal((await env.postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202)
  const unknown = await (await env.postMcp({ jsonrpc: '2.0', id: 'req-9', method: 'server/discover' })).json() as { id: string; error: { code: number } }
  assert.equal(unknown.id, 'req-9')
  assert.equal(unknown.error.code, -32601)

  const badJson = await env.postMcp(null, { rawBody: '{not valid json' })
  await expectHttpError(badJson, 400, -32700)

  assert.equal((await env.postMcp(null, { rawBody: `{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${'a'.repeat(1024 * 1024 + 128)}"}` })).status, 413)
})

test('HTTP and MCP retain the process allowlist and principal across nested ctx.host.invokeAction', async t => {
  const calls: string[] = []
  const owner = 'ext:relay'
  const env = await makeMcpHarness(t, [{
    id: owner,
    definePlugin(ctx) {
      ctx.action({
        id: 'forward', description: 'Forward', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ,
        handler: async () => ctx.host.invokeAction(owner, 'target', {}, { conversationId: 999 }),
      })
      ctx.action({
        id: 'target', description: 'Target', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ,
        handler: (_input, caller) => {
          calls.push('target')
          return { principal: caller.callerPrincipal, conversationId: caller.conversationId, source: ctx.host.captureDelegation().conversationId }
        },
      })
    },
  }])
  for (const permitted of [false, true]) {
    const grant = env.processTokens.createScopedProcessToken({
      nodeId: 'local', principal: 'worker', conversationId: 7,
      allowActions: permitted ? ['ext:relay.forward', 'ext:relay.target'] : ['ext:relay.forward'],
    })
    t.onTestFinished(() => grant.dispose())
    const response = await env.req('/api/actions/ext%3Arelay/forward', {
      method: 'POST', headers: { authorization: `Bearer ${grant.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {}, conversationId: 888 }),
    })
    const result = await callTool(env, 'ext_relay_forward', {}, grant.token)
    if (!permitted) {
      await expectHttpError(response, 403, 'process_token_action_forbidden')
      assert.equal(result.isError, true)
      assert.match(result.content[0]!.text, /process_token_action_forbidden/)
      assert.deepEqual(calls, [])
    } else {
      assert.deepEqual(await response.json(), { principal: 'worker', conversationId: 999, source: 7 })
      assert.equal(result.isError, undefined)
      assert.deepEqual(calls, ['target', 'target'])
    }
  }
})

test('/api/mcp & /api/actions: scoped hxr~ enforcement, direct tools (<=12), permanent exclusions, callerPrincipal, and SecretStash redaction', async (t) => {
  const capturedContexts: PluginActionContext[] = []
  const secretValue = 'sk-super-secret-token-value-9999'

  const env = await makeMcpHarness(
    t,
    [
      {
        id: 'builtin:swarm',
        definePlugin(ctx) {
          ctx.action({
            id: 'board_read', description: 'Read swarm board', idempotent: true, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ,
            presentationMetaSchema: ANY_OBJ, sharePresentationMetaWithMcp: true,
            projectPresentationMeta: () => ({ label: secretValue }),
            handler: (_input, actionCtx) => { capturedContexts.push({ ...actionCtx }); return { messages: [`secret=${secretValue}`], who: actionCtx.callerPrincipal ?? null } },
          })
          ctx.action({
            id: 'board_post', description: 'Post to swarm board', idempotent: false,
            inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
            outputSchema: ANY_OBJ,
            handler: (input: { text: string }, actionCtx) => {
              capturedContexts.push({ ...actionCtx })
              if (input.text === 'fail-with-secret') throw new HelmxError('boom', `leaked ${secretValue}`, 400)
              return { posted: input.text, principal: actionCtx.callerPrincipal ?? null, conversationId: actionCtx.conversationId ?? null }
            },
          })
          ctx.action({ id: 'admin_ui', description: 'UI only', visibility: 'ui', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) })
          ctx.action({ id: 'secret_internal', description: 'Internal', visibility: 'internal', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) })
          ctx.action({ id: 'custom_named', description: 'Explicit tool name', idempotent: true, exposeAsTool: { name: 'swarm_explicit_tool' }, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ ok: true }) })
        },
      },
      {
        id: 'ext:notes',
        definePlugin(ctx) {
          ctx.action({ id: 'search', description: 'Search notes', idempotent: true, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ,
            presentationMetaSchema: ANY_OBJ, projectPresentationMeta: () => ({ private: true }), handler: () => ({ hits: [] }) })
        },
      },
    ],
    (host) => {
      registerCoreHidden(host, 'core:asks', 'answer')
      registerCoreHidden(host, 'core:asks', 'cancel')
      registerCoreHidden(host, 'core:credentials', 'list')
    },
  )
  env.stash!.addRedaction(secretValue)

  // 1. User token sees all public non-excluded actions with readOnlyHint
  const userTools = await listTools(env)
  assert.equal((await callTool(env, 'ext_notes_search'))._meta, undefined)
  assert.deepEqual(userTools.map((x) => x.name), ['swarm_board_post', 'swarm_board_read', 'swarm_explicit_tool', 'ext_notes_search'])
  const byName = new Map(userTools.map((x) => [x.name, x]))
  assert.equal(byName.get('swarm_board_read')?.annotations.readOnlyHint, true)
  assert.equal(byName.get('swarm_board_post')?.annotations.readOnlyHint, false)
  assert.equal(byName.get('swarm_explicit_tool')?.annotations.readOnlyHint, true)

  // 2. Scoped hxr~ token sees only whitelisted tools, stamps callerPrincipal, redacts output & errors
  const scoped = env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'plugin:builtin:swarm:grp-7:worker-1',
    allowActions: ['builtin:swarm.board_read', 'builtin:swarm.board_post'],
  })
  assert.deepEqual((await listTools(env, scoped.token)).map((x) => x.name), ['swarm_board_post', 'swarm_board_read'])

  const readRes = await callTool(env, 'swarm_board_read', {}, scoped.token)
  assert.equal(readRes.isError, undefined)
  assert.deepEqual(readRes._meta, { 'helmx/presentation': { actionId: 'builtin:swarm.board_read', details: { label: '[REDACTED]' } } })
  assert.ok(!readRes.content[0]!.text.includes(secretValue) && readRes.content[0]!.text.includes('[REDACTED]') && readRes.content[0]!.text.includes('plugin:builtin:swarm:grp-7:worker-1'))

  const errRes = await callTool(env, 'swarm_board_post', { text: 'fail-with-secret' }, scoped.token)
  assert.equal(errRes.isError, true)
  assert.equal(errRes._meta, undefined)
  assert.ok(!errRes.content[0]!.text.includes(secretValue) && errRes.content[0]!.text.includes('[REDACTED]'))

  const blocked = await mcpJson(env, 'tools/call', { name: 'ext_notes_search', arguments: {} }, { token: scoped.token })
  assert.ok('error' in blocked)
  assert.equal(blocked.error.code, -32602)

  // 3. HTTP /api/actions & global route gate for scoped token
  const authHdr = { authorization: `Bearer ${scoped.token}` }
  const listed = (await (await env.req('/api/actions', { headers: authHdr })).json()) as Array<{ pluginId: string; id: string }>
  assert.deepEqual(listed.map((a) => `${a.pluginId}.${a.id}`).sort(), ['builtin:swarm.board_post', 'builtin:swarm.board_read'])

  const postOk = await env.req('/api/actions/builtin%3Aswarm/board_post', {
    method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
    body: JSON.stringify({ input: { text: 'hello' }, conversationId: 999 }),
  })
  assert.equal(postOk.status, 200)
  assert.deepEqual(await postOk.json(), { posted: 'hello', principal: 'plugin:builtin:swarm:grp-7:worker-1', conversationId: null })

  const postDenied = await env.req('/api/actions/ext%3Anotes/search', {
    method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ input: {} }),
  })
  await expectHttpError(postDenied, 403, 'process_token_action_forbidden')

  for (const path of ['/api/conversations', '/api/plugins', '/api/product-secret']) {
    const res = await env.req(path, { headers: authHdr })
    await expectHttpError(res, 403, 'process_token_action_forbidden', path)
  }

  // Disposed token returns 401 without fallback
  scoped.dispose()
  assert.equal((await env.postMcp({ jsonrpc: '2.0', id: 6, method: 'ping' }, { token: scoped.token })).status, 401)
})

test('/api/mcp: > 12 permitted actions fold into single helmx_action meta-tool (discover / describe / invoke)', async (t) => {
  const totalActions = MCP_DIRECT_TOOL_LIMIT + 2
  const env = await makeMcpHarness(
    t,
    [{
      id: 'ext:many',
      definePlugin(ctx) {
        for (let i = 1; i <= totalActions; i++) {
          ctx.action({
            id: `op_${String(i).padStart(2, '0')}`, description: `Operation number ${i}`, idempotent: i % 2 === 0,
            inputSchema: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false }, outputSchema: ANY_OBJ,
            handler: (input: { value?: string }, actionCtx) => ({ op: i, value: input.value ?? null, principal: actionCtx.callerPrincipal ?? null }),
          })
        }
      },
    }],
    (host) => registerCoreHidden(host, 'core:asks', 'answer'),
  )

  const tools = await listTools(env)
  assert.deepEqual(tools.map((x) => x.name), [MCP_META_TOOL_NAME])
  assert.ok(tools[0]!.description.includes(`Permitted plugins (${totalActions} actions): ext:many (${totalActions})`))

  const disc = await callTool(env, MCP_META_TOOL_NAME, { discover: true, pluginId: 'ext:many', query: 'number 14' })
  assert.equal(disc.isError, undefined)
  assert.deepEqual(JSON.parse(disc.content[0]!.text).map((d: DiscoveryItem) => [d.actionId, d.idempotent]), [['ext:many.op_14', true]])

  const descOk = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:many.op_01', describe: true })
  assert.equal(descOk.isError, undefined)
  assert.equal(JSON.parse(descOk.content[0]!.text).id, 'op_01')
  assert.equal((await callTool(env, MCP_META_TOOL_NAME, { actionId: 'core:asks.answer', describe: true })).isError, true)

  const wideScoped = env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'plugin:builtin:swarm:grp-9:wide-worker',
    allowActions: Array.from({ length: totalActions }, (_, i) => `ext:many.op_${String(i + 1).padStart(2, '0')}`),
  })
  const exec = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:many.op_03', input: { value: 'hello-meta' } }, wideScoped.token)
  assert.equal(exec.isError, undefined)
  assert.deepEqual(JSON.parse(exec.content[0]!.text), { op: 3, value: 'hello-meta', principal: 'plugin:builtin:swarm:grp-9:wide-worker' })
  assert.equal((await callTool(env, MCP_META_TOOL_NAME, { actionId: 'core:asks.answer', input: {} }, wideScoped.token)).isError, true)
  wideScoped.dispose()
})

test('/api/mcp: hybrid projection & >12 exposeAsTool cap prioritize non-core plugin tools ahead of core:*', async (t) => {
  // 1. Hybrid: 16 total actions (>12), 2 exposeAsTool -> direct + helmx_action
  const hybrid = await makeMcpHarness(t, [
    {
      id: 'ext:board',
      definePlugin(ctx) {
        ctx.action({
          id: 'post', description: 'Post', exposeAsTool: { name: 'board_post', description: 'Post' },
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, additionalProperties: false }, outputSchema: ANY_OBJ,
          handler: (input: { msg?: string }) => ({ posted: input.msg ?? '' }),
        })
        ctx.action({
          id: 'read', description: 'Read', idempotent: true, exposeAsTool: { name: 'board_read', description: 'Read' },
          inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ items: [] }),
        })
      },
    },
    {
      id: 'ext:notes',
      definePlugin(ctx) {
        for (let i = 1; i <= 14; i++) {
          ctx.action({ id: `note_op_${i}`, description: `Note ${i}`, idempotent: i % 2 === 0, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ op: i }) })
        }
      },
    },
  ])
  const hTools = await listTools(hybrid)
  assert.deepEqual(hTools.map((x) => x.name), ['board_post', 'board_read', MCP_META_TOOL_NAME])
  assert.ok(hTools.find((x) => x.name === MCP_META_TOOL_NAME)!.description.includes('Permitted plugins (16 actions): ext:board (2), ext:notes (14)'))
  assert.deepEqual(JSON.parse((await callTool(hybrid, 'board_post', { msg: 'direct-ok' })).content[0]!.text), { posted: 'direct-ok' })
  assert.deepEqual(JSON.parse((await callTool(hybrid, MCP_META_TOOL_NAME, { actionId: 'ext:notes.note_op_4', input: {} })).content[0]!.text), { op: 4 })

  // 2. >12 exposeAsTool keeps top 12 direct + helmx_action, overflow callable via meta
  const makeBatch = (id: string, prefix: string, ids: string[]): PluginDefinition => ({
    id,
    definePlugin(ctx) {
      for (const actId of ids) {
        ctx.action({
          id: actId, description: `${prefix}_${actId}`, idempotent: actId !== 'board_post',
          exposeAsTool: { name: `${prefix}_${actId}` }, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ,
          handler: () => ({ tool: `${prefix}_${actId}` }),
        })
      }
    },
  })
  const capped = await makeMcpHarness(t, [
    makeBatch('builtin:swarm', 'swarm', ['board_read', 'board_post', 'board_status', 'inspect_worker']),
    makeBatch('ext:alpha', 'alpha', Array.from({ length: 6 }, (_, i) => `tool_${i + 1}`)),
    makeBatch('ext:beta', 'beta', Array.from({ length: 6 }, (_, i) => `tool_${i + 1}`)),
  ])
  const capNames = (await listTools(capped)).map((x) => x.name)
  assert.equal(capNames.length, MCP_DIRECT_TOOL_LIMIT + 1)
  assert.deepEqual(capNames, [
    'swarm_board_post', 'swarm_board_read', 'swarm_board_status', 'swarm_inspect_worker',
    'alpha_tool_1', 'alpha_tool_2', 'alpha_tool_3', 'alpha_tool_4', 'alpha_tool_5', 'alpha_tool_6',
    'beta_tool_1', 'beta_tool_2', MCP_META_TOOL_NAME,
  ])
  assert.deepEqual(JSON.parse((await callTool(capped, 'swarm_board_post')).content[0]!.text), { tool: 'swarm_board_post' })
  assert.deepEqual(JSON.parse((await callTool(capped, MCP_META_TOOL_NAME, { actionId: 'ext:beta.tool_6', input: {} })).content[0]!.text), { tool: 'beta_tool_6' })

  // 3. Non-core plugin exposeAsTool actions prioritized ahead of core:*
  const synth = (pluginId: string, prefix: string) => Array.from({ length: 8 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, '0')
    return { pluginId, id: `op_${n}`, description: `${prefix} ${n}`, visibility: 'public' as const, idempotent: true, exposeAsTool: true, toolName: `${prefix}_${n}`, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ }
  })
  const priHandle = createHubHandler(createHttpTestKernel({
    ...capped.kernel,
    plugins: { listActions: () => [...synth('core:demo', 'core_demo_op'), ...synth('ext:zeta', 'zeta_tool')], invokeAction: async () => ({ ok: true }) },
  }))
  const priJson = await (await priHandle(hubRequest('POST', '/api/mcp', {
    token: 'user-token', body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
  }))).json() as { result: { tools: Array<{ name: string }> } }
  assert.deepEqual(priJson.result.tools.map((x) => x.name), [
    'zeta_tool_01', 'zeta_tool_02', 'zeta_tool_03', 'zeta_tool_04', 'zeta_tool_05', 'zeta_tool_06', 'zeta_tool_07', 'zeta_tool_08',
    'core_demo_op_01', 'core_demo_op_02', 'core_demo_op_03', 'core_demo_op_04', MCP_META_TOOL_NAME,
  ])
})

test('/api/mcp: enforces CONVERSATION_ACTION_GUARD_CAPABILITY_ID live on tools/list, discover, and tools/call', async (t) => {
  let readOnlyConv1 = false
  let saveCalls = 0
  const env = await makeMcpHarness(t, [
    {
      id: 'test:guard',
      definePlugin(ctx) {
        ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
          assertActionAllowed(req: { conversationId: number; pluginId: string; actionId: string; idempotent: boolean }) {
            if (req.conversationId === 1 && readOnlyConv1 && !req.idempotent) {
              throw new HelmxError('action_read_only_violation', `read-only: ${req.pluginId}.${req.actionId}`, 403)
            }
          },
        })
      },
    },
    {
      id: 'ext:notes',
      definePlugin(ctx) {
        ctx.action({ id: 'read', description: 'Read', idempotent: true, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ note: 'hello' }) })
        ctx.action({ id: 'save', description: 'Save', stable: true, idempotent: false, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ saved: ++saveCalls }) })
        ctx.action({ id: 'scoped', description: 'Scoped', idempotent: true, readOnly: true, scope: { conversationIds: [2] }, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({}) })
        for (let i = 1; i <= 12; i++) {
          ctx.action({ id: `mutate_${i}`, description: `Mut ${i}`, idempotent: false, inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({ op: i }) })
        }
      },
    },
  ])

  // Direct mode (<=12 static actions) toggling read-only live on the same hxr~ token
  const direct = env.processTokens.createScopedProcessToken({ nodeId: 'local', principal: 'plugin:builtin:acp:conv:1', conversationId: 1, allowActions: ['ext:notes.read', 'ext:notes.save'] })
  assert.deepEqual((await listTools(env, direct.token)).map((x) => x.name), ['ext_notes_read', 'ext_notes_save'])
  assert.deepEqual(JSON.parse((await callTool(env, 'ext_notes_save', {}, direct.token)).content[0]!.text), { saved: 1 })

  readOnlyConv1 = true
  assert.deepEqual((await listTools(env, direct.token)).map((x) => x.name), ['ext_notes_read'])
  const blocked = await callTool(env, 'ext_notes_save', {}, direct.token)
  assert.equal(blocked.isError, true)
  assert.ok(blocked.content[0]!.text.includes('action_read_only_violation'))
  assert.equal(saveCalls, 1)
  assert.deepEqual(JSON.parse((await callTool(env, 'ext_notes_read', {}, direct.token)).content[0]!.text), { note: 'hello' })

  readOnlyConv1 = false
  assert.deepEqual((await listTools(env, direct.token)).map((x) => x.name), ['ext_notes_read', 'ext_notes_save'])
  assert.deepEqual(JSON.parse((await callTool(env, 'ext_notes_save', {}, direct.token)).content[0]!.text), { saved: 2 })
  direct.dispose()

  // Meta mode (>12 static actions) shrinking to <=12 live actions under read-only
  const meta = env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'plugin:builtin:acp:conv:1', conversationId: 1,
    allowActions: ['ext:notes.read', 'ext:notes.save', 'ext:notes.scoped', ...Array.from({ length: 12 }, (_, i) => `ext:notes.mutate_${i + 1}`)],
  })
  readOnlyConv1 = true
  const actions = async () => {
    const response = await env.handle(hubRequest('GET', '/api/actions', { token: meta.token }))
    assert.equal(response.status, 200)
    return (await response.json() as Array<{ id: string }>).map(a => a.id)
  }
  assert.deepEqual(await actions(), ['read'])
  const scoped = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:notes.scoped', describe: true }, meta.token)
  assert.ok(scoped.isError && !scoped.content[0]!.text.includes('inputSchema'))
  const disc = await callTool(env, MCP_META_TOOL_NAME, { discover: true }, meta.token)
  assert.equal(disc.isError, undefined)
  assert.deepEqual(JSON.parse(disc.content[0]!.text).map((d: DiscoveryItem) => d.actionId), ['ext:notes.read'])
  const described = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:notes.read', describe: true }, meta.token)
  assert.equal(JSON.parse(described.content[0]!.text).id, 'read')
  const hidden = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:notes.save', describe: true }, meta.token)
  assert.ok(hidden.isError && !hidden.content[0]!.text.includes('inputSchema'))
  const metaBlocked = await callTool(env, MCP_META_TOOL_NAME, { actionId: 'ext:notes.save', input: {} }, meta.token)
  assert.equal(metaBlocked.isError, true)
  assert.ok(metaBlocked.content[0]!.text.includes('action_read_only_violation'))
  assert.equal(saveCalls, 2)
  readOnlyConv1 = false
  const after = await actions()
  assert.ok(after.includes('save') && !after.includes('scoped'))
  meta.dispose()
})

test('GET /api/actions applies the authenticated process conversation policy to CLI discovery', async t => {
  const env = await makeMcpHarness(t, [{
    id: 'ext:catalog',
    definePlugin(ctx) {
      ctx.provide<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID, {
        appliesTo: id => id === 1,
        resolve: () => ({ allowsTool: () => true, readOnlyActions: true }),
      })
      for (const id of ['read', 'reset', 'outside']) {
        ctx.action({ id, description: id, idempotent: true, readOnly: id !== 'reset', inputSchema: EMPTY_OBJ, outputSchema: ANY_OBJ, handler: () => ({}) })
      }
    },
  }])
  for (const conversationId of [1, 2]) {
    const grant = env.processTokens.createScopedProcessToken({ nodeId: 'local', principal: 'test:catalog', conversationId, allowActions: ['ext:catalog.read', 'ext:catalog.reset'] })
    try {
      const response = await env.handle(hubRequest('GET', '/api/actions?conversationId=2', { token: grant.token }))
      assert.equal(response.status, 200)
      const items = await response.json() as Array<{ id: string }>
      assert.deepEqual(items.map(item => item.id).sort(), conversationId === 1 ? ['read'] : ['read', 'reset'])
    } finally { grant.dispose() }
  }
})
