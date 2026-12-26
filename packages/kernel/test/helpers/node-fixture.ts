import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { attachNodeTunnelGateway, attachNodeWsGateway, type HubConnectionLocal, type NodeRegistry } from '@helmx/envfabric'
import { openNodeWsConnection } from '@helmx/test-kit/node-ws'

/** A standalone node gateway. The caller owns the registry's fabric, if any. */
export async function openNodeGateway(registry: NodeRegistry, opts: { tunnels?: boolean; registerTimeoutMs?: number } = {}) {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`
  const gateway = attachNodeWsGateway(server, { registry, registerTimeoutMs: opts.registerTimeoutMs })
  const tunnels = opts.tunnels && attachNodeTunnelGateway(server, { registry })
  return {
    baseUrl: `http://${address}`,
    wsUrl: `ws://${address}`,
    async close() {
      if (tunnels) await tunnels.close()
      await gateway.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export function connectProbe(wsUrl: string, nodeId: string) {
  return openNodeWsConnection<HubConnectionLocal>(wsUrl, nodeId, {
    onEnvExecOutput: () => undefined,
    onEnvWatchEvent: () => undefined,
  })
}
