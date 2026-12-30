/**
 * Shared Hub URL & Streamable HTTP MCP server descriptor helpers for `builtin:acp`.
 */
import type { HelmxPluginContext } from '@helmx/protocol'

export interface AcpMcpServerHttpSpec {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

/**
 * Only the owning Hub can supply the endpoint that receives its scoped MCP token.
 */
export function resolveOptionalHubUrlForNode(
  ctx: Pick<HelmxPluginContext, 'host'>,
  nodeId: string,
): string | undefined {
  return ctx.host.nodeIpc.getNodeHubUrl?.(nodeId)?.trim() || undefined
}

export function buildMcpHttpSpec(hubUrl: string, token: string): AcpMcpServerHttpSpec {
  const base = hubUrl.replace(/\/+$/, '')
  return {
    type: 'http',
    name: 'helmx',
    url: `${base}/api/mcp`,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  }
}
