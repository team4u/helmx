/**
 * Hub reachable endpoint discovery (`buildHubAccessInfo`) and HTTP route projection tests:
 * - Wildcard `0.0.0.0` (IPv4 NICs + OS hostname + virtual bridges + loopback fallback, skips APIPA/IPv6/link-local)
 * - Wildcard `::` (IPv4 + global/ULA IPv6 + OS hostname, skips link-local fe80::)
 * - Specific bound IP (only that IP with matched NIC + OS hostname, excludes unrelated NICs)
 * - Specific bound hostname (bound hostname + resolved socket IP + OS hostname)
 * - Loopback-only (`127.0.0.1` / `::1` / `localhost`, `loopbackOnly: true`, never fabricates LAN IPs)
 * - Live `startHub` integration (`GET /api/nodes` `local.hubAccess` + `POST /api/nodes/issue` `hubAccess`)
 */
import assert from 'node:assert/strict'
import type { NetworkInterfaceInfo } from 'node:os'
import { test } from 'node:test'
import { useTempDir } from '@helmx/test-kit/node'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { NodeManager } from '../src/runtime/node-manager.js'
import { SecretStash } from '../src/services/index.js'
import { buildHubAccessInfo, isUsableFqdn, normalizePublicHubUrl, parseHostsFileForFqdn, resolveHostFqdn } from '../src/runtime/hub-access.js'
import { startHub } from '@helmx/hub-http'
import { makeFauxModels } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: internal ? '255.0.0.0' : '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/${internal ? 8 : 24}`,
  }
}

function ipv6(address: string, internal = false, scopeid = 0): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal,
    scopeid,
    cidr: `${address}/64`,
  }
}

const SAMPLE_INTERFACES: NodeJS.Dict<NetworkInterfaceInfo[]> = {
  lo: [ipv4('127.0.0.1', true), ipv6('::1', true)],
  docker0: [ipv4('172.17.0.1')],
  'br-deadbeef': [ipv4('172.22.0.1')],
  eth0: [
    ipv4('192.168.1.10'),
    ipv4('172.16.0.5'),
    ipv4('169.254.1.2'),
    ipv6('fd00::1'),
    ipv6('fe80::1%eth0', false, 2),
  ],
  tailscale0: [ipv4('100.88.1.5')],
  eth1: [ipv4('203.0.113.10')],
}

test('buildHubAccessInfo wildcard 0.0.0.0: sorts reachable IPv4 + hostname + virtual + loopback', { timeout: 60_000 }, () => {
  const info = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.ok(info !== undefined)
  assert.equal(info.listenHost, '0.0.0.0')
  assert.equal(info.listenPort, 3202)
  assert.equal(info.wildcard, true)
  assert.equal(info.loopbackOnly, false)

  assert.deepEqual(info.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://172.16.0.5:3202', host: '172.16.0.5', kind: 'lan', interface: 'eth0' },
    { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
    { url: 'http://203.0.113.10:3202', host: '203.0.113.10', kind: 'public', interface: 'eth1' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
    { url: 'http://172.22.0.1:3202', host: '172.22.0.1', kind: 'virtual', interface: 'br-deadbeef' },
    { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
    { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
  ])
})

test('buildHubAccessInfo wildcard ::: includes IPv4 and global/ULA IPv6 while skipping link-local fe80::', { timeout: 60_000 }, () => {
  const info = buildHubAccessInfo({
    listen: { host: '::', port: 3202 },
    interfaces: {
      lo: [ipv4('127.0.0.1', true), ipv6('::1', true)],
      eth0: [ipv4('192.168.1.10'), ipv6('fd00::1'), ipv6('fe80::1234%eth0', false, 2)],
    },
    osHostname: 'dev-box',
  })
  assert.ok(info !== undefined)
  assert.equal(info.wildcard, true)
  assert.equal(info.loopbackOnly, false)
  assert.deepEqual(info.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://dev-box:3202', host: 'dev-box', kind: 'hostname' },
    { url: 'http://[fd00::1]:3202', host: 'fd00::1', kind: 'ipv6', interface: 'eth0' },
    { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
  ])
})

test('buildHubAccessInfo specific non-loopback IP: exposes only bound IP + matched NIC + OS hostname', { timeout: 60_000 }, () => {
  const lan = buildHubAccessInfo({
    listen: { host: '192.168.1.10', port: 3202 },
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.ok(lan !== undefined)
  assert.equal(lan.wildcard, false)
  assert.equal(lan.loopbackOnly, false)
  assert.deepEqual(lan.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])

  const vpn = buildHubAccessInfo({
    listen: { host: '100.88.1.5', port: 3202 },
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.deepEqual(vpn?.endpoints, [
    { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])

  const v6 = buildHubAccessInfo({
    listen: { host: '[fd00::1]', port: 3202 },
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'localhost',
  })
  assert.deepEqual(v6?.endpoints, [
    { url: 'http://[fd00::1]:3202', host: 'fd00::1', kind: 'ipv6', interface: 'eth0' },
  ])
})

test('buildHubAccessInfo specific hostname: exposes bound hostname, resolved socket IP, and OS hostname', { timeout: 60_000 }, () => {
  const info = buildHubAccessInfo({
    listen: { host: 'hub.lan', resolvedAddress: '192.168.1.10', port: 3202 },
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.ok(info !== undefined)
  assert.equal(info.wildcard, false)
  assert.equal(info.loopbackOnly, false)
  assert.deepEqual(info.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://hub.lan:3202', host: 'hub.lan', kind: 'hostname' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])
})

test('buildHubAccessInfo loopback-only: sets loopbackOnly=true and never fabricates LAN IPs or hostname', { timeout: 60_000 }, () => {
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    const info = buildHubAccessInfo({
      listen: { host, port: 3202 },
      interfaces: SAMPLE_INTERFACES,
      osHostname: 'dev-box.local',
    })
    assert.ok(info !== undefined)
    assert.equal(info.wildcard, false)
    assert.equal(info.loopbackOnly, true)
    assert.equal(info.endpoints.length, 1)
    assert.equal(info.endpoints[0]?.kind, 'loopback')
    assert.equal(info.endpoints[0]?.host, host)
  }
})

test('startHub integration: GET /api/nodes local.hubAccess and POST /api/nodes/issue hubAccess reflect real listener', { timeout: 60_000 }, async (t) => {
  const { models } = makeFauxModels()
  // 1. Loopback listener
  const dir1 = useTempDir(t, 'helmx-hub-access-lo-')
  const kernel1 = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir1,
    cwd: dir1,
    model: 'faux/faux-1',
    models: models as never,
    autoResume: false,
  })
  const hub1 = await startHub({ kernel: kernel1, port: 0, hostname: '127.0.0.1' })
  try {
    await kernel1.start()
    const setupRes1 = await fetch(`${hub1.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'hub-access-test-pass' }),
    })
    assert.equal(setupRes1.status, 200)
    const { token: authToken1 } = (await setupRes1.json()) as { token: string }
    const headers1 = { 'content-type': 'application/json', authorization: `Bearer ${authToken1}` }

    const actualPort = new URL(hub1.url).port
    const nodesRes = await fetch(`${hub1.url}/api/nodes`, { headers: headers1 })
    assert.equal(nodesRes.status, 200)
    const nodes = (await nodesRes.json()) as Array<{ id: string; hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean; wildcard: boolean; endpoints: Array<{ url: string; kind: string }> } }>
    const local1 = nodes.find((n) => n.id === 'local')
    assert.ok(local1?.hubAccess !== undefined)
    assert.equal(local1.hubAccess.listenHost, '127.0.0.1')
    assert.equal(local1.hubAccess.listenPort, Number(actualPort))
    assert.equal(local1.hubAccess.loopbackOnly, true)
    assert.equal(local1.hubAccess.wildcard, false)
    assert.deepEqual(local1.hubAccess.endpoints, [
      { url: `http://127.0.0.1:${actualPort}`, host: '127.0.0.1', kind: 'loopback' },
    ])

    const issueRes = await fetch(`${hub1.url}/api/nodes/issue`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ nodeId: 'worker-lo' }),
    })
    assert.equal(issueRes.status, 201)
    const issued = (await issueRes.json()) as { nodeId: string; token: string; hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean } }
    assert.equal(issued.nodeId, 'worker-lo')
    assert.ok(issued.token.startsWith('worker-lo:'))
    assert.equal(issued.hubAccess?.listenHost, '127.0.0.1')
    assert.equal(issued.hubAccess?.listenPort, Number(actualPort))
    assert.equal(issued.hubAccess?.loopbackOnly, true)
  } finally {
    await hub1.close()
    await kernel1.close()
  }

  // 2. Wildcard 0.0.0.0 listener
  const dir2 = useTempDir(t, 'helmx-hub-access-any-')
  const kernel2 = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir2,
    cwd: dir2,
    model: 'faux/faux-1',
    models: models as never,
    autoResume: false,
  })
  const hub2 = await startHub({ kernel: kernel2, port: 0, hostname: '0.0.0.0' })
  try {
    await kernel2.start()
    const actualPort = new URL(hub2.url).port
    const base = `http://127.0.0.1:${actualPort}`
    const setupRes2 = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'hub-access-test-pass' }),
    })
    assert.equal(setupRes2.status, 200)
    const { token: authToken2 } = (await setupRes2.json()) as { token: string }
    const headers2 = { 'content-type': 'application/json', authorization: `Bearer ${authToken2}` }

    const nodesRes = await fetch(`${base}/api/nodes`, { headers: headers2 })
    assert.equal(nodesRes.status, 200)
    const nodes = (await nodesRes.json()) as Array<{ id: string; hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean; wildcard: boolean; endpoints: Array<{ url: string; kind: string }> } }>
    const local2 = nodes.find((n) => n.id === 'local')
    assert.ok(local2?.hubAccess !== undefined)
    assert.equal(local2.hubAccess.listenHost, '0.0.0.0')
    assert.equal(local2.hubAccess.listenPort, Number(actualPort))
    assert.equal(local2.hubAccess.wildcard, true)
    assert.equal(local2.hubAccess.loopbackOnly, false)
    assert.ok(
      local2.hubAccess.endpoints.some((e) => e.kind === 'loopback' && e.url === `http://127.0.0.1:${actualPort}`),
    )
    assert.ok(
      local2.hubAccess.endpoints.every((e) => e.url.endsWith(`:${actualPort}`)),
    )

    const issueRes = await fetch(`${base}/api/nodes/issue`, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ nodeId: 'worker-any' }),
    })
    assert.equal(issueRes.status, 201)
    const issued = (await issueRes.json()) as { nodeId: string; token: string; hubAccess?: { listenHost: string; listenPort: number; wildcard: boolean } }
    assert.ok(issued.token.startsWith('worker-any:'))
    assert.equal(issued.hubAccess?.listenHost, '0.0.0.0')
    assert.equal(issued.hubAccess?.listenPort, Number(actualPort))
    assert.equal(issued.hubAccess?.wildcard, true)
  } finally {
    await hub2.close()
    await kernel2.close()
  }
})

test('parseHostsFileForFqdn & resolveHostFqdn: discovers canonical FQDN via hosts/DNS/Win32 while rejecting stubs', { timeout: 60_000 }, async () => {
  // 1. parseHostsFileForFqdn skips comments & loopback stubs, preferring `<shortHost>.<domain>`
  const hosts = [
    '127.0.0.1 localhost localhost.localdomain',
    '# 127.0.1.1 ignored-comment.example.com code2',
    '127.0.1.1 code2.fjay.top code2',
  ].join('\n')
  assert.equal(parseHostsFileForFqdn(hosts, 'code2'), 'code2.fjay.top')
  assert.equal(parseHostsFileForFqdn('127.0.0.1 localhost localhost.localdomain\n', 'localhost'), undefined)
  assert.equal(isUsableFqdn('dev-box.local'), true)
  assert.equal(isUsableFqdn('localhost.localdomain'), false)
  assert.equal(isUsableFqdn('node.localdomain.'), false)

  // 2. os.hostname() already carrying an FQDN returns immediately without touching hosts/DNS
  let dnsCalled = false
  let hostsCalled = false
  assert.equal(
    await resolveHostFqdn({
      osHostname: () => 'host.example.com.',
      readHostsFile: async () => {
        hostsCalled = true
        return ''
      },
      lookup: async () => {
        dnsCalled = true
        return []
      },
    }),
    'host.example.com',
  )
  assert.equal(hostsCalled, false)
  assert.equal(dnsCalled, false)

  // 3. /etc/hosts FQDN resolution wins over DNS
  assert.equal(
    await resolveHostFqdn({
      platform: 'linux',
      osHostname: () => 'code2',
      readHostsFile: async () => '127.0.1.1 code2.fjay.top code2\n',
      lookup: async () => {
        throw new Error('DNS should not run when /etc/hosts already matched')
      },
    }),
    'code2.fjay.top',
  )

  // 4. DNS lookup + lookupService canonical reverse resolution fallback
  assert.equal(
    await resolveHostFqdn({
      platform: 'linux',
      osHostname: () => 'code2',
      readHostsFile: async () => '127.0.0.1 localhost\n',
      lookup: async () => [{ address: '192.168.1.20', family: 4 }],
      lookupService: async () => ({ hostname: 'code2.corp.internal.', service: '0' }),
    }),
    'code2.corp.internal',
  )

  // 5. Win32 USERDNSDOMAIN fallback
  assert.equal(
    await resolveHostFqdn({
      platform: 'win32',
      osHostname: () => 'workstation',
      lookup: async () => [],
      env: { USERDNSDOMAIN: 'office.example.net' },
    }),
    'workstation.office.example.net',
  )

  // 6. Bounded timeout on slow DNS lookup fails open to undefined without hanging
  assert.equal(
    await resolveHostFqdn({
      platform: 'linux',
      osHostname: () => 'slowbox',
      readHostsFile: async () => '',
      lookup: () => new Promise(() => undefined),
      timeoutMs: 25,
    }),
    undefined,
  )
})

test('buildHubAccessInfo hostFqdn: prefers valid FQDN over short osHostname and ignores loopback stubs', { timeout: 60_000 }, () => {
  const wildcard = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    interfaces: { eth0: [ipv4('192.168.1.10')] },
    osHostname: 'code2',
    hostFqdn: 'code2.fjay.top',
  })
  assert.deepEqual(
    wildcard?.endpoints.filter((e) => e.kind === 'hostname'),
    [{ url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' }],
  )

  const specificIp = buildHubAccessInfo({
    listen: { host: '192.168.1.10', port: 3202 },
    interfaces: { eth0: [ipv4('192.168.1.10')] },
    osHostname: 'code2',
    hostFqdn: 'code2.fjay.top',
  })
  assert.deepEqual(
    specificIp?.endpoints.filter((e) => e.kind === 'hostname'),
    [{ url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' }],
  )

  const stubRejected = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    interfaces: { eth0: [ipv4('192.168.1.10')] },
    osHostname: 'code2',
    hostFqdn: 'localhost.localdomain',
  })
  assert.deepEqual(
    stubRejected?.endpoints.filter((e) => e.kind === 'hostname'),
    [{ url: 'http://code2:3202', host: 'code2', kind: 'hostname' }],
  )
})

test('GET /api/nodes/endpoints and POST /api/nodes/issue: server connectGuide, explicit --hub validation, and 503 unavailable', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-hub-endpoints-')
  const bareManager = new NodeManager({
    dataDir: dir,
    envFabric: {} as never,
    nodeControl: {} as never,
    configSvc: {} as never,
    stash: new SecretStash(),
    toolDeps: {} as never,
    hubListenInfo: () => undefined,
    events: { publish() {} },
    nodeUpgradeTimeoutMs: 1000,
    convOf: () => ({ cwd: dir }),
  })
  assert.throws(
    () => bareManager.getHubAccess(),
    (err: { code?: string; status?: number }) => err.code === 'hub_access_unavailable' && err.status === 503,
  )

  const models = makeFauxModels()
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models: models as never,
    autoResume: false,
  })
  const hub = await startHub({ kernel, port: 0, hostname: '127.0.0.1' })
  try {
    await kernel.start()
    const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'hub-access-test-pass' }),
    })
    assert.equal(setupRes.status, 200)
    const { token } = (await setupRes.json()) as { token: string }
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }

    const endpointsRes = await fetch(`${hub.url}/api/nodes/endpoints`, { headers })
    assert.equal(endpointsRes.status, 200)
    const endpointsJson = (await endpointsRes.json()) as {
      listenHost: string
      listenPort: number
      loopbackOnly: boolean
      endpoints: Array<{ url: string; kind: string }>
    }
    const actualPort = Number(new URL(hub.url).port)
    assert.equal(endpointsJson.listenHost, '127.0.0.1')
    assert.equal(endpointsJson.listenPort, actualPort)
    assert.equal(endpointsJson.loopbackOnly, true)
    assert.deepEqual(endpointsJson.endpoints, [
      { url: `http://127.0.0.1:${actualPort}`, host: '127.0.0.1', kind: 'loopback' },
    ])

    // Explicit hubUrl with trailing slash -> stripped, validated, and reflected in connectGuide
    const customIssueRes = await fetch(`${hub.url}/api/nodes/issue`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId: 'edge-1', hubUrl: 'https://hub.example.com:8443/' }),
    })
    assert.equal(customIssueRes.status, 201)
    assert.equal(customIssueRes.headers.get('cache-control'), 'no-store')
    const customIssued = (await customIssueRes.json()) as {
      nodeId: string
      token: string
      connectGuide: {
        hubUrl: string
        loopbackWarning: boolean
        oneLineCommand: string
        connectCommand: string
      }
    }
    assert.equal(customIssued.nodeId, 'edge-1')
    assert.ok(customIssued.token.startsWith('edge-1:'))
    assert.equal(customIssued.connectGuide.hubUrl, 'https://hub.example.com:8443')
    assert.equal(customIssued.connectGuide.loopbackWarning, false)
    assert.equal(
      customIssued.connectGuide.oneLineCommand,
      `helmx-node start -d --hub https://hub.example.com:8443 --token ${customIssued.token}`,
    )

    // Omitted hubUrl on loopback-only listener picks loopback endpoint and flags loopbackWarning
    const defaultIssueRes = await fetch(`${hub.url}/api/nodes/issue`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId: 'edge-lo' }),
    })
    assert.equal(defaultIssueRes.status, 201)
    const defaultIssued = (await defaultIssueRes.json()) as {
      token: string
      connectGuide: { hubUrl: string; loopbackWarning: boolean }
    }
    assert.equal(defaultIssued.connectGuide.hubUrl, `http://127.0.0.1:${actualPort}`)
    assert.equal(defaultIssued.connectGuide.loopbackWarning, true)

    // Invalid hubUrl fails with 400 validation_error before generating any token
    const badIssueRes = await fetch(`${hub.url}/api/nodes/issue`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId: 'edge-bad', hubUrl: 'ftp://hub.example.com' }),
    })
    assert.equal(badIssueRes.status, 400)
    const badJson = (await badIssueRes.json()) as { error?: { code?: string } }
    assert.equal(badJson.error?.code, 'validation_error')
  } finally {
    await hub.close()
    await kernel.close()
  }
})

test('HELMX_PUBLIC_URL (publicUrl): prioritized ahead of container/LAN NICs, overrides loopbackOnly, deduplicates, and fails fast on invalid URL', { timeout: 60_000 }, async (t) => {
  // 1. Container wildcard 0.0.0.0:3202 behind host port mapping 3333 places publicUrl first cleanly
  const mapped = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    publicUrl: 'http://hub.example.com:3333/',
    interfaces: { eth0: [ipv4('172.17.0.2')] },
    osHostname: 'container-abc',
  })
  assert.ok(mapped !== undefined)
  assert.equal(mapped.loopbackOnly, false)
  assert.deepEqual(mapped.endpoints[0], {
    url: 'http://hub.example.com:3333',
    host: 'hub.example.com',
    kind: 'hostname',
  })
  assert.ok(mapped.endpoints.some((ep) => ep.url === 'http://172.17.0.2:3202'))

  // 2. Deduplicates when publicUrl matches an existing NIC endpoint while preserving priority
  const deduped = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    publicUrl: 'http://172.17.0.2:3202',
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.ok(deduped !== undefined)
  assert.equal(deduped.endpoints[0]!.url, 'http://172.17.0.2:3202')
  assert.equal(deduped.endpoints.filter((ep) => ep.url === 'http://172.17.0.2:3202').length, 1)

  // 3. Loopback listener with non-loopback publicUrl (reverse proxy) flips loopbackOnly to false; loopback publicUrl keeps true
  const proxied = buildHubAccessInfo({
    listen: { host: '127.0.0.1', port: 3202 },
    publicUrl: 'https://hub.example.com:443',
  })
  assert.ok(proxied !== undefined)
  assert.equal(proxied.loopbackOnly, false)
  assert.equal(proxied.endpoints[0]!.url, 'https://hub.example.com')

  const loopbackPublic = buildHubAccessInfo({
    listen: { host: '127.0.0.1', port: 3202 },
    publicUrl: 'http://127.0.0.1:3333',
  })
  assert.ok(loopbackPublic !== undefined)
  assert.equal(loopbackPublic.loopbackOnly, true)
  assert.equal(loopbackPublic.endpoints[0]!.url, 'http://127.0.0.1:3333')

  // 4. Rejects malformed publicUrl inputs strictly
  for (const invalid of [
    'not a url',
    'ftp://hub.example.com:3333',
    'https://user:pass@hub.example.com:3333',
    'https://hub.example.com/subpath',
    'https://hub.example.com/?x=1',
    'https://hub.example.com/#frag',
  ]) {
    assert.throws(
      () => normalizePublicHubUrl(invalid),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === 'validation_error' &&
        (err as { status?: number }).status === 400,
    )
  }

  // 5. KernelRuntime.open propagates publicUrl into live Hub access info and fails fast on malformed publicUrl
  const dir = useTempDir(t, 'helmx-public-url-')
  await assert.rejects(
    KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir: dir, model: 'faux/faux-1', models: makeFauxModels() as never, autoResume: false, publicUrl: 'ftp://bad.example', externalSkillRoots: [] }),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string; status?: number }).code === 'validation_error' &&
      (err as { status?: number }).status === 400,
  )

  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models: makeFauxModels() as never,
    autoResume: false,
    publicUrl: 'http://198.51.100.20:3333/',
    externalSkillRoots: [],
  })
  const hub = await startHub({ kernel, port: 0, hostname: '127.0.0.1' })
  try {
    await kernel.start()
    const access = kernel.nodes.getHubAccess()
    assert.equal(access.loopbackOnly, false)
    assert.equal(access.endpoints[0]!.url, 'http://198.51.100.20:3333')
    const issued = await kernel.nodes.issueNodeToken('nat-node')
    assert.equal(issued.connectGuide.hubUrl, 'http://198.51.100.20:3333')
  } finally {
    await hub.close()
    await kernel.close()
  }
})
