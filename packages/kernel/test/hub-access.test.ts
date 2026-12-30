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

const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address, netmask: internal ? '255.0.0.0' : '255.255.255.0', family: 'IPv4',
  mac: '00:00:00:00:00:00', internal, cidr: `${address}/${internal ? 8 : 24}`,
})
const ipv6 = (address: string, internal = false, scopeid = 0): NetworkInterfaceInfo => ({
  address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6',
  mac: '00:00:00:00:00:00', internal, scopeid, cidr: `${address}/64`,
})

const SAMPLE_INTERFACES: NodeJS.Dict<NetworkInterfaceInfo[]> = {
  lo: [ipv4('127.0.0.1', true), ipv6('::1', true)],
  docker0: [ipv4('172.17.0.1')],
  'br-deadbeef': [ipv4('172.22.0.1')],
  eth0: [ipv4('192.168.1.10'), ipv4('172.16.0.5'), ipv4('169.254.1.2'), ipv6('fd00::1'), ipv6('fe80::1%eth0', false, 2)],
  tailscale0: [ipv4('100.88.1.5')],
  eth1: [ipv4('203.0.113.10')],
}

async function openHubServer(t: CleanupRegistrar, opts: { hostname: string; dir?: string; publicUrl?: string; prefix?: string }) {
  const kernel = await openTestRuntime(t, {
    dir: opts.dir, prefix: opts.prefix ?? 'helmx-hub-access-', autoResume: false, externalSkillRoots: [],
    ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
  })
  const hub = await startHub({ kernel, port: 0, hostname: opts.hostname })
  t.onTestFinished(() => hub.close())
  await kernel.start()
  const actualPort = new URL(hub.url).port
  const base = opts.hostname === '0.0.0.0' ? `http://127.0.0.1:${actualPort}` : hub.url
  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'hub-access-test-pass' }),
  })
  assert.equal(setupRes.status, 200)
  const { token } = (await setupRes.json()) as { token: string }
  return { kernel, hub, base, port: Number(actualPort), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } }
}

test('buildHubAccessInfo: wildcard 0.0.0.0/::, specific IP/hostname, loopback-only, and hostFqdn preference', () => {
  const w4 = buildHubAccessInfo({ listen: { host: '0.0.0.0', port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })!
  assert.equal(w4.listenHost, '0.0.0.0')
  assert.equal(w4.listenPort, 3202)
  assert.equal(w4.wildcard, true)
  assert.equal(w4.loopbackOnly, false)
  assert.deepEqual(w4.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://172.16.0.5:3202', host: '172.16.0.5', kind: 'lan', interface: 'eth0' },
    { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
    { url: 'http://203.0.113.10:3202', host: '203.0.113.10', kind: 'public', interface: 'eth1' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
    { url: 'http://172.22.0.1:3202', host: '172.22.0.1', kind: 'virtual', interface: 'br-deadbeef' },
    { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
    { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
  ])

  const w6 = buildHubAccessInfo({
    listen: { host: '::', port: 3202 },
    interfaces: { lo: [ipv4('127.0.0.1', true), ipv6('::1', true)], eth0: [ipv4('192.168.1.10'), ipv6('fd00::1'), ipv6('fe80::1234%eth0', false, 2)] },
    osHostname: 'dev-box',
  })!
  assert.equal(w6.wildcard, true)
  assert.deepEqual(w6.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://dev-box:3202', host: 'dev-box', kind: 'hostname' },
    { url: 'http://[fd00::1]:3202', host: 'fd00::1', kind: 'ipv6', interface: 'eth0' },
    { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
  ])

  assert.deepEqual(buildHubAccessInfo({ listen: { host: '192.168.1.10', port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })?.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])
  assert.deepEqual(buildHubAccessInfo({ listen: { host: '100.88.1.5', port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })?.endpoints, [
    { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])
  assert.deepEqual(buildHubAccessInfo({ listen: { host: '[fd00::1]', port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'localhost' })?.endpoints, [
    { url: 'http://[fd00::1]:3202', host: 'fd00::1', kind: 'ipv6', interface: 'eth0' },
  ])
  assert.deepEqual(buildHubAccessInfo({ listen: { host: 'hub.lan', resolvedAddress: '192.168.1.10', port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })?.endpoints, [
    { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
    { url: 'http://hub.lan:3202', host: 'hub.lan', kind: 'hostname' },
    { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
  ])

  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    const lo = buildHubAccessInfo({ listen: { host, port: 3202 }, interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })!
    assert.equal(lo.wildcard, false)
    assert.equal(lo.loopbackOnly, true)
    assert.equal(lo.endpoints.length, 1)
    assert.equal(lo.endpoints[0]?.kind, 'loopback')
    assert.equal(lo.endpoints[0]?.host, host)
  }

  const mkFqdn = (host: string, hostFqdn: string) =>
    buildHubAccessInfo({ listen: { host, port: 3202 }, interfaces: { eth0: [ipv4('192.168.1.10')] }, osHostname: 'code2', hostFqdn })?.endpoints.filter((e) => e.kind === 'hostname')
  assert.deepEqual(mkFqdn('0.0.0.0', 'code2.fjay.top'), [{ url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' }])
  assert.deepEqual(mkFqdn('192.168.1.10', 'code2.fjay.top'), [{ url: 'http://code2.fjay.top:3202', host: 'code2.fjay.top', kind: 'hostname' }])
  assert.deepEqual(mkFqdn('0.0.0.0', 'localhost.localdomain'), [{ url: 'http://code2:3202', host: 'code2', kind: 'hostname' }])
})

test('parseHostsFileForFqdn & resolveHostFqdn: discovers canonical FQDN while rejecting stubs', async () => {
  const hosts = '127.0.0.1 localhost localhost.localdomain\n# 127.0.1.1 ignored.example.com code2\n127.0.1.1 code2.fjay.top code2'
  assert.equal(parseHostsFileForFqdn(hosts, 'code2'), 'code2.fjay.top')
  assert.equal(parseHostsFileForFqdn('127.0.0.1 localhost localhost.localdomain\n', 'localhost'), undefined)
  assert.equal(isUsableFqdn('dev-box.local'), true)
  assert.equal(isUsableFqdn('localhost.localdomain'), false)
  assert.equal(isUsableFqdn('node.localdomain.'), false)

  let dnsCalled = false
  let hostsCalled = false
  assert.equal(await resolveHostFqdn({ osHostname: () => 'host.example.com.', readHostsFile: async () => { hostsCalled = true; return '' }, lookup: async () => { dnsCalled = true; return [] } }), 'host.example.com')
  assert.equal(hostsCalled || dnsCalled, false)
  assert.equal(await resolveHostFqdn({ platform: 'linux', osHostname: () => 'code2', readHostsFile: async () => '127.0.1.1 code2.fjay.top code2\n', lookup: async () => { throw new Error('unexpected DNS') } }), 'code2.fjay.top')
  assert.equal(await resolveHostFqdn({ platform: 'linux', osHostname: () => 'code2', readHostsFile: async () => '127.0.0.1 localhost\n', lookup: async () => [{ address: '192.168.1.20', family: 4 }], lookupService: async () => ({ hostname: 'code2.corp.internal.', service: '0' }) }), 'code2.corp.internal')
  assert.equal(await resolveHostFqdn({ platform: 'win32', osHostname: () => 'workstation', lookup: async () => [], env: { USERDNSDOMAIN: 'office.example.net' } }), 'workstation.office.example.net')
  assert.equal(await resolveHostFqdn({ platform: 'linux', osHostname: () => 'slowbox', readHostsFile: async () => '', lookup: () => new Promise(() => undefined), timeoutMs: 25 }), undefined)
})

test('only a published listener or an explicit instance URL can supply a local Hub endpoint', async t => {
  const kernel = await openTestRuntime(t, { autoResume: false, externalSkillRoots: [] })
  const local = () => kernel.nodes.localNodeInfo().hubAccess
  assert.equal(local(), undefined)
  assert.equal(kernel.hubUrl, undefined)
  const listener = await startHub({ kernel, port: 0 })
  t.onTestFinished(() => listener.close())
  assert.equal(local()?.listenPort, listener.port)
  assert.equal(kernel.hubUrl, listener.url)
  await listener.close()
  assert.equal(local(), undefined)
  assert.equal(kernel.hubUrl, undefined)
  const stale = kernel.setHubUrl('http://localhost:46702')
  const withdraw = kernel.setHubUrl('http://localhost:46702')
  stale()
  assert.equal(local()?.listenPort, 46702)
  withdraw()
  assert.equal(local(), undefined)
})

test('startHub integration: GET /api/nodes, /api/nodes/endpoints, POST /api/nodes/issue, 503 unavailable, and publicUrl', async (t) => {
  type NodeRow = { id: string; hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean; wildcard: boolean; endpoints: Array<{ url: string; host?: string; kind: string }> } }

  // 1. Bare manager without listener -> 503 hub_access_unavailable
  const dir = useTempDir(t, 'helmx-hub-endpoints-')
  const bareManager = new NodeManager({
    dataDir: dir, envFabric: {} as never, nodeControl: {} as never, nodeCredentials: {} as never,
    toolDeps: {} as never, hubListenInfo: () => undefined, events: { publish() {} }, nodeUpgradeTimeoutMs: 1000, convOf: () => ({ cwd: dir }),
  })
  assert.throws(() => bareManager.getHubAccess(), (e: { code?: string; status?: number }) => e.code === 'hub_access_unavailable' && e.status === 503)

  // 2. Loopback listener: /api/nodes, /api/nodes/endpoints, /api/nodes/issue (default, custom hubUrl, invalid)
  const lo = await openHubServer(t, { hostname: '127.0.0.1', dir })
  const local1 = ((await (await fetch(`${lo.base}/api/nodes`, { headers: lo.headers })).json()) as NodeRow[]).find((n) => n.id === 'local')!
  assert.equal(local1.hubAccess?.listenHost, '127.0.0.1')
  assert.equal(local1.hubAccess?.listenPort, lo.port)
  assert.equal(local1.hubAccess?.loopbackOnly, true)
  assert.equal(local1.hubAccess?.wildcard, false)
  assert.deepEqual(local1.hubAccess?.endpoints, [{ url: `http://127.0.0.1:${lo.port}`, host: '127.0.0.1', kind: 'loopback' }])

  const epRes = await fetch(`${lo.base}/api/nodes/endpoints`, { headers: lo.headers })
  assert.equal(epRes.status, 200)
  assert.deepEqual(((await epRes.json()) as { endpoints: unknown[] }).endpoints, [{ url: `http://127.0.0.1:${lo.port}`, host: '127.0.0.1', kind: 'loopback' }])

  const customRes = await fetch(`${lo.base}/api/nodes/issue`, { method: 'POST', headers: lo.headers, body: JSON.stringify({ nodeId: 'edge-1', hubUrl: 'https://hub.example.com:8443/' }) })
  assert.equal(customRes.status, 201)
  assert.equal(customRes.headers.get('cache-control'), 'no-store')
  const custom = (await customRes.json()) as { nodeId: string; token: string; connectGuide: { hubUrl: string; loopbackWarning: boolean; oneLineCommand: string } }
  assert.equal(custom.connectGuide.hubUrl, 'https://hub.example.com:8443')
  assert.equal(custom.connectGuide.loopbackWarning, false)
  assert.equal(custom.connectGuide.oneLineCommand, `helmx-node start -d --hub https://hub.example.com:8443 --token ${custom.token}`)

  const defIssued = (await (await fetch(`${lo.base}/api/nodes/issue`, { method: 'POST', headers: lo.headers, body: JSON.stringify({ nodeId: 'edge-lo' }) })).json()) as {
    token: string; hubAccess?: { listenHost: string; listenPort: number; loopbackOnly: boolean }; connectGuide: { hubUrl: string; loopbackWarning: boolean }
  }
  assert.ok(defIssued.token.startsWith('edge-lo:') && defIssued.hubAccess?.loopbackOnly === true)
  assert.equal(defIssued.connectGuide.hubUrl, `http://127.0.0.1:${lo.port}`)
  assert.equal(defIssued.connectGuide.loopbackWarning, true)

  const badRes = await fetch(`${lo.base}/api/nodes/issue`, { method: 'POST', headers: lo.headers, body: JSON.stringify({ nodeId: 'edge-bad', hubUrl: 'ftp://hub.example.com' }) })
  assert.equal(badRes.status, 400)
  assert.equal(((await badRes.json()) as { error?: { code?: string } }).error?.code, 'validation_error')

  // 3. Wildcard 0.0.0.0 listener
  const any = await openHubServer(t, { hostname: '0.0.0.0', prefix: 'helmx-hub-access-any-' })
  const local2 = ((await (await fetch(`${any.base}/api/nodes`, { headers: any.headers })).json()) as NodeRow[]).find((n) => n.id === 'local')!
  assert.equal(any.kernel.hubUrl, any.base)
  assert.equal(local2.hubAccess?.wildcard, true)
  assert.equal(local2.hubAccess?.loopbackOnly, false)
  assert.ok(local2.hubAccess?.endpoints.some((e) => e.kind === 'loopback' && e.url === `http://127.0.0.1:${any.port}`))
  assert.ok(local2.hubAccess?.endpoints.every((e) => e.url.endsWith(`:${any.port}`)))
  const issued2 = (await (await fetch(`${any.base}/api/nodes/issue`, { method: 'POST', headers: any.headers, body: JSON.stringify({ nodeId: 'worker-any' }) })).json()) as {
    token: string; hubAccess?: { listenHost: string; listenPort: number; wildcard: boolean }
  }
  assert.ok(issued2.token.startsWith('worker-any:') && issued2.hubAccess?.wildcard === true)

  // 4. publicUrl priority, dedup, loopbackOnly override, validation, and runtime fail-fast
  const mapped = buildHubAccessInfo({ listen: { host: '0.0.0.0', port: 3202 }, publicUrl: 'http://hub.example.com:3333/', interfaces: { eth0: [ipv4('172.17.0.2')] }, osHostname: 'c1' })!
  assert.deepEqual(mapped.endpoints[0], { url: 'http://hub.example.com:3333', host: 'hub.example.com', kind: 'hostname' })
  assert.ok(mapped.endpoints.some((ep) => ep.url === 'http://172.17.0.2:3202'))

  const deduped = buildHubAccessInfo({ listen: { host: '0.0.0.0', port: 3202 }, publicUrl: 'http://172.17.0.2:3202', interfaces: SAMPLE_INTERFACES, osHostname: 'dev-box.local' })!
  assert.equal(deduped.endpoints.filter((ep) => ep.url === 'http://172.17.0.2:3202').length, 1)

  const proxied = buildHubAccessInfo({ listen: { host: '127.0.0.1', port: 3202 }, publicUrl: 'https://hub.example.com:443' })!
  assert.equal(proxied.loopbackOnly, false)
  assert.equal(proxied.endpoints[0]!.url, 'https://hub.example.com')

  const loPub = buildHubAccessInfo({ listen: { host: '127.0.0.1', port: 3202 }, publicUrl: 'http://127.0.0.1:3333' })!
  assert.equal(loPub.loopbackOnly, true)

  for (const invalid of ['not a url', 'ftp://hub.example.com:3333', 'https://user:pass@hub.example.com:3333', 'https://hub.example.com/subpath', 'https://hub.example.com/?x=1', 'https://hub.example.com/#frag']) {
    assert.throws(() => normalizePublicHubUrl(invalid), (e: unknown) => e instanceof Error && (e as { code?: string; status?: number }).code === 'validation_error' && (e as { status?: number }).status === 400)
  }

  const pubDir = useTempDir(t, 'helmx-public-url-')
  await assertRejectsCode(() => openRuntime(pubDir, { autoResume: false, publicUrl: 'ftp://bad.example', externalSkillRoots: [] }), 'validation_error', 400)
  const pubSrv = await openHubServer(t, { hostname: '127.0.0.1', dir: pubDir, publicUrl: 'http://198.51.100.20:3333/' })
  assert.equal(pubSrv.kernel.nodes.getHubAccess().loopbackOnly, false)
  assert.equal(pubSrv.kernel.nodes.getHubAccess().endpoints[0]!.url, 'http://198.51.100.20:3333')
  assert.equal((await pubSrv.kernel.nodes.issueNodeToken('nat-node')).connectGuide.hubUrl, 'http://198.51.100.20:3333')
})
