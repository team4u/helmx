/**
 * Node-side client transport for the Hub's `/ws/node` gateway (`@helmx/test-kit/node-ws`).
 *
 * Only the wire-level mechanics both node-upgrade suites (hub, kernel) share live here: opening
 * the socket a managed daemon opens, framing birpc over it as JSON text, the fixture daemon's
 * register payload, and a clean idempotent close. Suite strategy — upgrade plans, candidate
 * reconnects and their timing, commit heartbeats — stays in the consuming tests.
 *
 * Why a dedicated subpath instead of `@helmx/test-kit/node`: importing `ws` has a measurable
 * cold-start cost per test process, and every consumer of the general Node entry would pay it
 * although only the node-upgrade suites need it.
 */
import process from 'node:process'
import { createBirpc, type BirpcReturn } from 'birpc'
import { WebSocket } from 'ws'
import type { NodeHeartbeatInput, NodeInstallMode, NodeRegisterInput, NodeRegisterResult, NodeRpcOffer, NodeUpgradeProbe } from '@helmx/protocol'

/** Functions the Hub exposes to a node over `/ws/node`; the node calls them through birpc. */
export interface NodeGatewayRpc {
  register(input: NodeRegisterInput): Promise<NodeRegisterResult>
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>
}

/** The test supplies the wire offer and the upgrade attempt, if this is a candidate. */
export function fixtureNodeRegisterInput(offer: NodeRpcOffer, input: {
  nodeId: string
  nodeToken: string
  version: string
  installMode?: NodeInstallMode
  upgradeAttemptId?: string
}): NodeRegisterInput {
  return {
    nodeId: input.nodeId,
    token: input.nodeToken,
    hostname: 'upgrade-fixture',
    platform: process.platform,
    version: input.version,
    rpcRange: offer.rpcRange,
    upgradeRange: offer.upgradeRange,
    capabilities: offer.capabilities,
    ...(input.installMode !== undefined ? { installMode: input.installMode } : {}),
    ...(input.upgradeAttemptId !== undefined ? { upgradeAttemptId: input.upgradeAttemptId, pendingActivation: true } : {}),
  }
}

/** An open `/ws/node` socket framed with birpc. */
export interface NodeWsConnection<TLocal extends object> {
  /** Gateway side (`register` / `heartbeat`) callable from the node; `local` is what the Hub may call. */
  rpc: BirpcReturn<NodeGatewayRpc, TLocal>
  /** Close the birpc channel, then the socket. Idempotent and never throws. */
  close(): void
}

const RPC_TIMEOUT_MS = 10_000

/**
 * Connect to `${wsUrl}/ws/node?nodeId=<id>` and frame birpc over it as JSON text (non-JSON frames
 * are ignored; calls time out after 10s). Rejects when the socket cannot be opened. Nothing is
 * registered: callers state their identity through `rpc.register(fixtureNodeRegisterInput(...))`.
 */
export async function openNodeWsConnection<TLocal extends object>(
  wsUrl: string,
  nodeId: string,
  local: TLocal,
): Promise<NodeWsConnection<TLocal>> {
  const ws = new WebSocket(`${wsUrl}/ws/node?nodeId=${encodeURIComponent(nodeId)}`)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  const rpc = createBirpc<NodeGatewayRpc, TLocal>({ nodeProbeUpgrade: (probe: NodeUpgradeProbe) => probe, ...local }, {
    post: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    },
    on: (cb) => {
      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
        try {
          cb(JSON.parse(text))
        } catch {
          /* ignore non-JSON frames */
        }
      })
    },
    serialize: (data) => data,
    deserialize: (data) => data,
    timeout: RPC_TIMEOUT_MS,
  })
  return {
    rpc,
    close() {
      try {
        rpc.$close()
      } catch {
        /* already closed */
      }
      try {
        ws.close()
      } catch {
        /* already closed */
      }
    },
  }
}
