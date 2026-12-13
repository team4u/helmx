/**
 * Generic external-agent context injection capability & MCP tool projection single source of truth.
 *
 * Browser-safe: zero Node built-in, zero TypeBox, and zero `@earendil-works/pi-*` dependencies.
 * Exported jointly by `@helmx/protocol` and `@helmx/protocol/browser`.
 */
import type { ConversationSummary } from './conversation.js'
import { isCoreNamespace, stripBuiltinNamespace } from './namespace.js'
import type { ActionManifest } from './plugin-contract-types.js'
import { compareCodeUnit } from './utils.js'

/** Capability ID registered via `ctx.provide(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, provider)` for external-agent prompt/context contributions. */
export const HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID = 'helmx.external-agent-context' as const

/** Maximum number of actions exposed directly as individual MCP tools before folding into the meta-tool. */
export const MCP_DIRECT_TOOL_LIMIT = 12

/** Name of the MCP meta-tool mirroring kernel `run_action` when permitted actions exceed `MCP_DIRECT_TOOL_LIMIT`. */
export const MCP_META_TOOL_NAME = 'helmx_action'

/** Resolved MCP invocation path for a Helmx action (`pluginId.actionId`). */
export type ExternalAgentMcpActionTool =
  | { readonly kind: 'direct'; readonly toolName: string }
  | { readonly kind: 'meta'; readonly metaToolName: string; readonly actionId: string }

/** MCP connection status and action-to-tool resolver passed to external-agent context providers. */
export interface ExternalAgentContextMcpInfo {
  readonly connected: boolean
  resolveActionTool(actionKey: string): ExternalAgentMcpActionTool | undefined
}

/** Input passed to `ExternalAgentContextCapability.buildContext`. */
export interface ExternalAgentContextInput {
  readonly conversation: ConversationSummary
  readonly nodeId: string
  readonly cwd: string
  readonly isTopLevel: boolean
  readonly readOnly: boolean
  readonly mcp: ExternalAgentContextMcpInfo
  readonly signal?: AbortSignal
}

/** Single context block contributed to an external agent session or turn. */
export interface ExternalAgentContextContribution {
  readonly id: string
  readonly scope: 'session_open' | 'turn_constraint'
  readonly priority?: number
  readonly coversReadOnly?: boolean
  readonly text: string
}

/** Capability implemented by plugins providing context blocks for external agents (`ctx.provide(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, capability)`). */
export interface ExternalAgentContextCapability {
  buildContext(
    input: ExternalAgentContextInput,
  ): Promise<readonly ExternalAgentContextContribution[]> | readonly ExternalAgentContextContribution[]
}

/** Minimal action manifest slice needed to compute deterministic MCP tool projection. */
export type McpProjectableAction = Pick<ActionManifest, 'pluginId' | 'id' | 'exposeAsTool' | 'toolName'>

/**
 * Deterministic 6-hex-char FNV-1a (32-bit) hash of `pluginId.actionId`.
 * Pure JS so MCP tool projection stays browser-safe across all runtimes.
 */
function shortActionHash(pluginId: string, actionId: string): string {
  const input = `${pluginId}.${actionId}`
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

/** Compute the base MCP tool name for a permitted action prior to collision disambiguation. */
export function sanitizeMcpBaseToolName(manifest: McpProjectableAction): string {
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

/** Build the direct MCP tool name -> action map with deterministic hash disambiguation on base-name collisions. */
export function buildDirectMcpToolMap<T extends McpProjectableAction>(actions: readonly T[]): Map<string, T> {
  const counts = new Map<string, number>()
  const baseNames = actions.map((action) => {
    const base = sanitizeMcpBaseToolName(action)
    counts.set(base, (counts.get(base) ?? 0) + 1)
    return base
  })

  const map = new Map<string, T>()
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

/**
 * Pure mechanism-level MCP tool projection (zero plugin-ID special cases):
 * - When `permitted.length <= 12`, expose all permitted actions directly as named MCP tools;
 * - When `permitted.length > 12`, keep up to 12 `exposeAsTool`-marked actions direct
 *   (prioritizing non-`core:` plugin `exposeAsTool` actions first, then deterministic sort,
 *   sliced to `MCP_DIRECT_TOOL_LIMIT`), alongside `helmx_action` for on-demand discovery and invocation.
 */
export function resolveMcpToolProjection<T extends McpProjectableAction>(
  permitted: readonly T[],
): {
  directToolMap: Map<string, T>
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
            const aCore = isCoreNamespace(a.pluginId) ? 1 : 0
            const bCore = isCoreNamespace(b.pluginId) ? 1 : 0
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

/**
 * Create an `ExternalAgentContextMcpInfo` backed by the single-source-of-truth MCP tool projection.
 * - When `connected === false`, `resolveActionTool` always returns `undefined`.
 * - When `connected === true`, resolves direct MCP tools first and falls back to `helmx_action`
 *   for remaining permitted actions when meta projection is active.
 */
export function createExternalMcpActionToolResolver(
  permitted: readonly McpProjectableAction[],
  connected: boolean,
): ExternalAgentContextMcpInfo {
  if (!connected) {
    return {
      connected: false,
      resolveActionTool: () => undefined,
    }
  }

  const { directToolMap, includeMeta } = resolveMcpToolProjection(permitted)
  const directByActionKey = new Map<string, string>()
  for (const [toolName, manifest] of directToolMap) {
    directByActionKey.set(`${manifest.pluginId}.${manifest.id}`, toolName)
  }
  const permittedKeys = includeMeta
    ? new Set(permitted.map((manifest) => `${manifest.pluginId}.${manifest.id}`))
    : undefined

  return {
    connected: true,
    resolveActionTool(actionKey: string): ExternalAgentMcpActionTool | undefined {
      const directToolName = directByActionKey.get(actionKey)
      if (directToolName !== undefined) {
        return { kind: 'direct', toolName: directToolName }
      }
      if (permittedKeys !== undefined && permittedKeys.has(actionKey)) {
        return { kind: 'meta', metaToolName: MCP_META_TOOL_NAME, actionId: actionKey }
      }
      return undefined
    },
  }
}
