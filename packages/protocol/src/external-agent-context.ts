/** External-agent context injection capability and deterministic MCP tool projection (browser-safe). */
import type { ConversationSummary } from './conversation.js'
import { isCoreNamespace, stripBuiltinNamespace } from './namespace.js'
import type { ActionManifest } from './plugin-contract-types.js'
import { compareCodeUnit } from './utils.js'

export const HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID = 'helmx.external-agent-context' as const
export const MCP_DIRECT_TOOL_LIMIT = 12
export const MCP_META_TOOL_NAME = 'helmx_action'
export const MCP_PRESENTATION_META_KEY = 'helmx/presentation'

export type ExternalAgentMcpActionTool =
  | { readonly kind: 'direct'; readonly toolName: string }
  | { readonly kind: 'meta'; readonly metaToolName: string; readonly actionId: string }

export interface ExternalAgentContextMcpInfo {
  readonly connected: boolean
  resolveActionTool(actionKey: string): ExternalAgentMcpActionTool | undefined
}

export interface ExternalAgentContextInput {
  readonly conversation: ConversationSummary
  readonly nodeId: string
  readonly cwd: string
  readonly isTopLevel: boolean
  readonly readOnly: boolean
  readonly mcp: ExternalAgentContextMcpInfo
  readonly signal?: AbortSignal
}

export interface ExternalAgentContextContribution {
  readonly id: string
  readonly scope: 'session_open' | 'turn_constraint'
  readonly priority?: number
  readonly coversReadOnly?: boolean
  readonly text: string
}

export interface ExternalAgentContextCapability {
  buildContext(input: ExternalAgentContextInput): Promise<readonly ExternalAgentContextContribution[]> | readonly ExternalAgentContextContribution[]
}

export type McpProjectableAction = Pick<ActionManifest, 'pluginId' | 'id' | 'exposeAsTool' | 'toolName'>

function shortActionHash(pluginId: string, actionId: string): string {
  const input = `${pluginId}.${actionId}`
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

export function sanitizeMcpBaseToolName(manifest: McpProjectableAction): string {
  if (manifest.exposeAsTool && typeof manifest.toolName === 'string' && manifest.toolName.length > 0) return manifest.toolName
  const base = `${stripBuiltinNamespace(manifest.pluginId)}_${manifest.id}`
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64)
  return base.length > 0 ? base : `action_${shortActionHash(manifest.pluginId, manifest.id)}`
}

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
    const name = (counts.get(base) ?? 0) === 1 ? base : `${base.slice(0, 57)}_${shortActionHash(action.pluginId, action.id)}`
    map.set(name, action)
  }
  return map
}

export function resolveMcpToolProjection<T extends McpProjectableAction>(
  permitted: readonly T[],
): { directToolMap: Map<string, T>; includeMeta: boolean } {
  if (permitted.length <= MCP_DIRECT_TOOL_LIMIT) {
    return { directToolMap: buildDirectMcpToolMap(permitted), includeMeta: false }
  }
  const exposed = permitted.filter(
    (m) => m.exposeAsTool === true && typeof m.toolName === 'string' && m.toolName.length > 0 && m.toolName !== MCP_META_TOOL_NAME,
  )
  const directActions = exposed.length > 0
    ? [...exposed]
        .sort((a, b) => {
          const diff = (isCoreNamespace(a.pluginId) ? 1 : 0) - (isCoreNamespace(b.pluginId) ? 1 : 0)
          return diff !== 0 ? diff : compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`)
        })
        .slice(0, MCP_DIRECT_TOOL_LIMIT)
    : []
  return { directToolMap: buildDirectMcpToolMap(directActions), includeMeta: true }
}

export function createExternalMcpActionToolResolver(
  permitted: readonly McpProjectableAction[],
  connected: boolean,
): ExternalAgentContextMcpInfo {
  if (!connected) return { connected: false, resolveActionTool: () => undefined }
  const { directToolMap, includeMeta } = resolveMcpToolProjection(permitted)
  const directByKey = new Map<string, string>()
  for (const [toolName, m] of directToolMap) directByKey.set(`${m.pluginId}.${m.id}`, toolName)
  const permittedKeys = includeMeta ? new Set(permitted.map((m) => `${m.pluginId}.${m.id}`)) : undefined
  return {
    connected: true,
    resolveActionTool(actionKey: string): ExternalAgentMcpActionTool | undefined {
      const toolName = directByKey.get(actionKey)
      if (toolName !== undefined) return { kind: 'direct', toolName }
      if (permittedKeys?.has(actionKey)) return { kind: 'meta', metaToolName: MCP_META_TOOL_NAME, actionId: actionKey }
      return undefined
    },
  }
}
