/**
 * Streamable HTTP MCP endpoint (`/api/mcp`): stateless JSON-RPC 2.0 adapter exposing
 * permitted Helmx `ctx.action` and `core:*` actions as MCP tools (two-tier projection).
 */
import {
  BodyError,
  compareCodeUnit,
  HelmxError,
  MCP_DIRECT_TOOL_LIMIT,
  MCP_META_TOOL_NAME,
  resolveMcpToolProjection,
  safeResultText,
  type ActionManifest,
  type CoreOperationSpec,
  type JsonSchema,
} from '@helmx/protocol'
import { compactActionSignature, hubVersion, isPermanentlyForbiddenScopedAction } from '@helmx/kernel'
import { CORE_OPERATION_BY_ACTION } from './core-operation-router.js'
import { DEFAULT_MAX_BODY_BYTES, errorResponse, jsonOk, readJsonValue, routeNotFound, type JsonRedactor, type RouteContext } from './http-utils.js'
import type { PluginRoutesTarget } from './plugin-routes.js'
import { assertProcessRequestAuth, assertScopedProcessActionAllowed, isScopedProcessToken } from './process-auth.js'

export { MCP_DIRECT_TOOL_LIMIT, MCP_META_TOOL_NAME }
export type McpRoutesTarget = Pick<PluginRoutesTarget, 'plugins' | 'stash'>

const MAX_META_DESCRIPTION_PLUGINS = 20
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26'
const SUPPORTED_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])
const HELMX_ACTION_META_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    actionId: { type: 'string', description: 'Action ID in pluginId.actionId format (required unless discover: true)' },
    input: { type: 'object', description: 'Action input object' },
    describe: { type: 'boolean', description: 'Return full inputSchema and outputSchema without executing' },
    discover: { type: 'boolean', description: 'Discover permitted actions without executing' },
    pluginId: { type: 'string', description: 'Filter for discover: true (exact pluginId or namespace prefix ending with ":")' },
    query: { type: 'string', description: 'Case-insensitive substring filter for discover: true (matches actionId, toolName, or description)' },
  },
  additionalProperties: false,
}

type JsonRpcId = string | number | null
type McpResult = { readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>; readonly isError?: true }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const redactFn = (k: Pick<McpRoutesTarget, 'stash'>) => (k.stash ? (t: string) => k.stash!.redact(t) : (t: string) => t)
const mcpErr = (redact: (t: string) => string, text: string): McpResult => ({ content: [{ type: 'text', text: redact(text) }], isError: true })
const rpcOk = (r: JsonRedactor | undefined, id: JsonRpcId, result: unknown) => jsonOk(r, { jsonrpc: '2.0', id, result })
const rpcErr = (r: JsonRedactor | undefined, id: JsonRpcId, code: number, message: string, status = 200) =>
  jsonOk(r, { jsonrpc: '2.0', id, error: { code, message } }, { status })

const isIdempotent = (m: ActionManifest, op: CoreOperationSpec | undefined) =>
  m.idempotent === true || (op !== undefined && (op.http.method === 'GET' || (op.action !== false && op.action.idempotent === true)))

function allowedByLiveGuard(ctx: RouteContext, kernel: Pick<McpRoutesTarget, 'plugins'>, m: ActionManifest, op: CoreOperationSpec | undefined): boolean {
  const convId = ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined
  if (convId === undefined || typeof kernel.plugins.assertConversationActionGuard !== 'function') return true
  try {
    kernel.plugins.assertConversationActionGuard({ conversationId: convId, pluginId: m.pluginId, actionId: m.id, idempotent: isIdempotent(m, op), surface: 'run_action' })
    return true
  } catch (err) { if (err instanceof HelmxError) return false; throw err }
}

async function listPermitted(ctx: RouteContext, kernel: Pick<McpRoutesTarget, 'plugins'>, applyGuards = true): Promise<ActionManifest[]> {
  const allowSet = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope) ? new Set(ctx.processScope.allowActions) : undefined
  return (await kernel.plugins.listActions())
    .filter((a) => {
      if (a.visibility !== 'public' || isPermanentlyForbiddenScopedAction(a.pluginId, a.id)) return false
      const op = CORE_OPERATION_BY_ACTION.get(`${a.pluginId}:${a.id}`)
      if (op && (op.action === false || (ctx.authKind === 'process' && (op.http.processAuth ?? 'allow') === 'forbid'))) return false
      if (allowSet && !allowSet.has(`${a.pluginId}.${a.id}`)) return false
      return !applyGuards || allowedByLiveGuard(ctx, kernel, a, op)
    })
    .sort((a, b) => compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`))
}

function buildMetaTool(permitted: readonly ActionManifest[]) {
  const counts = new Map<string, number>()
  for (const a of permitted) counts.set(a.pluginId, (counts.get(a.pluginId) ?? 0) + 1)
  const sorted = [...counts.entries()].sort(([a], [b]) => compareCodeUnit(a, b))
  const shown = sorted.slice(0, MAX_META_DESCRIPTION_PLUGINS).map(([id, n]) => `${id} (${n})`)
  const rem = sorted.length - shown.length
  const suffix = shown.length > 0 ? ` Permitted plugins (${permitted.length} actions): ${shown.join(', ')}${rem > 0 ? `, +${rem} more` : ''}.` : ''
  return {
    name: MCP_META_TOOL_NAME,
    description:
      'Discover, inspect, or invoke permitted Helmx core:* and plugin actions. ' +
      'Call { discover: true, pluginId?, query? } to list available actions and parameter summaries, ' +
      '{ actionId: "pluginId.actionId", describe: true } to inspect full input/output schemas and field constraints before calling an unfamiliar or mutating action, ' +
      `or { actionId: "pluginId.actionId", input: { ... } } to execute.${suffix}`,
    inputSchema: HELMX_ACTION_META_INPUT_SCHEMA,
    annotations: { readOnlyHint: false },
  }
}

async function invokeMcpAction(ctx: RouteContext, kernel: McpRoutesTarget, m: ActionManifest, input: unknown): Promise<McpResult> {
  const redact = redactFn(kernel)
  const { pluginId, id: actionId } = m
  try {
    if (ctx.authKind === 'process') {
      assertScopedProcessActionAllowed(ctx, pluginId, actionId)
      const op = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
      const idempotent = isIdempotent(m, op)
      await assertProcessRequestAuth(ctx, op?.http.processAuth ?? 'allow', { pluginId, actionId, idempotent })
      if (!ctx.assertProcessAuth && ctx.processScope?.conversationId !== undefined) {
        kernel.plugins.assertConversationActionGuard?.({ conversationId: ctx.processScope.conversationId, pluginId, actionId, idempotent, surface: 'run_action' })
      }
    }
    const convId = ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined
    const res = await kernel.plugins.invokeAction(
      pluginId, actionId, input,
      { ...(convId !== undefined ? { conversationId: convId } : {}), signal: ctx.request.signal },
      {
        surface: 'http',
        ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
        ...(ctx.authKind === 'process' && ctx.processScope?.principal !== undefined ? { callerPrincipal: ctx.processScope.principal } : {}),
      },
    )
    return { content: [{ type: 'text', text: safeResultText(res, redact) }] }
  } catch (err) {
    return err instanceof HelmxError
      ? mcpErr(redact, `${err.code}: ${err.message}`)
      : mcpErr(redact, `action_failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleMetaTool(
  ctx: RouteContext,
  kernel: McpRoutesTarget,
  actions: { readonly discoverable: readonly ActionManifest[]; readonly callable: readonly ActionManifest[] },
  args: Record<string, unknown>,
): Promise<McpResult> {
  const redact = redactFn(kernel)
  if (args['discover'] === true) {
    if (args['describe'] === true) return mcpErr(redact, 'helmx_action_failed: discover: true cannot be combined with describe: true')
    if (args['actionId'] !== undefined) return mcpErr(redact, 'helmx_action_failed: discover: true cannot be combined with actionId')
    if (args['input'] !== undefined) return mcpErr(redact, 'helmx_action_failed: discover: true cannot be combined with input')
    const pf = args['pluginId'], qf = args['query']
    if (pf !== undefined && (typeof pf !== 'string' || !pf.trim())) return mcpErr(redact, 'helmx_action_failed: pluginId must be a non-empty string when provided')
    if (qf !== undefined && (typeof qf !== 'string' || !qf.trim())) return mcpErr(redact, 'helmx_action_failed: query must be a non-empty string when provided')
    const q = typeof qf === 'string' ? qf.trim().toLowerCase() : undefined
    const items = actions.discoverable
      .filter((m) =>
        (typeof pf !== 'string' || (pf.endsWith(':') ? m.pluginId.startsWith(pf) : m.pluginId === pf)) &&
        (!q || `${m.pluginId}.${m.id}`.toLowerCase().includes(q) || (m.toolName?.toLowerCase() ?? '').includes(q) || m.description.toLowerCase().includes(q)))
      .map((m) => ({
        actionId: `${m.pluginId}.${m.id}`, description: m.description, parameterSummary: compactActionSignature(m.inputSchema),
        ...(m.idempotent === true ? { idempotent: true as const } : {}),
        ...(m.toolName !== undefined ? { toolName: m.toolName } : {}),
      }))
    return { content: [{ type: 'text', text: redact(items.length === 0 ? '[]' : `[\n${items.map((i) => JSON.stringify(i)).join(',\n')}\n]`) }] }
  }
  if (args['pluginId'] !== undefined) return mcpErr(redact, 'helmx_action_failed: pluginId is only valid when discover: true')
  if (args['query'] !== undefined) return mcpErr(redact, 'helmx_action_failed: query is only valid when discover: true')
  const qualified = args['actionId']
  if (typeof qualified !== 'string' || !qualified.trim()) {
    return mcpErr(redact, 'helmx_action_failed: missing actionId (expected pluginId.actionId, or pass discover: true to discover actions)')
  }
  const dot = qualified.indexOf('.')
  if (dot <= 0 || dot === qualified.length - 1) return mcpErr(redact, `helmx_action_failed: invalid action ID (expected pluginId.actionId): ${qualified}`)
  const [pluginId, actionId] = [qualified.slice(0, dot), qualified.slice(dot + 1)]
  const manifest = actions.callable.find((a) => a.pluginId === pluginId && a.id === actionId)
  if (!manifest) return mcpErr(redact, `process_token_action_forbidden: action ${pluginId}.${actionId} is not permitted or not available over MCP`)
  if (args['describe'] === true) return { content: [{ type: 'text', text: redact(JSON.stringify(manifest, null, 2)) }] }
  const actionInput = args['input'] ?? {}
  if (!isRecord(actionInput)) return mcpErr(redact, 'helmx_action_failed: input must be a JSON object')
  return invokeMcpAction(ctx, kernel, manifest, actionInput)
}

export async function handleMcpDomain(ctx: RouteContext, kernel: McpRoutesTarget, redactor: JsonRedactor | undefined): Promise<Response> {
  if (ctx.segments.length !== 1) return routeNotFound(redactor)
  if (ctx.method !== 'POST') {
    const res = errorResponse(redactor, 405, 'method_not_allowed', `method not allowed on /api/mcp: ${ctx.method} (use POST)`)
    res.headers.set('allow', 'POST')
    return res
  }
  let rawBody: unknown
  try { rawBody = await readJsonValue(ctx.request, DEFAULT_MAX_BODY_BYTES) } catch (err) {
    if (err instanceof BodyError) return err.status === 413 ? errorResponse(redactor, 413, err.code, err.message) : rpcErr(redactor, null, -32700, `Parse error: ${err.message}`, 400)
    throw err
  }
  if (!isRecord(rawBody) || rawBody['jsonrpc'] !== '2.0' || typeof rawBody['method'] !== 'string' || !rawBody['method']) {
    return rpcErr(redactor, null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with method', 400)
  }
  const hasId = Object.hasOwn(rawBody, 'id') && rawBody['id'] !== undefined
  const rawId = rawBody['id']
  if (hasId && typeof rawId !== 'string' && typeof rawId !== 'number' && rawId !== null) {
    return rpcErr(redactor, null, -32600, 'Invalid Request: id must be string, number, or null', 400)
  }
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null
  const { method, params } = rawBody as { method: string; params: unknown }

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return hasId ? rpcOk(redactor, id, {}) : new Response(null, { status: 202 })
  }
  if (method === 'initialize') {
    const req = isRecord(params) && typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : undefined
    return rpcOk(redactor, id, {
      protocolVersion: req && SUPPORTED_VERSIONS.has(req) ? req : DEFAULT_MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'helmx', version: hubVersion() },
    })
  }
  if (method === 'ping') return rpcOk(redactor, id, {})
  if (method === 'tools/list') {
    const permitted = await listPermitted(ctx, kernel)
    const { directToolMap, includeMeta } = resolveMcpToolProjection(permitted)
    const tools = [...directToolMap.entries()].map(([name, m]) => ({
      name,
      description: m.description,
      inputSchema: isRecord(m.inputSchema) && m.inputSchema['type'] === 'object' ? m.inputSchema : { type: 'object', properties: {}, additionalProperties: true },
      annotations: { readOnlyHint: m.idempotent === true },
    }))
    if (includeMeta) tools.push(buildMetaTool(permitted))
    return rpcOk(redactor, id, { tools })
  }
  if (method === 'tools/call') {
    if (!isRecord(params) || typeof params['name'] !== 'string' || !params['name']) {
      return rpcErr(redactor, id, -32602, 'Invalid params: tools/call requires { name: string, arguments?: object }')
    }
    if (params['arguments'] !== undefined && !isRecord(params['arguments'])) {
      return rpcErr(redactor, id, -32602, 'Invalid params: arguments must be a JSON object')
    }
    const args = (params['arguments'] as Record<string, unknown> | undefined) ?? {}
    const toolName = params['name']
    const staticPerm = await listPermitted(ctx, kernel, false)
    const livePerm = staticPerm.filter((a) => allowedByLiveGuard(ctx, kernel, a, CORE_OPERATION_BY_ACTION.get(`${a.pluginId}:${a.id}`)))
    const [liveProj, staticProj] = [resolveMcpToolProjection(livePerm), resolveMcpToolProjection(staticPerm)]
    if ((liveProj.includeMeta || staticProj.includeMeta) && toolName === MCP_META_TOOL_NAME) {
      return rpcOk(redactor, id, await handleMetaTool(ctx, kernel, { discoverable: livePerm, callable: staticPerm }, args))
    }
    const manifest = liveProj.directToolMap.get(toolName) ?? staticProj.directToolMap.get(toolName)
    if (!manifest) return rpcErr(redactor, id, -32602, `Unknown tool: ${toolName}`)
    return rpcOk(redactor, id, await invokeMcpAction(ctx, kernel, manifest, args))
  }
  return hasId ? rpcErr(redactor, id, -32601, `Method not found: ${method}`) : new Response(null, { status: 202 })
}
