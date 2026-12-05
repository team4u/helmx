/**
 * Node-side WebSocket upgrade fixture (`@helmx/test-kit/node-upgrade`).
 *
 * Plays the daemon's side of the Hub `/ws/node` gateway over birpc: registers with the given
 * identity, answers `nodeCheckUpgrade` with a fixed "update available" reply and scripts
 * `nodeUpgrade` per `UpgradeFixturePlan` — including the real upgrade choreography (reply the
 * RPC, drop the old socket, re-register as the candidate carrying `upgradeAttemptId`, then
 * commit through a heartbeat). Hub-side concerns (issuing the node token, starting the Hub,
 * driving its HTTP API) stay in the consuming package's tests.
 *
 * Why a dedicated subpath instead of `@helmx/test-kit/node`: importing `ws` has a measurable
 * cold-start cost per test process, and every consumer of the general Node entry would pay it
 * although only node-upgrade suites need it.
 */
import process from 'node:process'
import { createBirpc } from 'birpc'
import { WebSocket } from 'ws'
import type {
  NodeEnvRpcFunctions,
  NodeHeartbeatInput,
  NodeInstallMode,
  NodeRegisterInput,
  NodeRegisterResult,
  NodeUpgradeCheckResult,
  NodeUpgradeResult,
  NodeUpgradeRpcInput,
  RpcResult,
} from '@helmx/protocol'

/** Functions the Hub exposes to a node over `/ws/node` (the node calls them via birpc). */
interface NodeGatewayRpc {
  register(input: NodeRegisterInput): Promise<NodeRegisterResult>
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>
}

/** Scripted behavior of a fixture node's `nodeUpgrade` RPC. */
export interface UpgradeFixturePlan {
  /** Value returned by `nodeUpgrade` (unless `onUpgrade` takes over the call). */
  rpcResult: RpcResult<NodeUpgradeResult>
  /**
   * After the RPC returns: close the old socket and re-register as the upgraded candidate
   * (`version = candidateVersion`, plus `installMode` when given) carrying the Hub's `attemptId`.
   */
  reconnect?: { candidateVersion: string; previousVersion?: string; installMode?: NodeInstallMode }
  /**
   * Heartbeat commit sent after the candidate registers: `false` only registers (never commits);
   * omitted commits with the candidate's `attemptId`/`version`, `reconnect.previousVersion`
   * (default `1.0.0`) and a fixed pid.
   */
  commit?: false | { attemptId: string; version: string; previousVersion: string; pid: number }
  /** Delay between the candidate registration and its commit (the disconnect lands first). */
  commitDelayMs?: number
  /** Per-call `nodeUpgrade` handler; when set it replaces the `reconnect` scripting entirely. */
  onUpgrade?: (
    input: NodeUpgradeRpcInput,
    callIndex: number,
  ) => Promise<RpcResult<NodeUpgradeResult>> | RpcResult<NodeUpgradeResult>
}

/** Connected fixture node driven through the real `/ws/node` transport. */
export interface UpgradeFixtureNode {
  nodeId: string
  /** Every `nodeUpgrade` input received so far, in call order. */
  upgradeCalls: NodeUpgradeRpcInput[]
  /** Number of `nodeCheckUpgrade` calls received (Hub auto-follow must never query the registry). */
  readonly checkCalls: number
  /** Replace the plan used by subsequent `nodeUpgrade` calls. */
  setPlan(plan: UpgradeFixturePlan): void
  /** Close the node socket and every candidate socket opened by the `reconnect` scripting. */
  close(): void
}

/** Inputs of `connectUpgradeFixtureNode`. */
export interface UpgradeFixtureNodeOptions {
  nodeId: string
  /** Node credential issued by the Hub (`POST /api/nodes/issue`). */
  nodeToken: string
  /** Version the node announces at registration. */
  version: string
  /** Runtime install mode to announce; omitted models a legacy daemon that never reports it. */
  installMode?: NodeInstallMode
  /** Plan answered by the first `nodeUpgrade` call (no plan = explicit `unknown` error). */
  initialPlan?: UpgradeFixturePlan
}

/** Inputs of `connectUpgradeCandidate`. */
export interface UpgradeCandidateOptions {
  nodeId: string
  nodeToken: string
  /** Version the candidate announces (the upgraded daemon's version). */
  version: string
  /** Attempt ID the Hub handed to the original `nodeUpgrade` call. */
  attemptId: string
  plan: UpgradeFixturePlan
}

const FIXTURE_HOSTNAME = 'upgrade-fixture'
const RPC_TIMEOUT_MS = 10_000
const DEFAULT_CANDIDATE_PREVIOUS_VERSION = '1.0.0'
const CANDIDATE_COMMIT_PID = 4321
/** Gap between the upgrade reply and dropping the old socket, mirroring a daemon restarting. */
const RECONNECT_DELAY_MS = 10

function openNodeSocket(wsUrl: string, nodeId: string): WebSocket {
  return new WebSocket(`${wsUrl}/ws/node?nodeId=${encodeURIComponent(nodeId)}`)
}

/** birpc channel over a node socket: JSON text frames, non-JSON frames ignored, 10s call timeout. */
function birpcOverSocket(ws: WebSocket) {
  return {
    post: (data: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    },
    on: (cb: (data: unknown) => void) => {
      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
        try {
          cb(JSON.parse(text))
        } catch {
          /* ignore non-JSON frames */
        }
      })
    },
    serialize: (data: unknown) => data,
    deserialize: (data: unknown) => data,
    timeout: RPC_TIMEOUT_MS,
  }
}

function closeQuietly(rpc: { $close: (error?: Error) => void }, ws: WebSocket): void {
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
}

/**
 * Connect a fixture node to a Hub's `/ws/node` gateway and register it. The node declares the
 * `upgrades` capability (proxy presence is never a capability signal) and answers
 * `nodeCheckUpgrade` with `latestVersion: '9.9.9'`, so a caller can prove the Hub pins its own
 * version instead of following the registry. Registration completes inside this call: a rejected
 * registration fails explicitly instead of yielding a half-connected node.
 */
export async function connectUpgradeFixtureNode(
  wsUrl: string,
  options: UpgradeFixtureNodeOptions,
): Promise<UpgradeFixtureNode> {
  const { nodeId, nodeToken, version, installMode, initialPlan } = options
  const upgradeCalls: NodeUpgradeRpcInput[] = []
  let checkCalls = 0
  const candidateClosers: Array<() => void> = []
  const state: { plan: UpgradeFixturePlan | undefined } = { plan: initialPlan }
  const ws = openNodeSocket(wsUrl, nodeId)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  const nodeSide = {
    register: async () => ({ ok: true, heartbeatMs: 60_000 }),
    heartbeat: async () => true,
    nodeCheckUpgrade: async () => {
      checkCalls += 1
      return { ok: true, value: { currentVersion: version, latestVersion: '9.9.9', updateAvailable: true } } as RpcResult<NodeUpgradeCheckResult>
    },
    nodeUpgrade: async (input: NodeUpgradeRpcInput) => {
      const callIndex = upgradeCalls.length
      upgradeCalls.push(input)
      const plan = state.plan
      if (plan === undefined) {
        return { ok: false, error: { code: 'unknown', message: 'fixture did not configure an upgrade plan' } }
      }
      if (plan.onUpgrade !== undefined) {
        return await plan.onUpgrade(input, callIndex)
      }
      if (plan.reconnect !== undefined) {
        const reconnectVersion = plan.reconnect.candidateVersion
        const attemptId = input.attemptId ?? ''
        setTimeout(() => {
          try {
            ws.close()
          } catch {
            /* already closed */
          }
          void connectCandidate(wsUrl, { nodeId, nodeToken, version: reconnectVersion, attemptId, plan }, candidateClosers)
        }, RECONNECT_DELAY_MS).unref()
      }
      return plan.rpcResult
    },
  } as unknown as NodeGatewayRpc & NodeEnvRpcFunctions // remaining env RPCs are never triggered

  const rpc = createBirpc<NodeGatewayRpc & NodeEnvRpcFunctions, typeof nodeSide>(nodeSide, birpcOverSocket(ws))

  const registered = await rpc.register({
    nodeId,
    token: nodeToken,
    hostname: FIXTURE_HOSTNAME,
    platform: process.platform,
    version,
    // Upgrade-capable fixture: the daemon must declare the capability (proxy presence is never a capability signal).
    capabilities: { upgrades: true },
    ...(installMode !== undefined ? { installMode } : {}),
  })
  if (!registered.ok) {
    // Fail closed on a half-connected node: drop the socket so a rejected fixture never lingers.
    closeQuietly(rpc, ws)
    throw new Error(`fixture register failed:${registered.reason ?? 'unknown'}`)
  }

  return {
    nodeId,
    upgradeCalls,
    get checkCalls() {
      return checkCalls
    },
    setPlan(plan) {
      state.plan = plan
    },
    close() {
      for (const closeCandidate of candidateClosers.splice(0)) closeCandidate()
      closeQuietly(rpc, ws)
    },
  }
}

/**
 * Open the upgraded candidate's socket on the caller's behalf: registers `nodeId` with
 * `version` + `upgradeAttemptId` (the Hub evicts the old connection) and commits per `plan`
 * unless `plan.commit === false`. Use it from `onUpgrade` when a test needs to control the
 * old socket itself; the `reconnect` scripting already calls it. The socket stays open until
 * the Hub closes it.
 */
export async function connectUpgradeCandidate(wsUrl: string, options: UpgradeCandidateOptions): Promise<void> {
  await connectCandidate(wsUrl, options, [])
}

/** Shared candidate choreography; sockets opened here are closed through `candidateClosers`. */
async function connectCandidate(
  wsUrl: string,
  options: UpgradeCandidateOptions,
  candidateClosers: Array<() => void>,
): Promise<void> {
  const { nodeId, nodeToken, version, attemptId, plan } = options
  const ws = openNodeSocket(wsUrl, nodeId)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  }).catch(() => undefined)
  const rpc = createBirpc<NodeGatewayRpc, NodeGatewayRpc>(
    {
      register: async () => ({ ok: true, heartbeatMs: 60_000 }),
      heartbeat: async () => true,
    },
    birpcOverSocket(ws),
  )
  candidateClosers.push(() => closeQuietly(rpc, ws))
  const outcome = await rpc
    .register({
      nodeId,
      token: nodeToken,
      hostname: FIXTURE_HOSTNAME,
      platform: process.platform,
      version,
      capabilities: { upgrades: true },
      ...(plan.reconnect?.installMode !== undefined ? { installMode: plan.reconnect.installMode } : {}),
      upgradeAttemptId: attemptId,
    })
    .catch(() => undefined)
  if (outcome === undefined || !outcome.ok) return
  const commit = plan.commit
  if (commit === false) return
  const sendCommit = async (): Promise<void> => {
    const payload: NodeHeartbeatInput = {
      upgradeCommit:
        commit !== undefined
          ? commit
          : {
              attemptId,
              version,
              previousVersion: plan.reconnect?.previousVersion ?? DEFAULT_CANDIDATE_PREVIOUS_VERSION,
              pid: CANDIDATE_COMMIT_PID,
            },
    }
    await rpc.heartbeat(nodeId, payload).catch(() => undefined)
  }
  if ((plan.commitDelayMs ?? 0) > 0) {
    setTimeout(() => {
      void sendCommit()
    }, plan.commitDelayMs).unref()
    return
  }
  await sendCommit()
}

/** Bearer headers for calling the Hub HTTP API as the fixture's human/operator token. */
export function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}
