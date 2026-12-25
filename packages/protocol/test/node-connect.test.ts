import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildNodeConnectGuide, formatHubListenSummary, isLoopbackHubUrl, resolveDefaultHubUrl } from '../src/index.js'

test('node-connect: buildNodeConnectGuide formats normal, placeholder, IPv6, and special-char commands', () => {
  for (const [url, token, hubUrl, loopbackWarning, args] of [
    ['https://hub.example.com:3202/', 'gpu-1:sec_abc-123', 'https://hub.example.com:3202', false, 'https://hub.example.com:3202 --token gpu-1:sec_abc-123'],
    ['<HUB_URL>', '<TOKEN>', '<HUB_URL>', false, '<HUB_URL> --token <TOKEN>'],
    ['http://[::1]:3202/', 'gpu-1:sec', 'http://[::1]:3202', true, "'http://[::1]:3202' --token gpu-1:sec"],
    ['https://hub.example.com/a?x=1&y=2', "tok'with space", 'https://hub.example.com/a?x=1&y=2', false, "'https://hub.example.com/a?x=1&y=2' --token 'tok'\\''with space'"],
  ] as const) {
    assert.deepEqual(buildNodeConnectGuide(url, { nodeId: 'gpu-1', token }), {
      hubUrl, loopbackWarning,
      installCommand: 'npm install -g @helmx/node',
      oneLineCommand: `helmx-node start -d --hub ${args}`,
      connectCommand: `helmx-node connect ${args}`,
      startDaemonCommand: 'helmx-node start -d',
      serviceInstallCommand: `helmx-node service install --hub ${args}`,
      doctorCommand: 'helmx-node doctor',
    })
  }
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
