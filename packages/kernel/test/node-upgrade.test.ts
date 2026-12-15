import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { waitFor as kitWaitFor } from '@helmx/test-kit/node'
import { fixtureNodeRegisterInput, openNodeWsConnection } from '@helmx/test-kit/node-ws'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import type {
  HelmxEvent,
  NodeHeartbeatInput,
  NodeInstallMode,
  NodeRegisterInput,
  NodeRegisterResult,
  NodeUpgradeCheckResult,
  NodeUpgradeResult,
  NodeUpgradeRpcInput,
  RpcResult,
} from '@helmx/protocol'
import { attachNodeWsGateway, NodeRegistry, HelmxUpgradeBusyError, HelmxUpgradeTimeoutError } from '@helmx/envfabric'
import { startHub } from '@helmx/hub-http'
import { hubVersion, normalizeExplicitVersion, compareStrictSemVer } from '../src/runtime/semver.js'
import type { CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  kitWaitFor(cond, { timeoutMs, intervalMs: 25, message: `wait timed out: ${what}` })

type WsLike = import('ws').WebSocket

class RegistrySocket {
  readonly #listeners = new Map<string, Set<() => void>>()
  OPEN = 1
  CLOSED = 3
  readyState = 1
  on(event: string, listener: () => void): void {
    let set = this.#listeners.get(event)
    if (!set) this.#listeners.set(event, (set = new Set()))
    set.add(listener)
  }
  once(event: string, listener: () => void): void {
    const wrapped = () => { this.#listeners.get(event)?.delete(wrapped); listener() }
    this.on(event, wrapped)
  }
  emit(event: string): void { for (const fn of [...(this.#listeners.get(event) ?? [])]) fn() }
  close(): void { this.readyState = 3; this.emit('close') }
}

function useRegistry(t: CleanupRegistrar): NodeRegistry {
  const registry = new NodeRegistry({ authenticate: () => true })
  t.onTestFinished(() => registry.close())
  return registry
}

async function registerRaw(
  registry: NodeRegistry,
  nodeId: string,
  extra: { version?: string; installMode?: NodeInstallMode; upgradeAttemptId?: string; capabilities?: unknown } = {},
) {
  const socket = new RegistrySocket()
  const outcome = await registry.register(
    socket as unknown as WsLike,
    {
      nodeId, token: `${nodeId}:secret`, hostname: 'upgrade-probe', platform: 'test',
      ...(extra.version !== undefined ? { version: extra.version } : {}),
      ...(extra.installMode !== undefined ? { installMode: extra.installMode } : {}),
      ...(extra.upgradeAttemptId !== undefined ? { upgradeAttemptId: extra.upgradeAttemptId } : {}),
      ...(extra.capabilities !== undefined ? { capabilities: extra.capabilities as never } : {}),
    },
    () => ({ $close() {} }) as never,
  )
  return { socket, outcome }
}

const OK_UPGRADE_RPC: RpcResult<NodeUpgradeResult> = {
  ok: true,
  value: { ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true },
}

test('semver helpers: normalizeExplicitVersion, compareStrictSemVer, and hubVersion', () => {
  assert.equal(normalizeExplicitVersion('1.2.3'), '1.2.3')
  assert.equal(normalizeExplicitVersion(' v1.2.3 '), '1.2.3')
  assert.equal(normalizeExplicitVersion('V2.0.0-rc.1+build.5'), '2.0.0-rc.1+build.5')
  for (const bad of ['1.2', 'vv1.2.3', 'latest', '1.2.3.4']) assert.throws(() => normalizeExplicitVersion(bad), /SemVer/)

  for (const [a, b, expected] of [
    ['1.2.3', '1.2.3', 0], ['0.9.9', '1.0.0', -1], ['1.10.0', '1.9.0', 1],
    ['1.0.0-alpha', '1.0.0', -1], ['1.0.0-alpha.1', '1.0.0-alpha.2', -1],
    ['1.0.0-2', '1.0.0-10', -1], ['1.0.0-alpha', '1.0.0-beta', -1],
  ] as const) {
    assert.equal(compareStrictSemVer(a, b), expected)
  }
  assert.match(hubVersion(), /^\d+\.\d+\.\d+/)
})

describe('node-upgrade (concurrent)', { concurrent: true }, () => {
  test('registry.register validation and beginUpgrade/commit matching, rejection, busy, disconnect, and timeout', async (t) => {
    const registry = useRegistry(t)
    for (const [id, extra, reason] of [
      ['n1', { version: '' }, 'invalid version'],
      ['n2', { upgradeAttemptId: '' }, 'invalid upgradeAttemptId'],
      ['n3', { installMode: 'dev' as unknown as NodeInstallMode }, 'invalid installMode'],
      ['n4', { capabilities: { upgrades: 'yes' } }, 'invalid capabilities'],
    ] as const) {
      const r = await registerRaw(registry, id, extra)
      assert.equal(r.outcome.accepted, false)
      assert.equal(r.outcome.reason, reason)
    }
    assert.equal((await registerRaw(registry, 'n-src', { version: '0.2.0', installMode: 'source' })).outcome.accepted, true)
    assert.equal(registry.get('n-src')?.installMode, 'source')
    assert.equal((await registerRaw(registry, 'n-legacy', { version: '0.2.0' })).outcome.accepted, true)
    assert.equal(registry.get('n-legacy')?.installMode, undefined)

    // Solo commit without waiter (local CLI upgrade) ACKs true
    const { socket: solo } = await registerRaw(registry, 'n-cli', { version: '2.0.0', upgradeAttemptId: 'cli-1' })
    assert.equal(registry.noteHeartbeat('n-cli', solo as unknown as WsLike, {
      upgradeCommit: { attemptId: 'cli-1', version: '2.0.0', previousVersion: '1.9.0', pid: 11 },
    }), true)

    // Registration alone never resolves waiter; bad commits & forged socket rejected; matching commit resolves
    const { socket: origSock } = await registerRaw(registry, 'u1', { version: '1.0.0' })
    const handle = registry.beginUpgrade('u1', { attemptId: 'a1', targetVersion: '1.1.0', previousVersion: '1.0.0', timeoutMs: 5_000 })
    assert.throws(() => registry.beginUpgrade('u1', { attemptId: 'a2', targetVersion: '1.2.0', previousVersion: '1.0.0', timeoutMs: 1_000 }), HelmxUpgradeBusyError)
    let settled = false
    void handle.result.then(() => { settled = true }, () => { settled = true })

    origSock.close()
    await delay(50)
    assert.equal(registry.hasUpgradeWaiter('u1'), true)

    const cand = await registerRaw(registry, 'u1', { version: '1.1.0', upgradeAttemptId: 'a1' })
    assert.equal(cand.outcome.accepted, true)
    await delay(100)
    assert.equal(settled, false)

    for (const bad of [
      { attemptId: 'other', version: '1.1.0', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '9.9.9', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '1.1.0', previousVersion: '0.0.1', pid: 1 },
      { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: -3 },
      { attemptId: 'a1' } as never,
    ]) {
      assert.equal(registry.noteHeartbeat('u1', cand.socket as unknown as WsLike, { upgradeCommit: bad }), false)
    }
    const { socket: stranger } = await registerRaw(registry, 'u2', { version: '1.1.0', upgradeAttemptId: 'a1' })
    assert.equal(registry.noteHeartbeat('u1', stranger as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 1 },
    }), false)
    assert.equal(registry.noteHeartbeat('u1', cand.socket as unknown as WsLike, {}), true)
    assert.equal(registry.hasUpgradeWaiter('u1'), true)

    assert.equal(registry.noteHeartbeat('u1', cand.socket as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 4242 },
    }), true)
    assert.deepEqual(await handle.result, { ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true, pid: 4242 })
    assert.equal(registry.hasUpgradeWaiter('u1'), false)
    stranger.close()

    // Cancel & timeout paths
    const r2 = useRegistry(t)
    await registerRaw(r2, 'u-cancel', { version: '1.0.0' })
    const hCancel = r2.beginUpgrade('u-cancel', { attemptId: 'c1', targetVersion: '1.1.0', previousVersion: '1.0.0', timeoutMs: 5_000 })
    hCancel.cancel()
    await assert.rejects(hCancel.result)

    await registerRaw(r2, 'u-timeout', { version: '1.0.0' })
    const hTimeout = r2.beginUpgrade('u-timeout', { attemptId: 't1', targetVersion: '1.1.0', previousVersion: '1.0.0', timeoutMs: 200 })
    await assert.rejects(hTimeout.result, HelmxUpgradeTimeoutError)
    assert.equal(r2.hasUpgradeWaiter('u-timeout'), false)
  })

  interface FixturePlan {
    rpcResult: RpcResult<NodeUpgradeResult>
    hang?: boolean
    reconnect?: { candidateVersion: string; previousVersion?: string; installMode?: NodeInstallMode }
    commit?: false | { attemptId: string; version: string; previousVersion: string; pid: number }
    commitDelayMs?: number
    deferReplyUntilReplaced?: boolean
  }

  interface HubApp {
    kernel: TestRuntime
    hub: Awaited<ReturnType<typeof startHub>>
    token: string
    close(): Promise<void>
  }

  async function connectCandidate(
    wsUrl: string, nodeId: string, nodeToken: string, version: string, attemptId: string,
    plan: FixturePlan, candidateClosers: Array<() => void>,
  ) {
    const conn = await openNodeWsConnection(wsUrl, nodeId, {}).catch(() => undefined)
    if (!conn) return
    candidateClosers.push(conn.close)
    const outcome = await conn.rpc
      .register(fixtureNodeRegisterInput({ nodeId, nodeToken, version, installMode: plan.reconnect?.installMode, upgradeAttemptId: attemptId }))
      .catch(() => undefined)
    const commit = plan.commit
    if (!outcome?.ok || commit === false) return
    const sendCommit = async () => {
      const payload: NodeHeartbeatInput = {
        upgradeCommit: commit ?? { attemptId, version, previousVersion: plan.reconnect?.previousVersion ?? '1.0.0', pid: 4321 },
      }
      await conn.rpc.heartbeat(nodeId, payload).catch(() => undefined)
    }
    if ((plan.commitDelayMs ?? 0) > 0) setTimeout(() => { void sendCommit() }, plan.commitDelayMs).unref()
    else await sendCommit()
  }

  async function connectFixtureNode(
    wsUrl: string, nodeId: string, nodeToken: string, version: string,
    options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
  ) {
    const upgradeCalls: NodeUpgradeRpcInput[] = []
    const candidateClosers: Array<() => void> = []
    const state = { plan: options.initialPlan as FixturePlan | undefined }
    const connection = await openNodeWsConnection(wsUrl, nodeId, {
      nodeCheckUpgrade: async () => ({ ok: true, value: { currentVersion: version, latestVersion: '9.9.9', updateAvailable: true } }) as RpcResult<NodeUpgradeCheckResult>,
      nodeUpgrade: async (input: NodeUpgradeRpcInput) => {
        upgradeCalls.push(input)
        const plan = state.plan
        if (!plan) return { ok: false, error: { code: 'unknown', message: 'no fixture upgrade plan' } }
        if (plan.hang) return new Promise<RpcResult<NodeUpgradeResult>>(() => undefined)
        if (plan.reconnect) {
          const { candidateVersion } = plan.reconnect
          const attemptId = input.attemptId ?? ''
          setTimeout(() => {
            connection.close()
            void connectCandidate(wsUrl, nodeId, nodeToken, candidateVersion, attemptId, plan, candidateClosers)
          }, 30).unref()
        }
        if (plan.deferReplyUntilReplaced) return new Promise<RpcResult<NodeUpgradeResult>>(() => undefined)
        return plan.rpcResult
      },
    })
    const reg = await connection.rpc.register(fixtureNodeRegisterInput({ nodeId, nodeToken, version, installMode: options.installMode }))
    if (!reg.ok) { connection.close(); throw new Error(`fixture register failed: ${reg.reason ?? 'unknown'}`) }
    return {
      nodeId, upgradeCalls,
      setPlan(plan: FixturePlan) { state.plan = plan },
      close() { for (const c of candidateClosers.splice(0)) c(); connection.close() },
    }
  }

  async function openHubApp(t: CleanupRegistrar, options: { autoResume?: boolean; nodeUpgradeTimeoutMs?: number } = {}): Promise<HubApp> {
    const kernel = await openTestRuntime(t, {
      prefix: 'helmx-node-upgrade-',
      nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs ?? 250,
      ...(options.autoResume !== undefined ? { autoResume: options.autoResume } : {}),
    })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      await hub.close().catch(() => undefined)
      await kernel.close().catch(() => undefined)
    }
    t.onTestFinished(close)
    const { token } = (await kernel.auth.status()).configured
      ? await kernel.auth.login('node-upgrade-pass-12345')
      : await kernel.auth.setup('node-upgrade-pass-12345')
    return { kernel, hub, token, close }
  }

  const authHeaders = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
  const postUpgrade = (app: HubApp, nodeId: string, body: unknown = { targetVersion: '1.1.0' }) =>
    fetch(`${app.hub.url}/api/nodes/${nodeId}/upgrade`, { method: 'POST', headers: authHeaders(app.token), body: JSON.stringify(body) })

  async function provisionNode(
    t: CleanupRegistrar, app: HubApp, nodeId: string, version: string,
    options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
  ) {
    const issue = await fetch(`${app.hub.url}/api/nodes/issue`, { method: 'POST', headers: authHeaders(app.token), body: JSON.stringify({ nodeId }) })
    assert.equal(issue.status, 201)
    const { token: nodeToken } = (await issue.json()) as { token: string }
    const connected = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), nodeId, nodeToken, version, options)
    t.onTestFinished(() => connected.close())
    return Object.assign(connected, { nodeToken })
  }

  test('upgrade happy paths: v-prefix normalization, late commit, in-flight takeover commit, and real previousVersion', async (t) => {
    const app = await openHubApp(t, { nodeUpgradeTimeoutMs: 5_000 })

    const n1 = await provisionNode(t, app, 'up-ok', '1.0.0')
    n1.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' } })
    const r1 = await postUpgrade(app, 'up-ok', { targetVersion: ' v1.1.0 ' })
    assert.equal(r1.status, 200)
    const b1 = (await r1.json()) as NodeUpgradeResult
    assert.equal(b1.ok, true)
    assert.equal(b1.upgraded, true)
    assert.equal(b1.targetVersion, '1.1.0')
    assert.equal(b1.previousVersion, '1.0.0')
    assert.equal(typeof b1.pid, 'number')
    assert.equal(n1.upgradeCalls[0]!.targetVersion, '1.1.0')
    assert.match(n1.upgradeCalls[0]!.attemptId ?? '', /^[0-9a-f]{32}$/)

    const n2 = await provisionNode(t, app, 'up-late', '1.0.0')
    n2.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' }, commitDelayMs: 50 })
    const r2 = await postUpgrade(app, 'up-late')
    assert.equal(r2.status, 200)
    assert.equal(((await r2.json()) as NodeUpgradeResult).targetVersion, '1.1.0')

    const n3 = await provisionNode(t, app, 'up-inflight', '1.0.0')
    n3.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' }, deferReplyUntilReplaced: true, commitDelayMs: 50 })
    const r3 = await postUpgrade(app, 'up-inflight')
    assert.equal(r3.status, 200)
    const b3 = (await r3.json()) as NodeUpgradeResult
    assert.equal(b3.targetVersion, '1.1.0')
    assert.equal(b3.previousVersion, '1.0.0')
    assert.ok(Number.isInteger(b3.pid) && b3.pid! > 0)
  })

  test('upgrade failures, no-op, validation boundaries, source-mode 501, cooldown 409, and retry delegation', async (t) => {
    const app = await openHubApp(t)

    // Local 400, unknown 404, offline 409
    assert.equal((await postUpgrade(app, 'local', {})).status, 400)
    assert.equal((await fetch(`${app.hub.url}/api/nodes/ghost/upgrade/check`, { headers: authHeaders(app.token) })).status, 404)
    await fetch(`${app.hub.url}/api/nodes/issue`, { method: 'POST', headers: authHeaders(app.token), body: JSON.stringify({ nodeId: 'up-offline' }) })
    const offRes = await postUpgrade(app, 'up-offline', {})
    assert.equal(offRes.status, 409)
    assert.equal(((await offRes.json()) as { error: { code: string } }).error.code, 'node_offline')

    // Upgrade check pass-through & invalid query/body validation
    const nCheck = await provisionNode(t, app, 'up-check', '1.0.0')
    const checkRes = await fetch(`${app.hub.url}/api/nodes/up-check/upgrade/check`, { headers: authHeaders(app.token) })
    assert.equal(checkRes.status, 200)
    assert.deepEqual(await checkRes.json(), { currentVersion: '1.0.0', latestVersion: '9.9.9', updateAvailable: true })
    assert.equal((await fetch(`${app.hub.url}/api/nodes/up-check/upgrade/check?registryUrl=ftp://x`, { headers: authHeaders(app.token) })).status, 400)
    for (const invalidBody of [
      { attemptId: 'user-controlled' }, { force: 'yes' }, { registryUrl: 'javascript:alert(1)' },
      { targetVersion: 'latest' }, { targetVersion: null }, { registryUrl: null },
    ]) {
      assert.equal((await postUpgrade(app, 'up-check', invalidBody)).status, 400)
    }

    // Structured node rejections (400/501/502) & explicit no-op vs ok:false
    for (const [code, status] of [['invalid', 400], ['not_supported', 501], ['unknown', 502]] as const) {
      nCheck.setPlan({ rpcResult: { ok: false, error: { code, message: 'unavailable' } } })
      assert.equal((await postUpgrade(app, 'up-check')).status, status)
    }
    nCheck.setPlan({ rpcResult: { ok: true, value: { ok: true, previousVersion: '1.1.0', targetVersion: '1.1.0', upgraded: false } } })
    const noopRes = await postUpgrade(app, 'up-check')
    assert.equal(noopRes.status, 200)
    assert.equal(((await noopRes.json()) as NodeUpgradeResult).upgraded, false)
    nCheck.setPlan({ rpcResult: { ok: true, value: { ok: false, previousVersion: '1.1.0', targetVersion: '1.1.0', upgraded: false } } })
    assert.equal((await postUpgrade(app, 'up-check')).status, 502)

    // Invalid RpcResult cleans up waiter (no permanent busy lock)
    nCheck.setPlan({ rpcResult: { ok: true, value: { ok: true, previousVersion: '1.0.0', upgraded: true } as unknown as NodeUpgradeResult } })
    assert.equal((await postUpgrade(app, 'up-check')).status, 502)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-check'), false)
    nCheck.setPlan({ rpcResult: { ok: false, error: { code: 'not_supported', message: 'injected' } } })
    assert.equal((await postUpgrade(app, 'up-check', { targetVersion: '1.2.0' })).status, 501)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-check'), false)

    // Source-mode 501 (preflight & RPC)
    const srcNode = await provisionNode(t, app, 'src-manual', '0.0.1', { installMode: 'source' })
    const srcRes1 = await postUpgrade(app, 'src-manual', { targetVersion: hubVersion() })
    assert.equal(srcRes1.status, 501)
    const srcBody1 = (await srcRes1.json()) as { error: { code: string; message: string } }
    assert.equal(srcBody1.error.code, 'node_upgrade_source_mode')
    assert.match(srcBody1.error.message, /source_mode/)
    assert.equal(srcNode.upgradeCalls.length, 0)

    const rpcSrc = await provisionNode(t, app, 'src-rpc', '1.0.0', {
      initialPlan: { rpcResult: { ok: false, error: { code: 'source_mode', message: 'update manually' } } },
    })
    const srcRes2 = await postUpgrade(app, 'src-rpc')
    assert.equal(srcRes2.status, 501)
    assert.equal(((await srcRes2.json()) as { error: { code: string } }).error.code, 'node_upgrade_source_mode')
    assert.equal(rpcSrc.upgradeCalls.length, 1)

    // Cooldown 409 + auto-upgrade retry route delegation
    await provisionNode(t, app, 'cd-node', '1.0.0', {
      initialPlan: {
        rpcResult: { ok: false, error: { code: 'cooldown', message: 'in cooldown', retryAfterMs: 42_500.2 } as never },
      },
    })
    const cdRes = await postUpgrade(app, 'cd-node')
    assert.equal(cdRes.status, 409)
    const cdBody = (await cdRes.json()) as { error: { code: string; details?: { retryAfterMs?: number } } }
    assert.equal(cdBody.error.code, 'node_upgrade_cooldown')
    assert.equal(cdBody.error.details?.retryAfterMs, 42_501)

    const retryUrl = `${app.hub.url}/api/nodes/cd-node/auto-upgrade/retry`
    assert.equal((await fetch(retryUrl, { method: 'POST', headers: authHeaders(app.token) })).status, 501)
    app.kernel.nodes.setAutoUpgradeRetryHandler((nodeId) => ({
      status: 'upgrading', targetVersion: '1.1.0', attempts: 1, updatedAt: 999, reason: `manual retry for ${nodeId}`,
    }))
    const retryRes = await fetch(retryUrl, { method: 'POST', headers: authHeaders(app.token) })
    assert.equal(retryRes.status, 200)
    const retryBody = (await retryRes.json()) as { ok: boolean; autoUpgrade: { status: string; reason?: string } }
    assert.equal(retryBody.ok, true)
    assert.equal(retryBody.autoUpgrade.status, 'upgrading')
    assert.equal(retryBody.autoUpgrade.reason, 'manual retry for cd-node')
  })

  test('upgrade unconfirmed 502 paths: no-commit reconnect, mid-RPC disconnect, and hanging RPC timeout', async (t) => {
    const app = await openHubApp(t)

    const nNoCommit = await provisionNode(t, app, 'up-no-commit', '1.0.0')
    nNoCommit.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' }, commit: false })
    const r1 = await postUpgrade(app, 'up-no-commit')
    assert.equal(r1.status, 502)
    assert.equal(((await r1.json()) as { error: { code: string } }).error.code, 'node_upgrade_unconfirmed')

    const nDrop = await provisionNode(t, app, 'up-drop', '1.0.0')
    nDrop.setPlan({ rpcResult: OK_UPGRADE_RPC })
    const dropP = postUpgrade(app, 'up-drop')
    await waitFor(() => nDrop.upgradeCalls.length === 1, 5_000, 'nodeUpgrade issued')
    nDrop.close()
    const r2 = await dropP
    assert.equal(r2.status, 502)
    assert.equal(((await r2.json()) as { error: { code: string } }).error.code, 'node_upgrade_unconfirmed')

    const nHang = await provisionNode(t, app, 'up-hang', '1.0.0')
    nHang.setPlan({ rpcResult: OK_UPGRADE_RPC, hang: true })
    const t0 = Date.now()
    const r3 = await postUpgrade(app, 'up-hang')
    assert.equal(r3.status, 502)
    assert.equal(((await r3.json()) as { error: { code: string } }).error.code, 'node_upgrade_unconfirmed')
    assert.ok(Date.now() - t0 < 30_000)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-hang'), false)
  })

  test('bare KernelRuntime exposes pure node lifecycle ports without auto-upgrading', async (t) => {
    const app = await openHubApp(t, { autoResume: false })
    const events: HelmxEvent[] = []
    const transitions: Array<{ nodeId: string; online: boolean }> = []
    const removals: string[] = []
    let startedCount = 0
    let closedCount = 0
    const offs = [
      app.kernel.events.subscribe((f) => events.push(f.event)),
      app.kernel.nodes.onNodeConnectionChanged((nodeId, online) => transitions.push({ nodeId, online })),
      app.kernel.nodes.onNodeRemoved((nodeId) => removals.push(nodeId)),
      app.kernel.onStarted(() => { startedCount += 1 }),
      app.kernel.onClose(() => { closedCount += 1 }),
    ]
    t.onTestFinished(() => { for (const off of offs.reverse()) off() })

    await app.kernel.start()
    assert.equal(startedCount, 1)
    const issued = await app.kernel.nodes.issueNodeToken('bare-old-node')
    const node = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), 'bare-old-node', issued.token, '0.0.1', { installMode: 'release' })
    t.onTestFinished(() => node.close())
    await delay(150)
    assert.equal(node.upgradeCalls.length, 0)
    assert.equal(app.kernel.nodes.hasNode('bare-old-node'), true)
    assert.equal(app.kernel.nodes.getOnlineNode('bare-old-node')?.version, '0.0.1')
    assert.deepEqual(app.kernel.nodes.listOnlineNodeIds(), ['bare-old-node'])
    assert.equal(app.kernel.nodes.hasUpgradeInFlight('bare-old-node'), false)
    assert.equal(app.kernel.nodes.listNodesSync().find((n) => n.id === 'bare-old-node')?.autoUpgrade, undefined)
    assert.deepEqual(transitions, [{ nodeId: 'bare-old-node', online: true }])

    app.kernel.nodes.setAutoUpgradeStatusProvider((id) =>
      id === 'bare-old-node' ? { status: 'pending', targetVersion: hubVersion(), attempts: 0, updatedAt: 123, reason: 'injected' } : undefined,
    )
    app.kernel.nodes.publishNodeChanged('bare-old-node')
    app.kernel.nodes.publishNotification({ level: 'info', title: 'port probe', body: 'ok' })
    assert.equal(app.kernel.nodes.listNodesSync().find((n) => n.id === 'bare-old-node')?.autoUpgrade?.status, 'pending')
    assert.ok(events.some((e) => e.type === 'node.changed' && 'node' in e && e.node.id === 'bare-old-node' && e.node.autoUpgrade?.status === 'pending'))
    assert.ok(events.some((e) => e.type === 'notification' && 'title' in e && e.title === 'port probe'))

    app.kernel.nodes.setAutoUpgradeStatusProvider(undefined)
    node.close()
    await waitFor(() => transitions.some((tr) => tr.nodeId === 'bare-old-node' && tr.online === false), 5_000, 'offline transition')
    await app.kernel.nodes.removeNode('bare-old-node')
    assert.deepEqual(removals, ['bare-old-node'])
    await app.close()
    assert.equal(closedCount, 1)
  })
})

test('registry.openTunnel rejects malformed RPC results (502) and ws-gateway catches async rejections', async (t) => {
  const registry = useRegistry(t)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const server = http.createServer()
  let wsClient: WebSocket | undefined
  let gw: ReturnType<typeof attachNodeWsGateway> | undefined
  t.onTestFinished(async () => {
    process.off('unhandledRejection', onUnhandled)
    wsClient?.close()
    await gw?.close().catch(() => undefined)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const reg = await registry.register(
    new RegistrySocket() as unknown as WsLike,
    { nodeId: 't-malformed', token: 't-malformed:secret', hostname: 'h', platform: 'test' },
    () => ({ $close() {}, nodeTunnelOpen: async () => undefined as never }) as never,
  )
  assert.equal(reg.accepted, true)
  await assert.rejects(
    () => registry.openTunnel('t-malformed', { port: 8080 }),
    (err: unknown) => err instanceof Error && (err as { code?: string; status?: number }).code === 'node_tunnel_connect_failed' && (err as { status?: number }).status === 502,
  )

  const badAuthRegistry = new NodeRegistry({ authenticate: async () => { throw new Error('auth backend exploded') } })
  t.onTestFinished(() => badAuthRegistry.close())
  gw = attachNodeWsGateway(server, { registry: badAuthRegistry, log: () => {} })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port

  wsClient = new WebSocket(`ws://127.0.0.1:${port}/ws/node?nodeId=bad-node`)
  await new Promise<void>((resolve, reject) => { wsClient!.once('open', () => resolve()); wsClient!.once('error', reject) })
  const rpc = createBirpc<{ register(input: NodeRegisterInput): Promise<NodeRegisterResult> }, Record<string, never>>({}, {
    post: (d) => wsClient!.send(JSON.stringify(d)),
    on: (cb) => wsClient!.on('message', (raw) => void cb(JSON.parse(String(raw)))),
  })
  await rpc.register({ nodeId: 'bad-node', token: 'tok', hostname: 'h', platform: 'test' }).catch(() => undefined)
  wsClient.send(JSON.stringify({ t: 'q', id: 'bad-1', m: 'nonexistent', a: [] }))
  await delay(50)
  assert.deepEqual(unhandled, [])
})
