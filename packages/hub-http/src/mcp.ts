/**
 * Standard Streamable HTTP MCP endpoint (`/api/mcp`): stateless JSON-RPC 2.0 adapter exposing
 * Helmx `ctx.action` and `core:*` actions as MCP tools (sixth-surface projection alongside
 * HTTP / CLI / Pi Tool / Workflow / Web).
 *
 * Security & protocol boundaries:
 * - `POST /api/mcp`: stateless JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`,
 *   `tools/list`, `tools/call`; unknown methods such as `server/discover` return `-32601`).
 * - `GET /api/mcp` (and other non-POST methods): `405 Method Not Allowed` with `Allow: POST`
 *   (prevents clients from hanging open an unsupported SSE stream).
 * - Origin & Bearer auth: enforced upfront in `hub.ts` (absent `Origin` allowed for CLI/agent
 *   direct connections; cross-origin browser `Origin` rejected with `403`; Bearer token required).
 * - Permanent exclusions: `visibility: 'ui' | 'internal'`, `credentials.*`, `core:auth.*`,
 *   `core:asks.answer`, `core:asks.cancel`, and `action: false` core ops NEVER enter MCP.
 * - Two-tier `tools/list` projection: `<= 12` permitted actions expose directly as named MCP tools
 *   (`exposeAsTool` `toolName` or `<plugin>_<action>`, `annotations: { readOnlyHint }`); `> 12`
 *   permitted actions keep up to 12 `exposeAsTool` actions direct (non-`core:` plugins first)
 *   alongside a single `helmx_action` meta-tool mirroring kernel `run_action`.
 * - Outbound redaction via `SecretStash` and existing 1 MiB JSON body size limits.
 */
import { createHash } from 'node:crypto'
import {
  BodyError,
  CORE_OPERATIONS,
  HelmxError,
  compareCodeUnit,
  safeResultText,
  stripBuiltinNamespace,
  type ActionManifest,
  type CoreOperationSpec,
  type JsonSchema,
} from '@helmx/protocol'
import {
  compactActionSignature,
  hubVersion,
  isPermanentlyForbiddenScopedAction,
} from '@helmx/kernel'
import {
  DEFAULT_MAX_BODY_BYTES,
  errorResponse,
  jsonOk,
  readJsonValue,
  type JsonRedactor,
} from './http-utils.js'
import {
  assertProcessRequestAuth,
  assertScopedProcessActionAllowed,
  isScopedProcessToken,
} from './process-auth.js'
import type { PluginRoutesTarget } from './plugin-routes.js'
import { routeNotFound, type RouteContext } from './route-context.js'

export const MCP_DIRECT_TOOL_LIMIT = 12
export const MCP_META_TOOL_NAME = 'helmx_action'
const MAX_META_DESCRIPTION_PLUGINS = 20

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26'
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])

const JSONRPC_PARSE_ERROR = -32700
const JSONRPC_INVALID_REQUEST = -32600
const JSONRPC_METHOD_NOT_FOUND = -32601
const JSONRPC_INVALID_PARAMS = -32602

const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

export type McpRoutesTarget = Pick<PluginRoutesTarget, 'plugins' | 'stash'>

type JsonRpcId = string | number | null

interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonSchema
  readonly annotations: {
    readonly readOnlyHint: boolean
  }
}

interface McpToolCallResult {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly isError?: true
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function jsonRpcResult(redactor: JsonRedactor | undefined, id: JsonRpcId, result: unknown): Response {
  return jsonOk(redactor, {
    jsonrpc: '2.0',
    id,
    result,
  })
}

function jsonRpcError(
  redactor: JsonRedactor | undefined,
  id: JsonRpcId,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonOk(
    redactor,
    {
      jsonrpc: '2.0',
      id,
      error: { code, message },
    },
    { status },
  )
}

function sanitizeMcpBaseToolName(manifest: ActionManifest): string {
  if (manifest.exposeAsTool && typeof manifest.toolName === 'string' && manifest.toolName.length > 0) {
    return manifest.toolName
  }
  const base = `${stripBuiltinNamespace(manifest.pluginId)}_${manifest.id}`
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64)
  return base.length > 0 ? base : `action_${shortActionHash(manifest.pluginId, manifest.id)}`
}

function shortActionHash(pluginId: string, actionId: string): string {
  return createHash('sha1').update(`${pluginId}.${actionId}`).digest('hex').slice(0, 6)
}

function buildDirectMcpToolMap(actions: readonly ActionManifest[]): Map<string, ActionManifest> {
  const counts = new Map<string, number>()
  const baseNames = actions.map((action) => {
    const base = sanitizeMcpBaseToolName(action)
    counts.set(base, (counts.get(base) ?? 0) + 1)
    return base
  })

  const map = new Map<string, ActionManifest>()
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!
    const base = baseNames[i]!
    const name =
      (counts.get(base) ?? 0) === 1
        ? base
        : `${base.slice(0, 57)}_${shortActionHash(action.pluginId, action.id)}`
    map.set(name, action)
  }
  return map
}

function normalizeMcpInputSchema(schema: JsonSchema): JsonSchema {
  if (isPlainRecord(schema) && schema['type'] === 'object') {
    return schema
  }
  return {
    type: 'object',
    properties: {},
    additionalProperties: true,
  }
}

const HELMX_ACTION_META_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    actionId: {
      type: 'string',
      description: 'Action ID in pluginId.actionId format (required unless discover: true)',
    },
    input: {
      type: 'object',
      description: 'Action input object',
    },
    describe: {
      type: 'boolean',
      description: 'Return full inputSchema and outputSchema without executing',
    },
    discover: {
      type: 'boolean',
      description: 'Discover permitted actions without executing',
    },
    pluginId: {
      type: 'string',
      description: 'Filter for discover: true (exact pluginId or namespace prefix ending with ":")',
    },
    query: {
      type: 'string',
      description: 'Case-insensitive substring filter for discover: true (matches actionId, toolName, or description)',
    },
  },
  additionalProperties: false,
}

function buildHelmxActionMetaTool(permitted: readonly ActionManifest[]): McpToolDescriptor {
  const counts = new Map<string, number>()
  for (const action of permitted) {
    counts.set(action.pluginId, (counts.get(action.pluginId) ?? 0) + 1)
  }
  const sortedPlugins = [...counts.entries()].sort(([a], [b]) => compareCodeUnit(a, b))
  const shown = sortedPlugins
    .slice(0, MAX_META_DESCRIPTION_PLUGINS)
    .map(([pluginId, count]) => `${pluginId} (${count})`)
  const remaining = sortedPlugins.length - shown.length
  const summarySuffix =
    shown.length > 0
      ? ` Permitted plugins (${permitted.length} actions): ${shown.join(', ')}${remaining > 0 ? `, +${remaining} more` : ''}.`
      : ''

  return {
    name: MCP_META_TOOL_NAME,
    description:
      'Discover, inspect, or invoke permitted Helmx core:* and plugin actions. ' +
      'Call { discover: true, pluginId?, query? } to list available actions and parameter summaries, ' +
      '{ actionId: "pluginId.actionId", describe: true } to inspect full input/output schemas, ' +
      `or { actionId: "pluginId.actionId", input: { ... } } to execute.${summarySuffix}`,
    inputSchema: HELMX_ACTION_META_INPUT_SCHEMA,
    annotations: {
      readOnlyHint: false,
    },
  }
}

/**
 * Pure mechanism-level MCP tool projection (zero plugin-ID special cases):
 * - When `permitted.length <= 12`, expose all permitted actions directly as named MCP tools;
 * - When `permitted.length > 12`, keep up to 12 `exposeAsTool`-marked actions direct
 *   (prioritizing non-`core:` plugin `exposeAsTool` actions first, then deterministic sort,
 *   sliced to `MCP_DIRECT_TOOL_LIMIT`), alongside `helmx_action` with a bounded permitted-plugin
 *   summary for on-demand discovery and invocation.
 */
function resolveMcpToolProjection(permitted: readonly ActionManifest[]): {
  directToolMap: Map<string, ActionManifest>
  includeMeta: boolean
} {
  if (permitted.length <= MCP_DIRECT_TOOL_LIMIT) {
    return {
      directToolMap: buildDirectMcpToolMap(permitted),
      includeMeta: false,
    }
  }
  const exposed = permitted.filter(
    (m) =>
      m.exposeAsTool === true &&
      typeof m.toolName === 'string' &&
      m.toolName.length > 0 &&
      m.toolName !== MCP_META_TOOL_NAME,
  )
  const directActions =
    exposed.length > 0
      ? [...exposed]
          .sort((a, b) => {
            const aCore = a.pluginId.startsWith('core:') ? 1 : 0
            const bCore = b.pluginId.startsWith('core:') ? 1 : 0
            if (aCore !== bCore) return aCore - bCore
            return compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`)
          })
          .slice(0, MCP_DIRECT_TOOL_LIMIT)
      : []
  return {
    directToolMap: buildDirectMcpToolMap(directActions),
    includeMeta: true,
  }
}

function isMcpActionIdempotent(
  manifest: ActionManifest,
  coreOp: CoreOperationSpec | undefined,
): boolean {
  return (
    manifest.idempotent === true ||
    (coreOp !== undefined &&
      (coreOp.http.method === 'GET' ||
        (coreOp.action !== false && coreOp.action.idempotent === true)))
  )
}

function isActionAllowedByLiveConversationGuard(
  ctx: RouteContext,
  kernel: Pick<McpRoutesTarget, 'plugins'>,
  manifest: ActionManifest,
  coreOp: CoreOperationSpec | undefined,
): boolean {
  if (ctx.authKind !== 'process') return true
  const conversationId = ctx.processScope?.conversationId
  if (conversationId === undefined) return true
  if (typeof kernel.plugins.assertConversationActionGuard !== 'function') return true
  try {
    kernel.plugins.assertConversationActionGuard({
      conversationId,
      pluginId: manifest.pluginId,
      actionId: manifest.id,
      idempotent: isMcpActionIdempotent(manifest, coreOp),
      surface: 'run_action',
    })
    return true
  } catch (err: unknown) {
    if (err instanceof HelmxError) return false
    throw err
  }
}

/**
 * Filter registered actions to those permitted for the current MCP caller:
 * permanently excludes `ui`/`internal`, `credentials.*`, `core:auth.*`, `core:asks.answer`,
 * `core:asks.cancel`, `action: false` ops, and `processAuth: 'forbid'` ops for process tokens;
 * intersects with `processScope.allowActions` for scoped `hxr~` tokens; and when
 * `applyConversationGuards` is true (default), enforces live `CONVERSATION_ACTION_GUARD_CAPABILITY_ID`
 * providers so dynamic read-only modes filter mutating actions without minting a new token.
 */
async function listPermittedMcpActions(
  ctx: RouteContext,
  kernel: Pick<McpRoutesTarget, 'plugins'>,
  options?: { applyConversationGuards?: boolean },
): Promise<ActionManifest[]> {
  const actions = await kernel.plugins.listActions()
  const scoped = ctx.authKind === 'process' && isScopedProcessToken(ctx.processScope)
  const allowSet = scoped ? new Set(ctx.processScope!.allowActions) : undefined
  const applyGuards = options?.applyConversationGuards !== false

  const permitted: ActionManifest[] = []
  for (const action of actions) {
    if (action.visibility !== 'public') continue
    if (isPermanentlyForbiddenScopedAction(action.pluginId, action.id)) continue
    const coreOp = CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`)
    if (coreOp !== undefined) {
      if (coreOp.action === false) continue
      if (ctx.authKind === 'process' && (coreOp.http.processAuth ?? 'allow') === 'forbid') continue
    }
    if (allowSet !== undefined && !allowSet.has(`${action.pluginId}.${action.id}`)) continue
    if (applyGuards && !isActionAllowedByLiveConversationGuard(ctx, kernel, action, coreOp)) continue
    permitted.push(action)
  }

  permitted.sort((a, b) => compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`))
  return permitted
}

function redactFnOf(kernel: Pick<McpRoutesTarget, 'stash'>): (text: string) => string {
  const stash = kernel.stash
  return stash !== undefined ? (text: string) => stash.redact(text) : (text: string) => text
}

function mcpTextError(redact: (text: string) => string, text: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text: redact(text) }],
    isError: true,
  }
}

async function invokePermittedMcpAction(
  ctx: RouteContext,
  kernel: McpRoutesTarget,
  manifest: ActionManifest,
  input: unknown,
): Promise<McpToolCallResult> {
  const redact = redactFnOf(kernel)
  const { pluginId, id: actionId } = manifest
  try {
    if (ctx.authKind === 'process') {
      assertScopedProcessActionAllowed(ctx, pluginId, actionId)
      const coreOp = CORE_OPERATION_BY_ACTION.get(`${pluginId}:${actionId}`)
      const policy = coreOp?.http.processAuth ?? 'allow'
      const effectiveIdempotent = isMcpActionIdempotent(manifest, coreOp)
      await assertProcessRequestAuth(ctx, policy, {
        pluginId,
        actionId,
        idempotent: effectiveIdempotent,
      })
      if (ctx.assertProcessAuth === undefined && ctx.processScope?.conversationId !== undefined) {
        kernel.plugins.assertConversationActionGuard?.({
          conversationId: ctx.processScope.conversationId,
          pluginId,
          actionId,
          idempotent: effectiveIdempotent,
          surface: 'run_action',
        })
      }
    }

    // Never trust caller-supplied conversationId over MCP: only a cryptographically verified
    // process token scope may bind a conversationId.
    const effectiveConversationId =
      ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined

    const result = await kernel.plugins.invokeAction(
      pluginId,
      actionId,
      input,
      {
        ...(effectiveConversationId !== undefined ? { conversationId: effectiveConversationId } : {}),
        signal: ctx.request.signal,
      },
      {
        surface: 'http',
        ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
        ...(ctx.authKind === 'process' && ctx.processScope?.principal !== undefined
          ? { callerPrincipal: ctx.processScope.principal }
          : {}),
      },
    )
    return {
      content: [{ type: 'text', text: safeResultText(result, redact) }],
    }
  } catch (error) {
    if (error instanceof HelmxError) {
      return mcpTextError(redact, `${error.code}: ${error.message}`)
    }
    const message = error instanceof Error ? error.message : String(error)
    return mcpTextError(redact, `action_failed: ${message}`)
  }
}

async function handleHelmxActionMetaTool(
  ctx: RouteContext,
  kernel: McpRoutesTarget,
  actions: {
    readonly discoverable: readonly ActionManifest[]
    readonly callable: readonly ActionManifest[]
  },
  args: Record<string, unknown>,
): Promise<McpToolCallResult> {
  const redact = redactFnOf(kernel)

  if (args['discover'] === true) {
    if (args['describe'] === true) {
      return mcpTextError(redact, 'helmx_action_failed: discover: true cannot be combined with describe: true')
    }
    if (args['actionId'] !== undefined) {
      return mcpTextError(redact, 'helmx_action_failed: discover: true cannot be combined with actionId')
    }
    if (args['input'] !== undefined) {
      return mcpTextError(redact, 'helmx_action_failed: discover: true cannot be combined with input')
    }
    const pluginFilter = args['pluginId']
    if (pluginFilter !== undefined && (typeof pluginFilter !== 'string' || pluginFilter.trim() === '')) {
      return mcpTextError(redact, 'helmx_action_failed: pluginId must be a non-empty string when provided')
    }
    const queryFilter = args['query']
    if (queryFilter !== undefined && (typeof queryFilter !== 'string' || queryFilter.trim() === '')) {
      return mcpTextError(redact, 'helmx_action_failed: query must be a non-empty string when provided')
    }

    const trimmedQuery = typeof queryFilter === 'string' ? queryFilter.trim().toLowerCase() : undefined
    const items = actions.discoverable
      .filter((manifest) => {
        if (typeof pluginFilter === 'string') {
          const matchesPlugin = pluginFilter.endsWith(':')
            ? manifest.pluginId.startsWith(pluginFilter)
            : manifest.pluginId === pluginFilter
          if (!matchesPlugin) return false
        }
        if (trimmedQuery !== undefined) {
          const qualified = `${manifest.pluginId}.${manifest.id}`.toLowerCase()
          const toolName = manifest.toolName?.toLowerCase() ?? ''
          const desc = manifest.description.toLowerCase()
          if (
            !qualified.includes(trimmedQuery) &&
            !toolName.includes(trimmedQuery) &&
            !desc.includes(trimmedQuery)
          ) {
            return false
          }
        }
        return true
      })
      .map((manifest) => ({
        actionId: `${manifest.pluginId}.${manifest.id}`,
        description: manifest.description,
        parameterSummary: compactActionSignature(manifest.inputSchema),
        ...(manifest.idempotent === true ? { idempotent: true as const } : {}),
        ...(manifest.toolName !== undefined ? { toolName: manifest.toolName } : {}),
      }))

    const serialized =
      items.length === 0 ? '[]' : `[\n${items.map((item) => JSON.stringify(item)).join(',\n')}\n]`
    return {
      content: [{ type: 'text', text: redact(serialized) }],
    }
  }

  if (args['pluginId'] !== undefined) {
    return mcpTextError(redact, 'helmx_action_failed: pluginId is only valid when discover: true')
  }
  if (args['query'] !== undefined) {
    return mcpTextError(redact, 'helmx_action_failed: query is only valid when discover: true')
  }

  const qualified = args['actionId']
  if (typeof qualified !== 'string' || qualified.trim().length === 0) {
    return mcpTextError(
      redact,
      'helmx_action_failed: missing actionId (expected pluginId.actionId, or pass discover: true to discover actions)',
    )
  }
  const dot = qualified.indexOf('.')
  if (dot <= 0 || dot === qualified.length - 1) {
    return mcpTextError(
      redact,
      `helmx_action_failed: invalid action ID (expected pluginId.actionId): ${qualified}`,
    )
  }
  const pluginId = qualified.slice(0, dot)
  const actionId = qualified.slice(dot + 1)

  const manifest = actions.callable.find((a) => a.pluginId === pluginId && a.id === actionId)
  if (manifest === undefined) {
    return mcpTextError(
      redact,
      `process_token_action_forbidden: action ${pluginId}.${actionId} is not permitted or not available over MCP`,
    )
  }

  if (args['describe'] === true) {
    return {
      content: [{ type: 'text', text: redact(JSON.stringify(manifest, null, 2)) }],
    }
  }

  const actionInput = args['input'] ?? {}
  if (!isPlainRecord(actionInput)) {
    return mcpTextError(redact, 'helmx_action_failed: input must be a JSON object')
  }
  return invokePermittedMcpAction(ctx, kernel, manifest, actionInput)
}

export async function handleMcpDomain(
  ctx: RouteContext,
  kernel: McpRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  if (ctx.segments.length !== 1) {
    return routeNotFound(redactor)
  }
  if (ctx.method !== 'POST') {
    const res = errorResponse(
      redactor,
      405,
      'method_not_allowed',
      `method not allowed on /api/mcp: ${ctx.method} (use POST)`,
    )
    res.headers.set('allow', 'POST')
    return res
  }

  let rawBody: unknown
  try {
    rawBody = await readJsonValue(ctx.request, DEFAULT_MAX_BODY_BYTES)
  } catch (error) {
    if (error instanceof BodyError) {
      if (error.status === 413) {
        return errorResponse(redactor, 413, error.code, error.message)
      }
      return jsonRpcError(redactor, null, JSONRPC_PARSE_ERROR, `Parse error: ${error.message}`, 400)
    }
    throw error
  }

  if (!isPlainRecord(rawBody) || rawBody['jsonrpc'] !== '2.0' || typeof rawBody['method'] !== 'string' || rawBody['method'].length === 0) {
    return jsonRpcError(redactor, null, JSONRPC_INVALID_REQUEST, 'Invalid Request: expected JSON-RPC 2.0 object with method', 400)
  }

  const hasId = Object.hasOwn(rawBody, 'id') && rawBody['id'] !== undefined
  const rawId = rawBody['id']
  if (hasId && typeof rawId !== 'string' && typeof rawId !== 'number' && rawId !== null) {
    return jsonRpcError(redactor, null, JSONRPC_INVALID_REQUEST, 'Invalid Request: id must be string, number, or null', 400)
  }
  const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null
  const method = rawBody['method']
  const params = rawBody['params']

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    if (!hasId) {
      return new Response(null, { status: 202 })
    }
    return jsonRpcResult(redactor, id, {})
  }

  if (method === 'initialize') {
    const requestedVersion =
      isPlainRecord(params) && typeof params['protocolVersion'] === 'string'
        ? params['protocolVersion']
        : undefined
    const protocolVersion =
      requestedVersion !== undefined && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION
    return jsonRpcResult(redactor, id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: 'helmx',
        version: hubVersion(),
      },
    })
  }

  if (method === 'ping') {
    return jsonRpcResult(redactor, id, {})
  }

  if (method === 'tools/list') {
    const permitted = await listPermittedMcpActions(ctx, kernel)
    const { directToolMap, includeMeta } = resolveMcpToolProjection(permitted)
    const tools: McpToolDescriptor[] = []
    for (const [name, manifest] of directToolMap) {
      tools.push({
        name,
        description: manifest.description,
        inputSchema: normalizeMcpInputSchema(manifest.inputSchema),
        annotations: {
          readOnlyHint: manifest.idempotent === true,
        },
      })
    }
    if (includeMeta) {
      tools.push(buildHelmxActionMetaTool(permitted))
    }
    return jsonRpcResult(redactor, id, { tools })
  }

  if (method === 'tools/call') {
    if (!isPlainRecord(params) || typeof params['name'] !== 'string' || params['name'].length === 0) {
      return jsonRpcError(redactor, id, JSONRPC_INVALID_PARAMS, 'Invalid params: tools/call requires { name: string, arguments?: object }')
    }
    const rawArgs = params['arguments']
    if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
      return jsonRpcError(redactor, id, JSONRPC_INVALID_PARAMS, 'Invalid params: arguments must be a JSON object')
    }
    const args = (rawArgs as Record<string, unknown> | undefined) ?? {}
    const toolName = params['name']
    const staticPermitted = await listPermittedMcpActions(ctx, kernel, { applyConversationGuards: false })
    const livePermitted = staticPermitted.filter((action) =>
      isActionAllowedByLiveConversationGuard(
        ctx,
        kernel,
        action,
        CORE_OPERATION_BY_ACTION.get(`${action.pluginId}:${action.id}`),
      ),
    )
    const liveProjection = resolveMcpToolProjection(livePermitted)
    const staticProjection = resolveMcpToolProjection(staticPermitted)

    if ((liveProjection.includeMeta || staticProjection.includeMeta) && toolName === MCP_META_TOOL_NAME) {
      const callResult = await handleHelmxActionMetaTool(
        ctx,
        kernel,
        { discoverable: livePermitted, callable: staticPermitted },
        args,
      )
      return jsonRpcResult(redactor, id, callResult)
    }

    const manifest = liveProjection.directToolMap.get(toolName) ?? staticProjection.directToolMap.get(toolName)
    if (manifest === undefined) {
      return jsonRpcError(redactor, id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`)
    }
    const callResult = await invokePermittedMcpAction(ctx, kernel, manifest, args)
    return jsonRpcResult(redactor, id, callResult)
  }

  if (!hasId) {
    return new Response(null, { status: 202 })
  }
  return jsonRpcError(redactor, id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`)
}
