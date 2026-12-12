/**
 * Streamable HTTP `/api/mcp` & scoped `hxr~` process-token HTTP enforcement tests:
 * - `GET /api/mcp` -> `405 Method Not Allowed` (`Allow: POST`);
 * - `Origin` guard: absent `Origin` allowed, strict same-origin allowed, cross-origin browser `403` without CORS reflection;
 * - Bearer auth required (user token, standard `hxp~`, scoped `hxr~`; disposed `hxr~` -> `401` without fallback);
 * - Scoped `hxr~` global route gate (`403 process_token_action_forbidden` outside `/api/actions` and `/api/mcp`),
 *   filtered `GET /api/actions`, whitelisted `POST /api/actions`, ignored body `conversationId`, host-stamped `callerPrincipal`;
 * - JSON-RPC 2.0 methods (`initialize`, `notifications/initialized` -> 202, `ping`, `tools/list`, `tools/call`,
 *   `server/discover` -> `-32601`, malformed JSON -> `-32700`, > 1 MiB body -> `413`);
 * - Permanent MCP exclusions (`visibility: 'ui' | 'internal'`, `credentials.*`, `core:asks.answer`, `core:asks.cancel`);
 * - Two-tier projection: `<= 12` direct named tools (`exposeAsTool.name` or `<plugin>_<action>`, `readOnlyHint`)
 *   vs `> 12` folded `helmx_action` meta-tool (`discover` / `describe` / `actionId + input`);
 * - Outbound `SecretStash` redaction across direct and meta-tool results and error payloads.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type PluginActionContext,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  PluginHost,
  ProcessTokenAuthority,
  SecretStash,
} from '@helmx/kernel'
import { createPluginHostBackendFixture, MemoryDocStore } from '@helmx/kernel/testing'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  createHubHandler,
  MCP_DIRECT_TOOL_LIMIT,
  MCP_META_TOOL_NAME,
  type KernelHttpTarget,
} from '../src/index.js'

const ANY_OBJ = { type: 'object', additionalProperties: true } as const
const EMPTY_OBJ = { type: 'object', properties: {}, additionalProperties: false } as const

interface McpTestHarness {
  readonly dataDir: string
  readonly host: PluginHost
  readonly processTokens: ProcessTokenAuthority
  readonly stash: SecretStash
  readonly handle: (req: Request) => Promise<Response>
  postMcp(body: unknown, opts?: { token?: string; origin?: string; host?: string; rawBody?: string }): Promise<Response>
  close(): Promise<void>
}

async function makeMcpHarness(plugins: PluginDefinition[], extraCoreActions?: (host: PluginHost) => void): Promise<McpTestHarness> {
  const dataDir = await makeTempDir('helmx-mcp-route-')
  const processTokens = new ProcessTokenAuthority(dataDir)
  const stash = new SecretStash()
  const host = new PluginHost({
    dataDir,
    docs: new MemoryDocStore(),
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (text) => stash.redact(text),
      issueScopedProcessToken: (scope) => processTokens.createScopedProcessToken(scope),
    },
  })

  for (const def of plugins) {
    await host.register(def, { enabled: true })
  }
  extraCoreActions?.(host)

  const kernelStub = {
    dataDir,
    auth: {
      verifyToken: async (token: string) => token === 'user-token',
    },
    processTokens,
    plugins: host,
    stash,
  } as unknown as KernelHttpTarget

  const handle = createHubHandler({
    kernel: kernelStub,
    productRoutes: async (req) => {
      if (new URL(req.url).pathname === '/api/product-secret') {
        return Response.json({ product: true })
      }
      return undefined
    },
  })

  return {
    dataDir,
    host,
    processTokens,
    stash,
    handle,
    postMcp(body, opts = {}) {
      const headers = new Headers({ 'content-type': 'application/json' })
      if (opts.token !== '') {
        headers.set('authorization', `Bearer ${opts.token ?? 'user-token'}`)
      }
      if (opts.origin !== undefined) headers.set('origin', opts.origin)
      if (opts.host !== undefined) headers.set('host', opts.host)
      return handle(
        new Request('http://127.0.0.1:3202/api/mcp', {
          method: 'POST',
          headers,
          body: opts.rawBody ?? JSON.stringify(body),
        }),
      )
    },
    async close() {
      await host.dispose().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

test('/api/mcp: GET returns 405, auth required, Origin guard allows absent/same-origin and rejects cross-origin 403', async () => {
  const env = await makeMcpHarness([])
  try {
    // Unauthenticated POST -> 401
    const unauth = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: '' })
    assert.equal(unauth.status, 401)

    // Authenticated GET -> 405 Method Not Allowed + Allow: POST
    const getRes = await env.handle(
      new Request('http://127.0.0.1:3202/api/mcp', {
        method: 'GET',
        headers: { authorization: 'Bearer user-token' },
      }),
    )
    assert.equal(getRes.status, 405)
    assert.equal(getRes.headers.get('allow'), 'POST')

    // Absent Origin -> allowed
    const noOrigin = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(noOrigin.status, 200)
    assert.deepEqual(await noOrigin.json(), { jsonrpc: '2.0', id: 1, result: {} })

    // Strict same-origin -> allowed
    const sameOrigin = await env.postMcp(
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { origin: 'http://127.0.0.1:3202', host: '127.0.0.1:3202' },
    )
    assert.equal(sameOrigin.status, 200)

    // Cross-origin host -> 403 without CORS reflection
    const crossHost = await env.postMcp(
      { jsonrpc: '2.0', id: 3, method: 'ping' },
      { origin: 'https://evil.example.com', host: '127.0.0.1:3202' },
    )
    assert.equal(crossHost.status, 403)
    assert.equal(crossHost.headers.get('access-control-allow-origin'), null)

    // Cross-origin port on localhost -> 403 without CORS reflection
    const crossPort = await env.postMcp(
      { jsonrpc: '2.0', id: 4, method: 'ping' },
      { origin: 'http://127.0.0.1:9999', host: '127.0.0.1:3202' },
    )
    assert.equal(crossPort.status, 403)
    assert.equal(crossPort.headers.get('access-control-allow-origin'), null)

    // Origin: null -> 403
    const nullOrigin = await env.postMcp(
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      { origin: 'null', host: '127.0.0.1:3202' },
    )
    assert.equal(nullOrigin.status, 403)
  } finally {
    await env.close()
  }
})

test('/api/mcp: JSON-RPC 2.0 handshake, notifications/initialized, unknown method -32601, parse error, and body size limit', async () => {
  const env = await makeMcpHarness([])
  try {
    // initialize
    const initRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client', version: '1.0' } },
    })
    assert.equal(initRes.status, 200)
    const initJson = (await initRes.json()) as {
      jsonrpc: string
      id: number
      result: { protocolVersion: string; capabilities: { tools: { listChanged: boolean } }; serverInfo: { name: string; version: string } }
    }
    assert.equal(initJson.jsonrpc, '2.0')
    assert.equal(initJson.id, 1)
    assert.equal(initJson.result.protocolVersion, '2025-03-26')
    assert.deepEqual(initJson.result.capabilities, { tools: { listChanged: false } })
    assert.equal(initJson.result.serverInfo.name, 'helmx')
    assert.ok(initJson.result.serverInfo.version.length > 0)

    // notifications/initialized (no id) -> 202 Accepted
    const notifRes = await env.postMcp({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    assert.equal(notifRes.status, 202)

    // server/discover -> -32601 Method not found
    const unknownRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 'req-9',
      method: 'server/discover',
    })
    assert.equal(unknownRes.status, 200)
    const unknownJson = (await unknownRes.json()) as { id: string; error: { code: number; message: string } }
    assert.equal(unknownJson.id, 'req-9')
    assert.equal(unknownJson.error.code, -32601)

    // Malformed JSON -> 400 with -32700
    const badJson = await env.postMcp(null, { rawBody: '{not valid json' })
    assert.equal(badJson.status, 400)
    const badJsonBody = (await badJson.json()) as { error: { code: number } }
    assert.equal(badJsonBody.error.code, -32700)

    // Oversized body (> 1 MiB) -> 413
    const huge = await env.postMcp(null, { rawBody: `{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${'a'.repeat(1024 * 1024 + 128)}"}` })
    assert.equal(huge.status, 413)
  } finally {
    await env.close()
  }
})

test('/api/mcp & /api/actions: scoped hxr~ enforcement, direct named tools (<=12), permanent exclusions, callerPrincipal, and SecretStash redaction', async () => {
  const capturedContexts: PluginActionContext[] = []
  const secretValue = 'sk-super-secret-token-value-9999'

  const env = await makeMcpHarness(
    [
      {
        id: 'builtin:swarm',
        definePlugin(ctx) {
          ctx.action({
            id: 'board_read',
            description: 'Read swarm board',
            idempotent: true,
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: (_input, actionCtx) => {
              capturedContexts.push({ ...actionCtx })
              return { messages: [`secret=${secretValue}`], who: actionCtx.callerPrincipal ?? null }
            },
          })
          ctx.action({
            id: 'board_post',
            description: 'Post to swarm board',
            idempotent: false,
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
            outputSchema: ANY_OBJ,
            handler: (input: { text: string }, actionCtx) => {
              capturedContexts.push({ ...actionCtx })
              if (input.text === 'fail-with-secret') {
                throw new HelmxError('boom', `leaked ${secretValue}`, 400)
              }
              return {
                posted: input.text,
                principal: actionCtx.callerPrincipal ?? null,
                conversationId: actionCtx.conversationId ?? null,
              }
            },
          })
          ctx.action({
            id: 'admin_ui',
            description: 'UI only action',
            visibility: 'ui',
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ ok: true }),
          })
          ctx.action({
            id: 'secret_internal',
            description: 'Internal only action',
            visibility: 'internal',
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ ok: true }),
          })
          ctx.action({
            id: 'custom_named',
            description: 'Action with explicit exposeAsTool name',
            idempotent: true,
            exposeAsTool: { name: 'swarm_explicit_tool' },
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ ok: true }),
          })
        },
      },
      {
        id: 'ext:notes',
        definePlugin(ctx) {
          ctx.action({
            id: 'search',
            description: 'Search notes',
            idempotent: true,
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ hits: [] }),
          })
        },
      },
    ],
    (host) => {
      // Register core:asks.answer, core:asks.cancel, and core:credentials.list to prove permanent MCP exclusion
      host.registerCoreAction('core:asks', {
        id: 'answer',
        description: 'Answer ask',
        cli: { hidden: true },
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
      host.registerCoreAction('core:asks', {
        id: 'cancel',
        description: 'Cancel ask',
        cli: { hidden: true },
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
      host.registerCoreAction('core:credentials', {
        id: 'list',
        description: 'List credentials',
        cli: { hidden: true },
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
    },
  )

  env.stash.addRedaction(secretValue)

  try {
    // 1. User token tools/list sees all public non-excluded actions (<=12 -> direct mode)
    //    and NEVER sees ui, internal, core:credentials.*, core:asks.answer, or core:asks.cancel.
    const userToolsRes = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(userToolsRes.status, 200)
    const userToolsJson = (await userToolsRes.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> }
    }
    const userToolNames = userToolsJson.result.tools.map((t) => t.name)
    assert.deepEqual(userToolNames, [
      'swarm_board_post',
      'swarm_board_read',
      'swarm_explicit_tool',
      'ext_notes_search',
    ])
    const byName = new Map(userToolsJson.result.tools.map((t) => [t.name, t]))
    assert.equal(byName.get('swarm_board_read')?.annotations.readOnlyHint, true)
    assert.equal(byName.get('swarm_board_post')?.annotations.readOnlyHint, false)
    assert.equal(byName.get('swarm_explicit_tool')?.annotations.readOnlyHint, true)

    // 2. Issue scoped hxr~ token limited to 2 Swarm actions
    const scoped = env.processTokens.createScopedProcessToken({
      nodeId: 'local',
      principal: 'plugin:builtin:swarm:grp-7:worker-1',
      allowActions: ['builtin:swarm.board_read', 'builtin:swarm.board_post'],
    })

    // 2a. Scoped token on /api/mcp tools/list sees ONLY the 2 whitelisted tools
    const scopedToolsRes = await env.postMcp(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { token: scoped.token },
    )
    const scopedToolsJson = (await scopedToolsRes.json()) as {
      result: { tools: Array<{ name: string }> }
    }
    assert.deepEqual(
      scopedToolsJson.result.tools.map((t) => t.name),
      ['swarm_board_post', 'swarm_board_read'],
    )

    // 2b. Scoped token tools/call stamps callerPrincipal and redacts SecretStash secrets
    const callRes = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'swarm_board_read', arguments: {} },
      },
      { token: scoped.token },
    )
    assert.equal(callRes.status, 200)
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean }
    }
    assert.equal(callJson.result.isError, undefined)
    const callText = callJson.result.content[0]!.text
    assert.ok(!callText.includes(secretValue), 'secret must be redacted in MCP tool output')
    assert.ok(callText.includes('[REDACTED]'))
    assert.ok(callText.includes('plugin:builtin:swarm:grp-7:worker-1'))

    // 2c. Tool error message is also redacted
    const errCallRes = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'swarm_board_post', arguments: { text: 'fail-with-secret' } },
      },
      { token: scoped.token },
    )
    const errCallJson = (await errCallRes.json()) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean }
    }
    assert.equal(errCallJson.result.isError, true)
    assert.ok(!errCallJson.result.content[0]!.text.includes(secretValue))
    assert.ok(errCallJson.result.content[0]!.text.includes('[REDACTED]'))

    // 2d. Calling a non-whitelisted tool over MCP fails with -32602
    const blockedMcpCall = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'ext_notes_search', arguments: {} },
      },
      { token: scoped.token },
    )
    const blockedMcpJson = (await blockedMcpCall.json()) as { error: { code: number } }
    assert.equal(blockedMcpJson.error.code, -32602)

    // 3. Scoped token HTTP routes enforcement:
    //    - GET /api/actions returns only whitelisted public actions
    const listActionsRes = await env.handle(
      new Request('http://127.0.0.1:3202/api/actions', {
        method: 'GET',
        headers: { authorization: `Bearer ${scoped.token}` },
      }),
    )
    assert.equal(listActionsRes.status, 200)
    const listed = (await listActionsRes.json()) as Array<{ pluginId: string; id: string }>
    assert.deepEqual(
      listed.map((a) => `${a.pluginId}.${a.id}`).sort(),
      ['builtin:swarm.board_post', 'builtin:swarm.board_read'],
    )

    //    - POST /api/actions/:pluginId/:actionId whitelisted succeeds, ignores forged body conversationId, stamps callerPrincipal
    const postAllowed = await env.handle(
      new Request('http://127.0.0.1:3202/api/actions/builtin%3Aswarm/board_post', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${scoped.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ input: { text: 'hello' }, conversationId: 999 }),
      }),
    )
    assert.equal(postAllowed.status, 200)
    assert.deepEqual(await postAllowed.json(), {
      posted: 'hello',
      principal: 'plugin:builtin:swarm:grp-7:worker-1',
      conversationId: null,
    })

    //    - POST /api/actions for non-whitelisted action -> 403 process_token_action_forbidden
    const postDenied = await env.handle(
      new Request('http://127.0.0.1:3202/api/actions/ext%3Anotes/search', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${scoped.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ input: {} }),
      }),
    )
    assert.equal(postDenied.status, 403)
    const deniedJson = (await postDenied.json()) as { error: { code: string } }
    assert.equal(deniedJson.error.code, 'process_token_action_forbidden')

    //    - Non-action/non-mcp routes (including core routes and productRoutes) -> 403 process_token_action_forbidden
    for (const path of ['/api/conversations', '/api/plugins', '/api/product-secret']) {
      const res = await env.handle(
        new Request(`http://127.0.0.1:3202${path}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${scoped.token}` },
        }),
      )
      assert.equal(res.status, 403, `expected 403 on ${path}`)
      const json = (await res.json()) as { error: { code: string } }
      assert.equal(json.error.code, 'process_token_action_forbidden')
    }

    //    - After dispose(), token returns 401 unauthorized without fallback
    scoped.dispose()
    const revokedRes = await env.postMcp(
      { jsonrpc: '2.0', id: 6, method: 'ping' },
      { token: scoped.token },
    )
    assert.equal(revokedRes.status, 401)
  } finally {
    await env.close()
  }
})

test('/api/mcp: > 12 permitted actions fold into single helmx_action meta-tool (discover / describe / invoke)', async () => {
  const totalActions = MCP_DIRECT_TOOL_LIMIT + 2 // 14 public actions -> triggers meta-tool folding
  const env = await makeMcpHarness(
    [
      {
        id: 'ext:many',
        definePlugin(ctx) {
          for (let i = 1; i <= totalActions; i += 1) {
            ctx.action({
              id: `op_${String(i).padStart(2, '0')}`,
              description: `Operation number ${i}`,
              idempotent: i % 2 === 0,
              inputSchema: {
                type: 'object',
                properties: { value: { type: 'string' } },
                additionalProperties: false,
              },
              outputSchema: ANY_OBJ,
              handler: (input: { value?: string }, actionCtx) => ({
                op: i,
                value: input.value ?? null,
                principal: actionCtx.callerPrincipal ?? null,
              }),
            })
          }
        },
      },
    ],
    (host) => {
      host.registerCoreAction('core:asks', {
        id: 'answer',
        description: 'Excluded ask answer',
        cli: { hidden: true },
        inputSchema: EMPTY_OBJ,
        outputSchema: ANY_OBJ,
        handler: () => ({ ok: true }),
      })
    },
  )

  try {
    // 1. tools/list returns single helmx_action meta-tool with dynamic permitted plugin summary
    const listRes = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; description: string }> }
    }
    assert.deepEqual(listJson.result.tools.map((t) => t.name), [MCP_META_TOOL_NAME])
    assert.ok(
      listJson.result.tools[0]!.description.includes(`Permitted plugins (${totalActions} actions): ext:many (${totalActions})`),
      `expected dynamic permitted plugins summary in description, got: ${listJson.result.tools[0]!.description}`,
    )

    // 2. discover: true with query filter
    const discoverRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: MCP_META_TOOL_NAME,
        arguments: { discover: true, pluginId: 'ext:many', query: 'number 14' },
      },
    })
    const discoverJson = (await discoverRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    assert.equal(discoverJson.result.isError, undefined)
    const discovered = JSON.parse(discoverJson.result.content[0]!.text) as Array<{ actionId: string; idempotent?: true }>
    assert.equal(discovered.length, 1)
    assert.equal(discovered[0]?.actionId, 'ext:many.op_14')
    assert.equal(discovered[0]?.idempotent, true)

    // 3. describe: true returns full manifest for permitted action, refuses excluded core:asks.answer
    const describeOk = await env.postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: MCP_META_TOOL_NAME,
        arguments: { actionId: 'ext:many.op_01', describe: true },
      },
    })
    const describeOkJson = (await describeOk.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    assert.equal(describeOkJson.result.isError, undefined)
    const manifest = JSON.parse(describeOkJson.result.content[0]!.text) as { pluginId: string; id: string }
    assert.equal(manifest.pluginId, 'ext:many')
    assert.equal(manifest.id, 'op_01')

    const describeExcluded = await env.postMcp({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: MCP_META_TOOL_NAME,
        arguments: { actionId: 'core:asks.answer', describe: true },
      },
    })
    const describeExcludedJson = (await describeExcluded.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    assert.equal(describeExcludedJson.result.isError, true)

    // 4. Execute permitted action via helmx_action with a wide (>12) scoped hxr~ token
    const allManyActions = Array.from(
      { length: totalActions },
      (_, i) => `ext:many.op_${String(i + 1).padStart(2, '0')}`,
    )
    const wideScoped = env.processTokens.createScopedProcessToken({
      nodeId: 'local',
      principal: 'plugin:builtin:swarm:grp-9:wide-worker',
      allowActions: allManyActions,
    })
    const execRes = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: MCP_META_TOOL_NAME,
          arguments: { actionId: 'ext:many.op_03', input: { value: 'hello-meta' } },
        },
      },
      { token: wideScoped.token },
    )
    const execJson = (await execRes.json()) as {
      result: { content: Array<{ text: string }>; isError?: boolean }
    }
    assert.equal(execJson.result.isError, undefined)
    assert.deepEqual(JSON.parse(execJson.result.content[0]!.text), {
      op: 3,
      value: 'hello-meta',
      principal: 'plugin:builtin:swarm:grp-9:wide-worker',
    })

    // 5. Executing permanently excluded action via helmx_action fails with isError: true
    const execExcluded = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: MCP_META_TOOL_NAME,
          arguments: { actionId: 'core:asks.answer', input: {} },
        },
      },
      { token: wideScoped.token },
    )
    const execExcludedJson = (await execExcluded.json()) as {
      result: { isError?: boolean }
    }
    assert.equal(execExcludedJson.result.isError, true)

    wideScoped.dispose()
  } finally {
    await env.close()
  }
})

test('/api/mcp: hybrid projection keeps 1..12 exposeAsTool actions direct alongside helmx_action, and caps plugin summary', async () => {
  const env = await makeMcpHarness([
    {
      id: 'ext:board',
      definePlugin(ctx) {
        ctx.action({
          id: 'post',
          description: 'Post to board',
          exposeAsTool: { name: 'board_post', description: 'Post to board' },
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, additionalProperties: false },
          outputSchema: ANY_OBJ,
          handler: (input: { msg?: string }) => ({ posted: input.msg ?? '' }),
        })
        ctx.action({
          id: 'read',
          description: 'Read board',
          idempotent: true,
          exposeAsTool: { name: 'board_read', description: 'Read board' },
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
          handler: () => ({ items: [] }),
        })
      },
    },
    {
      id: 'ext:notes',
      definePlugin(ctx) {
        for (let i = 1; i <= 14; i += 1) {
          ctx.action({
            id: `note_op_${i}`,
            description: `Note op ${i}`,
            idempotent: i % 2 === 0,
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ op: i }),
          })
        }
      },
    },
  ])

  try {
    // 16 total actions (> 12), 2 exposeAsTool actions (within 1..12) -> direct board_post + board_read + helmx_action
    const listRes = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; description: string }> }
    }
    const names = listJson.result.tools.map((t) => t.name)
    assert.deepEqual(names, ['board_post', 'board_read', MCP_META_TOOL_NAME])
    const metaDesc = listJson.result.tools.find((t) => t.name === MCP_META_TOOL_NAME)!.description
    assert.ok(metaDesc.includes('Permitted plugins (16 actions): ext:board (2), ext:notes (14)'))

    // Both direct exposeAsTool call AND helmx_action call succeed
    const directRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'board_post', arguments: { msg: 'direct-ok' } },
    })
    const directJson = (await directRes.json()) as { result: { content: Array<{ text: string }> } }
    assert.deepEqual(JSON.parse(directJson.result.content[0]!.text), { posted: 'direct-ok' })

    const metaRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: MCP_META_TOOL_NAME, arguments: { actionId: 'ext:notes.note_op_4', input: {} } },
    })
    const metaJson = (await metaRes.json()) as { result: { content: Array<{ text: string }> } }
    assert.deepEqual(JSON.parse(metaJson.result.content[0]!.text), { op: 4 })
  } finally {
    await env.close()
  }
})

test('/api/mcp: > 12 exposeAsTool actions keeps top 12 direct (prioritizing non-core plugin tools first) alongside helmx_action', async () => {
  const env = await makeMcpHarness([
    {
      id: 'builtin:swarm',
      definePlugin(ctx) {
        for (const id of ['board_read', 'board_post', 'board_status', 'inspect_worker']) {
          ctx.action({
            id,
            description: `Swarm ${id}`,
            idempotent: id !== 'board_post',
            exposeAsTool: { name: `swarm_${id}` },
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ tool: `swarm_${id}` }),
          })
        }
      },
    },
    {
      id: 'ext:alpha',
      definePlugin(ctx) {
        for (let i = 1; i <= 6; i += 1) {
          ctx.action({
            id: `tool_${i}`,
            description: `Alpha tool ${i}`,
            idempotent: true,
            exposeAsTool: { name: `alpha_tool_${i}` },
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ alpha: i }),
          })
        }
      },
    },
    {
      id: 'ext:beta',
      definePlugin(ctx) {
        for (let i = 1; i <= 6; i += 1) {
          ctx.action({
            id: `tool_${i}`,
            description: `Beta tool ${i}`,
            idempotent: true,
            exposeAsTool: { name: `beta_tool_${i}` },
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ beta: i }),
          })
        }
      },
    },
  ])

  try {
    // 1. Real PluginHost: 16 exposeAsTool actions -> keeps top 12 direct (deterministic code-unit sort) + helmx_action
    const listRes = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> }
    }
    const names = listJson.result.tools.map((t) => t.name)
    assert.equal(names.length, MCP_DIRECT_TOOL_LIMIT + 1)
    assert.deepEqual(names, [
      'swarm_board_post',
      'swarm_board_read',
      'swarm_board_status',
      'swarm_inspect_worker',
      'alpha_tool_1',
      'alpha_tool_2',
      'alpha_tool_3',
      'alpha_tool_4',
      'alpha_tool_5',
      'alpha_tool_6',
      'beta_tool_1',
      'beta_tool_2',
      MCP_META_TOOL_NAME,
    ])

    // Kept exposeAsTool action is directly callable
    const directRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'swarm_board_post', arguments: {} },
    })
    const directJson = (await directRes.json()) as { result: { content: Array<{ text: string }> } }
    assert.deepEqual(JSON.parse(directJson.result.content[0]!.text), { tool: 'swarm_board_post' })

    // Overflow exposeAsTool action remains callable via helmx_action
    const overflowRes = await env.postMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: MCP_META_TOOL_NAME, arguments: { actionId: 'ext:beta.tool_6', input: {} } },
    })
    const overflowJson = (await overflowRes.json()) as { result: { content: Array<{ text: string }> } }
    assert.deepEqual(JSON.parse(overflowJson.result.content[0]!.text), { beta: 6 })

    // 2. Non-core plugin exposeAsTool actions are prioritized ahead of core:* exposeAsTool actions
    //    even though 'core:*' sorts lexicographically before 'ext:*'
    const syntheticActions = [
      ...Array.from({ length: 8 }, (_, idx) => {
        const n = String(idx + 1).padStart(2, '0')
        return {
          pluginId: 'core:demo',
          id: `op_${n}`,
          description: `Core op ${n}`,
          visibility: 'public' as const,
          idempotent: true,
          exposeAsTool: true,
          toolName: `core_demo_op_${n}`,
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
        }
      }),
      ...Array.from({ length: 8 }, (_, idx) => {
        const n = String(idx + 1).padStart(2, '0')
        return {
          pluginId: 'ext:zeta',
          id: `tool_${n}`,
          description: `Zeta tool ${n}`,
          visibility: 'public' as const,
          idempotent: true,
          exposeAsTool: true,
          toolName: `zeta_tool_${n}`,
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
        }
      }),
    ]
    const priorityHandle = createHubHandler({
      kernel: {
        dataDir: env.dataDir,
        auth: { verifyToken: async (token: string) => token === 'user-token' },
        processTokens: env.processTokens,
        stash: env.stash,
        plugins: {
          listActions: () => syntheticActions,
          invokeAction: async () => ({ ok: true }),
        },
      } as unknown as KernelHttpTarget,
    })
    const priorityRes = await priorityHandle(
      new Request('http://127.0.0.1:3202/api/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer user-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      }),
    )
    const priorityJson = (await priorityRes.json()) as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(
      priorityJson.result.tools.map((t) => t.name),
      [
        'zeta_tool_01',
        'zeta_tool_02',
        'zeta_tool_03',
        'zeta_tool_04',
        'zeta_tool_05',
        'zeta_tool_06',
        'zeta_tool_07',
        'zeta_tool_08',
        'core_demo_op_01',
        'core_demo_op_02',
        'core_demo_op_03',
        'core_demo_op_04',
        MCP_META_TOOL_NAME,
      ],
    )
  } finally {
    await env.close()
  }
})

test('/api/mcp: enforces CONVERSATION_ACTION_GUARD_CAPABILITY_ID live on tools/list, helmx_action discover, and tools/call with the same hxr~ token', async () => {
  let readOnlyConv1 = false
  let saveCalls = 0
  const env = await makeMcpHarness([
    {
      id: 'test:guard',
      definePlugin(ctx) {
        ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
          assertActionAllowed(req: { conversationId: number; pluginId: string; actionId: string; idempotent: boolean }) {
            if (req.conversationId === 1 && readOnlyConv1 && !req.idempotent) {
              throw new HelmxError(
                'action_read_only_violation',
                `Cannot execute non-idempotent action '${req.pluginId}.${req.actionId}' while conversation #${req.conversationId} is read-only`,
                403,
              )
            }
          },
        })
      },
    },
    {
      id: 'ext:notes',
      definePlugin(ctx) {
        ctx.action({
          id: 'read',
          description: 'Read note',
          idempotent: true,
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
          handler: () => ({ note: 'hello' }),
        })
        ctx.action({
          id: 'save',
          description: 'Save note',
          idempotent: false,
          inputSchema: EMPTY_OBJ,
          outputSchema: ANY_OBJ,
          handler: () => {
            saveCalls += 1
            return { saved: saveCalls }
          },
        })
        // Extra mutating actions so static allowlist > 12 (meta mode) while read-only live set <= 12
        for (let i = 1; i <= 12; i += 1) {
          ctx.action({
            id: `mutate_${i}`,
            description: `Mutating op ${i}`,
            idempotent: false,
            inputSchema: EMPTY_OBJ,
            outputSchema: ANY_OBJ,
            handler: () => ({ op: i }),
          })
        }
      },
    },
  ])

  try {
    // Part A: Direct mode (<= 12 static actions) with a single hxr~ token bound to conversation 1
    const directToken = env.processTokens.createScopedProcessToken({
      nodeId: 'local',
      principal: 'plugin:builtin:acp:conv:1',
      conversationId: 1,
      allowActions: ['ext:notes.read', 'ext:notes.save'],
    })

    // Normal mode: both tools listed and callable
    const listNormal = await env.postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: directToken.token })
    const listNormalJson = (await listNormal.json()) as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(listNormalJson.result.tools.map((t) => t.name), ['ext_notes_read', 'ext_notes_save'])

    const callSaveNormal = await env.postMcp(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ext_notes_save', arguments: {} } },
      { token: directToken.token },
    )
    const callSaveNormalJson = (await callSaveNormal.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(callSaveNormalJson.result.isError, undefined)
    assert.deepEqual(JSON.parse(callSaveNormalJson.result.content[0]!.text), { saved: 1 })

    // Enter read-only mode (same token!): tools/list drops ext_notes_save; tools/call returns action_read_only_violation
    readOnlyConv1 = true
    const listReadOnly = await env.postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { token: directToken.token })
    const listReadOnlyJson = (await listReadOnly.json()) as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(listReadOnlyJson.result.tools.map((t) => t.name), ['ext_notes_read'])

    const callSaveBlocked = await env.postMcp(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ext_notes_save', arguments: {} } },
      { token: directToken.token },
    )
    const callSaveBlockedJson = (await callSaveBlocked.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(callSaveBlockedJson.result.isError, true)
    assert.ok(callSaveBlockedJson.result.content[0]!.text.includes('action_read_only_violation'))
    assert.equal(saveCalls, 1)

    const callReadInPlan = await env.postMcp(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ext_notes_read', arguments: {} } },
      { token: directToken.token },
    )
    const callReadInPlanJson = (await callReadInPlan.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(callReadInPlanJson.result.isError, undefined)
    assert.deepEqual(JSON.parse(callReadInPlanJson.result.content[0]!.text), { note: 'hello' })

    // Exit read-only mode (same token!): ext_notes_save immediately reappears and succeeds
    readOnlyConv1 = false
    const listRestored = await env.postMcp({ jsonrpc: '2.0', id: 6, method: 'tools/list' }, { token: directToken.token })
    const listRestoredJson = (await listRestored.json()) as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(listRestoredJson.result.tools.map((t) => t.name), ['ext_notes_read', 'ext_notes_save'])

    const callSaveRestored = await env.postMcp(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ext_notes_save', arguments: {} } },
      { token: directToken.token },
    )
    const callSaveRestoredJson = (await callSaveRestored.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(callSaveRestoredJson.result.isError, undefined)
    assert.deepEqual(JSON.parse(callSaveRestoredJson.result.content[0]!.text), { saved: 2 })
    directToken.dispose()

    // Part B: Meta mode (> 12 static actions) shrinking to <= 12 live actions during read-only mode:
    // cached helmx_action calls still route cleanly (discover filters mutations; mutating actionId returns action_read_only_violation)
    const metaToken = env.processTokens.createScopedProcessToken({
      nodeId: 'local',
      principal: 'plugin:builtin:acp:conv:1',
      conversationId: 1,
      allowActions: [
        'ext:notes.read',
        'ext:notes.save',
        ...Array.from({ length: 12 }, (_, i) => `ext:notes.mutate_${i + 1}`),
      ],
    })
    readOnlyConv1 = true
    const discoverInPlan = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { discover: true } },
      },
      { token: metaToken.token },
    )
    const discoverInPlanJson = (await discoverInPlan.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(discoverInPlanJson.result.isError, undefined)
    const discovered = JSON.parse(discoverInPlanJson.result.content[0]!.text) as Array<{ actionId: string }>
    assert.deepEqual(discovered.map((d) => d.actionId), ['ext:notes.read'])

    const metaMutateBlocked = await env.postMcp(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: MCP_META_TOOL_NAME, arguments: { actionId: 'ext:notes.save', input: {} } },
      },
      { token: metaToken.token },
    )
    const metaMutateBlockedJson = (await metaMutateBlocked.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(metaMutateBlockedJson.result.isError, true)
    assert.ok(metaMutateBlockedJson.result.content[0]!.text.includes('action_read_only_violation'))
    metaToken.dispose()
  } finally {
    await env.close()
  }
})
