/**
 * Streamable HTTP MCP endpoint (`/api/mcp`): stateless JSON-RPC 2.0 adapter exposing
 * permitted Helmx `ctx.action` and `core:*` actions as MCP tools (two-tier projection).
 */
import {
  errorMessageOf,
  BodyError,
  compareCodeUnit,
  HelmxError,
  assertBoundedPresentationMeta,
  MCP_PRESENTATION_META_KEY,
  MCP_DIRECT_TOOL_LIMIT,
  MCP_META_TOOL_NAME,
  resolveMcpToolProjection,
  safeResultText,
  type ActionManifest,
  type JsonSchema,
} from '@helmx/protocol'
import { compactActionSignature, hubVersion, isPermanentlyForbiddenScopedAction } from '@helmx/kernel'
import { CORE_OPERATION_BY_ACTION } from './core-operation-router.js'
import { DEFAULT_MAX_BODY_BYTES, errorResponse, jsonOk, readJsonValue, routeNotFound, type JsonRedactor, type RouteContext } from './http-utils.js'
import { canDiscoverAction, invokeHttpAction, processActionMeta, type PluginRoutesTarget } from './plugin-routes.js'
import { assertProcessRequestAuth, assertScopedProcessActionAllowed, checkConversationGuard, isScopedProcessToken } from './process-auth.js'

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
type McpResult = { readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>; readonly isError?: true; readonly _meta?: Record<string, unknown> }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const redactFn = (k: Pick<McpRoutesTarget, 'stash'>) => (k.stash ? (t: string) => k.stash!.redact(t) : (t: string) => t)
const mcpErr = (redact: (t: string) => string, text: string): McpResult => ({ content: [{ type: 'text', text: redact(text) }], isError: true })
const rpcOk = (r: JsonRedactor | undefined, id: JsonRpcId, result: unknown) => jsonOk(r, { jsonrpc: '2.0', id, result })
const rpcErr = (r: JsonRedactor | undefined, id: JsonRpcId, code: number, message: string, status = 200) =>
  jsonOk(r, { jsonrpc: '2.0', id, error: { code, message } }, { status })

/** Discovery hides writes blocked by a live guard. Execution still resolves their
 * static names and rechecks the guard to return the actual denial to the caller. */
async function permittedActions(ctx: RouteContext, kernel: McpRoutesTarget, forCall: boolean) {
  const allowSet = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope) ? new Set(ctx.processScope.allowActions) : undefined
  const callable = (await kernel.plugins.listActions()).filter(({ pluginId, id, visibility }) => {
    if (visibility !== 'public' || isPermanentlyForbiddenScopedAction(pluginId, id)) return false
    const op = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${id}`)
    if (op?.action === false || (ctx.authKind === 'process' && op?.http.processAuth === 'forbid')) return false
    return !allowSet || allowSet.has(`${pluginId}.${id}`)
  })
  const compare = (a: ActionManifest, b: ActionManifest) => compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`)
  // Preserve the order in which each surface consults the live guard.
  if (forCall) callable.sort(compare)
  const discoverable = callable.filter(action => canDiscoverAction(ctx, kernel, action))
  if (!forCall) discoverable.sort(compare)
  return { discoverable, callable }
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
      const action = processActionMeta(m)
      await assertProcessRequestAuth(ctx, op?.http.processAuth ?? 'allow', action)
      if (!ctx.assertProcessAuth) checkConversationGuard(ctx, kernel, action)
    }
    const projection = m.presentationMetaSchema && kernel.plugins.getActionPresentation(pluginId, actionId)
    const res = await invokeHttpAction(ctx, kernel.plugins, pluginId, actionId, input, undefined, undefined, undefined, m.contract)
    const raw = projection?.sharePresentationMetaWithMcp ? projection.projectPresentationMeta(input, res) : undefined
    const content = [{ type: 'text' as const, text: safeResultText(res, redact) }]
    if (raw === undefined) return { content }
    const details = assertBoundedPresentationMeta(raw, { redact, schema: projection?.presentationMetaSchema })
    return { content, _meta: { [MCP_PRESENTATION_META_KEY]: { actionId: `${pluginId}.${actionId}`, details } } }
  } catch (err) {
    return err instanceof HelmxError
      ? mcpErr(redact, `${err.code}: ${err.message}`)
      : mcpErr(redact, `action_failed: ${errorMessageOf(err)}`)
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
  const candidates = args['describe'] === true ? actions.discoverable : actions.callable
  const manifest = candidates.find((a) => a.pluginId === pluginId && a.id === actionId)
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
    const { discoverable: permitted } = await permittedActions(ctx, kernel, false)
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
    const actions = await permittedActions(ctx, kernel, true)
    const liveProj = resolveMcpToolProjection(actions.discoverable)
    const staticProj = resolveMcpToolProjection(actions.callable)
    if ((liveProj.includeMeta || staticProj.includeMeta) && toolName === MCP_META_TOOL_NAME) {
      return rpcOk(redactor, id, await handleMetaTool(ctx, kernel, actions, args))
    }
    const manifest = liveProj.directToolMap.get(toolName) ?? staticProj.directToolMap.get(toolName)
    if (!manifest) return rpcErr(redactor, id, -32602, `Unknown tool: ${toolName}`)
    return rpcOk(redactor, id, await invokeMcpAction(ctx, kernel, manifest, args))
  }
  return hasId ? rpcErr(redactor, id, -32601, `Method not found: ${method}`) : new Response(null, { status: 202 })
}
