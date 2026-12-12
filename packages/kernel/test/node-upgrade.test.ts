/**
 * End-to-end tests for node upgrades (Hub-side orchestrator + registry waiters):
 * Real NodeRegistry + /ws/node gateway + configurable in-process node fixture, wrapped with the full
 * Hub HTTP layer (KernelRuntime + startHub) covering GET /api/nodes/:id/upgrade/check and
 * POST /api/nodes/:id/upgrade.
 */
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
import {
  attachNodeWsGateway,
  NodeRegistry,
  HelmxUpgradeBusyError,
  HelmxUpgradeTimeoutError,
} from '@helmx/envfabric'
import { startHub } from '@helmx/hub-http'
import { hubVersion, normalizeExplicitVersion, compareStrictSemVer } from '../src/runtime/semver.js'
import { type CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> =>
  kitWaitFor(cond, { timeoutMs, intervalMs: 25, message: `wait timed out: ${what}` })

// ---------------------------------------------------------------------------
// version semantics unit
// ---------------------------------------------------------------------------

test('normalizeExplicitVersion: trims and strips single v prefix; rejects invalid inputs explicitly', () => {
  assert.equal(normalizeExplicitVersion('1.2.3'), '1.2.3')
  assert.equal(normalizeExplicitVersion(' v1.2.3 '), '1.2.3')
  assert.equal(normalizeExplicitVersion('V2.0.0-rc.1+build.5'), '2.0.0-rc.1+build.5')
  for (const bad of ['1.2', 'vv1.2.3', 'latest', '1.2.3.4']) {
    assert.throws(() => normalizeExplicitVersion(bad), /SemVer/)
  }
})

test('compareStrictSemVer: sorts major/minor/patch/prerelease versions', () => {
  assert.equal(compareStrictSemVer('1.2.3', '1.2.3'), 0)
  assert.equal(compareStrictSemVer('0.9.9', '1.0.0'), -1)
  assert.equal(compareStrictSemVer('1.10.0', '1.9.0'), 1)
  assert.equal(compareStrictSemVer('1.0.0-alpha', '1.0.0'), -1)
  assert.equal(compareStrictSemVer('1.0.0-alpha.1', '1.0.0-alpha.2'), -1)
  assert.equal(compareStrictSemVer('1.0.0-2', '1.0.0-10'), -1)
  assert.equal(compareStrictSemVer('1.0.0-alpha', '1.0.0-beta'), -1)
})

test('hubVersion: read kernel package.json (strictly SemVer)', () => {
  const v = hubVersion()
  assert.match(v, /^\d+\.\d+\.\d+/, `hub version must be strictly SemVer:${v}`)
})

// ---------------------------------------------------------------------------
// Pure registry layer: beginUpgrade / commit accounting
// ---------------------------------------------------------------------------

class RegistrySocket {
  readonly #listeners = new Map<string, Set<() => void>>()
  OPEN = 1
  CLOSED = 3
  readyState = 1
  on(event: string, listener: () => void): void {
    let set = this.#listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.#listeners.set(event, set)
    }
    set.add(listener)
  }
  once(event: string, listener: () => void): void {
    const wrapped = (): void => {
      this.#listeners.get(event)?.delete(wrapped)
      listener()
    }
    this.on(event, wrapped)
  }
  emit(event: string): void {
    for (const listener of [...(this.#listeners.get(event) ?? [])]) listener()
  }
  close(): void {
    this.readyState = 3
    this.emit('close')
  }
}

type WsLike = import('ws').WebSocket

function useRegistry(t: CleanupRegistrar): NodeRegistry {
  const registry = new NodeRegistry({ authenticate: () => true })
  t.onTestFinished(() => registry.close())
  return registry
}

async function registerRaw(
  registry: NodeRegistry,
  nodeId: string,
  extra: { version?: string; installMode?: NodeInstallMode; upgradeAttemptId?: string } = {},
): Promise<{ socket: RegistrySocket; outcome: { accepted: boolean; reason?: string } }> {
  const socket = new RegistrySocket()
  const outcome = await registry.register(
    socket as unknown as WsLike,
    {
      nodeId,
      token: `${nodeId}:secret`,
      hostname: 'upgrade-probe',
      platform: 'test',
      ...(extra.version !== undefined ? { version: extra.version } : {}),
      ...(extra.installMode !== undefined ? { installMode: extra.installMode } : {}),
      ...(extra.upgradeAttemptId !== undefined ? { upgradeAttemptId: extra.upgradeAttemptId } : {}),
    },
    () => ({ $close() {} }) as never,
  )
  return { socket, outcome }
}

const OK_UPGRADE_RPC: RpcResult<NodeUpgradeResult> = {
  ok: true,
  value: { ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true },
}

describe('node-upgrade (concurrent)', { concurrent: true }, () => {
  test('registry.register: rejects invalid version/installMode/upgradeAttemptId/capabilities', async (t) => {
    const registry = useRegistry(t)
    const badVersion = await registerRaw(registry, 'n1', { version: '' })
    assert.equal(badVersion.outcome.accepted, false)
    assert.equal(badVersion.outcome.reason, 'invalid version')
    const badAttempt = await registerRaw(registry, 'n2', { upgradeAttemptId: '' })
    assert.equal(badAttempt.outcome.accepted, false)
    assert.equal(badAttempt.outcome.reason, 'invalid upgradeAttemptId')
    const badMode = await registerRaw(registry, 'n3', { installMode: 'dev' as unknown as NodeInstallMode })
    assert.equal(badMode.outcome.accepted, false)
    assert.equal(badMode.outcome.reason, 'invalid installMode')

    const badCapability = await registry.register(
      new RegistrySocket() as unknown as WsLike,
      { nodeId: 'n4', token: 'n4:secret', hostname: 'h', platform: 'test', capabilities: { upgrades: 'yes' } as never },
      () => ({ $close() {} }) as never,
    )
    assert.equal(badCapability.accepted, false)
    assert.equal(badCapability.reason, 'invalid capabilities')

    const src = await registerRaw(registry, 'n-src', { version: '0.2.0', installMode: 'source' })
    assert.equal(src.outcome.accepted, true)
    assert.equal(registry.get('n-src')?.installMode, 'source')

    const legacy = await registerRaw(registry, 'n-legacy', { version: '0.2.0' })
    assert.equal(legacy.outcome.accepted, true)
    assert.equal(registry.get('n-legacy')?.installMode, undefined)
  })

  test('registry: registration alone never resolves waiter; matching commit succeeds', async (t) => {
    const registry = useRegistry(t)
    const { socket } = await registerRaw(registry, 'n1', { version: '1.0.0' })
    const handle = registry.beginUpgrade('n1', {
      attemptId: 'a1',
      targetVersion: '1.1.0',
      previousVersion: '1.0.0',
      timeoutMs: 5_000,
    })
    let settled = false
    void handle.result.then(() => { settled = true }, () => { settled = true })

    const candidate = await registerRaw(registry, 'n1', { version: '1.1.0', upgradeAttemptId: 'a1' })
    assert.equal(candidate.outcome.accepted, true)
    await delay(150)
    assert.equal(settled, false, 'candidate registration alone (without commit) must not resolve waiter')
    assert.equal(registry.hasUpgradeWaiter('n1'), true)

    const ack = registry.noteHeartbeat('n1', candidate.socket as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 4242 },
    })
    assert.equal(ack, true)
    assert.deepEqual(await handle.result, {
      ok: true,
      previousVersion: '1.0.0',
      targetVersion: '1.1.0',
      upgraded: true,
      pid: 4242,
    })
    assert.equal(registry.hasUpgradeWaiter('n1'), false)
    socket.close()
  })

  test('registry: reject wrong attemptId / version / previousVersion / pid / forged connection', async (t) => {
    const registry = useRegistry(t)
    const { socket } = await registerRaw(registry, 'n1', { version: '1.1.0', upgradeAttemptId: 'a1' })
    const handle = registry.beginUpgrade('n1', {
      attemptId: 'a1',
      targetVersion: '1.1.0',
      previousVersion: '1.0.0',
      timeoutMs: 5_000,
    })
    let failed = false
    void handle.result.then(() => undefined, () => { failed = true })

    const conn = registry.get('n1')
    assert.notEqual(conn, undefined)
    for (const upgradeCommit of [
      { attemptId: 'other', version: '1.1.0', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '9.9.9', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '1.1.0', previousVersion: '0.0.1', pid: 1 },
      { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: -3 },
    ]) {
      registry.noteHeartbeat('n1', conn!.socket, { upgradeCommit })
    }
    await delay(100)
    assert.equal(failed, false, 'all invalid commits must not resolve the waiter')
    assert.equal(registry.hasUpgradeWaiter('n1'), true)

    const { socket: stranger } = await registerRaw(registry, 'n2', { version: '1.1.0', upgradeAttemptId: 'a1' })
    const ackStranger = registry.noteHeartbeat('n1', stranger as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 1 },
    })
    assert.equal(ackStranger, false, 'heartbeat from non-current connection must be rejected directly')
    assert.equal(registry.hasUpgradeWaiter('n1'), true)

    handle.cancel()
    await assert.rejects(handle.result)
    socket.close()
    stranger.close()
  })

  test('registry: heartbeat with commit ACKs acceptance result; plain heartbeat ACKs true', async (t) => {
    const registry = useRegistry(t)
    const { socket: solo } = await registerRaw(registry, 'n-cli', { version: '2.0.0', upgradeAttemptId: 'cli-1' })
    assert.equal(
      registry.noteHeartbeat('n-cli', solo as unknown as WsLike, {
        upgradeCommit: { attemptId: 'cli-1', version: '2.0.0', previousVersion: '1.9.0', pid: 11 },
      }),
      true,
      'valid commit without waiter (local CLI upgrade) should ACK true',
    )

    const { socket } = await registerRaw(registry, 'n1', { version: '1.1.0', upgradeAttemptId: 'a1' })
    registry.beginUpgrade('n1', { attemptId: 'a1', targetVersion: '1.1.0', previousVersion: '1.0.0', timeoutMs: 5_000 })
    for (const bad of [
      { attemptId: 'wrong', version: '1.1.0', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '9.9.9', previousVersion: '1.0.0', pid: 1 },
      { attemptId: 'a1', version: '1.1.0', previousVersion: '0.0.1', pid: 1 },
      { attemptId: 'a1' } as never,
    ]) {
      assert.equal(registry.noteHeartbeat('n1', socket as unknown as WsLike, { upgradeCommit: bad }), false)
    }
    assert.equal(registry.hasUpgradeWaiter('n1'), true, 'rejected commits must not affect waiter')
    assert.equal(registry.noteHeartbeat('n1', socket as unknown as WsLike, {}), true)

    const matched = registry.noteHeartbeat('n1', socket as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 22 },
    })
    assert.equal(matched, true)
    assert.equal(registry.hasUpgradeWaiter('n1'), false)
  })

  test('registry: reject concurrent beginUpgrade; original socket disconnect preserves waiter', async (t) => {
    const registry = useRegistry(t)
    const { socket } = await registerRaw(registry, 'n1', { version: '1.0.0' })
    registry.beginUpgrade('n1', { attemptId: 'a1', targetVersion: '1.1.0', previousVersion: '1.0.0', timeoutMs: 5_000 })
    assert.throws(
      () =>
        registry.beginUpgrade('n1', {
          attemptId: 'a2',
          targetVersion: '1.2.0',
          previousVersion: '1.0.0',
          timeoutMs: 1_000,
        }),
      HelmxUpgradeBusyError,
    )
    socket.close()
    await delay(100)
    assert.equal(registry.hasUpgradeWaiter('n1'), true, 'original socket disconnect must not resolve waiter')
  })

  test('registry: original RPC disconnect + candidate commit succeeds; timeout fails explicitly', async (t) => {
    const registry = useRegistry(t)
    const { socket } = await registerRaw(registry, 'n1', { version: '1.0.0' })
    const handle = registry.beginUpgrade('n1', {
      attemptId: 'a1',
      targetVersion: '1.1.0',
      previousVersion: '1.0.0',
      timeoutMs: 5_000,
    })
    socket.close()
    const candidate = await registerRaw(registry, 'n1', { version: '1.1.0', upgradeAttemptId: 'a1' })
    registry.noteHeartbeat('n1', candidate.socket as unknown as WsLike, {
      upgradeCommit: { attemptId: 'a1', version: '1.1.0', previousVersion: '1.0.0', pid: 7 },
    })
    const result = await handle.result
    assert.equal(result.ok, true)
    assert.equal(result.upgraded, true)
    assert.equal(result.pid, 7)

    // Timeout path.
    const registry2 = useRegistry(t)
    await registerRaw(registry2, 'n1', { version: '1.0.0' })
    const handle2 = registry2.beginUpgrade('n1', {
      attemptId: 'a1',
      targetVersion: '1.1.0',
      previousVersion: '1.0.0',
      timeoutMs: 200,
    })
    await assert.rejects(handle2.result, HelmxUpgradeTimeoutError)
    assert.equal(registry2.hasUpgradeWaiter('n1'), false)
  })

  // -------------------------------------------------------------------------
  // Full Hub (KernelRuntime + startHub) + programmable node fixture
  // -------------------------------------------------------------------------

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
    wsUrl: string,
    nodeId: string,
    nodeToken: string,
    version: string,
    attemptId: string,
    plan: FixturePlan,
    candidateClosers: Array<() => void> = [],
  ): Promise<void> {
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
    const commit = plan.commit
    if (outcome === undefined || !outcome.ok || commit === false) return
    const sendCommit = async (): Promise<void> => {
      const payload: NodeHeartbeatInput = {
        upgradeCommit:
          commit !== undefined
            ? commit
            : { attemptId, version, previousVersion: plan.reconnect?.previousVersion ?? '1.0.0', pid: 4321 },
      }
      await connection.rpc.heartbeat(nodeId, payload).catch(() => undefined)
    }
    if ((plan.commitDelayMs ?? 0) > 0) {
      setTimeout(() => { void sendCommit() }, plan.commitDelayMs).unref()
      return
    }
    await sendCommit()
  }

  async function connectFixtureNode(
    wsUrl: string,
    nodeId: string,
    nodeToken: string,
    version: string,
    options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
  ) {
    const upgradeCalls: NodeUpgradeRpcInput[] = []
    const candidateClosers: Array<() => void> = []
    const state = { plan: options.initialPlan as FixturePlan | undefined }
    const connection = await openNodeWsConnection(wsUrl, nodeId, {
      nodeCheckUpgrade: async () =>
        ({
          ok: true,
          value: { currentVersion: version, latestVersion: '9.9.9', updateAvailable: true },
        }) as RpcResult<NodeUpgradeCheckResult>,
      nodeUpgrade: async (input: NodeUpgradeRpcInput) => {
        upgradeCalls.push(input)
        const plan = state.plan
        if (plan === undefined) {
          return { ok: false, error: { code: 'unknown', message: 'fixture did not configure an upgrade plan' } }
        }
        if (plan.hang === true) return new Promise<RpcResult<NodeUpgradeResult>>(() => undefined)
        if (plan.reconnect !== undefined) {
          const reconnectVersion = plan.reconnect.candidateVersion
          const attemptId = input.attemptId ?? ''
          setTimeout(() => {
            connection.close()
            void connectCandidate(wsUrl, nodeId, nodeToken, reconnectVersion, attemptId, plan, candidateClosers)
          }, 30).unref()
        }
        if (plan.deferReplyUntilReplaced === true) return new Promise<RpcResult<NodeUpgradeResult>>(() => undefined)
        return plan.rpcResult
      },
    })

    const registered = await connection.rpc.register(
      fixtureNodeRegisterInput({ nodeId, nodeToken, version, installMode: options.installMode }),
    )
    if (!registered.ok) {
      connection.close()
      throw new Error(`fixture register failed:${registered.reason ?? 'unknown'}`)
    }
    return {
      nodeId,
      upgradeCalls,
      setPlan(plan: FixturePlan) { state.plan = plan },
      close() {
        for (const closeCandidate of candidateClosers.splice(0)) closeCandidate()
        connection.close()
      },
    }
  }

  async function openHubApp(
    t: CleanupRegistrar,
    options: { autoResume?: boolean; nodeUpgradeTimeoutMs?: number } = {},
  ): Promise<HubApp> {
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
    const authStatus = await kernel.auth.status()
    const { token } = authStatus.configured
      ? await kernel.auth.login('node-upgrade-pass-12345')
      : await kernel.auth.setup('node-upgrade-pass-12345')
    return { kernel, hub, token, close }
  }

  function authHeaders(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  }

  function postUpgrade(app: HubApp, nodeId: string, body: unknown = { targetVersion: '1.1.0' }): Promise<Response> {
    return fetch(`${app.hub.url}/api/nodes/${nodeId}/upgrade`, {
      method: 'POST',
      headers: authHeaders(app.token),
      body: JSON.stringify(body),
    })
  }

  async function provisionNode(
    t: CleanupRegistrar,
    app: HubApp,
    nodeId: string,
    version: string,
    options: { installMode?: NodeInstallMode; initialPlan?: FixturePlan } = {},
  ) {
    const issue = await fetch(`${app.hub.url}/api/nodes/issue`, {
      method: 'POST',
      headers: authHeaders(app.token),
      body: JSON.stringify({ nodeId }),
    })
    assert.equal(issue.status, 201, 'issuing node token failed')
    const { token: nodeToken } = (await issue.json()) as { token: string }
    const connected = await connectFixtureNode(app.hub.url.replace(/^http/, 'ws'), nodeId, nodeToken, version, options)
    t.onTestFinished(() => connected.close())
    return Object.assign(connected, { nodeToken })
  }

  // -------------------------------------------------------------------------
  // HTTP / RPC integration: upgrade orchestration
  // -------------------------------------------------------------------------

  test('upgrade: candidate registration alone (without commit) never succeeds -- unconfirmed 502', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-no-commit', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' }, commit: false })
    const res = await postUpgrade(app, 'up-no-commit')
    assert.equal(res.status, 502, 'registration without commit must fail explicitly (never false-succeed)')
    const body = (await res.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'node_upgrade_unconfirmed')
  })

  test('upgrade: matching commit (after old RPC disconnects) succeeds and confirms result', async (t) => {
    const app = await openHubApp(t, { nodeUpgradeTimeoutMs: 5_000 })
    const node = await provisionNode(t, app, 'up-ok', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' } })
    const res = await postUpgrade(app, 'up-ok', { targetVersion: ' v1.1.0 ' })
    assert.equal(res.status, 200)
    const body = (await res.json()) as NodeUpgradeResult
    assert.equal(body.ok, true)
    assert.equal(body.upgraded, true)
    assert.equal(body.targetVersion, '1.1.0', 'v prefix normalized to canonical version')
    assert.equal(body.previousVersion, '1.0.0')
    assert.equal(typeof body.pid, 'number')
    assert.equal(node.upgradeCalls.length, 1)
    assert.equal(node.upgradeCalls[0]!.targetVersion, '1.1.0')
    assert.match(node.upgradeCalls[0]!.attemptId ?? '', /^[0-9a-f]{32}$/)
  })

  test('upgrade: structured node rejection maps to 400/501/502 without false success', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-reject', '1.0.0')
    for (const failure of [
      { code: 'invalid', status: 400 },
      { code: 'not_supported', status: 501 },
      { code: 'unknown', status: 502 },
    ] as const) {
      node.setPlan({ rpcResult: { ok: false, error: { code: failure.code, message: 'target version unavailable' } } })
      const res = await postUpgrade(app, 'up-reject')
      assert.equal(res.status, failure.status, failure.code)
    }
  })

  test('upgrade: explicit no-op (ok: true, upgraded: false) returns normally without commit', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-noop', '1.1.0')
    node.setPlan({
      rpcResult: { ok: true, value: { ok: true, previousVersion: '1.1.0', targetVersion: '1.1.0', upgraded: false } },
    })
    const res = await postUpgrade(app, 'up-noop')
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as NodeUpgradeResult).upgraded, false)

    node.setPlan({
      rpcResult: { ok: true, value: { ok: false, previousVersion: '1.1.0', targetVersion: '1.1.0', upgraded: false } },
    })
    assert.equal((await postUpgrade(app, 'up-noop')).status, 502, 'ok: false cannot masquerade as no-op success')
  })

  test('upgrade error mapping: local 400 / unknown 404 / offline 409', async (t) => {
    const app = await openHubApp(t)
    assert.equal((await postUpgrade(app, 'local', {})).status, 400)
    const unknown = await fetch(`${app.hub.url}/api/nodes/ghost/upgrade/check`, { headers: authHeaders(app.token) })
    assert.equal(unknown.status, 404)
    const issue = await fetch(`${app.hub.url}/api/nodes/issue`, {
      method: 'POST',
      headers: authHeaders(app.token),
      body: JSON.stringify({ nodeId: 'up-offline' }),
    })
    assert.equal(issue.status, 201)
    const offline = await postUpgrade(app, 'up-offline', {})
    assert.equal(offline.status, 409)
    assert.equal(((await offline.json()) as { error: { code: string } }).error.code, 'node_offline')
  })

  test('upgrade check: passes through node result; validates body/query boundaries', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-check', '1.0.0')
    const res = await fetch(`${app.hub.url}/api/nodes/up-check/upgrade/check`, { headers: authHeaders(app.token) })
    assert.equal(res.status, 200)
    const body = (await res.json()) as NodeUpgradeCheckResult
    assert.equal(body.currentVersion, '1.0.0')
    assert.equal(body.latestVersion, '9.9.9')
    assert.equal(body.updateAvailable, true)
    node.close()

    const badUrl = await fetch(`${app.hub.url}/api/nodes/up-check/upgrade/check?registryUrl=ftp://x`, {
      headers: authHeaders(app.token),
    })
    assert.equal(badUrl.status, 400)

    for (const invalidBody of [
      { attemptId: 'user-controlled' },
      { force: 'yes' },
      { registryUrl: 'javascript:alert(1)' },
      { targetVersion: 'latest' },
      { targetVersion: null },
      { registryUrl: null },
    ]) {
      assert.equal((await postUpgrade(app, 'up-check', invalidBody)).status, 400, JSON.stringify(invalidBody))
    }
  })

  test('upgrade: node disconnects mid-RPC -- never falsely succeeds (unconfirmed 502)', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-drop', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC })
    const resPromise = postUpgrade(app, 'up-drop')
    await waitFor(() => node.upgradeCalls.length === 1, 5_000, 'hub issued nodeUpgrade before fixture drops')
    node.close()
    const res = await resPromise
    assert.equal(res.status, 502, 'upgrade must not succeed without a candidate commit')
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'node_upgrade_unconfirmed')
  })

  test('manual POST /api/nodes/:id/upgrade rejects source-mode nodes with 501 (preflight & RPC)', async (t) => {
    const app = await openHubApp(t)
    const srcNode = await provisionNode(t, app, 'src-manual', '0.0.1', { installMode: 'source' })
    const res1 = await postUpgrade(app, 'src-manual', { targetVersion: hubVersion() })
    assert.equal(res1.status, 501)
    const body1 = (await res1.json()) as { error: { code: string; message: string } }
    assert.equal(body1.error.code, 'node_upgrade_source_mode')
    assert.match(body1.error.message, /source_mode/)
    assert.equal(srcNode.upgradeCalls.length, 0, 'Hub preflight must not invoke nodeUpgrade on source-mode node')
    srcNode.close()

    const rpcSrcNode = await provisionNode(t, app, 'src-rpc-only', '1.0.0', {
      initialPlan: {
        rpcResult: {
          ok: false,
          error: { code: 'source_mode', message: 'not_supported (source_mode): update source manually' },
        },
      },
    })
    const res2 = await postUpgrade(app, 'src-rpc-only')
    assert.equal(res2.status, 501)
    assert.equal(((await res2.json()) as { error: { code: string } }).error.code, 'node_upgrade_source_mode')
    assert.equal(rpcSrcNode.upgradeCalls.length, 1)
  })

  test('bare KernelRuntime exposes pure node lifecycle ports without auto-upgrading', async (t) => {
    const app = await openHubApp(t, { autoResume: false })
    const events: HelmxEvent[] = []
    const transitions: Array<{ nodeId: string; online: boolean }> = []
    const removals: string[] = []
    let startedCount = 0
    let closedCount = 0

    const offs = [
      app.kernel.events.subscribe((frame) => events.push(frame.event)),
      app.kernel.nodes.onNodeConnectionChanged((nodeId, online) => transitions.push({ nodeId, online })),
      app.kernel.nodes.onNodeRemoved((nodeId) => removals.push(nodeId)),
      app.kernel.onStarted(() => { startedCount += 1 }),
      app.kernel.onClose(() => { closedCount += 1 }),
    ]
    t.onTestFinished(() => { for (const off of offs.reverse()) off() })

    await app.kernel.start()
    assert.equal(startedCount, 1, 'onStarted fires once when kernel.start() completes')

    const issued = await app.kernel.nodes.issueNodeToken('bare-old-node')
    const node = await connectFixtureNode(
      app.hub.url.replace(/^http/, 'ws'),
      'bare-old-node',
      issued.token,
      '0.0.1',
      { installMode: 'release' },
    )
    t.onTestFinished(() => node.close())
    await delay(200)
    assert.equal(node.upgradeCalls.length, 0, 'bare KernelRuntime must never auto-upgrade nodes')
    assert.equal(app.kernel.nodes.hasNode('bare-old-node'), true)
    assert.equal(app.kernel.nodes.getOnlineNode('bare-old-node')?.version, '0.0.1')
    assert.deepEqual(app.kernel.nodes.listOnlineNodeIds(), ['bare-old-node'])
    assert.equal(app.kernel.nodes.hasUpgradeInFlight('bare-old-node'), false)
    assert.equal(app.kernel.nodes.listNodesSync().find((n) => n.id === 'bare-old-node')?.autoUpgrade, undefined)
    assert.deepEqual(transitions, [{ nodeId: 'bare-old-node', online: true }])

    app.kernel.nodes.setAutoUpgradeStatusProvider((nodeId) =>
      nodeId === 'bare-old-node'
        ? { status: 'pending', targetVersion: hubVersion(), attempts: 0, updatedAt: 123, reason: 'injected' }
        : undefined,
    )
    app.kernel.nodes.publishNodeChanged('bare-old-node')
    app.kernel.nodes.publishNotification({ level: 'info', title: 'port probe', body: 'ok' })
    assert.equal(app.kernel.nodes.listNodesSync().find((n) => n.id === 'bare-old-node')?.autoUpgrade?.status, 'pending')
    assert.ok(
      events.some(
        (e) =>
          e.type === 'node.changed' &&
          'node' in e &&
          e.node.id === 'bare-old-node' &&
          e.node.autoUpgrade?.status === 'pending',
      ),
    )
    assert.ok(events.some((e) => e.type === 'notification' && 'title' in e && e.title === 'port probe'))

    app.kernel.nodes.setAutoUpgradeStatusProvider(undefined)
    node.close()
    await waitFor(
      () => transitions.some((tr) => tr.nodeId === 'bare-old-node' && tr.online === false),
      5_000,
      'offline connection transition callback',
    )

    await app.kernel.nodes.removeNode('bare-old-node')
    assert.deepEqual(removals, ['bare-old-node'])
    await app.close()
    assert.equal(closedCount, 1, 'onClose fires at kernel close')
  })

  test('upgrade: waits for commit after candidate registers 50ms later even after disconnect', async (t) => {
    const app = await openHubApp(t, { nodeUpgradeTimeoutMs: 5_000 })
    const node = await provisionNode(t, app, 'up-late', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' }, commitDelayMs: 50 })
    const res = await postUpgrade(app, 'up-late')
    assert.equal(res.status, 200, 'disconnect first, commit later: must ultimately succeed')
    const body = (await res.json()) as NodeUpgradeResult
    assert.equal(body.ok, true)
    assert.equal(body.upgraded, true)
    assert.equal(body.targetVersion, '1.1.0')
  })

  test('upgrade: in-flight RPC closed by candidate takeover waits for real commit and succeeds', async (t) => {
    const app = await openHubApp(t, { nodeUpgradeTimeoutMs: 5_000 })
    const node = await provisionNode(t, app, 'up-inflight', '1.0.0')
    node.setPlan({
      rpcResult: OK_UPGRADE_RPC,
      reconnect: { candidateVersion: '1.1.0' },
      deferReplyUntilReplaced: true,
      commitDelayMs: 50,
    })
    const res = await postUpgrade(app, 'up-inflight')
    assert.equal(res.status, 200, 'must wait for commit after in-flight RPC closes on takeover')
    const body = (await res.json()) as NodeUpgradeResult
    assert.equal(body.ok, true)
    assert.equal(body.upgraded, true)
    assert.equal(body.targetVersion, '1.1.0', 'target comes from real commit heartbeat')
    assert.equal(body.previousVersion, '1.0.0', 'previous comes from real commit heartbeat')
    assert.equal(typeof body.pid, 'number')
    assert.ok(Number.isInteger(body.pid) && body.pid! > 0)
  })

  test('upgrade: RPC never returns and no candidate arrives -- fails within bounded timeout', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-hang', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC, hang: true })
    const startedAt = Date.now()
    const res = await postUpgrade(app, 'up-hang')
    const elapsed = Date.now() - startedAt
    assert.equal(res.status, 502, 'dead RPC must fail explicitly')
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'node_upgrade_unconfirmed')
    assert.ok(elapsed < 30_000, `upgrade waiter must be bounded (actual ${elapsed}ms)`)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-hang'), false)
  })

  test('upgrade: waiter cleans up after invalid RpcResult/payload -- no permanent busy lock', async (t) => {
    const app = await openHubApp(t)
    const node = await provisionNode(t, app, 'up-busy', '1.0.0')
    node.setPlan({
      rpcResult: {
        ok: true,
        value: { ok: true, previousVersion: '1.0.0', upgraded: true } as unknown as NodeUpgradeResult,
      },
    })
    assert.equal((await postUpgrade(app, 'up-busy')).status, 502)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-busy'), false)

    node.setPlan({ rpcResult: { ok: false, error: { code: 'not_supported', message: 'injected rejection' } } })
    assert.equal((await postUpgrade(app, 'up-busy', { targetVersion: '1.2.0' })).status, 501)
    assert.equal(app.kernel.nodeControl.hasUpgradeWaiter('up-busy'), false)
    assert.equal(node.upgradeCalls.length, 2)
  })

  test('upgrade: uses real currentVersion as previousVersion (never unknown)', async (t) => {
    const app = await openHubApp(t, { nodeUpgradeTimeoutMs: 5_000 })
    const node = await provisionNode(t, app, 'up-prev', '1.0.0')
    node.setPlan({ rpcResult: OK_UPGRADE_RPC, reconnect: { candidateVersion: '1.1.0' } })
    const res = await postUpgrade(app, 'up-prev')
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as NodeUpgradeResult).previousVersion, '1.0.0')
  })

  test('upgrade cooldown mapping (409) and auto-upgrade retry route delegation', async (t) => {
    const app = await openHubApp(t)
    await provisionNode(t, app, 'cd-node', '1.0.0', {
      initialPlan: {
        rpcResult: {
          ok: false,
          error: {
            code: 'cooldown',
            message: 'version 1.1.0 is in failure cooldown',
            retryAfterMs: 42_500.2,
          } as unknown as { code: 'invalid'; message: string },
        },
      },
    })
    const cooldownRes = await postUpgrade(app, 'cd-node')
    assert.equal(cooldownRes.status, 409)
    const cooldownBody = (await cooldownRes.json()) as {
      error: { code: string; details?: { retryAfterMs?: number } }
    }
    assert.equal(cooldownBody.error.code, 'node_upgrade_cooldown')
    assert.equal(cooldownBody.error.details?.retryAfterMs, 42_501)

    const retryUrl = `${app.hub.url}/api/nodes/cd-node/auto-upgrade/retry`
    assert.equal((await fetch(retryUrl, { method: 'POST', headers: authHeaders(app.token) })).status, 501)

    app.kernel.nodes.setAutoUpgradeRetryHandler((nodeId) => ({
      status: 'upgrading',
      targetVersion: '1.1.0',
      attempts: 1,
      updatedAt: 999,
      reason: `manual retry for ${nodeId}`,
    }))
    const retryRes = await fetch(retryUrl, { method: 'POST', headers: authHeaders(app.token) })
    assert.equal(retryRes.status, 200)
    const retryBody = (await retryRes.json()) as {
      ok: boolean
      autoUpgrade: { status: string; targetVersion: string; reason?: string }
    }
    assert.equal(retryBody.ok, true)
    assert.equal(retryBody.autoUpgrade.status, 'upgrading')
    assert.equal(retryBody.autoUpgrade.reason, 'manual retry for cd-node')
  })
})

test('registry.openTunnel rejects malformed RPC results (502) and ws-gateway catches async rejections', async (t) => {
  const registry = useRegistry(t)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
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
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; status?: number }).code === 'node_tunnel_connect_failed' &&
      (err as { status?: number }).status === 502,
  )

  const errors: string[] = []
  const badAuthRegistry = new NodeRegistry({
    authenticate: async () => { throw new Error('auth backend exploded') },
  })
  t.onTestFinished(() => badAuthRegistry.close())
  gw = attachNodeWsGateway(server, { registry: badAuthRegistry, log: (msg) => errors.push(msg) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')

  wsClient = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/node?nodeId=bad-node`)
  await new Promise<void>((resolve, reject) => {
    wsClient!.once('open', () => resolve())
    wsClient!.once('error', reject)
  })
  const rpc = createBirpc<
    { register(input: NodeRegisterInput): Promise<NodeRegisterResult> },
    Record<string, never>
  >({}, {
    post: (d) => wsClient!.send(JSON.stringify(d)),
    on: (cb) => wsClient!.on('message', (raw) => void cb(JSON.parse(String(raw)))),
  })
  await rpc.register({ nodeId: 'bad-node', token: 'tok', hostname: 'h', platform: 'test' }).catch(() => undefined)
  wsClient.send(JSON.stringify({ t: 'q', id: 'bad-1', m: 'nonexistent', a: [] }))
  await delay(50)
  assert.deepEqual(unhandled, [], 'ws-gateway must never leak unhandled rejections')
})
