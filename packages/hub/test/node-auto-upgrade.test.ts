/**
 * End-to-end & unit tests for Hub-side automatic node version-follow (`NodeAutoUpgradeCoordinator`):
 * env flag, Hub-pinned version (no npm latest/downgrade), source_skipped, unknown_mode fail-closed,
 * two-phase boot startup gate, busy gate + bounded poll, backoff/reconnect/exhaustion/retryNow,
 * HelmxError.code classification, negotiated protocol, stability dwell, and dispose().
 */
import { describe, test, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { waitFor as kitWaitFor } from '@helmx/test-kit/node'
import { fixtureNodeRegisterInput, openNodeWsConnection } from '@helmx/test-kit/node-ws'
import {
  HelmxError,
  NODE_RPC_OFFER, negotiateNodeProtocol, type NodeProtocol,
  resolveLocalizedText,
  type HelmxEvent,
  type LocalizedText,
  type NodeAutoUpgradeStatus,
  type NodeInfo,
  type NodeInstallMode,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
  type NodeUpgradeRpcInput,
  type RpcResult,
} from '@helmx/protocol'
import { hubVersion } from '@helmx/kernel'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { openHubTestEnv } from './helpers/hub-test-env.js'
import {
  DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS,
  DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS,
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  type NodeAutoUpgradeRetryPolicy,
} from '../src/node-auto-upgrade.js'

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  kitWaitFor(cond, { timeoutMs, intervalMs: 10, message: `wait timed out: ${what}` })

const jsonHeaders = { headers: { 'content-type': 'application/json' } }

type CoordinatorOptions = ConstructorParameters<typeof NodeAutoUpgradeCoordinator>[0]
function createTestCoordinator(t: TestContext, overrides: Partial<CoordinatorOptions> & { policy?: NodeAutoUpgradeRetryPolicy } = {}) {
  const coord = new NodeAutoUpgradeCoordinator({
    isEnabled: () => true, isHubReady: () => true, getTargetVersion: () => '0.2.0',
    getOnlineNode: () => undefined, listOnlineNodeIds: () => [], hasNode: () => true,
    hasUpgradeInFlight: () => false, describeNodeBusy: () => undefined,
    runUpgrade: async () => ({ ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true }),
    publishNodeChanged: () => {}, publishNotification: () => {}, log: () => {},
    ...overrides,
    policy: { busyPollMs: 10, connectDwellMs: 0, reconnectDwellMs: 0, ...overrides.policy },
  })
  t.onTestFinished(() => coord.dispose())
  return coord
}

interface FixturePlan {
  rpcResult: RpcResult<NodeUpgradeResult>
  reconnect?: { candidateVersion: string; previousVersion?: string; installMode?: NodeInstallMode }
  commit?: false | { attemptId: string; version: string; previousVersion: string; pid: number }
  onUpgrade?: (input: NodeUpgradeRpcInput, callIndex: number) => Promise<RpcResult<NodeUpgradeResult>> | RpcResult<NodeUpgradeResult>
}

const okPlan = (from = '0.0.1'): FixturePlan => ({
  rpcResult: { ok: true, value: { ok: true, previousVersion: from, targetVersion: hubVersion(), upgraded: true } },
  reconnect: { candidateVersion: hubVersion(), previousVersion: from, installMode: 'release' },
})
const failPlan = (code: string, message: string): FixturePlan => ({ rpcResult: { ok: false, error: { code: code as never, message } } })

async function connectCandidate(wsUrl: string, nodeId: string, nodeToken: string, version: string, attemptId: string, plan: FixturePlan, closers: Array<() => void> = []) {
  const conn = await openNodeWsConnection(wsUrl, nodeId, {}).catch(() => undefined)
  if (!conn) return
  closers.push(conn.close)
  const reg = await conn.rpc.register(fixtureNodeRegisterInput(NODE_RPC_OFFER, { nodeId, nodeToken, version, installMode: plan.reconnect?.installMode, upgradeAttemptId: attemptId })).catch(() => undefined)
  if (!reg?.ok || plan.commit === false) return
  await conn.rpc.heartbeat(nodeId, {
    upgradeCommit: plan.commit ?? { attemptId, version, previousVersion: plan.reconnect?.previousVersion ?? '1.0.0', pid: 4321 },
  }).catch(() => undefined)
}

async function connectFixtureNode(wsUrl: string, nodeId: string, nodeToken: string, version: string, options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {}) {
  const upgradeCalls: NodeUpgradeRpcInput[] = []
  const upgradeCallTimes: number[] = []
  let checkCalls = 0
  const closers: Array<() => void> = []
  const state = { plan: options.initialPlan }
  const conn = await openNodeWsConnection(wsUrl, nodeId, {
    nodeCheckUpgrade: async (): Promise<RpcResult<NodeUpgradeCheckResult>> => {
      checkCalls += 1
      return { ok: true, value: { currentVersion: version, latestVersion: '9.9.9', updateAvailable: true } }
    },
    nodeUpgrade: async (input: NodeUpgradeRpcInput) => {
      const idx = upgradeCalls.length
      upgradeCalls.push(input); upgradeCallTimes.push(Date.now())
      const p = state.plan
      if (!p) return { ok: false, error: { code: 'unknown', message: 'no plan' } }
      if (p.onUpgrade) return p.onUpgrade(input, idx)
      if (p.reconnect) {
        setTimeout(() => { conn.close(); void connectCandidate(wsUrl, nodeId, nodeToken, p.reconnect!.candidateVersion, input.attemptId ?? '', p, closers) }, 10).unref()
      }
      return p.rpcResult
    },
  })
  const reg = await conn.rpc.register(fixtureNodeRegisterInput(NODE_RPC_OFFER, { nodeId, nodeToken, version, installMode: options.installMode }))
  if (!reg.ok) { conn.close(); throw new Error(`fixture register failed:${reg.reason ?? 'unknown'}`) }
  return {
    nodeId, upgradeCalls, upgradeCallTimes,
    get checkCalls() { return checkCalls },
    setPlan: (p: FixturePlan) => { state.plan = p },
    close: () => { for (const c of closers.splice(0)) c(); conn.close() },
  }
}

async function openHubApp(t: TestContext, options: {
  autoStart?: boolean; autoUpgradeNodes?: boolean; nodeAutoUpgradePolicy?: NodeAutoUpgradeRetryPolicy
  nodeUpgradeTimeoutMs?: number; faux?: ReturnType<typeof fauxProvider>; prefix?: string
} = {}) {
  const { faux, nodeAutoUpgradePolicy, ...hubOptions } = options
  const env = await openHubTestEnv({
    transport: 'http',
    ...hubOptions,
    builtinFactories: [],
    prefix: options.prefix ?? 'helmx-auto-upg-',
    ...(faux ? { providers: [faux.provider] } : {}),
    externalSkillRoots: [],
    nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs ?? 600,
    nodeAutoUpgradePolicy: { connectDwellMs: 0, reconnectDwellMs: 0, ...nodeAutoUpgradePolicy },
    swallowCloseError: true,
  })
  let closing: Promise<void> | undefined
  const close = () => (closing ??= env.close())
  t.onTestFinished(close)
  const nodeOf = (id: string) => env.kernel.nodes.listNodesSync().find((n) => n.id === id)
  const waitConverged = (id: string, ms = 10_000) => waitFor(() => { const n = nodeOf(id); return n?.online === true && n.version === hubVersion() && n.autoUpgrade === undefined }, ms, `${id} converged`)
  const waitOffline = (id: string, ms = 10_000) => waitFor(() => nodeOf(id)?.online === false, ms, `${id} offline`)
  return { ...env, autoUpgrade: env.app.autoUpgrade, wsUrl: env.hubUrl.replace(/^http/, 'ws'), close, nodeOf, waitConverged, waitOffline }
}

async function provisionNode(app: Awaited<ReturnType<typeof openHubApp>>, nodeId: string, version: string, options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {}) {
  const issue = await app.call<{ token: string }>('POST', '/api/nodes/issue', { nodeId })
  assert.equal(issue.status, 201)
  const { token: nodeToken } = issue.body
  return Object.assign(await connectFixtureNode(app.wsUrl, nodeId, nodeToken, version, options), { nodeToken })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('resolveAutoUpgradeNodesEnabled: enabled by default; 0/false/off/no disable explicitly', () => {
  for (const [env, expected] of [
    [{}, true], [{ HELMX_AUTO_UPGRADE_NODES: '' }, true], [{ HELMX_AUTO_UPGRADE_NODES: '1' }, true], [{ HELMX_AUTO_UPGRADE_NODES: 'true' }, true],
    [{ HELMX_AUTO_UPGRADE_NODES: '0' }, false], [{ HELMX_AUTO_UPGRADE_NODES: 'false' }, false], [{ HELMX_AUTO_UPGRADE_NODES: 'OFF' }, false], [{ HELMX_AUTO_UPGRADE_NODES: 'no' }, false],
  ] as const) {
    assert.equal(resolveAutoUpgradeNodesEnabled(env), expected)
  }
})

test('offline node renegotiates on every socket: no work, manual recovery or verified upgrade followed by a fresh candidate commit', async t => {
  const app = await openHubApp(t, { autoUpgradeNodes: true })
  const nodeId = 'protocol-rejoin'
  const { token: nodeToken } = await app.kernel.nodes.issueNodeToken(nodeId)
  const base = fixtureNodeRegisterInput(NODE_RPC_OFFER, { nodeId, nodeToken, version: '0.0.1', installMode: 'release' })
  const first = await openNodeWsConnection(app.wsUrl, nodeId, {})
  t.onTestFinished(first.close)
  assert.ok((await first.rpc.register({ ...base, version: hubVersion() })).ok)
  assert.equal(app.nodeOf(nodeId)?.online, true)
  first.close()
  await app.waitOffline(nodeId)
  assert.equal(app.nodeOf(nodeId)?.protocol, undefined)

  const incompatible = { ...base, rpcRange: { min: 2, max: 3 } }
  const work: string[] = []
  const blocked = () => { work.push('business'); throw new Error('unexpected work') }
  const handlers = { envExec: blocked, envReadTextFile: blocked, nodeTunnelOpen: blocked, nodePipeOpen: blocked }
  const denied = await openNodeWsConnection(app.wsUrl, nodeId, {
    ...handlers, nodeProbeUpgrade: () => ({ version: 1, nonce: 'wrong' }), nodeCheckUpgrade: blocked, nodeUpgrade: blocked,
  })
  t.onTestFinished(denied.close)
  const rejected = await denied.rpc.register(incompatible)
  assert.ok(rejected.ok)
  assert.deepEqual([rejected.protocol.rpcVersion, rejected.protocol.upgradeVersion], [null, null])
  const meta = app.nodeOf(nodeId)!
  assert.deepEqual([meta.online, meta.autoUpgrade?.status, meta.autoUpgrade?.attempts], [false, 'not_supported', 0])
  assert.match(meta.protocolDiagnostic!, /manually/)
  assert.match(meta.autoUpgrade!.reason!, /manually/)
  await assert.rejects(app.kernel.nodes.checkNodeUpgrade(nodeId), /manually/)
  await assert.rejects(app.kernel.nodes.upgradeNode(nodeId, { force: true }), /manually/)
  assert.throws(() => app.kernel.nodes.retryNodeAutoUpgrade(nodeId), /manually/)
  // An offline node is normalized against the Hub's own platform, so the cwd must be a valid absolute path on the test host.
  const cwd = path.resolve('repo')
  const noWork = async () => {
    assert.equal(app.kernel.envFabric.isOnline(nodeId), false)
    await assert.rejects(app.kernel.nodes.execEnv({ nodeId, cwd, command: 'echo blocked' }), { code: 'node_offline' })
    await assert.rejects(app.kernel.nodes.listNodeDirectories(nodeId), { code: 'node_offline' })
    await assert.rejects(app.kernel.envFabric.openTunnel(nodeId, { port: 80 }), { code: 'node_protocol_incompatible' })
    await assert.rejects(app.kernel.envFabric.openPipeProcess(nodeId, { command: 'blocked', cwd }), { code: 'node_protocol_incompatible' })
    assert.deepEqual(work, [])
  }
  await noWork()
  denied.close()
  await waitFor(() => !app.nodeOf(nodeId)?.protocol, 5_000, 'diagnostic socket closed')

  const upgrades: NodeUpgradeRpcInput[] = []
  const recovery = await openNodeWsConnection(app.wsUrl, nodeId, {
    ...handlers, nodeUpgrade(input: NodeUpgradeRpcInput) { upgrades.push(input); return okPlan().rpcResult },
  })
  t.onTestFinished(recovery.close)
  const accepted = await recovery.rpc.register(incompatible)
  assert.ok(accepted.ok)
  assert.deepEqual([accepted.protocol.rpcVersion, accepted.protocol.upgradeVersion], [null, 1])
  await waitFor(() => upgrades.length === 1, 5_000, 'verified channel upgrade')
  assert.equal(upgrades[0]!.targetVersion, hubVersion())
  assert.equal(await recovery.rpc.heartbeat(nodeId), true)
  await noWork()
  const closers: Array<() => void> = []
  t.onTestFinished(() => { for (const close of closers) close() })
  await connectCandidate(app.wsUrl, nodeId, nodeToken, hubVersion(), upgrades[0]!.attemptId!, okPlan(), closers)
  await app.waitConverged(nodeId)
  assert.equal(app.nodeOf(nodeId)?.protocol?.rpcVersion, 1)
  assert.deepEqual(work, [])
})

test('auto-upgrade default on (Hub-pinned, no downgrade/equal), opt-out switch, and HELMX_AUTO_UPGRADE_NODES=0', async (t) => {
  const [appOn, appOptOff] = await Promise.all([openHubApp(t, { prefix: 'auto-on-' }), openHubApp(t, { prefix: 'auto-off-', autoUpgradeNodes: false })])
  const events: HelmxEvent[] = []
  t.onTestFinished(appOn.kernel.events.subscribe((f) => events.push(f.event)))

  await Promise.all([
    (async () => {
      const node = await provisionNode(appOn, 'auto-default-node', '0.0.1', { installMode: 'release', initialPlan: okPlan() })
      await waitFor(() => node.upgradeCalls.length === 1, 10_000, 'upgrade call')
      assert.deepEqual([node.upgradeCalls[0]!.targetVersion, node.checkCalls], [hubVersion(), 0])
      await appOn.waitConverged('auto-default-node')
      assert.ok(events.some((e) => e.type === 'node.changed' && 'node' in e && e.node.id === 'auto-default-node' && e.node.autoUpgrade?.status === 'upgrading'))

      const [eq, newer] = await Promise.all([
        provisionNode(appOn, 'auto-eq-node', hubVersion(), { installMode: 'release' }),
        provisionNode(appOn, 'auto-newer-node', '9.9.9', { installMode: 'release' }),
      ])
      await delay(40)
      assert.deepEqual([eq.upgradeCalls.length, newer.upgradeCalls.length, appOn.autoUpgrade.statusOf('auto-eq-node'), appOn.autoUpgrade.statusOf('auto-newer-node')], [0, 0, undefined, undefined])
      node.close(); eq.close(); newer.close()
    })(),
    (async () => {
      const n = await provisionNode(appOptOff, 'auto-opt-off-node', '0.0.1', { installMode: 'release' })
      await delay(40)
      assert.deepEqual([n.upgradeCalls.length, appOptOff.autoUpgrade.statusOf('auto-opt-off-node')], [0, undefined])
      n.close()
    })(),
  ])

  process.env['HELMX_AUTO_UPGRADE_NODES'] = '0'
  try {
    const appOff = await openHubApp(t, { prefix: 'auto-env-off-' })
    const n = await provisionNode(appOff, 'auto-off-node', '0.0.1', { installMode: 'release' })
    await delay(40)
    assert.deepEqual([n.upgradeCalls.length, appOff.autoUpgrade.statusOf('auto-off-node')], [0, undefined])
    n.close()
  } finally { delete process.env['HELMX_AUTO_UPGRADE_NODES'] }
})

describe('node-auto-upgrade (concurrent)', { concurrent: true }, () => {
  test('source_skipped, startup gate (two-phase boot), busy gate, and close() dispose', async (t) => {
    // 1. source_skipped
    const appSrc = await openHubApp(t, { prefix: 'auto-src-' })
    const srcEvs: HelmxEvent[] = []
    t.onTestFinished(appSrc.kernel.events.subscribe((f) => srcEvs.push(f.event)))
    const srcNode = await provisionNode(appSrc, 'src-dev-node', '0.0.1', { installMode: 'source' })
    await waitFor(() => appSrc.nodeOf('src-dev-node')?.autoUpgrade?.status === 'source_skipped', 5_000, 'source_skipped')
    await delay(30)
    assert.equal(srcNode.upgradeCalls.length, 0)
    const listed = (await appSrc.call<NodeInfo[]>('GET', '/api/nodes', undefined, jsonHeaders)).body.find((n) => n.id === 'src-dev-node')
    assert.deepEqual([listed?.installMode, listed?.autoUpgrade?.status, listed?.autoUpgrade?.targetVersion], ['source', 'source_skipped', hubVersion()])
    assert.match(listed?.autoUpgrade?.reason ?? '', /source_mode/)
    assert.equal(srcEvs.some((e) => e.type === 'notification'), false)
    srcNode.close()

    // 2. Startup gate (autoStart: false) + app.close() dispose
    const appBoot = await openHubApp(t, { prefix: 'auto-boot-', autoStart: false })
    assert.equal(appBoot.kernel.started, false)
    const bootTok = (await appBoot.kernel.nodes.issueNodeToken('boot-node')).token
    const bootNode = await connectFixtureNode(appBoot.wsUrl, 'boot-node', bootTok, '0.0.1', { installMode: 'release', initialPlan: okPlan() })
    await waitFor(() => appBoot.nodeOf('boot-node')?.autoUpgrade?.status === 'pending', 5_000, 'boot pending')
    await delay(30)
    assert.equal(bootNode.upgradeCalls.length, 0)
    assert.match(appBoot.nodeOf('boot-node')?.autoUpgrade?.reason ?? '', /startup|recovery/i)
    await appBoot.kernel.start()
    await waitFor(() => bootNode.upgradeCalls.length === 1, 10_000, 'boot wake')
    await appBoot.waitConverged('boot-node')
    bootNode.close()

    const appDisp = await openHubApp(t, { prefix: 'auto-disp-', autoStart: false })
    const dispNode = await connectFixtureNode(appDisp.wsUrl, 'dispose-node', (await appDisp.kernel.nodes.issueNodeToken('dispose-node')).token, '0.0.1', { installMode: 'release' })
    await waitFor(() => appDisp.nodeOf('dispose-node')?.autoUpgrade?.status === 'pending', 5_000, 'disp pending')
    dispNode.close(); await appDisp.close()
    assert.equal(appDisp.autoUpgrade.statusOf('dispose-node'), undefined)

    // 3. Busy gate (active bound conversation turn -> bounded poll -> idle upgrade)
    let enteredTurn!: () => void; const turnStarted = new Promise<void>((r) => { enteredTurn = r })
    let releaseTurn!: (m: ReturnType<typeof fauxAssistantMessage>) => void; const held = new Promise<ReturnType<typeof fauxAssistantMessage>>((r) => { releaseTurn = r })
    const faux = fauxProvider(); faux.setResponses([async () => { enteredTurn(); return held }])
    const appBusy = await openHubApp(t, { prefix: 'auto-busy-', faux, nodeAutoUpgradePolicy: { busyPollMs: 25, retryBaseMs: 40, retryMaxMs: 100 } })
    t.onTestFinished(() => releaseTurn(fauxAssistantMessage('cleanup')))
    const busyTok = (await appBusy.kernel.nodes.issueNodeToken('busy-node')).token
    const conv = await appBusy.kernel.conversations.createConversation({ title: 'Remote', nodeId: 'busy-node', cwd: appBusy.dataDir })
    await appBusy.kernel.conversations.submitInput(conv.id, 'hold')
    await turnStarted
    assert.ok(appBusy.kernel.describeNodeBusy('busy-node'))

    const busyNode = await connectFixtureNode(appBusy.wsUrl, 'busy-node', busyTok, '0.0.1', { installMode: 'release', initialPlan: okPlan() })
    await waitFor(() => appBusy.autoUpgrade.statusOf('busy-node')?.status === 'pending', 5_000, 'busy pending')
    const t1 = appBusy.autoUpgrade.statusOf('busy-node')!.nextRetryAt!
    await waitFor(() => (appBusy.autoUpgrade.statusOf('busy-node')?.nextRetryAt ?? 0) > t1, 5_000, 'busy poll reschedule')
    assert.equal(busyNode.upgradeCalls.length, 0)
    assert.match(appBusy.nodeOf('busy-node')?.autoUpgrade?.reason ?? '', /active conversation/)

    releaseTurn(fauxAssistantMessage('done'))
    await waitFor(() => appBusy.kernel.describeNodeBusy('busy-node') === undefined, 10_000, 'idle')
    await waitFor(() => busyNode.upgradeCalls.length === 1, 10_000, 'upgrade after idle')
    await appBusy.waitConverged('busy-node')
    busyNode.close()
  })

  test('retry backoff, reconnect backoff preservation, terminal skips, and concurrency deduplication', async (t) => {
    let reconnNow = 1_700_000_000_000
    const [app, appReconn] = await Promise.all([
      openHubApp(t, { prefix: 'auto-retry-', nodeUpgradeTimeoutMs: 1_500, nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 140, retryMaxMs: 300 } }),
      openHubApp(t, { prefix: 'auto-reconn-', nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 10_000, retryMaxMs: 10_000, now: () => reconnNow } }),
    ])

    await Promise.all([
      // 1. Recoverable failure -> backoff -> attempt 2 converges
      (async () => {
        let attempts = 0
        const failedPhases: NodeAutoUpgradeStatus[] = []
        const off = app.kernel.events.subscribe((f) => {
          if (f.event.type === 'node.changed' && 'node' in f.event && f.event.node.id === 'retry-backoff-node' && f.event.node.autoUpgrade?.status === 'failed') failedPhases.push(f.event.node.autoUpgrade)
        })
        const node = await provisionNode(app, 'retry-backoff-node', '0.0.1', {
          installMode: 'release',
          initialPlan: {
            ...failPlan('unknown', 'npm 404'),
            onUpgrade: async (input) => {
              if (++attempts === 1) return failPlan('unknown', 'npm 404').rpcResult
              const p = okPlan()
              setTimeout(() => { void connectCandidate(app.wsUrl, 'retry-backoff-node', node.nodeToken, hubVersion(), input.attemptId ?? '', p) }, 10).unref()
              return p.rpcResult
            },
          },
        })
        try {
          await waitFor(() => node.upgradeCalls.length === 2, 10_000, 'retry attempt 2')
          assert.equal(failedPhases[0]?.attempts, 1)
          assert.ok(node.upgradeCallTimes[1]! >= failedPhases[0]!.nextRetryAt! - 25)
          await app.waitConverged('retry-backoff-node')
        } finally { off(); node.close() }
      })(),

      // 2. Disconnect/reconnect preserves backoffUntil; after expiry retries immediately
      (async () => {
        const c1 = await provisionNode(appReconn, 'reconn-node', '0.0.1', { installMode: 'release', initialPlan: failPlan('unknown', 'net err') })
        await waitFor(() => appReconn.nodeOf('reconn-node')?.autoUpgrade?.status === 'failed', 10_000, 'reconn failed')
        c1.close(); await appReconn.waitOffline('reconn-node')
        assert.equal(appReconn.autoUpgrade.statusOf('reconn-node')?.nextRetryAt, undefined)

        reconnNow += 100
        const early = await connectFixtureNode(appReconn.wsUrl, 'reconn-node', c1.nodeToken, '0.0.1', { installMode: 'release', initialPlan: failPlan('unknown', 'early') })
        try {
          await waitFor(() => typeof appReconn.autoUpgrade.statusOf('reconn-node')?.nextRetryAt === 'number', 5_000, 're-arm timer')
          await delay(40); assert.equal(early.upgradeCalls.length, 0)
        } finally { early.close() }
        await appReconn.waitOffline('reconn-node')

        reconnNow += 10_000
        const c2 = await connectFixtureNode(appReconn.wsUrl, 'reconn-node', c1.nodeToken, '0.0.1', { installMode: 'release', initialPlan: okPlan() })
        try {
          await waitFor(() => c2.upgradeCalls.length === 1, 10_000, 'retry after expiry')
          await appReconn.waitConverged('reconn-node')
        } finally { c2.close() }
      })(),

      // 3. Terminal not_supported & RPC source_mode defense-in-depth never retry
      (async () => {
        const u1 = await provisionNode(app, 'unsup-node', '0.0.1', { installMode: 'release', initialPlan: failPlan('not_supported', 'foreground') })
        let u2: Awaited<ReturnType<typeof connectFixtureNode>> | undefined
        try {
          await waitFor(() => app.nodeOf('unsup-node')?.autoUpgrade?.status === 'not_supported', 10_000, 'unsup')
          await delay(170); assert.equal(u1.upgradeCalls.length, 1)
          u1.close(); await app.waitOffline('unsup-node')
          u2 = await connectFixtureNode(app.wsUrl, 'unsup-node', u1.nodeToken, '0.0.1', { installMode: 'release', initialPlan: failPlan('not_supported', 'foreground') })
          await delay(50); assert.equal(u2.upgradeCalls.length, 0)
        } finally { u1.close(); u2?.close() }
      })(),
      (async () => {
        const rs = await provisionNode(app, 'rpc-src-auto', '0.0.1', { installMode: 'release', initialPlan: failPlan('source_mode', 'source mode') })
        try {
          await waitFor(() => app.nodeOf('rpc-src-auto')?.autoUpgrade?.status === 'source_skipped', 10_000, 'rpc source_skipped')
          await delay(170); assert.equal(rs.upgradeCalls.length, 1)
        } finally { rs.close() }
      })(),
    ])

    // 4. Concurrency deduplication while upgrade in flight
    let release!: (r: RpcResult<NodeUpgradeResult>) => void
    const inflight = new Promise<RpcResult<NodeUpgradeResult>>((r) => { release = r })
    const dn = await provisionNode(app, 'dedupe-node', '0.0.1', { installMode: 'release', initialPlan: { ...failPlan('unknown', ''), onUpgrade: () => inflight } })
    try {
      await waitFor(() => dn.upgradeCalls.length === 1, 10_000, 'inflight')
      app.autoUpgrade.onHubReady(); app.autoUpgrade.onHubReady()
      await delay(40); assert.equal(dn.upgradeCalls.length, 1)
      release(failPlan('not_supported', 'done').rpcResult)
      await waitFor(() => app.nodeOf('dedupe-node')?.autoUpgrade?.status === 'not_supported', 10_000, 'settled')
    } finally { dn.close() }
  })

  test('unknown_mode fail-closed for legacy nodes, bounded exhaustion + manual recovery, and POST /auto-upgrade/retry', async (t) => {
    const [appUnk, appExh, appRetry] = await Promise.all([
      openHubApp(t, { prefix: 'auto-unk-', nodeUpgradeTimeoutMs: 1_500, nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 30, retryMaxMs: 60 } }),
      openHubApp(t, { prefix: 'auto-exh-', nodeUpgradeTimeoutMs: 1_500, nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 30, retryMaxMs: 60, maxAttempts: 3 } }),
      openHubApp(t, { prefix: 'auto-mretry-', nodeUpgradeTimeoutMs: 1_500, nodeAutoUpgradePolicy: { busyPollMs: 20, retryBaseMs: 20, retryMaxMs: 40, maxAttempts: 1 } }),
    ])

    await Promise.all([
      // 1. Legacy node missing installMode -> unknown_mode, manual upgrade & release reconnect both recover
      (async () => {
        const evs: HelmxEvent[] = []
        t.onTestFinished(appUnk.kernel.events.subscribe((f) => evs.push(f.event)))
        const l1 = await provisionNode(appUnk, 'legacy-code2', '0.0.1', { initialPlan: okPlan() })
        await waitFor(() => appUnk.nodeOf('legacy-code2')?.autoUpgrade?.status === 'unknown_mode', 10_000, 'unknown_mode')
        appUnk.autoUpgrade.onHubReady(); await delay(60); assert.equal(l1.upgradeCalls.length, 0)
        const info = (await appUnk.call<NodeInfo[]>('GET', '/api/nodes', undefined, jsonHeaders)).body.find((n) => n.id === 'legacy-code2')
        assert.deepEqual([info?.installMode, info?.autoUpgrade?.status, info?.autoUpgrade?.attempts, info?.autoUpgrade?.nextRetryAt], [undefined, 'unknown_mode', 0, undefined])
        assert.equal(evs.filter((e) => e.type === 'notification').length, 0)

        l1.close(); await appUnk.waitOffline('legacy-code2')
        const l2 = await connectFixtureNode(appUnk.wsUrl, 'legacy-code2', l1.nodeToken, '0.0.1', { initialPlan: okPlan() })
        await delay(50); assert.equal(l2.upgradeCalls.length, 0)
        const man = await appUnk.call('POST', '/api/nodes/legacy-code2/upgrade', { targetVersion: hubVersion() })
        assert.equal(man.status, 200)
        await appUnk.waitConverged('legacy-code2'); l2.close()

        const rec = await provisionNode(appUnk, 'legacy-to-release', '0.0.1')
        await waitFor(() => appUnk.nodeOf('legacy-to-release')?.autoUpgrade?.status === 'unknown_mode', 10_000, 'rec unknown_mode')
        rec.close(); await appUnk.waitOffline('legacy-to-release')
        const rel = await connectFixtureNode(appUnk.wsUrl, 'legacy-to-release', rec.nodeToken, '0.0.1', { installMode: 'release', initialPlan: okPlan() })
        await waitFor(() => rel.upgradeCalls.length === 1, 10_000, 'release reconnect upgrades')
        await appUnk.waitConverged('legacy-to-release'); rel.close()
      })(),

      // 2. Bounded retries exhaust with 1 localized warning notification, stay exhausted on reconnect, manual upgrade clears
      (async () => {
        const evs: HelmxEvent[] = []
        t.onTestFinished(appExh.kernel.events.subscribe((f) => evs.push(f.event)))
        const n1 = await provisionNode(appExh, 'exhaust-node', '0.0.1', { installMode: 'release', initialPlan: failPlan('unknown', 'spawn npm ENOENT') })
        try { await waitFor(() => appExh.nodeOf('exhaust-node')?.autoUpgrade?.exhausted === true, 10_000, 'exhausted') } finally { n1.close() }
        const ex = appExh.nodeOf('exhaust-node')!.autoUpgrade!
        assert.deepEqual([n1.upgradeCalls.length, ex.status, ex.attempts, ex.exhausted, ex.nextRetryAt], [3, 'failed', 3, true, undefined])
        const warns = evs.filter((e): e is Extract<HelmxEvent, { type: 'notification' }> => e.type === 'notification' && 'level' in e && e.level === 'warning' && /exhaust-node/.test(resolveLocalizedText(e.title, 'en')))
        assert.equal(warns.length, 1)
        assert.equal(warns[0]!.view, 'nodes:exhaust-node')
        assert.equal(resolveLocalizedText(warns[0]!.title, 'zh-CN'), '节点 exhaust-node 自动升级失败')
        assert.doesNotMatch(resolveLocalizedText(warns[0]!.body ?? '', 'en'), /ENOENT/)
        assert.match(ex.reason ?? '', /ENOENT/)

        await appExh.waitOffline('exhaust-node')
        const n2 = await connectFixtureNode(appExh.wsUrl, 'exhaust-node', n1.nodeToken, '0.0.1', { installMode: 'release', initialPlan: okPlan() })
        t.onTestFinished(() => n2.close())
        await delay(80); assert.equal(n2.upgradeCalls.length, 0)
        assert.equal((await appExh.call('POST', '/api/nodes/exhaust-node/upgrade', { targetVersion: hubVersion() })).status, 200)
        await appExh.waitConverged('exhaust-node')
      })(),

      // 3. POST /api/nodes/:id/auto-upgrade/retry passes force=true, converges, then rejects 409 node_already_up_to_date
      (async () => {
        const n = await provisionNode(appRetry, 'retry-ui-node', '0.0.1', { installMode: 'release', initialPlan: failPlan('unknown', 'init fail') })
        t.onTestFinished(() => n.close())
        await waitFor(() => appRetry.nodeOf('retry-ui-node')?.autoUpgrade?.exhausted === true, 10_000, 'exhaust 1')
        n.setPlan({
          ...okPlan(),
          onUpgrade: async (input) => {
            if (input.force !== true) return { ok: false, error: { code: 'cooldown', message: 'cooldown', retryAfterMs: 60_000 } as never }
            const p = okPlan()
            setTimeout(() => { void connectCandidate(appRetry.wsUrl, 'retry-ui-node', n.nodeToken, hubVersion(), input.attemptId ?? '', p) }, 10).unref()
            return p.rpcResult
          },
        })
        const r = await appRetry.request('POST', '/api/nodes/retry-ui-node/auto-upgrade/retry', undefined, jsonHeaders)
        assert.equal(r.status, 200)
        assert.equal(((await r.json()) as any).autoUpgrade.targetVersion, hubVersion())
        await appRetry.waitConverged('retry-ui-node')
        const r2 = await appRetry.request('POST', '/api/nodes/retry-ui-node/auto-upgrade/retry', undefined, jsonHeaders)
        assert.equal(r2.status, 409)
        assert.equal(((await r2.json()) as any).error.code, 'node_already_up_to_date')
      })(),
    ])
  })

  test('NodeAutoUpgradeCoordinator unit state machine: installMode/protocol gates, error-code classification, target bump, and dwell/probe lifecycle', async (t) => {
    assert.deepEqual([DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS, DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS], [45_000, 60_000])

    // 1. installMode & negotiated protocol state transitions + dispose
    const protocol = negotiateNodeProtocol(NODE_RPC_OFFER)
    let online: { version?: string; installMode?: NodeInstallMode; protocol: NodeProtocol } | undefined = { version: '0.1.0', protocol }
    let calls = 0; let changed = 0
    const notifs: Array<{ level: string; title: LocalizedText; view?: string }> = []
    const c1 = createTestCoordinator(t, {
      getOnlineNode: (id) => (id === 'n1' ? online : undefined), listOnlineNodeIds: () => (online ? ['n1'] : []), hasNode: (id) => id === 'n1',
      runUpgrade: async () => ({ ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: (++calls, true) }),
      publishNodeChanged: () => { changed++ }, publishNotification: (p) => notifs.push(p),
      policy: { retryBaseMs: 10, retryMaxMs: 20, now: () => 1_700_000_000_000 },
    })
    for (const [node, expectedStatus, reasonRe] of [
      [{ version: '0.1.0' }, 'unknown_mode', /did not report installMode/],
      [{ version: '0.1.0', installMode: 'custom_unknown' as NodeInstallMode }, 'unknown_mode', /custom_unknown/],
      [{ version: '0.1.0', installMode: 'source' as NodeInstallMode }, 'source_skipped', /source_mode/],
      [{ version: '0.1.0', installMode: 'release' as NodeInstallMode, protocol: negotiateNodeProtocol({ ...NODE_RPC_OFFER, upgradeRange: null }) }, 'not_supported', /.+/],
    ] as const) {
      online = { protocol, ...node }; c1.onNodeOnline('n1')
      assert.equal(c1.statusOf('n1')?.status, expectedStatus)
      assert.equal(c1.statusOf('n1')?.nextRetryAt, undefined)
      assert.match(c1.statusOf('n1')?.reason ?? '', reasonRe)
    }
    assert.deepEqual([calls, notifs.length], [0, 0])
    assert.throws(() => c1.retryNow('n1'), (e: unknown) => (e as { code?: string }).code === 'node_upgrade_not_supported')
    const chBefore = changed; c1.onNodeOffline('n1'); c1.onNodeOnline('n1'); assert.equal(changed, chBefore)
    online = { version: '0.1.5', installMode: 'release', protocol }
    c1.onNodeOnline('n1')
    await waitFor(() => calls === 1 && c1.statusOf('n1') === undefined, 5_000, 'capable release upgrades')
    c1.dispose(); c1.onNodeOnline('n1'); assert.equal(calls, 1)

    // 2. HelmxError.code classification + busy offline cleanup + targetVersion bump clearing exhaustion
    let target = '0.2.0'; let n2: typeof online | undefined = { version: '0.1.0', installMode: 'release', protocol }
    let c2Calls = 0; const logs2: string[] = []; const notifs2: Array<{ view?: string }> = []
    const errSeq: Array<() => Promise<never>> = [
      async () => { throw new HelmxError('node_upgrade_source_mode', 'src', 501) },
      async () => { throw new HelmxError('node_upgrade_busy', 'busy', 409) },
      async () => { throw new HelmxError('node_upgrade_not_supported', 'unsup', 501) },
    ]
    const c2 = createTestCoordinator(t, {
      getTargetVersion: () => target, getOnlineNode: () => n2, listOnlineNodeIds: () => (n2 ? ['n1'] : []),
      runUpgrade: async () => { const fn = errSeq[c2Calls++]; if (fn) return fn(); throw new HelmxError('node_upgrade_failed', 'boom', 502) },
      publishNotification: (p) => notifs2.push(p), log: (l) => logs2.push(l),
      policy: { busyPollMs: 20, retryBaseMs: 15, retryMaxMs: 30, maxAttempts: 2, now: () => 1_700_000_000_000 },
    })
    c2.onNodeOnline('n1'); await waitFor(() => c2.statusOf('n1')?.status === 'source_skipped', 5_000, 'src skip')
    c2.onNodeOnline('n1'); await waitFor(() => c2.statusOf('n1')?.status === 'pending' && c2.statusOf('n1')?.attempts === 0, 5_000, 'busy repark')
    await waitFor(() => c2.statusOf('n1')?.status === 'not_supported', 5_000, 'unsup terminal')
    assert.ok(logs2.some((l) => l.includes('status=source_skipped')) && logs2.some((l) => l.includes('status=not_supported')))
    target = '0.3.0'; c2.onHubReady()
    await waitFor(() => c2.statusOf('n1')?.exhausted === true && c2.statusOf('n1')?.targetVersion === '0.3.0', 5_000, 'target bump retries & exhausts')
    assert.equal(notifs2.length, 1); assert.equal(notifs2[0]?.view, 'nodes:n1')

    // Busy-error offline cleanup
    let n3: typeof online | undefined = { version: '0.1.0', installMode: 'release', protocol }
    let c3Calls = 0
    const c3 = createTestCoordinator(t, {
      getOnlineNode: () => n3, listOnlineNodeIds: () => (n3 ? ['n1'] : []),
      runUpgrade: async () => { c3Calls++; n3 = undefined; throw new HelmxError('node_upgrade_busy', 'busy', 409) },
      policy: { busyPollMs: 15, retryBaseMs: 15, retryMaxMs: 30 },
    })
    c3.onNodeOnline('n1'); await waitFor(() => c3Calls === 1, 5_000, 'c3 busy'); await delay(35)
    assert.deepEqual([c3.statusOf('n1'), c3Calls], [undefined, 1])

    // 3. Stability dwell (DarkWake), sleep disconnects never exhaust, cooldown alignment, exhausted self-healing probe
    let now = 1_700_000_000_000; let mac: typeof online | undefined = { version: '0.1.0', installMode: 'release', protocol }
    let busyReason: string | undefined; let macCalls = 0; let handler: (() => Promise<NodeUpgradeResult>) | undefined
    const macNotifs: unknown[] = []; const macLogs: string[] = []
    const cm = createTestCoordinator(t, {
      getOnlineNode: (id) => (id === 'mac' ? mac : undefined), listOnlineNodeIds: () => (mac ? ['mac'] : []), hasNode: (id) => id === 'mac',
      describeNodeBusy: () => busyReason,
      runUpgrade: async () => { macCalls++; return handler ? handler() : { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true } },
      publishNotification: (p) => macNotifs.push(p), log: (l) => macLogs.push(l),
      policy: { busyPollMs: 15, connectDwellMs: 40, reconnectDwellMs: 80, retryBaseMs: 30, retryMaxMs: 200, maxAttempts: 2, exhaustedProbeCooldownMs: 500, now: () => now },
    })
    // Brief DarkWake filtered
    cm.onNodeOnline('mac'); await delay(10); mac = undefined; cm.onNodeOffline('mac'); await delay(50)
    assert.deepEqual([macCalls, cm.statusOf('mac')], [0, undefined])
    // node_offline clears without counting attempt
    mac = { version: '0.1.0', installMode: 'release', protocol }; handler = async () => { throw new HelmxError('node_offline', 'off', 409) }
    cm.onNodeOnline('mac'); now += 40
    await waitFor(() => macCalls === 1 && cm.statusOf('mac') === undefined, 5_000, 'offline clears')
    // Repeated sleep disconnects never exhaust
    for (let i = 0; i < 3; i++) {
      let rejRun!: () => void
      handler = () => new Promise<NodeUpgradeResult>((_r, rej) => { rejRun = () => rej(new HelmxError('node_upgrade_unconfirmed', 'sleep', 502)) })
      now += 1_000; mac = { version: '0.1.0', installMode: 'release', protocol }; cm.onNodeOnline('mac'); now += 80
      await waitFor(() => macCalls === 2 + i, 5_000, `sleep ${i}`)
      mac = undefined; cm.onNodeOffline('mac'); rejRun()
      await waitFor(() => cm.statusOf('mac')?.status === 'failed', 5_000, `sleep fail ${i}`)
      assert.deepEqual([cm.statusOf('mac')?.attempts, cm.statusOf('mac')?.exhausted, macNotifs.length], [0, undefined, 0])
    }
    // Cooldown alignment -> continuous online failures exhaust
    now += 10_000; mac = { version: '0.1.0', installMode: 'release', protocol }
    handler = async () => { throw new HelmxError('node_upgrade_cooldown', 'cd', 409, { retryAfterMs: 60 }) }
    cm.onNodeOnline('mac'); await delay(25); assert.equal(macCalls, 4)
    now += 80; await waitFor(() => macCalls === 5, 5_000, 'cooldown hit')
    assert.equal(cm.statusOf('mac')?.attempts, 0)
    now += 100; handler = async () => { throw new HelmxError('node_upgrade_failed', 'disk full', 502) }
    await waitFor(() => cm.statusOf('mac')?.exhausted === true, 5_000, 'exhausted')
    assert.deepEqual([cm.statusOf('mac')?.attempts, macNotifs.length], [2, 1])

    // Exhausted self-healing probe respects probe cooldown, dwell, busy gate, and recovers silently
    mac = undefined; cm.onNodeOffline('mac'); now += 100; mac = { version: '0.1.0', installMode: 'release', protocol }; cm.onNodeOnline('mac'); await delay(80)
    assert.equal(cm.statusOf('mac')?.exhausted, true)
    mac = undefined; cm.onNodeOffline('mac'); now += 1_000; mac = { version: '0.1.0', installMode: 'release', protocol }
    const beforeProbe = macCalls; handler = async () => { throw new HelmxError('node_upgrade_failed', 'still broken', 502) }
    cm.onNodeOnline('mac'); now += 80
    await waitFor(() => macCalls === beforeProbe + 1 && cm.statusOf('mac')?.exhausted === true, 5_000, 'failed probe')
    assert.equal(macNotifs.length, 1)

    mac = undefined; cm.onNodeOffline('mac'); now += 1_000; busyReason = 'active turn'; mac = { version: '0.1.0', installMode: 'release', protocol }
    const beforeBusyProbe = macCalls
    handler = async () => { mac = { version: '0.2.0', installMode: 'release', protocol }; return { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true } }
    cm.onNodeOnline('mac'); now += 80; await delay(35)
    assert.deepEqual([macCalls, cm.statusOf('mac')?.exhausted], [beforeBusyProbe, true])
    busyReason = undefined
    await waitFor(() => cm.statusOf('mac') === undefined, 5_000, 'probe recovers after idle')
    assert.ok(macLogs.some((l) => l.includes('cooldownMs=60')))
  })
})
