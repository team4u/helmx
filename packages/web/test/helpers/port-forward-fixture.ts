import type { NodeInfo } from '@helmx/protocol/browser'
import { makeSpyHost } from './fixtures.js'

export const SAMPLE_NODES: NodeInfo[] = [
  { id: 'local', kind: 'local', online: true, hostname: 'hub-host' },
  { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box' },
  { id: 'gpu-off', kind: 'byom', online: false, hostname: 'offline-box' },
]
const pfRule = (id: string, name: string, nodeId: string, listenPort: number, targetPort: number, enabled: boolean, ts: number) =>
  ({ id, name, nodeId, listenHost: '127.0.0.1', listenPort, targetHost: '127.0.0.1', targetPort, enabled, createdAt: ts, updatedAt: ts })
export const working = pfRule('r-working', 'vllm-api', 'gpu-1', 18000, 8000, true, 1000)
export const broken = pfRule('r-error', 'broken-port', 'local', 19000, 9000, true, 1003)
export const stopped = (nodeId: string) => pfRule('r-stopped', 'paused-metrics', nodeId, 19100, 9100, false, 1004)
export const SAMPLE_RULES = {
  items: [
    working,
    pfRule('r-listening', 'local-redis', 'local', 16379, 6379, true, 1001),
    pfRule('r-waiting', 'offline-db', 'gpu-off', 15432, 5432, true, 1002),
    broken,
    stopped('deleted-node'),
  ],
}
export const SAMPLE_RUNTIME = {
  byId: {
    'r-working': { listenerState: 'listening', activeConnections: 2, totalConnections: 5 },
    'r-listening': { listenerState: 'listening', activeConnections: 0, totalConnections: 1 },
    'r-waiting': { listenerState: 'listening', activeConnections: 0, totalConnections: 0 },
    'r-error': { listenerState: 'error', activeConnections: 0, totalConnections: 0, lastError: 'EADDRINUSE: already in use' },
    'r-stopped': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
  },
}

export const portForwardSpy = (scenario: 'screen' | 'model' | { stop: Promise<unknown> }) =>
  makeSpyHost({
    pluginId: 'builtin:port-forward', theme: 'dark', locale: 'en',
    callAction: async (actionId, input) => {
      if (actionId === 'stop' && typeof scenario === 'object') return scenario.stop
      if (actionId === 'create' && typeof scenario === 'string') {
        const name = scenario === 'screen' ? (input as { name?: string })?.name : undefined
        return { item: { id: 'new-1', name: name ?? 'created-rule' } }
      }
      if (actionId === 'pause_runtime') return { stoppedListeners: 3, closedConnections: 2 }
      if (actionId === 'stop_all') return { stopped: 4 }
      return {}
    },
  })
