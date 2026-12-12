/**
 * Hub reachable endpoint discovery (`buildHubAccessInfo`) and HTTP route projection tests:
 * - Wildcard `0.0.0.0` (IPv4 NICs + OS hostname + virtual bridges + loopback fallback, skips APIPA/IPv6/link-local)
 * - Wildcard `::` (IPv4 + global/ULA IPv6 + OS hostname, skips link-local fe80::)
 * - Specific bound IP / hostname / loopback-only
 * - Live `startHub` integration (`GET /api/nodes`, `GET /api/nodes/endpoints`, `POST /api/nodes/issue`, `publicUrl`)
 */
import assert from 'node:assert/strict'
import type { NetworkInterfaceInfo } from 'node:os'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import { startHub } from '@helmx/hub-http'
import { NodeManager } from '../src/runtime/node-manager.js'
import {
  buildHubAccessInfo,
  isUsableFqdn,
  normalizePublicHubUrl,
  parseHostsFileForFqdn,
  resolveHostFqdn,
} from '../src/runtime/hub-access.js'
import { assertRejectsCode, type CleanupRegistrar } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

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

async function openHubServer(
  t: CleanupRegistrar,
  opts: { hostname: string; dir?: string; publicUrl?: string; prefix?: string },
) {
  const kernel = await openTestRuntime(t, {
    dir: opts.dir,
    prefix: opts.prefix ?? 'helmx-hub-access-',
    autoResume: false,
    ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
    externalSkillRoots: [],
  })
  const hub = await startHub({ kernel, port: 0, hostname: opts.hostname })
  t.onTestFinished(() => hub.close())
  await kernel.start()
  const actualPort = new URL(hub.url).port
  const base = opts.hostname === '0.0.0.0' ? `http://127.0.0.1:${actualPort}` : hub.url
  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'hub-access-test-pass' }),
  })
  assert.equal(setupRes.status, 200)
  const { token } = (await setupRes.json()) as { token: string }
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
  return { kernel, hub, base, port: Number(actualPort), headers }
}

test('buildHubAccessInfo wildcard 0.0.0.0: sorts reachable IPv4 + hostname + virtual + loopback', () => {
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

test('buildHubAccessInfo wildcard ::: includes IPv4 and global/ULA IPv6 while skipping link-local', () => {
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

test('buildHubAccessInfo specific non-loopback IP: exposes only bound IP + matched NIC + OS hostname', () => {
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

test('buildHubAccessInfo specific hostname: exposes bound hostname, resolved IP, and OS hostname', () => {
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

test('buildHubAccessInfo loopback-only: sets loopbackOnly=true and never fabricates LAN IPs', () => {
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

test('startHub integration: GET /api/nodes and POST /api/nodes/issue reflect real listener', async (t) => {
  type NodeRow = {
    id: string
    hubAccess?: {
      listenHost: string
      listenPort: number
      loopbackOnly: boolean
      wildcard: boolean
      endpoints: Array<{ url: string; host?: string; kind: string }>
    }
  }
  // 1. Loopback listener
  const lo = await openHubServer(t, { hostname: '127.0.0.1', prefix: 'helmx-hub-access-lo-' })
  const nodesRes1 = await fetch(`${lo.base}/api/nodes`, { headers: lo.headers })
  assert.equal(nodesRes1.status, 200)
  const local1 = ((await nodesRes1.json()) as NodeRow[]).find((n) => n.id === 'local')
  assert.ok(local1?.hubAccess !== undefined)
  assert.equal(local1.hubAccess.listenHost, '127.0.0.1')
  assert.equal(local1.hubAccess.listenPort, lo.port)
  assert.equal(local1.hubAccess.loopbackOnly, true)
  assert.equal(local1.hubAccess.wildcard, false)
  assert.deepEqual(local1.hubAccess.endpoints, [
    { url: `http://127.0.0.1:${lo.port}`, host: '127.0.0.1', kind: 'loopback' },
  ])

  const issueRes1 = await fetch(`${lo.base}/api/nodes/issue`, {
    method: 'POST',
    headers: lo.headers,
    body: JSON.stringify({ nodeId: 'worker-lo' }),
  })
  assert.equal(issueRes1.status, 201)
  const issued1 = (await issueRes1.json()) as {
    nodeId: string
    token: string
    hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean }
  }
  assert.equal(issued1.nodeId, 'worker-lo')
  assert.ok(issued1.token.startsWith('worker-lo:'))
  assert.equal(issued1.hubAccess?.listenHost, '127.0.0.1')
  assert.equal(issued1.hubAccess?.listenPort, lo.port)
  assert.equal(issued1.hubAccess?.loopbackOnly, true)

  // 2. Wildcard 0.0.0.0 listener
  const any = await openHubServer(t, { hostname: '0.0.0.0', prefix: 'helmx-hub-access-any-' })
  const nodesRes2 = await fetch(`${any.base}/api/nodes`, { headers: any.headers })
  assert.equal(nodesRes2.status, 200)
  const local2 = ((await nodesRes2.json()) as NodeRow[]).find((n) => n.id === 'local')
  assert.ok(local2?.hubAccess !== undefined)
  assert.equal(local2.hubAccess.listenHost, '0.0.0.0')
  assert.equal(local2.hubAccess.listenPort, any.port)
  assert.equal(local2.hubAccess.wildcard, true)
  assert.equal(local2.hubAccess.loopbackOnly, false)
  assert.ok(
    local2.hubAccess.endpoints.some((e) => e.kind === 'loopback' && e.url === `http://127.0.0.1:${any.port}`),
  )
  assert.ok(local2.hubAccess.endpoints.every((e) => e.url.endsWith(`:${any.port}`)))

  const issueRes2 = await fetch(`${any.base}/api/nodes/issue`, {
    method: 'POST',
    headers: any.headers,
    body: JSON.stringify({ nodeId: 'worker-any' }),
  })
  assert.equal(issueRes2.status, 201)
  const issued2 = (await issueRes2.json()) as {
    token: string
    hubAccess?: { listenHost: string; listenPort: number; wildcard: boolean }
  }
  assert.ok(issued2.token.startsWith('worker-any:'))
  assert.equal(issued2.hubAccess?.listenHost, '0.0.0.0')
  assert.equal(issued2.hubAccess?.listenPort, any.port)
  assert.equal(issued2.hubAccess?.wildcard, true)
})

test('parseHostsFileForFqdn & resolveHostFqdn: discovers canonical FQDN while rejecting stubs', async () => {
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

  let dnsCalled = false
  let hostsCalled = false
  assert.equal(
    await resolveHostFqdn({
      osHostname: () => 'host.example.com.',
      readHostsFile: async () => { hostsCalled = true; return '' },
      lookup: async () => { dnsCalled = true; return [] },
    }),
    'host.example.com',
  )
  assert.equal(hostsCalled, false)
  assert.equal(dnsCalled, false)

  assert.equal(
    await resolveHostFqdn({
      platform: 'linux',
      osHostname: () => 'code2',
      readHostsFile: async () => '127.0.1.1 code2.fjay.top code2\n',
      lookup: async () => { throw new Error('DNS should not run when /etc/hosts already matched') },
    }),
    'code2.fjay.top',
  )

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

  assert.equal(
    await resolveHostFqdn({
      platform: 'win32',
      osHostname: () => 'workstation',
      lookup: async () => [],
      env: { USERDNSDOMAIN: 'office.example.net' },
    }),
    'workstation.office.example.net',
  )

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

test('buildHubAccessInfo hostFqdn: prefers valid FQDN over short osHostname and ignores stubs', () => {
  const mk = (host: string, hostFqdn: string) =>
    buildHubAccessInfo({
      listen: { host, port: 3202 },
      interfaces: { eth0: [ipv4('192.168.1.10')] },
      osHostname: 'code2',
      hostFqdn,
    })?.endpoints.filter((e) => e.kind === 'hostname')

  assert.deepEqual(mk('0.0.0.0', 'code2.fjay.top'), [
    { url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' },
  ])
  assert.deepEqual(mk('192.168.1.10', 'code2.fjay.top'), [
    { url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' },
  ])
  assert.deepEqual(mk('0.0.0.0', 'localhost.localdomain'), [
    { url: 'http://code2:3202', host: 'code2', kind: 'hostname' },
  ])
})

test('GET /api/nodes/endpoints & POST /api/nodes/issue: connectGuide, validation, 503 unavailable', async (t) => {
  const dir = useTempDir(t, 'helmx-hub-endpoints-')
  const bareManager = new NodeManager({
    dataDir: dir,
    envFabric: {} as never,
    nodeControl: {} as never,
    nodeCredentials: {} as never,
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

  const srv = await openHubServer(t, { hostname: '127.0.0.1', dir })
  const endpointsRes = await fetch(`${srv.base}/api/nodes/endpoints`, { headers: srv.headers })
  assert.equal(endpointsRes.status, 200)
  const endpointsJson = (await endpointsRes.json()) as {
    listenHost: string
    listenPort: number
    loopbackOnly: boolean
    endpoints: Array<{ url: string; kind: string }>
  }
  assert.equal(endpointsJson.listenHost, '127.0.0.1')
  assert.equal(endpointsJson.listenPort, srv.port)
  assert.equal(endpointsJson.loopbackOnly, true)
  assert.deepEqual(endpointsJson.endpoints, [
    { url: `http://127.0.0.1:${srv.port}`, host: '127.0.0.1', kind: 'loopback' },
  ])

  const customIssueRes = await fetch(`${srv.base}/api/nodes/issue`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ nodeId: 'edge-1', hubUrl: 'https://hub.example.com:8443/' }),
  })
  assert.equal(customIssueRes.status, 201)
  assert.equal(customIssueRes.headers.get('cache-control'), 'no-store')
  const customIssued = (await customIssueRes.json()) as {
    nodeId: string
    token: string
    connectGuide: { hubUrl: string; loopbackWarning: boolean; oneLineCommand: string }
  }
  assert.equal(customIssued.nodeId, 'edge-1')
  assert.ok(customIssued.token.startsWith('edge-1:'))
  assert.equal(customIssued.connectGuide.hubUrl, 'https://hub.example.com:8443')
  assert.equal(customIssued.connectGuide.loopbackWarning, false)
  assert.equal(
    customIssued.connectGuide.oneLineCommand,
    `helmx-node start -d --hub https://hub.example.com:8443 --token ${customIssued.token}`,
  )

  const defaultIssueRes = await fetch(`${srv.base}/api/nodes/issue`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ nodeId: 'edge-lo' }),
  })
  assert.equal(defaultIssueRes.status, 201)
  const defaultIssued = (await defaultIssueRes.json()) as {
    connectGuide: { hubUrl: string; loopbackWarning: boolean }
  }
  assert.equal(defaultIssued.connectGuide.hubUrl, `http://127.0.0.1:${srv.port}`)
  assert.equal(defaultIssued.connectGuide.loopbackWarning, true)

  const badIssueRes = await fetch(`${srv.base}/api/nodes/issue`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ nodeId: 'edge-bad', hubUrl: 'ftp://hub.example.com' }),
  })
  assert.equal(badIssueRes.status, 400)
  assert.equal(((await badIssueRes.json()) as { error?: { code?: string } }).error?.code, 'validation_error')
})

test('HELMX_PUBLIC_URL (publicUrl): priority, loopbackOnly override, dedup, fail-fast', async (t) => {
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

  const deduped = buildHubAccessInfo({
    listen: { host: '0.0.0.0', port: 3202 },
    publicUrl: 'http://172.17.0.2:3202',
    interfaces: SAMPLE_INTERFACES,
    osHostname: 'dev-box.local',
  })
  assert.ok(deduped !== undefined)
  assert.equal(deduped.endpoints[0]!.url, 'http://172.17.0.2:3202')
  assert.equal(deduped.endpoints.filter((ep) => ep.url === 'http://172.17.0.2:3202').length, 1)

  const proxied = buildHubAccessInfo({
    listen: { host: '127.0.0.1', port: 3202 },
    publicUrl: 'https://hub.example.com:443',
  })
  assert.equal(proxied?.loopbackOnly, false)
  assert.equal(proxied?.endpoints[0]!.url, 'https://hub.example.com')

  const loopbackPublic = buildHubAccessInfo({
    listen: { host: '127.0.0.1', port: 3202 },
    publicUrl: 'http://127.0.0.1:3333',
  })
  assert.equal(loopbackPublic?.loopbackOnly, true)
  assert.equal(loopbackPublic?.endpoints[0]!.url, 'http://127.0.0.1:3333')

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

  const dir = useTempDir(t, 'helmx-public-url-')
  await assertRejectsCode(
    () => openRuntime(dir, { autoResume: false, publicUrl: 'ftp://bad.example', externalSkillRoots: [] }),
    'validation_error',
    400,
  )

  const srv = await openHubServer(t, {
    hostname: '127.0.0.1',
    dir,
    publicUrl: 'http://198.51.100.20:3333/',
  })
  const access = srv.kernel.nodes.getHubAccess()
  assert.equal(access.loopbackOnly, false)
  assert.equal(access.endpoints[0]!.url, 'http://198.51.100.20:3333')
  const issued = await srv.kernel.nodes.issueNodeToken('nat-node')
  assert.equal(issued.connectGuide.hubUrl, 'http://198.51.100.20:3333')
})
