/**
 * End-to-end & unit tests for Hub-side automatic node version-follow (`NodeAutoUpgradeCoordinator`):
 * - `resolveAutoUpgradeNodesEnabled` env flag resolution (`HELMX_AUTO_UPGRADE_NODES`)
 * - Hub-pinned target version (`hubVersion()`, never npm latest, never auto-downgrade)
 * - `source_skipped` exemption for `installMode === 'source'` nodes
 * - Fail-closed `unknown_mode` gate for legacy/unannounced nodes missing `installMode`
 * - Two-phase boot startup gate (`createHelmx({ autoStart: false }) -> startHub -> kernel.start()`)
 *   verifying `onHubReady()` fires right after `kernel.start()` completes
 * - Node busy gate (active bound conversation turn) + bounded retry poll
 * - Recoverable failure exponential backoff, immediate reconnect recovery, terminal `not_supported`,
 *   concurrency deduplication, and clean `dispose()` on `app.close()`.
 * The node side is a programmable fixture over the shared `@helmx/test-kit/node-ws` transport;
 * the Hub side (`openHubApp`, `provisionNode`) is composed from `createHelmx` + `startHub`.
 */
import { afterAll, beforeAll, describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { waitFor as kitWaitFor } from '@helmx/test-kit/node'
import { fixtureNodeRegisterInput, openNodeWsConnection } from '@helmx/test-kit/node-ws'
import {
  resolveLocalizedText,
  type HelmxEvent,
  type LocalizedText,
  type NodeAutoUpgradeStatus,
  type NodeHeartbeatInput,
  type NodeInfo,
  type NodeInstallMode,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
  type NodeUpgradeRpcInput,
  type RpcResult,
} from '@helmx/protocol'
import { hubVersion } from '@helmx/kernel'
import { startHub } from '@helmx/hub-http'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { createHelmx } from '../src/app.js'
import {
  DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS,
  DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS,
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  type NodeAutoUpgradeRetryPolicy,
} from '../src/node-auto-upgrade.js'

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> =>
  kitWaitFor(cond, { timeoutMs, intervalMs: 10, message: `wait timed out: ${what}` })

/**
 * Tolerance when comparing a `Date.now()` sample against a published `nextRetryAt`: the retry timer runs on a
 * monotonic clock and may fire a hair early, while wall-clock samples can lag by one coarse system clock tick.
 */
const BACKOFF_DEADLINE_SLACK_MS = 25

let rootDir: string

beforeAll(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'helmx-node-auto-upgrade-'))
})

afterAll(async () => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true })
})

interface FixturePlan {
  rpcResult: RpcResult<NodeUpgradeResult>
  reconnect?: { candidateVersion: string; previousVersion?: string; installMode?: NodeInstallMode }
  commit?: false | { attemptId: string; version: string; previousVersion: string; pid: number }
  commitDelayMs?: number
  onUpgrade?: (input: NodeUpgradeRpcInput, callIndex: number) => Promise<RpcResult<NodeUpgradeResult>> | RpcResult<NodeUpgradeResult>
}

interface FixtureNode {
  nodeId: string
  close(): void
}

async function connectFixtureNode(
  wsUrl: string,
  nodeId: string,
  nodeToken: string,
  version: string,
  options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
): Promise<
  FixtureNode & {
    setPlan(plan: FixturePlan): void
    upgradeCalls: NodeUpgradeRpcInput[]
    /** Wall-clock arrival time of each `nodeUpgrade` call (to check backoff deadlines against real time). */
    upgradeCallTimes: number[]
    checkCalls: number
  }
> {
  const upgradeCalls: NodeUpgradeRpcInput[] = []
  const upgradeCallTimes: number[] = []
  let checkCalls = 0
  const candidateClosers: Array<() => void> = []
  const state = {
    plan: options.initialPlan as FixturePlan | undefined,
  }
  const connection = await openNodeWsConnection(wsUrl, nodeId, {
    nodeCheckUpgrade: async () => {
      checkCalls += 1
      return { ok: true, value: { currentVersion: version, latestVersion: '9.9.9', updateAvailable: true } } as RpcResult<NodeUpgradeCheckResult>
    },
    nodeUpgrade: async (input: NodeUpgradeRpcInput) => {
      const callIndex = upgradeCalls.length
      upgradeCalls.push(input)
      upgradeCallTimes.push(Date.now())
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
          connection.close()
          void connectCandidate(wsUrl, nodeId, nodeToken, reconnectVersion, attemptId, plan, candidateClosers)
        }, 10).unref()
      }
      return plan.rpcResult
    },
  })

  const registered = await connection.rpc.register(
    fixtureNodeRegisterInput({ nodeId, nodeToken, version, installMode: options.installMode }),
  )
  if (!registered.ok) {
    // Fail closed on a half-connected node: drop the socket so a rejected fixture never lingers.
    connection.close()
    throw new Error(`fixture register failed:${registered.reason ?? 'unknown'}`)
  }

  return {
    nodeId,
    upgradeCalls,
    upgradeCallTimes,
    get checkCalls() {
      return checkCalls
    },
    setPlan(plan) {
      state.plan = plan
    },
    close() {
      for (const closeCandidate of candidateClosers.splice(0)) closeCandidate()
      connection.close()
    },
  }
}

async function connectCandidate(
  wsUrl: string,
  nodeId: string,
  nodeToken: string,
  version: string,
  attemptId: string,
  plan: FixturePlan,
  candidateClosers: Array<() => void> = [],
): Promise<void> {
  // The candidate answers nothing on its own side: it only registers and commits through the gateway.
  const connection = await openNodeWsConnection(wsUrl, nodeId, {}).catch(() => undefined)
  if (connection === undefined) return
  candidateClosers.push(connection.close)
  const outcome = await connection.rpc
    .register(
      fixtureNodeRegisterInput({
        nodeId,
        nodeToken,
        version,
        installMode: plan.reconnect?.installMode,
        upgradeAttemptId: attemptId,
      }),
    )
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
              previousVersion: plan.reconnect?.previousVersion ?? '1.0.0',
              pid: 4321,
            },
    }
    await connection.rpc.heartbeat(nodeId, payload).catch(() => undefined)
  }
  if ((plan.commitDelayMs ?? 0) > 0) {
    setTimeout(() => {
      void sendCommit()
    }, plan.commitDelayMs).unref()
    return
  }
  await sendCommit()
}

async function openHubApp(
  dir: string,
  options: {
    autoStart?: boolean
    autoUpgradeNodes?: boolean
    nodeAutoUpgradePolicy?: NodeAutoUpgradeRetryPolicy
    nodeUpgradeTimeoutMs?: number
    faux?: ReturnType<typeof fauxProvider>
  } = {},
): Promise<{
  kernel: Awaited<ReturnType<typeof createHelmx>>['kernel']
  autoUpgrade: NodeAutoUpgradeCoordinator
  hub: Awaited<ReturnType<typeof startHub>>
  token: string
  faux: ReturnType<typeof fauxProvider>
  close(): Promise<void>
}> {
  const faux = options.faux ?? fauxProvider()
  const helmxApp = await createHelmx({
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    externalSkillRoots: [],
    nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs ?? 600,
    ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
    ...(options.autoUpgradeNodes !== undefined ? { autoUpgradeNodes: options.autoUpgradeNodes } : {}),
    nodeAutoUpgradePolicy: {
      connectDwellMs: 0,
      reconnectDwellMs: 0,
      ...(options.nodeAutoUpgradePolicy ?? {}),
    },
  })
  if (helmxApp.kernel.plugins.get('builtin:title')?.enabled) {
    await helmxApp.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  }
  const hub = await startHub({
    kernel: helmxApp.kernel as never,
    port: 0,
  })
  const authStatus = await helmxApp.kernel.auth.status()
  const { token } = authStatus.configured
    ? await helmxApp.kernel.auth.login('node-auto-upgrade-pass-12345')
    : await helmxApp.kernel.auth.setup('node-auto-upgrade-pass-12345')
  return {
    kernel: helmxApp.kernel,
    autoUpgrade: helmxApp.autoUpgrade,
    hub,
    token,
    faux,
    close: async () => {
      await hub.close()
      await helmxApp.close()
    },
  }
}

async function provisionNode(
  hubUrl: string,
  token: string,
  nodeId: string,
  version: string,
  options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
): Promise<Awaited<ReturnType<typeof connectFixtureNode>> & { nodeToken: string }> {
  const issue = await fetch(`${hubUrl}/api/nodes/issue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ nodeId }),
  })
  assert.equal(issue.status, 201, 'issuing node token failed')
  const { token: nodeToken } = (await issue.json()) as { token: string }
  const wsUrl = hubUrl.replace(/^http/, 'ws')
  const connected = await connectFixtureNode(wsUrl, nodeId, nodeToken, version, options)
  return Object.assign(connected, { nodeToken })
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

// ---------------------------------------------------------------------------
// Auto-upgrade (Hub-pinned version follow, source exemption, startup/busy gates, retry, dedupe)
// ---------------------------------------------------------------------------

test('resolveAutoUpgradeNodesEnabled: enabled by default; 0/false/off/no disable explicitly', () => {
  assert.equal(resolveAutoUpgradeNodesEnabled({}), true)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: '' }), true)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: '1' }), true)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: 'true' }), true)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: '0' }), false)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: 'false' }), false)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: 'OFF' }), false)
  assert.equal(resolveAutoUpgradeNodesEnabled({ HELMX_AUTO_UPGRADE_NODES: 'no' }), false)
})

test('auto-upgrade enabled by default: pins Hub version (never npm latest) and converges NodeInfo; disable switch stops it', async () => {
  const [dirOn, dirOptOff] = await Promise.all([
    mkdtemp(join(rootDir, 'auto-default-on-')),
    mkdtemp(join(rootDir, 'auto-opt-off-')),
  ])
  // Run default-on and explicit `autoUpgradeNodes: false` apps concurrently (neither mutates process.env).
  const [appOn, appOptOff] = await Promise.all([
    openHubApp(dirOn),
    openHubApp(dirOptOff, { autoUpgradeNodes: false }),
  ])
  try {
    const events: HelmxEvent[] = []
    const off = appOn.kernel.events.subscribe((frame) => events.push(frame.event))
    try {
      await Promise.all([
        (async () => {
          // Node fixture reports registry latest=9.9.9 in nodeCheckUpgrade, but Hub auto-follow must pin hubVersion().
          const node = await provisionNode(appOn.hub.url, appOn.token, 'auto-default-node', '0.0.1', {
            installMode: 'release',
            initialPlan: {
              rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
              reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
            },
          })
          await waitFor(() => node.upgradeCalls.length === 1, 10_000, 'default auto-upgrade call')
          assert.equal(node.upgradeCalls[0]!.targetVersion, hubVersion(), 'auto-upgrade target must be pinned to Hub version, never npm latest')
          assert.equal(node.checkCalls, 0, 'auto-upgrade must not query registry latest')

          // Wait until candidate commit completes and autoUpgrade clears on NodeInfo.
          await waitFor(
            () => {
              const info = appOn.kernel.nodes.listNodesSync().find((n) => n.id === 'auto-default-node')
              return info?.online === true && info.version === hubVersion() && info.autoUpgrade === undefined
            },
            10_000,
            'node converges to Hub version and clears autoUpgrade state',
          )
          assert.ok(
            events.some(
              (e) =>
                e.type === 'node.changed' &&
                'node' in e &&
                e.node.id === 'auto-default-node' &&
                e.node.autoUpgrade?.status === 'upgrading',
            ),
            'node.changed should expose upgrading phase',
          )

          // Equal or newer node must never trigger upgrade or auto-downgrade.
          const [equalNode, newerNode] = await Promise.all([
            provisionNode(appOn.hub.url, appOn.token, 'auto-eq-node', hubVersion(), { installMode: 'release' }),
            provisionNode(appOn.hub.url, appOn.token, 'auto-newer-node', '9.9.9', { installMode: 'release' }),
          ])
          assert.equal(appOn.autoUpgrade.statusOf('auto-eq-node'), undefined)
          assert.equal(appOn.autoUpgrade.statusOf('auto-newer-node'), undefined)
          await delay(40)
          assert.equal(equalNode.upgradeCalls.length, 0, 'equal version must not auto-upgrade')
          assert.equal(newerNode.upgradeCalls.length, 0, 'newer node must not auto-downgrade')
          node.close()
          equalNode.close()
          newerNode.close()
        })(),
        (async () => {
          // Explicit option disable switch (`autoUpgradeNodes: false`) suppresses auto-upgrade.
          const node = await provisionNode(appOptOff.hub.url, appOptOff.token, 'auto-opt-off-node', '0.0.1', { installMode: 'release' })
          assert.equal(appOptOff.autoUpgrade.statusOf('auto-opt-off-node'), undefined)
          await delay(40)
          assert.equal(node.upgradeCalls.length, 0, 'autoUpgradeNodes: false must disable auto-upgrade')
          node.close()
        })(),
      ])
    } finally {
      off()
    }
  } finally {
    await Promise.allSettled([appOn.close(), appOptOff.close()])
  }

  // Explicit env disable switch (`HELMX_AUTO_UPGRADE_NODES=0`) suppresses auto-upgrade.
  const dirOff = await mkdtemp(join(rootDir, 'auto-env-off-'))
  process.env['HELMX_AUTO_UPGRADE_NODES'] = '0'
  let appOff: Awaited<ReturnType<typeof openHubApp>> | undefined
  try {
    appOff = await openHubApp(dirOff)
    const node = await provisionNode(appOff.hub.url, appOff.token, 'auto-off-node', '0.0.1', { installMode: 'release' })
    assert.equal(appOff.autoUpgrade.statusOf('auto-off-node'), undefined)
    await delay(40)
    assert.equal(node.upgradeCalls.length, 0, 'HELMX_AUTO_UPGRADE_NODES=0 must disable auto-upgrade')
    node.close()
  } finally {
    delete process.env['HELMX_AUTO_UPGRADE_NODES']
    await appOff?.close().catch(() => undefined)
  }
})

describe('node-auto-upgrade (concurrent)', { concurrent: true }, () => {
test('auto-upgrade skips source/link nodes unconditionally and exposes source_skipped on NodeInfo, node.changed, and notification', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-src-skip-'))
  const app = await openHubApp(dir)
  try {
    const events: HelmxEvent[] = []
    const off = app.kernel.events.subscribe((frame) => events.push(frame.event))
    try {
      const node = await provisionNode(app.hub.url, app.token, 'src-dev-node', '0.0.1', { installMode: 'source' })
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'src-dev-node')?.autoUpgrade?.status === 'source_skipped',
        5_000,
        'src-dev-node enters source_skipped',
      )
      await delay(30)
      assert.equal(node.upgradeCalls.length, 0, 'source/link node must never receive auto nodeUpgrade RPC')

      const listRes = await fetch(`${app.hub.url}/api/nodes`, { headers: authHeaders(app.token) })
      assert.equal(listRes.status, 200)
      const nodes = (await listRes.json()) as NodeInfo[]
      const entry = nodes.find((n) => n.id === 'src-dev-node')
      assert.equal(entry?.installMode, 'source')
      assert.equal(entry?.autoUpgrade?.status, 'source_skipped')
      assert.equal(entry?.autoUpgrade?.targetVersion, hubVersion())
      assert.match(entry?.autoUpgrade?.reason ?? '', /source_mode/)

      assert.ok(
        events.some(
          (e) =>
            e.type === 'node.changed' &&
            'node' in e &&
            e.node.id === 'src-dev-node' &&
            e.node.autoUpgrade?.status === 'source_skipped',
        ),
        'node.changed must expose source_skipped',
      )
      assert.equal(
        events.some((e) => e.type === 'notification'),
        false,
        'source_skipped must stay silent on global toast notifications',
      )
      node.close()
    } finally {
      off()
    }
  } finally {
    await app.close().catch(() => undefined)
  }
})

test('auto-upgrade startup gate: defers older node during two-phase boot (autoStart: false -> startHub -> kernel.start()) until kernel.start() finishes recovery', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-startup-gate-'))
  // Two-phase boot matching hub/main.ts: open listener before kernel.start().
  const app = await openHubApp(dir, { autoStart: false })
  try {
    assert.equal(app.kernel.started, false)
    const issued = await app.kernel.nodes.issueNodeToken('boot-node')
    const node = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), 'boot-node', issued.token, '0.0.1', {
      installMode: 'release',
      initialPlan: {
        rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
        reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
      },
    })
    await waitFor(
      () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'boot-node')?.autoUpgrade?.status === 'pending',
      5_000,
      'boot-node enters pending during startup gate',
    )
    await delay(30)
    assert.equal(node.upgradeCalls.length, 0, 'must not trigger auto-upgrade before Hub startup/recovery completes')
    const pendingInfo = app.kernel.nodes.listNodesSync().find((n) => n.id === 'boot-node')
    assert.equal(pendingInfo?.autoUpgrade?.status, 'pending')
    assert.match(pendingInfo?.autoUpgrade?.reason ?? '', /startup|recovery/i)

    // Complete Hub startup + recovery -> pending node wakes up via kernel.onStarted() and upgrades to Hub version.
    await app.kernel.start()
    await waitFor(() => node.upgradeCalls.length === 1, 10_000, 'auto-upgrade wakes after kernel.start()')
    assert.equal(node.upgradeCalls[0]!.targetVersion, hubVersion())
    await waitFor(
      () => {
        const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'boot-node')
        return info?.version === hubVersion() && info.autoUpgrade === undefined
      },
      10_000,
      'boot-node converges to Hub version',
    )
    node.close()
  } finally {
    await app.close().catch(() => undefined)
  }
})

test('auto-upgrade busy gate: defers while bound conversation has an active turn and upgrades after turn settles via bounded retry', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-busy-gate-'))
  let enteredTurn!: () => void
  const turnStarted = new Promise<void>((resolve) => {
    enteredTurn = resolve
  })
  let releaseTurn!: (msg: ReturnType<typeof fauxAssistantMessage>) => void
  const heldResponse = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
    releaseTurn = resolve
  })
  const faux = fauxProvider()
  faux.setResponses([
    async () => {
      enteredTurn()
      return heldResponse
    },
  ])
  const app = await openHubApp(dir, {
    faux,
    nodeAutoUpgradePolicy: { busyPollMs: 25, retryBaseMs: 40, retryMaxMs: 100 },
  })
  try {
    // Issue token and bind a conversation to busy-node, then start an active turn before connecting the older node.
    const issued = await app.kernel.nodes.issueNodeToken('busy-node')
    const conv = await app.kernel.conversations.createConversation({
      title: 'Remote work',
      nodeId: 'busy-node',
      cwd: dir,
    })
    await app.kernel.conversations.submitInput(conv.id, 'hold active turn on busy-node')
    await turnStarted
    assert.ok(app.kernel.describeNodeBusy('busy-node'), 'bound active turn must mark node busy')

    const node = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), 'busy-node', issued.token, '0.0.1', {
      installMode: 'release',
      initialPlan: {
        rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
        reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
      },
    })

    // Deterministically observe at least one busyPollMs tick re-checking and rescheduling while turn stays active.
    await waitFor(
      () => app.autoUpgrade.statusOf('busy-node')?.status === 'pending',
      5_000,
      'busy-node enters pending while turn active',
    )
    const firstNextRetryAt = app.autoUpgrade.statusOf('busy-node')?.nextRetryAt
    assert.equal(typeof firstNextRetryAt, 'number')
    await waitFor(
      () => (app.autoUpgrade.statusOf('busy-node')?.nextRetryAt ?? 0) > firstNextRetryAt!,
      5_000,
      'busy poll timer fires and reschedules while turn is active',
    )
    assert.equal(node.upgradeCalls.length, 0, 'busy node with active conversation turn must not be interrupted')
    const duringBusy = app.kernel.nodes.listNodesSync().find((n) => n.id === 'busy-node')
    assert.equal(duringBusy?.autoUpgrade?.status, 'pending')
    assert.match(duringBusy?.autoUpgrade?.reason ?? '', /active conversation/)
    assert.equal(typeof duringBusy?.autoUpgrade?.nextRetryAt, 'number')

    // Finish the turn cleanly -> bounded poll detects idle and completes the upgrade.
    releaseTurn(fauxAssistantMessage('completed cleanly'))
    await waitFor(() => app.kernel.describeNodeBusy('busy-node') === undefined, 10_000, 'busy-node becomes idle')
    await waitFor(() => node.upgradeCalls.length === 1, 10_000, 'deferred auto-upgrade runs once idle')
    assert.equal(node.upgradeCalls[0]!.targetVersion, hubVersion())
    await waitFor(
      () => {
        const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'busy-node')
        return info?.version === hubVersion() && info.autoUpgrade === undefined
      },
      10_000,
      'busy-node converges after idle upgrade',
    )
    node.close()
  } finally {
    releaseTurn(fauxAssistantMessage('cleanup'))
    await app.close().catch(() => undefined)
  }
})

test('auto-upgrade retry and terminal skips: recovers after backoff and reconnect, skips terminal not_supported, and deduplicates concurrent triggers', async () => {
  const [dir, dirReconn] = await Promise.all([
    mkdtemp(join(rootDir, 'auto-retry-')),
    mkdtemp(join(rootDir, 'auto-reconn-')),
  ])
  let reconnNow = 1_700_000_000_000
  const [app, appReconn] = await Promise.all([
    openHubApp(dir, {
      nodeUpgradeTimeoutMs: 1_500,
      nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 140, retryMaxMs: 300 },
    }),
    openHubApp(dirReconn, {
      // The injected clock drives `backoffUntil`; a 10s base keeps the real-time timer re-armed on reconnect
      // far longer than any event-loop stall, so the "no retry before expiry" check below cannot race it.
      nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 10_000, retryMaxMs: 10_000, now: () => reconnNow },
    }),
  ])
  try {
    const wsUrl = app.hub.url.replace(/^http/, 'ws')
    const reconnWs = appReconn.hub.url.replace(/^http/, 'ws')

    // Run independent nodeId sub-scenarios concurrently so backoff/quiet windows overlap cleanly.
    await Promise.all([
      // 1. Recoverable failure -> failed state with backoff -> retries after retryBaseMs and succeeds.
      (async () => {
        let attemptSeen = 0
        // `failed` lives for exactly one backoff window: capture it from the `node.changed` stream, because a live
        // poll may observe it too late (or miss it) once the event loop is starved.
        const failedPhases: NodeAutoUpgradeStatus[] = []
        const offFailedPhases = app.kernel.events.subscribe((frame) => {
          const event = frame.event
          if (
            event.type === 'node.changed' &&
            'node' in event &&
            event.node.id === 'retry-backoff-node' &&
            event.node.autoUpgrade?.status === 'failed'
          ) {
            failedPhases.push(event.node.autoUpgrade)
          }
        })
        const retryNode = await provisionNode(app.hub.url, app.token, 'retry-backoff-node', '0.0.1', {
          installMode: 'release',
          initialPlan: {
            rpcResult: { ok: false, error: { code: 'unknown', message: 'npm 404 not propagated yet' } },
            onUpgrade: async (input) => {
              attemptSeen += 1
              if (attemptSeen === 1) {
                return { ok: false, error: { code: 'unknown', message: 'npm 404 not propagated yet' } }
              }
              const candidatePlan: FixturePlan = {
                rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
                reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
              }
              setTimeout(() => {
                void connectCandidate(
                  wsUrl,
                  'retry-backoff-node',
                  retryNode.nodeToken,
                  hubVersion(),
                  input.attemptId ?? '',
                  candidatePlan,
                )
              }, 10).unref()
              return candidatePlan.rpcResult
            },
          },
        })
        try {
          await waitFor(() => retryNode.upgradeCalls.length === 1, 10_000, 'first attempt fires')
          // Backoff expires -> attempt 2 runs and converges.
          await waitFor(() => retryNode.upgradeCalls.length === 2, 10_000, 'backoff timer triggers retry attempt 2')

          const [firstFailure] = failedPhases
          assert.equal(firstFailure?.attempts, 1, 'failed status exposed after transient error with a single attempt')
          const nextRetryAt = firstFailure?.nextRetryAt
          assert.ok(nextRetryAt !== undefined, 'failed status must publish the armed backoff deadline')
          // Must not hammer: attempt 2 reaches the node no earlier than the published backoff deadline.
          const attemptTwoAt = retryNode.upgradeCallTimes[1]
          assert.ok(attemptTwoAt !== undefined)
          assert.ok(
            attemptTwoAt >= nextRetryAt - BACKOFF_DEADLINE_SLACK_MS,
            `attempt 2 must respect the backoff window: ${attemptTwoAt - nextRetryAt}ms relative to nextRetryAt`,
          )
          await waitFor(
            () => {
              const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'retry-backoff-node')
              return info?.version === hubVersion() && info.autoUpgrade === undefined
            },
            10_000,
            'node converges on retry attempt 2',
          )
        } finally {
          offFailedPhases()
          retryNode.close()
        }
      })(),

      // 2. Recoverable failure preserves backoff across disconnect/reconnect; reconnecting before
      //    backoffUntil expires re-arms remaining backoff, while reconnecting after expiry retries immediately.
      (async () => {
        const firstConn = await provisionNode(appReconn.hub.url, appReconn.token, 'reconn-node', '0.0.1', {
          installMode: 'release',
          initialPlan: { rpcResult: { ok: false, error: { code: 'unknown', message: 'transient network error' } } },
        })
        await waitFor(
          () => appReconn.kernel.nodes.listNodesSync().find((n) => n.id === 'reconn-node')?.autoUpgrade?.status === 'failed',
          10_000,
          'reconn-node records failed status',
        )
        firstConn.close()
        await waitFor(
          () => appReconn.kernel.nodes.listNodesSync().find((n) => n.id === 'reconn-node')?.online === false,
          10_000,
          'reconn-node goes offline',
        )
        assert.equal(
          appReconn.autoUpgrade.statusOf('reconn-node')?.nextRetryAt,
          undefined,
          'offline node must clear armed timer nextRetryAt while preserving backoffUntil',
        )

        // Reconnect BEFORE backoffUntil (10s) expires -> must NOT hammer immediately; re-arms timer.
        reconnNow += 100
        const earlyConn = await connectFixtureNode(reconnWs, 'reconn-node', firstConn.nodeToken, '0.0.1', {
          installMode: 'release',
          initialPlan: { rpcResult: { ok: false, error: { code: 'unknown', message: 'should not be called early' } } },
        })
        try {
          await waitFor(
            () => typeof appReconn.autoUpgrade.statusOf('reconn-node')?.nextRetryAt === 'number',
            5_000,
            'reconnecting before backoff expiry re-arms remaining backoff timer',
          )
          await delay(40)
          assert.equal(earlyConn.upgradeCalls.length, 0, 'reconnect before backoffUntil must not bypass backoff')
        } finally {
          earlyConn.close()
        }
        await waitFor(
          () => appReconn.kernel.nodes.listNodesSync().find((n) => n.id === 'reconn-node')?.online === false,
          10_000,
          'reconn-node goes offline after early reconnect',
        )

        // Reconnect AFTER backoffUntil expires -> retries immediately and converges.
        reconnNow += 10_000
        const secondConn = await connectFixtureNode(reconnWs, 'reconn-node', firstConn.nodeToken, '0.0.1', {
          installMode: 'release',
          initialPlan: {
            rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
            reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
          },
        })
        try {
          await waitFor(() => secondConn.upgradeCalls.length === 1, 10_000, 'reconnect after backoff expiry triggers recovery retry')
          await waitFor(
            () => {
              const info = appReconn.kernel.nodes.listNodesSync().find((n) => n.id === 'reconn-node')
              return info?.version === hubVersion() && info.autoUpgrade === undefined
            },
            10_000,
            'reconn-node converges after reconnect retry',
          )
        } finally {
          secondConn.close()
        }
      })(),

      // 3. Terminal not_supported: skipped terminally (no timer retry, no retry on reconnect for same targetVersion).
      (async () => {
        const unsup1 = await provisionNode(app.hub.url, app.token, 'unsup-node', '0.0.1', {
          installMode: 'release',
          initialPlan: { rpcResult: { ok: false, error: { code: 'not_supported', message: 'unmanaged foreground daemon' } } },
        })
        let unsup2: Awaited<ReturnType<typeof connectFixtureNode>> | undefined
        try {
          await waitFor(
            () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'unsup-node')?.autoUpgrade?.status === 'not_supported',
            10_000,
            'unsup-node reaches terminal not_supported',
          )
          assert.equal(app.autoUpgrade.statusOf('unsup-node')?.nextRetryAt, undefined)
          await delay(170)
          assert.equal(unsup1.upgradeCalls.length, 1, 'not_supported must not retry on timer')
          unsup1.close()
          await waitFor(() => app.kernel.nodes.listNodesSync().find((n) => n.id === 'unsup-node')?.online === false, 10_000, 'unsup offline')
          unsup2 = await connectFixtureNode(wsUrl, 'unsup-node', unsup1.nodeToken, '0.0.1', {
            installMode: 'release',
            initialPlan: { rpcResult: { ok: false, error: { code: 'not_supported', message: 'unmanaged foreground daemon' } } },
          })
          assert.equal(app.autoUpgrade.statusOf('unsup-node')?.status, 'not_supported')
          assert.equal(app.autoUpgrade.statusOf('unsup-node')?.nextRetryAt, undefined)
          await delay(50)
          assert.equal(unsup2.upgradeCalls.length, 0, 'not_supported must remain terminally skipped across reconnects for same targetVersion')
        } finally {
          unsup1.close()
          unsup2?.close()
        }
      })(),

      // 5. Defense-in-depth: node announcing installMode=release that rejects RPC with source_mode -> terminal source_skipped, never retried.
      (async () => {
        const rpcSrcAuto = await provisionNode(app.hub.url, app.token, 'rpc-src-auto', '0.0.1', {
          installMode: 'release',
          initialPlan: {
            rpcResult: {
              ok: false,
              error: { code: 'source_mode', message: 'not_supported (source_mode): update source and restart manually' },
            },
          },
        })
        try {
          await waitFor(
            () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'rpc-src-auto')?.autoUpgrade?.status === 'source_skipped',
            10_000,
            'rpc source_mode rejection transitions to terminal source_skipped',
          )
          assert.equal(app.autoUpgrade.statusOf('rpc-src-auto')?.nextRetryAt, undefined)
          await delay(170)
          assert.equal(rpcSrcAuto.upgradeCalls.length, 1, 'terminal source_skipped must not retry on backoff timer')
        } finally {
          rpcSrcAuto.close()
        }
      })(),
    ])

    // 4. Concurrency deduplication: while an upgrade is in flight, repeated onHubReady() never triggers a second call.
    let releaseInflight!: (res: RpcResult<NodeUpgradeResult>) => void
    const inflightReply = new Promise<RpcResult<NodeUpgradeResult>>((resolve) => {
      releaseInflight = resolve
    })
    const dedupeNode = await provisionNode(app.hub.url, app.token, 'dedupe-inflight-node', '0.0.1', {
      installMode: 'release',
      initialPlan: {
        rpcResult: { ok: false, error: { code: 'unknown', message: 'unused' } },
        onUpgrade: () => inflightReply,
      },
    })
    try {
      await waitFor(() => dedupeNode.upgradeCalls.length === 1, 10_000, 'in-flight upgrade starts')
      app.autoUpgrade.onHubReady()
      app.autoUpgrade.onHubReady()
      await delay(40)
      assert.equal(dedupeNode.upgradeCalls.length, 1, 'concurrent triggers while upgrading must be deduplicated')
      releaseInflight({ ok: false, error: { code: 'not_supported', message: 'stop test' } })
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'dedupe-inflight-node')?.autoUpgrade?.status === 'not_supported',
        10_000,
        'in-flight dedupe attempt settles cleanly',
      )
    } finally {
      dedupeNode.close()
    }
  } finally {
    await Promise.allSettled([app.close(), appReconn.close()])
  }
})

test('auto-upgrade fails closed for legacy nodes missing installMode (unknown_mode): never auto-upgrades, sets no retry timer, emits no failure alert, allows manual upgrade and release recovery', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-unknown-mode-'))
  const app = await openHubApp(dir, {
    nodeUpgradeTimeoutMs: 1_500,
    nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 30, retryMaxMs: 60 },
  })
  try {
    const wsUrl = app.hub.url.replace(/^http/, 'ws')
    const events: HelmxEvent[] = []
    const off = app.kernel.events.subscribe((frame) => events.push(frame.event))
    try {
      // 1. Legacy daemon (like an older source checkout) registers with older version and omits installMode.
      const legacy1 = await provisionNode(app.hub.url, app.token, 'legacy-code2', '0.0.1', {
        initialPlan: {
          rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
          reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
        },
      })
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-code2')?.autoUpgrade?.status === 'unknown_mode',
        10_000,
        'legacy node enters unknown_mode',
      )

      // Trigger Hub ready re-evaluation and wait across multiple busy/retry intervals -> still zero auto-upgrade calls.
      app.autoUpgrade.onHubReady()
      await delay(80)
      assert.equal(legacy1.upgradeCalls.length, 0, 'legacy node without installMode must never trigger auto-upgrade')

      const listRes = await fetch(`${app.hub.url}/api/nodes`, { headers: authHeaders(app.token) })
      assert.equal(listRes.status, 200)
      const nodes = (await listRes.json()) as NodeInfo[]
      const entry = nodes.find((n) => n.id === 'legacy-code2')
      assert.equal(entry?.installMode, undefined)
      assert.equal(entry?.autoUpgrade?.status, 'unknown_mode')
      assert.equal(entry?.autoUpgrade?.targetVersion, hubVersion())
      assert.equal(entry?.autoUpgrade?.attempts, 0)
      assert.equal(entry?.autoUpgrade?.nextRetryAt, undefined, 'unknown_mode must not arm any retry timer')
      assert.match(entry?.autoUpgrade?.reason ?? '', /unknown_mode/)
      assert.match(entry?.autoUpgrade?.reason ?? '', /installMode/)
      assert.match(entry?.autoUpgrade?.reason ?? '', /manually/)

      assert.ok(
        events.some(
          (e) =>
            e.type === 'node.changed' &&
            'node' in e &&
            e.node.id === 'legacy-code2' &&
            e.node.installMode === undefined &&
            e.node.autoUpgrade?.status === 'unknown_mode',
        ),
        'SSE node.changed must expose unknown_mode cleanly for legacy nodes',
      )

      // Disconnect and reconnect still omitting installMode -> still never calls upgradeNode and never re-notifies.
      legacy1.close()
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-code2')?.online === false,
        10_000,
        'legacy-code2 goes offline',
      )
      const legacy2 = await connectFixtureNode(wsUrl, 'legacy-code2', legacy1.nodeToken, '0.0.1', {
        initialPlan: {
          rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
          reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
        },
      })
      await delay(60)
      assert.equal(legacy2.upgradeCalls.length, 0, 'reconnecting legacy node without installMode must remain fail-closed')

      // Passive unknown_mode skip stays completely silent on global toast notifications across reconnects.
      const legacyNotifications = events.filter(
        (e): e is Extract<HelmxEvent, { type: 'notification' }> => e.type === 'notification',
      )
      assert.equal(legacyNotifications.length, 0, 'unknown_mode must not emit global toast notifications')

      // 2. Manual POST /api/nodes/:id/upgrade still allows operators to explicitly upgrade a legacy node;
      //    once the upgraded candidate commits at Hub version with installMode=release, unknown_mode clears.
      const manualRes = await fetch(`${app.hub.url}/api/nodes/legacy-code2/upgrade`, {
        method: 'POST',
        headers: authHeaders(app.token),
        body: JSON.stringify({ targetVersion: hubVersion() }),
      })
      assert.equal(manualRes.status, 200, 'manual POST upgrade on legacy node must keep existing semantics')
      const manualBody = (await manualRes.json()) as NodeUpgradeResult
      assert.equal(manualBody.ok, true)
      assert.equal(manualBody.upgraded, true)
      assert.equal(manualBody.targetVersion, hubVersion())
      assert.equal(legacy2.upgradeCalls.length, 1)
      await waitFor(
        () => {
          const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-code2')
          return info?.online === true && info.version === hubVersion() && info.installMode === 'release' && info.autoUpgrade === undefined
        },
        10_000,
        'manual upgrade of legacy node converges and clears unknown_mode',
      )
      legacy2.close()

      // 3. Recovery without manual upgrade: a legacy node (unknown_mode) that restarts into an older release daemon
      //    reporting installMode=release clears unknown_mode and auto-upgrades cleanly.
      const recoveryLegacy = await provisionNode(app.hub.url, app.token, 'legacy-to-release', '0.0.1')
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-to-release')?.autoUpgrade?.status === 'unknown_mode',
        10_000,
        'legacy-to-release initially enters unknown_mode',
      )
      assert.equal(recoveryLegacy.upgradeCalls.length, 0)
      recoveryLegacy.close()
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-to-release')?.online === false,
        10_000,
        'legacy-to-release offline before release reconnect',
      )
      const releaseConn = await connectFixtureNode(wsUrl, 'legacy-to-release', recoveryLegacy.nodeToken, '0.0.1', {
        installMode: 'release',
        initialPlan: {
          rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
          reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
        },
      })
      await waitFor(() => releaseConn.upgradeCalls.length === 1, 10_000, 'explicit release reconnect clears unknown_mode and auto-upgrades')
      await waitFor(
        () => {
          const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'legacy-to-release')
          return info?.online === true && info.version === hubVersion() && info.autoUpgrade === undefined
        },
        10_000,
        'legacy-to-release converges after release reconnect',
      )
      releaseConn.close()
    } finally {
      off()
    }
  } finally {
    await app.close().catch(() => undefined)
  }
})

test('NodeAutoUpgradeCoordinator: fails closed for undefined or unknown runtime installMode, transitions cleanly to source or release, and disposes cleanly', async () => {
  let onlineNode: { version?: string; installMode?: NodeInstallMode } | undefined = { version: '0.1.0' }
  let upgradeCalls = 0
  const notifications: Array<{ level: 'info' | 'warning' | 'error'; title: LocalizedText; body?: LocalizedText }> = []
  const changedCount = { count: 0 }

  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true,
    isHubReady: () => true,
    getTargetVersion: () => '0.2.0',
    getOnlineNode: (id) => (id === 'n1' ? onlineNode : undefined),
    listOnlineNodeIds: () => (onlineNode !== undefined ? ['n1'] : []),
    hasNode: (id) => id === 'n1',
    hasUpgradeInFlight: () => false,
    describeNodeBusy: () => undefined,
    runUpgrade: async () => {
      upgradeCalls += 1
      return { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true }
    },
    publishNodeChanged: () => {
      changedCount.count += 1
    },
    publishNotification: (payload) => {
      notifications.push(payload)
    },
    log: () => {},
    policy: { busyPollMs: 10, connectDwellMs: 0, reconnectDwellMs: 0, retryBaseMs: 10, retryMaxMs: 20, now: () => 1_700_000_000_000 },
  })
  try {
    // 1. Missing installMode -> unknown_mode, no upgrade, no timer, no warning/error.
    coord.onNodeOnline('n1')
    assert.equal(upgradeCalls, 0)
    assert.equal(coord.statusOf('n1')?.status, 'unknown_mode')
    assert.equal(coord.statusOf('n1')?.nextRetryAt, undefined)
    assert.equal(coord.statusOf('n1')?.attempts, 0)
    assert.match(coord.statusOf('n1')?.reason ?? '', /did not report installMode/)

    // 2. Defensive unknown runtime value -> stays fail-closed in unknown_mode, never upgrades.
    onlineNode = { version: '0.1.0', installMode: 'custom_unknown' as unknown as NodeInstallMode }
    coord.onNodeOnline('n1')
    await delay(30)
    assert.equal(upgradeCalls, 0, 'unknown runtime installMode must never trigger runUpgrade or arm timers')
    assert.equal(coord.statusOf('n1')?.status, 'unknown_mode')
    assert.equal(coord.statusOf('n1')?.nextRetryAt, undefined)
    assert.match(coord.statusOf('n1')?.reason ?? '', /custom_unknown/)

    // 3. Reconnecting as source -> transitions cleanly to source_skipped without calling runUpgrade.
    onlineNode = { version: '0.1.0', installMode: 'source' }
    coord.onNodeOnline('n1')
    assert.equal(upgradeCalls, 0)
    assert.equal(coord.statusOf('n1')?.status, 'source_skipped')
    assert.equal(coord.statusOf('n1')?.nextRetryAt, undefined)
    assert.equal(
      notifications.filter((n) => n.level !== 'info').length,
      0,
      'neither unknown_mode nor source_skipped may emit warning/error notifications',
    )

    // 4. Reconnecting as explicit release -> clears skip and executes upgrade.
    onlineNode = { version: '0.1.0', installMode: 'release' }
    coord.onNodeOnline('n1')
    await waitFor(() => upgradeCalls === 1, 5_000, 'explicit release triggers runUpgrade')
    await waitFor(() => coord.statusOf('n1') === undefined, 5_000, 'status clears on upgrade completion')
  } finally {
    coord.dispose()
  }
  assert.equal(coord.statusOf('n1'), undefined)
  coord.onNodeOnline('n1')
  assert.equal(upgradeCalls, 1, 'disposed coordinator ignores late callbacks')
})

test('createHelmx app.close() disposes coordinator and clears kernel autoUpgradeStatusProvider', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-dispose-'))
  const app = await openHubApp(dir, { autoStart: false })
  const issued = await app.kernel.nodes.issueNodeToken('dispose-node')
  const node = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), 'dispose-node', issued.token, '0.0.1', {
    installMode: 'release',
  })
  await waitFor(
    () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'dispose-node')?.autoUpgrade?.status === 'pending',
    5_000,
    'pending autoUpgrade state attached before close',
  )
  node.close()
  await app.close()
  assert.equal(app.autoUpgrade.statusOf('dispose-node'), undefined, 'close() must dispose coordinator entries and timers')
})

test('auto-upgrade bounded retries: stays silent on intermediate failures, notifies once on exhaustion with nodes:<id> view, stops across reconnects, and recovers on manual upgrade', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-max-attempts-'))
  const app = await openHubApp(dir, {
    nodeUpgradeTimeoutMs: 1_500,
    nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 30, retryMaxMs: 60, maxAttempts: 3 },
  })
  try {
    const wsUrl = app.hub.url.replace(/^http/, 'ws')
    const events: HelmxEvent[] = []
    const off = app.kernel.events.subscribe((frame) => events.push(frame.event))
    try {
      const node1 = await provisionNode(app.hub.url, app.token, 'exhaust-node', '0.0.1', {
        installMode: 'release',
        initialPlan: {
          rpcResult: { ok: false, error: { code: 'unknown', message: 'npm install failed to start: spawn npm ENOENT' } },
        },
      })
      try {
        await waitFor(
          () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'exhaust-node')?.autoUpgrade?.exhausted === true,
          10_000,
          'exhaust-node stops automatic retries after maxAttempts',
        )
      } finally {
        node1.close()
      }

      const exhaustedInfo = app.kernel.nodes.listNodesSync().find((n) => n.id === 'exhaust-node')
      assert.equal(node1.upgradeCalls.length, 3, 'must execute exactly maxAttempts (3) auto-upgrade attempts')
      assert.equal(exhaustedInfo?.autoUpgrade?.status, 'failed')
      assert.equal(exhaustedInfo?.autoUpgrade?.attempts, 3)
      assert.equal(exhaustedInfo?.autoUpgrade?.exhausted, true)
      assert.equal(exhaustedInfo?.autoUpgrade?.nextRetryAt, undefined, 'exhausted entry must not arm retry timer')

      // Intermediate failures (attempts 1 and 2) emitted zero notifications; exhaustion emits one localized warning with view.
      const exhaustWarnings = events.filter(
        (e): e is Extract<HelmxEvent, { type: 'notification' }> =>
          e.type === 'notification' &&
          'level' in e &&
          'title' in e &&
          e.level === 'warning' &&
          /exhaust-node/.test(resolveLocalizedText(e.title, 'en')),
      )
      assert.equal(exhaustWarnings.length, 1, 'must emit exactly one warning notification upon exhaustion')
      assert.equal(exhaustWarnings[0]?.view, 'nodes:exhaust-node')
      assert.equal(resolveLocalizedText(exhaustWarnings[0]!.title, 'en'), 'Auto-upgrade failed for node exhaust-node')
      assert.equal(resolveLocalizedText(exhaustWarnings[0]!.title, 'zh-CN'), '节点 exhaust-node 自动升级失败')
      assert.match(resolveLocalizedText(exhaustWarnings[0]!.body ?? '', 'en'), /stopped after 3 failed attempts/i)
      assert.match(resolveLocalizedText(exhaustWarnings[0]!.body ?? '', 'zh-CN'), /连续失败 3 次/)
      assert.doesNotMatch(resolveLocalizedText(exhaustWarnings[0]!.body ?? '', 'en'), /ENOENT/)
      assert.match(exhaustedInfo?.autoUpgrade?.reason ?? '', /ENOENT/, 'raw diagnostics remain in NodeInfo.autoUpgrade.reason')

      // Waiting past retryMaxMs and reconnecting still must NOT trigger another automatic upgrade attempt.
      await waitFor(
        () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'exhaust-node')?.online === false,
        10_000,
        'exhaust-node offline before reconnect check',
      )
      const node2 = await connectFixtureNode(wsUrl, 'exhaust-node', node1.nodeToken, '0.0.1', {
        installMode: 'release',
        initialPlan: {
          rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
          reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
        },
      })
      try {
        await delay(100)
        assert.equal(node2.upgradeCalls.length, 0, 'exhausted node must not auto-retry on reconnect or timer')
        assert.equal(app.autoUpgrade.statusOf('exhaust-node')?.exhausted, true)

        // Manual upgrade after exhaustion remains allowed and clears exhausted autoUpgrade state upon convergence.
        const manualRes = await fetch(`${app.hub.url}/api/nodes/exhaust-node/upgrade`, {
          method: 'POST',
          headers: authHeaders(app.token),
          body: JSON.stringify({ targetVersion: hubVersion() }),
        })
        assert.equal(manualRes.status, 200)
        await waitFor(
          () => {
            const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'exhaust-node')
            return info?.online === true && info.version === hubVersion() && info.autoUpgrade === undefined
          },
          10_000,
          'manual upgrade after exhaustion clears autoUpgrade status on convergence',
        )
      } finally {
        node2.close()
      }
    } finally {
      off()
    }
  } finally {
    await app.close().catch(() => undefined)
  }
})

test('NodeAutoUpgradeCoordinator: handles new targetVersion after exhaustion and busy-error offline cleanup cleanly', async () => {
  const { HelmxError } = await import('@helmx/protocol')
  let onlineNode: { version?: string; installMode?: NodeInstallMode } | undefined = {
    version: '0.1.0',
    installMode: 'release',
  }
  let targetVersion = '0.2.0'
  let busyPollShouldFailBusy = true
  let offlineOnBusy = false
  let upgradeCalls = 0
  const notifications: Array<{ level: 'info' | 'warning' | 'error'; title: LocalizedText; body?: LocalizedText; view?: string }> = []

  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true,
    isHubReady: () => true,
    getTargetVersion: () => targetVersion,
    getOnlineNode: (id) => (id === 'n1' ? onlineNode : undefined),
    listOnlineNodeIds: () => (onlineNode !== undefined ? ['n1'] : []),
    hasNode: (id) => id === 'n1',
    hasUpgradeInFlight: () => false,
    describeNodeBusy: () => undefined,
    runUpgrade: async () => {
      upgradeCalls += 1
      if (busyPollShouldFailBusy) {
        if (offlineOnBusy) onlineNode = undefined
        throw new HelmxError('node_upgrade_busy', 'upgrade already running', 409)
      }
      throw new HelmxError('node_upgrade_failed', 'boom', 502)
    },
    publishNodeChanged: () => {},
    publishNotification: (payload) => {
      notifications.push(payload)
    },
    log: () => {},
    policy: { busyPollMs: 15, connectDwellMs: 0, reconnectDwellMs: 0, retryBaseMs: 15, retryMaxMs: 30, maxAttempts: 2 },
  })
  try {
    // 1. Busy error while node goes offline mid-RPC clears entry without leaving an armed pending timer.
    offlineOnBusy = true
    coord.onNodeOnline('n1')
    await waitFor(() => upgradeCalls === 1, 5_000, 'first busy upgrade attempt ran')
    await delay(40)
    assert.equal(coord.statusOf('n1'), undefined, 'busy error after node went offline must clear entry and timer')
    assert.equal(upgradeCalls, 1, 'must not poll busy timer after node went offline')

    // 2. Busy error while online does NOT consume failure attempts, then exhausting maxAttempts=2 for 0.2.0 stops.
    offlineOnBusy = false
    onlineNode = { version: '0.1.0', installMode: 'release' }
    coord.onNodeOnline('n1')
    await waitFor(() => {
      if (upgradeCalls >= 2 && busyPollShouldFailBusy) busyPollShouldFailBusy = false
      return coord.statusOf('n1')?.exhausted === true
    }, 5_000, 'busy retry recovers without consuming attempts, then exhausts at maxAttempts=2')
    assert.equal(coord.statusOf('n1')?.attempts, 2, 'busy race must not inflate failure attempt count')
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]?.view, 'nodes:n1')

    // 3. New Hub targetVersion resets exhaustion and allows retrying against 0.3.0.
    targetVersion = '0.3.0'
    const callsBeforeBump = upgradeCalls
    coord.onHubReady()
    await waitFor(
      () => upgradeCalls >= callsBeforeBump + 2 && coord.statusOf('n1')?.targetVersion === '0.3.0' && coord.statusOf('n1')?.exhausted === true,
      5_000,
      'new targetVersion clears previous exhaustion and retries up to maxAttempts',
    )
    assert.equal(notifications.length, 2)
  } finally {
    coord.dispose()
  }
})

test('NodeAutoUpgradeCoordinator: classifies upgrade rejections by HelmxError.code alone — terminal skips never retry, busy re-parks without consuming an attempt', async () => {
  const { HelmxError } = await import('@helmx/protocol')
  const onlineNode: { version?: string; installMode?: NodeInstallMode } = { version: '0.1.0', installMode: 'release' }
  let upgradeCalls = 0
  // Deterministic script per runUpgrade call: 1) kernel preflight source rejection shape WITHOUT any `details`
  // payload (the code alone must classify); 2) busy; 3) not_supported, held until the busy re-park was observed.
  let releaseThirdAttempt!: () => void
  const thirdAttemptGate = new Promise<void>((resolve) => {
    releaseThirdAttempt = resolve
  })
  const notifications: Array<{ level: string; title: LocalizedText; body?: LocalizedText; view?: string }> = []
  const logs: string[] = []
  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true,
    isHubReady: () => true,
    getTargetVersion: () => '0.2.0',
    getOnlineNode: () => onlineNode,
    listOnlineNodeIds: () => ['n1'],
    hasNode: () => true,
    hasUpgradeInFlight: () => false,
    describeNodeBusy: () => undefined,
    runUpgrade: async () => {
      upgradeCalls += 1
      if (upgradeCalls === 1) throw new HelmxError('node_upgrade_source_mode', 'node n1 is running in source/link mode', 501)
      if (upgradeCalls === 2) throw new HelmxError('node_upgrade_busy', 'node n1 already has an in-flight upgrade waiter', 409)
      await thirdAttemptGate
      throw new HelmxError('node_upgrade_not_supported', 'node n1 does not support upgrades (outdated @helmx/node)', 501, { nodeId: 'n1' })
    },
    publishNodeChanged: () => {},
    publishNotification: (payload) => {
      notifications.push(payload)
    },
    log: (message) => {
      logs.push(message)
    },
    // busyPollMs is wide enough for `waitFor` (10ms sampling) to observe the busy re-park before the poll fires.
    policy: { busyPollMs: 60, connectDwellMs: 0, reconnectDwellMs: 0, retryBaseMs: 10, retryMaxMs: 20, now: () => 1_700_000_000_000 },
  })
  try {
    // 1. source_mode code (no details) -> terminal source_skipped silently (no global toast) and no retry timer.
    coord.onNodeOnline('n1')
    await waitFor(() => coord.statusOf('n1')?.status === 'source_skipped', 5_000, 'source_mode rejection settles terminally')
    assert.equal(coord.statusOf('n1')?.attempts, 1)
    assert.equal(coord.statusOf('n1')?.nextRetryAt, undefined)
    assert.deepEqual(notifications, [], 'passive source_skipped must not emit global toast notifications')
    await delay(30)
    assert.equal(upgradeCalls, 1, 'terminal source_skipped arms no timer, so it never retries on its own')

    // 2. Re-evaluation as release drops the skip; a busy code re-parks on the poll timer without consuming the attempt.
    coord.onNodeOnline('n1')
    await waitFor(() => coord.statusOf('n1')?.status === 'pending', 5_000, 'busy rejection re-parks as pending')
    assert.equal(upgradeCalls, 2)
    assert.equal(coord.statusOf('n1')?.attempts, 0, 'busy rejection must not consume an attempt')
    assert.equal(typeof coord.statusOf('n1')?.nextRetryAt, 'number', 'busy re-park arms the bounded poll timer')
    assert.equal(coord.statusOf('n1')?.reason, 'another upgrade is already in progress for this node')

    // 3. The polled retry rejects with not_supported -> terminal not_supported silently (no global toast); no timer.
    await waitFor(() => upgradeCalls === 3, 5_000, 'busy poll timer triggers the next attempt')
    releaseThirdAttempt()
    await waitFor(() => coord.statusOf('n1')?.status === 'not_supported', 5_000, 'not_supported rejection settles terminally')
    assert.equal(coord.statusOf('n1')?.attempts, 1)
    assert.equal(coord.statusOf('n1')?.nextRetryAt, undefined)
    coord.onNodeOnline('n1')
    await delay(30)
    assert.equal(upgradeCalls, 3, 'terminal not_supported must not re-attempt on re-evaluation')
    assert.deepEqual(notifications, [], 'terminal not_supported must not emit global toast notifications')
    assert.ok(
      logs.some((line) => line.includes('node=n1 status=source_skipped target=0.2.0')) &&
        logs.some((line) => line.includes('node=n1 status=pending target=0.2.0 retryMs=60')) &&
        logs.some((line) => line.includes('node=n1 status=not_supported target=0.2.0')),
      'each phase change is logged with its transition',
    )
  } finally {
    releaseThirdAttempt()
    coord.dispose()
  }
})

test('NodeAutoUpgradeCoordinator: upfront handshake upgradeSupport.upgrade=false skips silently with zero attempts and clears once capable', async () => {
  assert.equal(DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS, 45_000)
  assert.equal(DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS, 60_000)
  let onlineNode: { version?: string; installMode?: NodeInstallMode; upgradeSupport?: { readonly upgrade: boolean } } | undefined = {
    version: '0.1.0',
    installMode: 'release',
    upgradeSupport: { upgrade: false },
  }
  let upgradeCalls = 0
  let nodeChangedCount = 0
  const notifications: Array<{ level: string; title: LocalizedText; body?: LocalizedText; view?: string }> = []
  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true,
    isHubReady: () => true,
    getTargetVersion: () => '0.2.0',
    getOnlineNode: (id) => (id === 'mac' ? onlineNode : undefined),
    listOnlineNodeIds: () => (onlineNode !== undefined ? ['mac'] : []),
    hasNode: (id) => id === 'mac',
    hasUpgradeInFlight: () => false,
    describeNodeBusy: () => undefined,
    runUpgrade: async () => {
      upgradeCalls += 1
      return { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true }
    },
    publishNodeChanged: () => {
      nodeChangedCount += 1
    },
    publishNotification: (payload) => {
      notifications.push(payload)
    },
    log: () => {},
    policy: { busyPollMs: 10, connectDwellMs: 0, reconnectDwellMs: 0 },
  })
  try {
    // 1. Handshake lacks upgrade support -> immediate not_supported, zero attempts, zero notifications, zero timers.
    coord.onNodeOnline('mac')
    assert.equal(upgradeCalls, 0)
    assert.equal(coord.statusOf('mac')?.status, 'not_supported')
    assert.equal(coord.statusOf('mac')?.attempts, 0)
    assert.equal(coord.statusOf('mac')?.nextRetryAt, undefined)
    assert.equal(notifications.length, 0)
    assert.equal(nodeChangedCount, 1)

    // 2. Manual retryNow rejects upfront with 501 node_upgrade_not_supported.
    assert.throws(
      () => coord.retryNow('mac'),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'node_upgrade_not_supported',
    )

    // 3. Reconnecting still without upgrade support does not emit duplicate node.changed or notifications.
    coord.onNodeOffline('mac')
    coord.onNodeOnline('mac')
    assert.equal(upgradeCalls, 0)
    assert.equal(nodeChangedCount, 1)
    assert.equal(notifications.length, 0)

    // 4. Reconnecting after upgrading @helmx/node (upgradeSupport.upgrade=true, still < targetVersion) clears skip and upgrades.
    onlineNode = { version: '0.1.5', installMode: 'release', upgradeSupport: { upgrade: true } }
    coord.onNodeOnline('mac')
    await waitFor(() => upgradeCalls === 1, 5_000, 'capable release node clears handshake not_supported and upgrades')
    await waitFor(() => coord.statusOf('mac') === undefined, 5_000, 'status clears on upgrade success')
  } finally {
    coord.dispose()
  }
})

test('NodeAutoUpgradeCoordinator: stability dwell filters DarkWake glitches, sleep/disconnect never exhausts retries, cooldown aligns backoff, and exhausted probe recovers silently', async () => {
  const { HelmxError } = await import('@helmx/protocol')
  let now = 1_700_000_000_000
  let onlineNode: { version?: string; installMode?: NodeInstallMode } | undefined = {
    version: '0.1.0',
    installMode: 'release',
  }
  let busyReason: string | undefined
  let upgradeCalls = 0
  let nextHandler: (() => Promise<NodeUpgradeResult>) | undefined
  const notifications: Array<{ level: string; title: LocalizedText; body?: LocalizedText; view?: string }> = []
  const logs: string[] = []

  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true,
    isHubReady: () => true,
    getTargetVersion: () => '0.2.0',
    getOnlineNode: (id) => (id === 'mac' ? onlineNode : undefined),
    listOnlineNodeIds: () => (onlineNode !== undefined ? ['mac'] : []),
    hasNode: (id) => id === 'mac',
    hasUpgradeInFlight: () => false,
    describeNodeBusy: () => busyReason,
    runUpgrade: async () => {
      upgradeCalls += 1
      if (nextHandler !== undefined) return await nextHandler()
      return { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true }
    },
    publishNodeChanged: () => {},
    publishNotification: (payload) => {
      notifications.push(payload)
    },
    log: (line) => {
      logs.push(line)
    },
    policy: {
      busyPollMs: 15,
      connectDwellMs: 40,
      reconnectDwellMs: 80,
      retryBaseMs: 30,
      retryMaxMs: 200,
      maxAttempts: 2,
      exhaustedProbeCooldownMs: 500,
      now: () => now,
    },
  })

  try {
    // 1. Brief connect glitch during connectDwellMs -> 0 upgrade calls, clean offline drop.
    coord.onNodeOnline('mac')
    assert.equal(coord.statusOf('mac')?.status, 'pending')
    await delay(10)
    onlineNode = undefined
    coord.onNodeOffline('mac')
    await delay(50)
    assert.equal(upgradeCalls, 0, 'brief DarkWake before connectDwellMs must not trigger upgrade')
    assert.equal(coord.statusOf('mac'), undefined)

    // 2. Stable connect passes connectDwellMs, then node_offline rejects without consuming attempts.
    onlineNode = { version: '0.1.0', installMode: 'release' }
    nextHandler = async () => {
      throw new HelmxError('node_offline', 'node offline: mac', 409)
    }
    coord.onNodeOnline('mac')
    now += 40
    await waitFor(() => upgradeCalls === 1, 5_000, 'stable connect passes connectDwellMs and attempts upgrade')
    await waitFor(() => coord.statusOf('mac') === undefined, 5_000, 'node_offline on attempt 1 clears cleanly without counting attempts')

    // 3. Mid-flight disconnect/sleep interruption backs off via transientInterrupts without exhausting retries.
    for (let i = 0; i < 3; i += 1) {
      let releaseRun!: () => void
      nextHandler = () =>
        new Promise<NodeUpgradeResult>((_resolve, reject) => {
          releaseRun = () => reject(new HelmxError('node_upgrade_unconfirmed', 'sleep disconnect', 502))
        })
      now += 1_000
      onlineNode = { version: '0.1.0', installMode: 'release' }
      coord.onNodeOnline('mac')
      now += 80
      await waitFor(() => upgradeCalls === 2 + i, 5_000, `transient run ${i + 1} starts`)
      onlineNode = undefined
      coord.onNodeOffline('mac')
      releaseRun()
      await waitFor(
        () => coord.statusOf('mac')?.status === 'failed',
        5_000,
        `transient run ${i + 1} settles as failed`,
      )
      assert.equal(coord.statusOf('mac')?.attempts, 0, 'disconnect during upgrade must not consume attempts')
      assert.equal(coord.statusOf('mac')?.exhausted, undefined, 'sleep/disconnect must never exhaust retries')
      assert.equal(notifications.length, 0, 'transient disconnects must stay silent')
    }

    // 4. Reconnect after long sleep where backoffUntil already expired MUST STILL honor reconnectDwellMs.
    now += 10_000
    onlineNode = { version: '0.1.0', installMode: 'release' }
    nextHandler = async () => {
      throw new HelmxError('node_upgrade_cooldown', 'in cooldown', 409, { retryAfterMs: 60 })
    }
    coord.onNodeOnline('mac')
    await delay(25)
    assert.equal(upgradeCalls, 4, 'reconnect after expired backoffUntil must still wait for reconnectDwellMs')
    assert.equal(coord.statusOf('mac')?.status, 'failed')
    now += 80
    await waitFor(() => upgradeCalls === 5, 5_000, 'reconnectDwellMs elapses and triggers upgrade')

    // 5. node_upgrade_cooldown aligns backoffUntil without consuming attempts or emitting notifications.
    assert.equal(coord.statusOf('mac')?.attempts, 0, 'cooldown rejection must not consume an attempt')
    assert.equal(notifications.length, 0)
    now += 100
    nextHandler = async () => {
      throw new HelmxError('node_upgrade_failed', 'disk full on continuous online node', 502)
    }
    await waitFor(() => coord.statusOf('mac')?.exhausted === true, 5_000, 'continuous online failures exhaust after maxAttempts=2')
    assert.equal(coord.statusOf('mac')?.attempts, 2)
    assert.equal(notifications.length, 1, 'exhaustion emits exactly one warning notification')

    // 6. Reconnect before exhaustedProbeCooldownMs stays suppressed; after cooldown + reconnectDwellMs it runs one silent probe.
    onlineNode = undefined
    coord.onNodeOffline('mac')
    now += 100
    onlineNode = { version: '0.1.0', installMode: 'release' }
    coord.onNodeOnline('mac')
    await delay(100)
    assert.equal(coord.statusOf('mac')?.exhausted, true, 'must not probe before exhaustedProbeCooldownMs')

    onlineNode = undefined
    coord.onNodeOffline('mac')
    now += 1_000
    onlineNode = { version: '0.1.0', installMode: 'release' }
    const callsBeforeProbe = upgradeCalls
    nextHandler = async () => {
      throw new HelmxError('node_upgrade_failed', 'still broken on probe', 502)
    }
    coord.onNodeOnline('mac')
    await delay(25)
    assert.equal(upgradeCalls, callsBeforeProbe, 'exhausted self-healing probe still respects reconnectDwellMs')
    now += 80
    await waitFor(() => upgradeCalls === callsBeforeProbe + 1, 5_000, 'self-healing probe executes after dwell')
    await waitFor(() => coord.statusOf('mac')?.exhausted === true, 5_000, 'failed probe returns cleanly to exhausted')
    assert.equal(notifications.length, 1, 'failed self-healing probe must not duplicate warning notifications')

    // 7. Exhausted node hitting busy gate during self-healing probe preserves exhausted state until idle, then succeeds.
    onlineNode = undefined
    coord.onNodeOffline('mac')
    now += 1_000
    busyReason = 'active conversation turn'
    onlineNode = { version: '0.1.0', installMode: 'release' }
    const callsWhileBusy = upgradeCalls
    nextHandler = async () => {
      onlineNode = { version: '0.2.0', installMode: 'release' }
      return { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true }
    }
    coord.onNodeOnline('mac')
    now += 80
    await delay(35)
    assert.equal(upgradeCalls, callsWhileBusy, 'exhausted probe must not interrupt busy node')
    assert.equal(coord.statusOf('mac')?.exhausted, true, 'busy gate during probe must preserve exhausted=true')
    busyReason = undefined
    await waitFor(() => coord.statusOf('mac') === undefined, 5_000, 'successful self-healing probe converges after idle and clears entry')
    assert.ok(logs.some((line) => line.includes('cooldownMs=60')), 'cooldown alignment is logged')
  } finally {
    coord.dispose()
  }
})

test('NodeAutoUpgradeCoordinator.retryNow and POST /api/nodes/:id/auto-upgrade/retry: validates eligibility, respects busy gate, passes force=true, and recovers exhausted node', async () => {
  const dir = await mkdtemp(join(rootDir, 'auto-manual-retry-'))
  const app = await openHubApp(dir, {
    nodeUpgradeTimeoutMs: 1_500,
    nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 20, retryMaxMs: 40, maxAttempts: 1 },
  })
  try {
    const node = await provisionNode(app.hub.url, app.token, 'retry-ui-node', '0.0.1', {
      installMode: 'release',
      initialPlan: {
        rpcResult: { ok: false, error: { code: 'unknown', message: 'initial failure' } },
      },
    })
    await waitFor(
      () => app.kernel.nodes.listNodesSync().find((n) => n.id === 'retry-ui-node')?.autoUpgrade?.exhausted === true,
      10_000,
      'retry-ui-node exhausts first attempt',
    )

    // Switch fixture plan to succeed only when force=true (verifies cooldown bypass without permitting downgrades)
    // and verify the HTTP route clears exhaustion and converges the node.
    node.setPlan({
      rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
      onUpgrade: async (input) => {
        if (input.force !== true) {
          return {
            ok: false,
            error: { code: 'cooldown', message: 'still in cooldown', retryAfterMs: 60_000 } as unknown as {
              code: 'invalid'
              message: string
            },
          }
        }
        const plan: FixturePlan = {
          rpcResult: { ok: true, value: { ok: true, previousVersion: '0.0.1', targetVersion: hubVersion(), upgraded: true } },
          reconnect: { candidateVersion: hubVersion(), previousVersion: '0.0.1', installMode: 'release' },
        }
        setTimeout(() => {
          void connectCandidate(
            app.hub.url.replace(/^http/, 'ws'),
            'retry-ui-node',
            node.nodeToken,
            hubVersion(),
            input.attemptId ?? '',
            plan,
          )
        }, 10).unref()
        return plan.rpcResult
      },
    })

    const retryRes = await fetch(`${app.hub.url}/api/nodes/retry-ui-node/auto-upgrade/retry`, {
      method: 'POST',
      headers: authHeaders(app.token),
    })
    assert.equal(retryRes.status, 200)
    const retryBody = (await retryRes.json()) as { ok: boolean; autoUpgrade: { status: string; targetVersion: string } }
    assert.equal(retryBody.ok, true)
    assert.equal(retryBody.autoUpgrade.targetVersion, hubVersion())

    await waitFor(
      () => {
        const info = app.kernel.nodes.listNodesSync().find((n) => n.id === 'retry-ui-node')
        return info?.online === true && info.version === hubVersion() && info.autoUpgrade === undefined
      },
      10_000,
      'manual retry endpoint bypasses cooldown with force=true and converges node',
    )

    // Already up-to-date node rejects explicitly with 409 node_already_up_to_date.
    const upToDateRes = await fetch(`${app.hub.url}/api/nodes/retry-ui-node/auto-upgrade/retry`, {
      method: 'POST',
      headers: authHeaders(app.token),
    })
    assert.equal(upToDateRes.status, 409)
    const upToDateBody = (await upToDateRes.json()) as { error: { code: string } }
    assert.equal(upToDateBody.error.code, 'node_already_up_to_date')
    node.close()
  } finally {
    await app.close().catch(() => undefined)
  }
})
})
