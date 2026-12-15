import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildNodeConnectGuide, formatHubListenSummary, isLoopbackHubUrl, resolveDefaultHubUrl } from '../src/index.js'

test('node-connect: buildNodeConnectGuide formats normal, placeholder, IPv6, and special-char commands', () => {
  const normal = buildNodeConnectGuide('https://hub.example.com:3202/', { nodeId: 'gpu-1', token: 'gpu-1:sec_abc-123' })
  assert.deepEqual(normal, {
    hubUrl: 'https://hub.example.com:3202',
    loopbackWarning: false,
    installCommand: 'npm install -g @helmx/node',
    oneLineCommand: 'helmx-node start -d --hub https://hub.example.com:3202 --token gpu-1:sec_abc-123',
    connectCommand: 'helmx-node connect https://hub.example.com:3202 --token gpu-1:sec_abc-123',
    startDaemonCommand: 'helmx-node start -d',
    serviceInstallCommand: 'helmx-node service install --hub https://hub.example.com:3202 --token gpu-1:sec_abc-123',
    doctorCommand: 'helmx-node doctor',
  })

  const placeholder = buildNodeConnectGuide('<HUB_URL>', { nodeId: 'gpu-1', token: '<TOKEN>' })
  assert.deepEqual(
    [placeholder.hubUrl, placeholder.loopbackWarning, placeholder.oneLineCommand, placeholder.connectCommand, placeholder.serviceInstallCommand],
    ['<HUB_URL>', false, 'helmx-node start -d --hub <HUB_URL> --token <TOKEN>', 'helmx-node connect <HUB_URL> --token <TOKEN>', 'helmx-node service install --hub <HUB_URL> --token <TOKEN>'],
  )

  const ipv6 = buildNodeConnectGuide('http://[::1]:3202/', { nodeId: 'gpu-1', token: 'gpu-1:sec' })
  assert.deepEqual(
    [ipv6.hubUrl, ipv6.loopbackWarning, ipv6.oneLineCommand, ipv6.serviceInstallCommand],
    ['http://[::1]:3202', true, "helmx-node start -d --hub 'http://[::1]:3202' --token gpu-1:sec", "helmx-node service install --hub 'http://[::1]:3202' --token gpu-1:sec"],
  )

  const special = buildNodeConnectGuide('https://hub.example.com/a?x=1&y=2', { nodeId: 'gpu-1', token: "tok'with space" })
  assert.equal(special.oneLineCommand, "helmx-node start -d --hub 'https://hub.example.com/a?x=1&y=2' --token 'tok'\\''with space'")
  assert.equal(special.serviceInstallCommand, "helmx-node service install --hub 'https://hub.example.com/a?x=1&y=2' --token 'tok'\\''with space'")
})

test('node-connect: loopback detection, listen summary formatting, and default URL selection', () => {
  for (const [url, expected] of [
    ['http://127.0.0.1:3202', true], ['http://localhost:3202', true], ['http://[::1]:3202', true],
    ['http://192.168.1.10:3202', false], ['<HUB_URL>', false],
  ] as const) assert.equal(isLoopbackHubUrl(url), expected)

  assert.equal(formatHubListenSummary({ listenHost: '::', listenPort: 3202, wildcard: true, loopbackOnly: false, endpoints: [] }), '[::]:3202')
  assert.equal(formatHubListenSummary({ listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false, endpoints: [] }), '0.0.0.0:3202')
  assert.equal(
    resolveDefaultHubUrl({
      listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false,
      endpoints: [
        { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
        { url: 'http://192.168.1.20:3202/', host: '192.168.1.20', kind: 'lan' },
      ],
    }, 'http://127.0.0.1:3202'),
    'http://192.168.1.20:3202',
  )
  assert.equal(
    resolveDefaultHubUrl({ listenHost: '127.0.0.1', listenPort: 3202, wildcard: false, loopbackOnly: true, endpoints: [{ url: 'http://127.0.0.1:3202/', host: '127.0.0.1', kind: 'loopback' }] }),
    'http://127.0.0.1:3202',
  )
  assert.equal(resolveDefaultHubUrl(undefined, 'http://10.0.0.5:3202/'), 'http://10.0.0.5:3202')
  assert.equal(resolveDefaultHubUrl(undefined), '<HUB_URL>')
})
