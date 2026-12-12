/**
 * Shared Hub URL & Streamable HTTP MCP server descriptor helpers for `builtin:acp`.
 */
import { DEFAULT_NODE_ID, type HelmxPluginContext } from '@helmx/protocol'

export interface AcpMcpServerHttpSpec {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

/**
 * Resolve the reachable Hub URL for `nodeId` without ever falling back to `127.0.0.1` on remote nodes.
 * Returns `undefined` when a remote node has no reported `hubUrl`.
 */
export function resolveOptionalHubUrlForNode(
  ctx: Pick<HelmxPluginContext, 'host'>,
  nodeId: string,
): string | undefined {
  const direct = ctx.host.nodeIpc.getNodeHubUrl?.(nodeId)?.trim()
  if (direct && direct !== '') return direct

  if (nodeId !== DEFAULT_NODE_ID) {
    return undefined
  }

  const nodes = ctx.host.nodeIpc.listNodes?.()
  const localNode = nodes?.find((n) => n.id === DEFAULT_NODE_ID)
  if (localNode?.hubUrl && localNode.hubUrl.trim() !== '') {
    return localNode.hubUrl.trim()
  }
  if (localNode?.hubAccess) {
    const loopback = localNode.hubAccess.endpoints.find((e) => e.kind === 'loopback')
    if (loopback?.url) return loopback.url
    if (localNode.hubAccess.endpoints[0]?.url) return localNode.hubAccess.endpoints[0].url
    if (localNode.hubAccess.listenPort > 0) {
      return `http://127.0.0.1:${localNode.hubAccess.listenPort}`
    }
  }
  const envPort = process.env['HELMX_PORT']
  const port = envPort && /^\d+$/.test(envPort) ? envPort : '3202'
  return `http://127.0.0.1:${port}`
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
