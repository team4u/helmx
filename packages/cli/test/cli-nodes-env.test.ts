/**
 * Core CLI tests: nodes, env exec, api escape hatch, conversations --node,
 * profiles semantic flags, plugins config --set, dynamic-action fault isolation, cli-token lock race.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { buildNodeConnectGuide, type CoreOperationSpec } from '@helmx/protocol'
import { parseFlags } from '../src/args.js'
import { commandsFromOperations } from '../src/commands/from-operations.js'
import { coreCommands } from '../src/commands/index.js'
import { parsePositiveInt } from '../src/commands/shared.js'
import { HubClient } from '../src/hub-client.js'
import type { Io } from '../src/options.js'
import { updateCliCredentials } from '../src/credentials.js'
import { CliError } from '../src/errors.js'
import {
  assertMatches,
  assertNotMatches,
  makeCliEnv,
  ndjsonRoute,
  openMockHubCli,
  parseCliError,
  runCliCaptured,
  useTempDir,
  waitFor,
} from './helpers/cli-harness.js'

const LOCAL_HEALTH = {
  collectedAt: 1730000000000, uptimeSec: 86400, loadAvg: [0.5, 0.25, 0.125],
  memFreeBytes: 8 * 1024 ** 3, memTotalBytes: 32 * 1024 ** 3,
  diskFreeBytes: 100 * 1024 ** 3, diskTotalBytes: 512 * 1024 ** 3,
}
const BYOM_HEALTH = {
  collectedAt: 1730000001000, uptimeSec: 43200, loadAvg: [1.5, 1.25, 1.125],
  memFreeBytes: 16 * 1024 ** 3, memTotalBytes: 64 * 1024 ** 3,
}
const NODE_LIST = [
  { id: 'local', kind: 'local', online: true, hostname: 'box-a', platform: 'linux', health: LOCAL_HEALTH },
  { id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu', platform: 'linux', connectedAt: 1, lastSeenAt: 2, health: BYOM_HEALTH },
  { id: 'laptop', kind: 'byom', online: false, hostname: 'mbp', platform: 'darwin' },
]

// 1. nodes list / issue / endpoints / dirs / remove

test('nodes list: GET /api/nodes, --json health snapshots, and human table', async (t) => {
  const { ok, json, lastHit } = await openMockHubCli(t, { 'GET /api/nodes': () => ({ body: NODE_LIST }) })
  const nodes = await json<Array<{ id: string; health?: Record<string, unknown> }>>(['nodes', 'list'])
  assert.deepEqual(nodes, NODE_LIST)
  assert.equal(lastHit()?.path, '/api/nodes')
  assert.equal(lastHit()?.method, 'GET')

  assert.deepEqual(nodes.find((n) => n.id === 'local')!.health, LOCAL_HEALTH)
  const byom = nodes.find((n) => n.id === 'gpu-box')!
  assert.deepEqual(byom.health, BYOM_HEALTH)
  assert.equal('diskFreeBytes' in (byom.health ?? {}), false)
  const offline = nodes.find((n) => n.id === 'laptop')!
  assert.equal(offline.health, undefined)
  assert.equal('health' in offline, false)

  const human = await ok(['nodes', 'list'])
  assertMatches(human.out, [/gpu-box/, /byom/, /false/, /hostname/, /platform/])
})

test('nodes issue: POST /api/nodes/issue, connectGuide, --hub, invalid_response, missing_id', async (t) => {
  const issued = {
    nodeId: 'dev-1', token: 'dev-1:sec-abc', createdAt: 123,
    connectGuide: buildNodeConnectGuide('http://127.0.0.1:3202', { nodeId: 'dev-1', token: 'dev-1:sec-abc' }),
  }
  let reply: unknown = issued
  const { ok, json, fail, run, lastHit } = await openMockHubCli(t, { 'POST /api/nodes/issue': () => ({ body: reply }) })

  assert.deepEqual(await json(['nodes', 'issue', 'dev-1']), issued)
  assert.deepEqual(lastHit()?.body, { nodeId: 'dev-1' })

  const human = await ok(['nodes', 'issue', 'dev-1'])
  assertMatches(human.out, [
    /dev-1:sec-abc/, /npm install -g @helmx\/node/,
    /helmx-node service install --hub http:\/\/127\.0\.0\.1:3202 --token dev-1:sec-abc/,
    /loginctl enable-linger/,
    /helmx-node start -d --hub http:\/\/127\.0\.0\.1:3202 --token dev-1:sec-abc/,
    /loopback address/i,
  ])

  reply = {
    nodeId: 'dev-1', token: 'dev-1:sec-v6', createdAt: 124,
    connectGuide: buildNodeConnectGuide('http://[::1]:3202', { nodeId: 'dev-1', token: 'dev-1:sec-v6' }),
  }
  const withHub = await ok(['nodes', 'issue', 'dev-1', '--hub', 'http://[::1]:3202'])
  assert.deepEqual(lastHit()?.body, { nodeId: 'dev-1', hubUrl: 'http://[::1]:3202' })
  assertMatches(withHub.out, [
    /helmx-node service install --hub 'http:\/\/\[::1\]:3202' --token dev-1:sec-v6/,
    /helmx-node start -d --hub 'http:\/\/\[::1\]:3202' --token dev-1:sec-v6/,
  ])

  reply = { nodeId: 'dev-1', token: 'dev-1:sec-noguide', createdAt: 125 }
  const missingGuide = await run(['nodes', 'issue', 'dev-1'])
  assert.equal(missingGuide.code, 1)
  assert.match(missingGuide.err, /invalid_response/)

  await fail(['nodes', 'issue'], 'missing_id')
})

test('nodes issue with hubAccess: wildcard, specific IP, and loopback-only rendering', async (t) => {
  const mkResp = (token: string, url: string, hubAccess: Record<string, unknown>, createdAt: number) => ({
    nodeId: 'gpu-1', token, createdAt, hubAccess,
    connectGuide: buildNodeConnectGuide(url, { nodeId: 'gpu-1', token }),
  })
  const cases = [
    {
      resp: mkResp('gpu-1:sec-xyz', 'http://192.168.1.10:3202', {
        listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false,
        endpoints: [
          { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
          { url: 'http://100.88.1.5:3202', host: '100.88.1.5', kind: 'vpn', interface: 'tailscale0' },
          { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
          { url: 'http://172.17.0.1:3202', host: '172.17.0.1', kind: 'virtual', interface: 'docker0' },
          { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
        ],
      }, 456),
      checkJson: true,
      matches: [
        /helmx-node service install --hub http:\/\/192\.168\.1\.10:3202 --token gpu-1:sec-xyz/,
        /helmx-node start -d --hub http:\/\/192\.168\.1\.10:3202 --token gpu-1:sec-xyz/,
        /Other reachable Hub URLs \(listening on 0\.0\.0\.0:3202\):/,
        /http:\/\/100\.88\.1\.5:3202\s+\(vpn, tailscale0\)/,
        /http:\/\/dev-box\.local:3202\s+\(hostname\)/,
        /http:\/\/172\.17\.0\.1:3202\s+\(virtual, docker0\)/,
      ],
      notMatches: [/http:\/\/127\.0\.0\.1:3202/, /loopback address/i],
    },
    {
      resp: mkResp('gpu-1:sec-spec', 'http://192.168.1.10:3202', {
        listenHost: '192.168.1.10', listenPort: 3202, wildcard: false, loopbackOnly: false,
        endpoints: [
          { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
          { url: 'http://dev-box.local:3202', host: 'dev-box.local', kind: 'hostname' },
        ],
      }, 789),
      matches: [
        /helmx-node start -d --hub http:\/\/192\.168\.1\.10:3202 --token gpu-1:sec-spec/,
        /Other reachable Hub URLs \(listening on 192\.168\.1\.10:3202\):/,
        /http:\/\/dev-box\.local:3202\s+\(hostname\)/,
      ],
      notMatches: [/loopback address/i],
    },
    {
      resp: mkResp('gpu-1:sec-lo', 'http://127.0.0.1:3202', {
        listenHost: '127.0.0.1', listenPort: 3202, wildcard: false, loopbackOnly: true,
        endpoints: [{ url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' }],
      }, 999),
      matches: [/loopback address/i],
      notMatches: [/Other reachable Hub URLs/],
    },
  ]
  let current: unknown = cases[0]!.resp
  const { ok, json } = await openMockHubCli(t, { 'POST /api/nodes/issue': () => ({ body: current }) })

  for (const c of cases) {
    current = c.resp
    if (c.checkJson) assert.deepEqual(await json(['nodes', 'issue', 'gpu-1']), c.resp)
    const human = await ok(['nodes', 'issue', 'gpu-1'])
    assertMatches(human.out, c.matches)
    assertNotMatches(human.out, c.notMatches)
  }
})

test('nodes endpoints, dirs (--include-files), and remove', async (t) => {
  const info = {
    listenHost: '0.0.0.0', listenPort: 3202, wildcard: true, loopbackOnly: false,
    endpoints: [
      { url: 'http://192.168.1.10:3202', host: '192.168.1.10', kind: 'lan', interface: 'eth0' },
      { url: 'http://127.0.0.1:3202', host: '127.0.0.1', kind: 'loopback' },
    ],
  }
  const baseDir = { nodeId: 'local', platform: 'posix' as const, path: '/work', parent: '/', home: '/home/u', truncated: false }
  const dirsOnly = { ...baseDir, entries: [{ name: 'repo', path: '/work/repo' }, { name: 'link-dir', path: '/work/link-dir', isSymlink: true }] }
  const withFiles = {
    ...baseDir,
    entries: [
      { name: 'repo', path: '/work/repo', kind: 'directory' as const },
      { name: 'config.json', path: '/work/config.json', kind: 'file' as const },
      { name: 'link.env', path: '/work/link.env', kind: 'file' as const, isSymlink: true },
    ],
  }
  const { ok, json, fail, lastHit } = await openMockHubCli(t, {
    'GET /api/nodes/endpoints': () => ({ body: info }),
    'GET /api/nodes/local/dirs?path=%2Fwork': () => ({ body: dirsOnly }),
    'GET /api/nodes/local/dirs?path=%2Fwork&includeFiles=true': () => ({ body: withFiles }),
    'GET /api/nodes/local/dirs?path=%2Fempty&includeFiles=true': () => ({ body: { ...withFiles, path: '/empty', entries: [] } }),
    'DELETE /api/nodes/gpu-box': () => ({ status: 204 }),
  })

  assert.deepEqual(await json(['nodes', 'endpoints']), info)
  assertMatches((await ok(['nodes', 'endpoints'])).out, [/Listening on 0\.0\.0\.0:3202/, /http:\/\/192\.168\.1\.10:3202/, /eth0/, /127\.0\.0\.1/])
  await fail(['nodes', 'endpoints', 'extra'], 'unexpected_positional')

  assert.deepEqual(await json(['nodes', 'dirs', 'local', '--path', '/work']), dirsOnly)
  assert.equal(lastHit()?.path, '/api/nodes/local/dirs?path=%2Fwork')
  assertMatches((await ok(['nodes', 'dirs', 'local', '--path', '/work'])).out, [/local:\/work/, /repo\//, /link-dir\/ @/])

  assert.deepEqual(await json(['nodes', 'dirs', 'local', '--path', '/work', '--include-files']), withFiles)
  assert.equal(lastHit()?.path, '/api/nodes/local/dirs?path=%2Fwork&includeFiles=true')
  const filesHuman = (await ok(['nodes', 'dirs', 'local', '--path', '/work', '--include-files'])).out
  assertMatches(filesHuman, [/local:\/work/, /repo\//, /\n  config\.json\n/, /link\.env @/])
  assertNotMatches(filesHuman, [/config\.json\//, /link\.env\//])
  assert.match((await ok(['nodes', 'dirs', 'local', '--path', '/empty', '--include-files'])).out, /\(empty\)/)

  await ok(['nodes', 'remove', 'gpu-box', '--json'])
  assert.equal(lastHit()?.method, 'DELETE')
  assert.equal(lastHit()?.path, '/api/nodes/gpu-box')
  assert.equal(lastHit()?.body, undefined)
  await fail(['nodes', 'remove', 'gpu-box', 'extra'], 'unexpected_positional')
})

test('commandsFromOperations: deduplicates extraFlags, applies flagHelp, interpolates queryAliases, coercePositionals', async (t) => {
  const ops = [{
    key: 'items.create', domain: 'items', id: 'create', description: 'Create item',
    inputSchema: {
      type: 'object',
      properties: { itemId: { type: 'integer' }, parentId: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } },
      additionalProperties: false,
    },
    outputSchema: { type: 'object' },
    http: { method: 'POST', path: '/api/items/:id', pathParams: { id: 'itemId' }, queryParams: { parent: 'parentId' }, bodyMode: 'optional' },
    cli: { command: ['items', 'create'], positional: [{ field: 'itemId', required: true }], flagAliases: { parentId: 'parent' } },
    action: false,
  }] as const satisfies readonly CoreOperationSpec[]

  const cmds = commandsFromOperations(ops, {
    extraFlags: { 'items.create': [{ name: 'tags', type: 'string', help: 'comma-separated tags' }] },
    flagHelp: { 'items.create': { parent: 'parent item ID' } },
    coercePositionals: { 'items.create': { itemId: (raw) => parsePositiveInt(raw, 'itemId') } },
    validateInput: {
      'items.create': (input, ctx) => {
        const rawTags = ctx.flags.get('tags')
        if (typeof rawTags === 'string') input.tags = rawTags.split(',').filter(Boolean)
        return input
      },
    },
  })

  assert.equal(cmds.length, 1)
  const cmd = cmds[0]!
  assert.deepEqual(cmd.flags!.map((f) => [f.name, f.type, f.help]), [
    ['parent', 'number', 'parent item ID'],
    ['tags', 'string', 'comma-separated tags'],
  ])
  assert.throws(
    () => commandsFromOperations(ops, { flagHelp: { 'items.create': { nope: 'stale' } } }),
    (err: unknown) => err instanceof CliError && err.code === 'command_table_conflict' && /flagHelp/.test(err.message),
  )

  const { dir, hub, env } = await openMockHubCli(t, { 'POST /api/items/42?parent=7': () => ({ body: { ok: true } }) })
  const io: Io = { env, out: () => {}, err: () => {}, fetchImpl: fetch, stdin: { isTTY: false, readAll: async () => '' } }
  const runCmd = (args: string[], hubFn: () => Promise<HubClient>) => {
    const parsed = parseFlags(cmd.flags!, args)
    return cmd.run({ io, env, json: true, args, flags: parsed.flags, positionals: parsed.positionals, dataDir: dir, cwd: dir, hub: hubFn })
  }

  await runCmd(['42', '--parent', '7', '--tags', 'alpha,beta'], async () => new HubClient({ baseUrl: hub.url, token: 'test-token' }, io))
  assert.equal(hub.hits[0]?.path, '/api/items/42?parent=7')
  assert.deepEqual(hub.hits[0]?.body, { tags: ['alpha', 'beta'] })

  await assert.rejects(
    () => runCmd(['not-an-int'], async () => { throw new Error('should fail before hub call') }),
    (err: unknown) => err instanceof CliError && err.code === 'invalid_id',
  )
})

// 2. env exec

test('env exec: flags, exitCode/timeout propagation, single-string command, timeout boundary, --current omission', async (t) => {
  const { dir, hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'POST /api/env/exec': (body) => {
      const cmd = (body as { command: string | string[] }).command
      const head = Array.isArray(cmd) ? cmd[0] : cmd
      if (head === 'failing') return { body: { ok: true, exitCode: 2, output: 'boom\n', timedOut: false } }
      if (head === 'timeout-cmd') return { body: { ok: false, exitCode: null, output: '', timedOut: true } }
      return { body: { ok: true, exitCode: 0, output: '3 passed\n', timedOut: false } }
    },
  })

  const r = await ok(['env', 'exec', '--node', 'gpu-box', '--cwd', '/workspace', '--timeout', '5000', '--current', '--', 'pytest', '-q'], { extraEnv: { HELMX_CONVERSATION_ID: '9' } })
  assert.equal(r.out, '3 passed\n')
  assert.equal(lastHit()?.method, 'POST')
  assert.deepEqual(lastHit()?.body, { command: ['pytest', '-q'], nodeId: 'gpu-box', cwd: '/workspace', timeoutMs: 5000, conversationId: 9 })

  assert.deepEqual(await json(['env', 'exec', '--', 'true']), { ok: true, exitCode: 0, output: '3 passed\n', timedOut: false })

  const failed = await run(['env', 'exec', '--', 'failing', 'x'])
  assert.equal(failed.code, 2)
  assert.equal(failed.out, 'boom\n')
  assert.match(failed.err, /exitCode=2/)

  const failedJson = await run(['env', 'exec', '--json', '--', 'failing'])
  assert.equal(failedJson.code, 2)
  assert.equal(JSON.parse(failedJson.out).exitCode, 2)
  assert.equal(parseCliError(failedJson).code, 'env_exec_failed')

  const timedOut = await run(['env', 'exec', '--', 'timeout-cmd'])
  assert.equal(timedOut.code, 1)
  assert.match(timedOut.err, /timeout/)
  await ok(['env', 'exec', '--', 'true'])

  // Single command string & flag-like tokens after --
  await ok(['env', 'exec', '--', 'echo hello && echo world'])
  assert.deepEqual(lastHit()?.body, { command: 'echo hello && echo world' })
  await ok(['env', 'exec', '--', 'echo', '--json'])
  assert.deepEqual(lastHit()?.body, { command: ['echo', '--json'] })

  await fail(['env', 'exec'], 'missing_command_target')
  await fail(['env', 'exec', '--timeout', '-5', '--', 'true'], 'invalid_flag_value')
  await fail(['env', 'exec', '--timeout', '1800001', '--', 'true'], 'validation_error', { exitCode: 2, match: /1800000/ })
  assert.ok(!hub.hits.some((h) => (h.body as { timeoutMs?: number } | undefined)?.timeoutMs === 1800001))

  await json(['env', 'exec', '--timeout', '1800000', '--', 'true'])
  assert.equal((lastHit()?.body as { timeoutMs?: number }).timeoutMs, 1800000)

  // --current omits nodeId/cwd; explicit --node wins; plain omits nodeId
  await ok(['env', 'exec', '--current', '--', 'git', 'status'], { extraEnv: { HELMX_CONVERSATION_ID: '12' } })
  const curBody = lastHit()?.body as Record<string, unknown>
  assert.deepEqual(curBody, { command: ['git', 'status'], conversationId: 12 })
  assert.ok(!('nodeId' in curBody) && !('cwd' in curBody))

  await ok(['env', 'exec', '--current', '--node', 'gpu-box', '--', 'nvidia-smi'], { extraEnv: { HELMX_CONVERSATION_ID: '12' } })
  assert.deepEqual(lastHit()?.body, { command: ['nvidia-smi'], nodeId: 'gpu-box', conversationId: 12 })

  const plain = await runCliCaptured(['env', 'exec', '--', 'ls'], makeCliEnv(hub.url, dir))
  assert.equal(plain.code, 0, plain.err)
  assert.deepEqual(lastHit()?.body, { command: ['ls'] })
})

test('env exec --stream: NDJSON human/json streaming, failure exitCode, and abort disconnect', async (t) => {
  let mode: 'ok' | 'fail' | 'stall' = 'ok'
  const seenDisconnect = { value: false }
  const { ok, run, lastHit } = await openMockHubCli(t, {
    'POST /api/env/exec': (body, _req, res) => {
      assert.equal((body as { stream?: boolean }).stream, true)
      if (mode === 'fail') return ndjsonRoute([{ type: 'exit', ok: true, exitCode: 3, timedOut: false }])(body, _req, res)
      if (mode === 'stall') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.write(`${JSON.stringify({ type: 'output', stream: 'stdout', text: 'frame-1\n' })}\n`)
        res.on('close', () => { seenDisconnect.value = true })
        return null
      }
      return ndjsonRoute(
        [
          { type: 'output', stream: 'stdout', text: 'line1\n' },
          { type: 'output', stream: 'stderr', text: 'warn\n' },
          { type: 'output', stream: 'stdout', text: 'line2\n' },
          { type: 'exit', ok: true, exitCode: 0, timedOut: false },
        ],
        { delayLastMs: 25 },
      )(body, _req, res)
    },
  })

  const streamed = await ok(['env', 'exec', '--stream', '--node', 'gpu-box', '--', 'build'])
  assert.equal(streamed.out, 'line1\nline2\n')
  assert.equal(streamed.err, 'warn\n')
  assert.deepEqual(lastHit()?.body, { command: ['build'], nodeId: 'gpu-box', stream: true })

  const asJson = await ok(['env', 'exec', '--stream', '--json', '--', 'build'])
  assert.equal(asJson.err, '')
  const lines = asJson.out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.deepEqual(lines, [
    { type: 'output', stream: 'stdout', text: 'line1\n' },
    { type: 'output', stream: 'stderr', text: 'warn\n' },
    { type: 'output', stream: 'stdout', text: 'line2\n' },
    { type: 'exit', ok: true, exitCode: 0, timedOut: false },
  ])

  mode = 'fail'
  const failed = await run(['env', 'exec', '--stream', '--', 'failing'])
  assert.equal(failed.code, 3)
  assert.equal(failed.out, '')
  assert.match(failed.err, /exitCode=3/)

  mode = 'stall'
  const ac = new AbortController()
  const aborted = await run(['env', 'exec', '--stream', '--', 'sleep', '10'], {
    onStdout: (chunk) => { if (chunk.includes('frame-1')) queueMicrotask(() => ac.abort()) },
    fetch: (input, init) => fetch(input, { ...init, signal: ac.signal }),
  })
  assert.equal(aborted.code, 130, aborted.err)
  assert.equal(aborted.out, 'frame-1\n')
  assert.match(aborted.err, /cancelled/)
  await waitFor(() => seenDisconnect.value, { timeoutMs: 2_000, intervalMs: 10, message: 'stream disconnect expected' })
})

test('env exec -- boundary, boolean help rendering, missing_value for --, and non-greedy boolean grammar', async (t) => {
  const { hub, ok, fail, json, lastHit } = await openMockHubCli(t, {
    'POST /api/env/exec': (body, _req, res) =>
      (body as { stream?: boolean }).stream === true
        ? ndjsonRoute([{ type: 'output', stream: 'stdout', text: 'streamed\n' }, { type: 'exit', ok: true, exitCode: 0, timedOut: false }])(body, _req, res)
        : { body: { ok: true, exitCode: 0, output: 'buffered\n', timedOut: false } },
    'POST /api/conversations/7/input': (body) => ({ body: { ok: true, echo: body } }),
  }, { env: { HELMX_CONVERSATION_ID: '7' } })

  const help = await ok(['env', 'exec', '--help'])
  assertMatches(help.out, [/--stream\[=true\|false\]/, /--current\[=true\|false\]/])
  assertNotMatches(help.out, [/<boolean>/])

  const hitsBefore = hub.hits.length
  const badCases: Array<[string[], string, RegExp?]> = [
    [['env', 'exec', '--stream', 'true', '--', 'echo', 'hi'], 'unexpected_positional', /before "--"[\s\S]*--flag=true\|false/],
    [['env', 'exec', '--stream', 'false', '--', 'echo', 'hi'], 'unexpected_positional', /before "--"[\s\S]*--flag=true\|false/],
    [['env', 'exec', 'gpu-1', '--', 'echo', 'hi'], 'unexpected_positional', /before "--"/],
    [['env', 'exec', 'echo', 'hi'], 'unexpected_positional', /missing "--" separator/],
    [['env', 'exec', '--stream', 'true'], 'unexpected_positional', /missing "--" separator/],
    [['env', 'exec', '--stream', '--'], 'missing_command_target'],
    [['env', 'exec', '--json', '--node', '--', 'echo', 'hi'], 'missing_value', /--node is missing a value/],
    [['conversations', 'list', '--json', '--level'], 'missing_value', /--level is missing a value/],
  ]
  for (const [argv, code, match] of badCases) await fail(argv, code, { match })
  assert.equal(hub.hits.length, hitsBefore, 'CLI boundary rejections must make zero Hub requests')

  const streamed = await ok(['env', 'exec', '--stream=true', '--', 'echo', 'hi'])
  assert.equal(streamed.out, 'streamed\n')
  assert.deepEqual(lastHit()?.body, { command: ['echo', 'hi'], stream: true })

  const buffered = await ok(['env', 'exec', '--stream=false', '--', 'echo', 'hi'])
  assert.equal(buffered.out, 'buffered\n')
  assert.deepEqual(lastHit()?.body, { command: ['echo', 'hi'] })

  await ok(['env', 'exec', '--node=--', '--', 'echo', 'hi'])
  assert.deepEqual(lastHit()?.body, { command: ['echo', 'hi'], nodeId: '--' })

  await json(['send', '--current', 'true'])
  assert.equal(lastHit()?.path, '/api/conversations/7/input')
  assert.deepEqual(lastHit()?.body, { text: 'true' })
})

// 3. conversations --node, 4. profiles semantic flags, 5. plugins config --set, 6. api escape hatch

test('conversations create/update --node, profiles semantic flags/merge, plugins config --set, and api escape hatch', async (t) => {
  const existingProfile = {
    id: 'worker', name: 'old name', model: 'old/m', nodeId: 'gpu-box', cwd: '/workspace',
    tags: ['a', 'b'], runtime: { kind: 'herdr', agent: 'agy' }, system: '# full system prompt',
  }
  const { dir, hub, json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations': (body) => ({ body: { id: 7, ...(body as object) } }),
    'PATCH /api/conversations/7': (body) => ({ body: { id: 7, ...(body as object) } }),
    'POST /api/profiles': (body) => ({ body }),
    'GET /api/profiles/worker': () => ({ body: existingProfile }),
    'PUT /api/profiles/worker': (body) => ({ body }),
    'GET /api/profiles/ghost': () => ({ status: 404, body: { error: { code: 'not_found', message: 'profile not found' } } }),
    'GET /api/plugins/builtin%3Aherdr/config': () => ({ body: { values: { retries: 3 }, schema: {} } }),
    'PUT /api/plugins/builtin%3Aherdr/config': (body) => ({ body }),
    'GET /api/nodes': () => ({ body: NODE_LIST }),
    'POST /api/nodes/issue': () => ({ body: { nodeId: 'dev-1', token: 'dev-1:s', createdAt: 1 } }),
    'PUT /api/profiles/p1': (body) => ({ body }),
    'PUT /api/providers': (body) => ({ body }),
  })

  // conversations create/update --node
  await json(['conversations', 'create', '--node', 'gpu-box', '--cwd', '/workspace', '--title', 'train'])
  assert.deepEqual(lastHit()?.body, { nodeId: 'gpu-box', cwd: '/workspace', title: 'train' })
  await json(['conversations', 'create', '--profile-id', 'worker', '--model', 'openai/gpt', '--tags', 'a,b'])
  assert.deepEqual(lastHit()?.body, { profileId: 'worker', model: 'openai/gpt', tags: ['a', 'b'] })
  await json(['conversations', 'update', '7', '--node', 'gpu-box'])
  assert.deepEqual(lastHit()?.body, { nodeId: 'gpu-box' })
  await json(['conversations', 'update', '7', '--node', 'laptop', '--cwd', '/x', '--pinned'])
  assert.deepEqual(lastHit()?.body, { nodeId: 'laptop', cwd: '/x', pinned: true })

  // profiles create: semantic flags, --system-file, --input override, empty rejection
  assert.deepEqual(
    await json(['profiles', 'create', 'worker', '--name', 'Worker', '--model', 'openai/gpt-4o', '--node', 'gpu-box', '--cwd', '/workspace']),
    { id: 'worker', name: 'Worker', model: 'openai/gpt-4o', nodeId: 'gpu-box', cwd: '/workspace' },
  )
  const sysFile = path.join(dir, 'SYSTEM.md')
  await fsp.writeFile(sysFile, '# system\nYou are a worker.')
  assert.equal((await json<Record<string, unknown>>(['profiles', 'create', 'worker', '--system-file', sysFile]))['system'], '# system\nYou are a worker.')
  assert.deepEqual(
    await json(['profiles', 'create', '--input', '{"id":"x","name":"base","model":"old/m","cwd":"/base","extra":1}', '--name', 'override name', '--model', 'new/m']),
    { id: 'x', name: 'override name', model: 'new/m', cwd: '/base', extra: 1 },
  )
  await fail(['profiles', 'create'], 'missing_update_fields')

  // profiles update: standalone --input skips GET; semantic flags GET-then-PUT without echoing system
  const hitsBeforeWhole = hub.hits.length
  await json(['profiles', 'update', 'worker', '--input', '{"name":"full replace","model":"m"}'])
  assert.ok(!hub.hits.slice(hitsBeforeWhole).some((h) => h.method === 'GET'))
  assert.deepEqual(lastHit()?.body, { name: 'full replace', model: 'm', id: 'worker' })

  const hitsBeforeMerge = hub.hits.length
  await json(['profiles', 'update', 'worker', '--model', 'anthropic/sonnet'])
  const mergeHits = hub.hits.slice(hitsBeforeMerge)
  assert.deepEqual(mergeHits.map((h) => h.method), ['GET', 'PUT'])
  assert.deepEqual(mergeHits[1]!.body, {
    id: 'worker', name: 'old name', model: 'anthropic/sonnet', nodeId: 'gpu-box', cwd: '/workspace',
    tags: ['a', 'b'], runtime: { kind: 'herdr', agent: 'agy' },
  })
  assert.ok(!('system' in (mergeHits[1]!.body as Record<string, unknown>)))

  await json(['profiles', 'update', 'worker', '--name', 'new name'])
  const renameBody = lastHit((h) => h.method === 'PUT')!.body as Record<string, unknown>
  assert.equal(renameBody['name'], 'new name')
  assert.equal(renameBody['nodeId'], 'gpu-box')
  assert.equal(renameBody['cwd'], '/workspace')
  assert.ok(!('system' in renameBody))

  await json(['profiles', 'update', 'worker', '--system', 'new system prompt', '--node', 'laptop'])
  const sysBody = lastHit((h) => h.method === 'PUT')!.body as Record<string, unknown>
  assert.equal(sysBody['system'], 'new system prompt')
  assert.equal(sysBody['nodeId'], 'laptop')
  assert.equal(sysBody['name'], 'old name')

  await json(['profiles', 'update', 'worker', '--input', '{"name":"custom name","cwd":"/new-cwd"}', '--model', 'new/m'])
  assert.deepEqual(lastHit((h) => h.method === 'PUT')!.body, {
    id: 'worker', name: 'custom name', model: 'new/m', nodeId: 'gpu-box', cwd: '/new-cwd',
    tags: ['a', 'b'], runtime: { kind: 'herdr', agent: 'agy' },
  })

  await fail(['profiles', 'update', 'ghost', '--name', 'x'], 'not_found')
  await fail(['profiles', 'update', 'worker'], 'missing_update_fields')

  // plugins config --set
  await json(['plugins', 'config', 'builtin:herdr', '--set', 'retries=5', '--set', 'verbose=true', '--set', 'label=herdr host'])
  assert.equal(lastHit()?.method, 'PUT')
  assert.deepEqual(lastHit()?.body, { values: { retries: 5, verbose: true, label: 'herdr host' } })
  await json(['plugins', 'config', 'builtin:herdr', '--input', '{"retries":9,"other":"keep"}', '--set', 'retries=1'])
  assert.deepEqual(lastHit()?.body, { values: { retries: 1, other: 'keep' } })
  await json(['plugins', 'config', 'builtin:herdr', '--input', '{"network":{"port":null,"nodes":[{"id":"local"}]}}'])
  assert.deepEqual(lastHit()?.body, { values: { network: { port: null, nodes: [{ id: 'local' }] } } })
  assert.deepEqual(await json(['plugins', 'config', 'builtin:herdr']), { values: { retries: 3 }, schema: {} })
  assert.equal(lastHit()?.method, 'GET')
  await fail(['plugins', 'config', 'builtin:herdr', '--set', 'novalue'], 'invalid_flag_value')

  // api escape hatch
  assert.deepEqual(await json(['api', 'get', '/api/nodes']), NODE_LIST)
  await json(['api', 'Get', 'api/nodes'])
  assert.equal(lastHit()?.method, 'GET')
  assert.equal(lastHit()?.path, '/api/nodes')
  await json(['api', 'POST', '/api/nodes/issue', '--field', 'nodeId=dev-1'])
  assert.equal(lastHit()?.method, 'POST')
  assert.deepEqual(lastHit()?.body, { nodeId: 'dev-1' })
  await fail(['api', 'TRACE', '/api/nodes'], 'invalid_flag_value')
  await json(['api', 'put', 'api/profiles/p1', '--field', 'n=42', '--field', 'ok=false', '--field', 's=plain text'])
  assert.deepEqual(lastHit()?.body, { n: 42, ok: false, s: 'plain text' })
  await json(['api', 'PUT', '/api/providers', '--input', '[{"id":"g"}]'])
  assert.deepEqual(lastHit()?.body, [{ id: 'g' }])
})

// 7. Dynamic-action fault isolation, help text, and static command table uniqueness

test('fault isolation, help listing, and prefix-free coreCommands', async (t) => {
  const { ok, json, fail, lastHit } = await openMockHubCli(t, {
    'GET /api/actions': () => ({ status: 500, body: { error: { code: 'internal_error', message: 'broken plugin manifest' } } }),
    'GET /api/nodes': () => ({ body: NODE_LIST }),
    'POST /api/env/exec': () => ({ body: { ok: true, exitCode: 0, output: 'ok\n', timedOut: false } }),
    'POST /api/plugins/builtin%3Aevil/disable': () => ({ body: { ok: true } }),
    'GET /api/conversations': () => ({ body: [] }),
    'GET /api/profiles': () => ({ body: [] }),
  })

  assert.deepEqual(await json(['nodes', 'list']), NODE_LIST)
  assert.equal((await ok(['env', 'exec', '--', 'echo', 'hi'])).out, 'ok\n')
  await json(['plugins', 'disable', 'builtin:evil'])
  assert.equal(lastHit()?.path, '/api/plugins/builtin%3Aevil/disable')
  assert.deepEqual(await json(['conversations', 'list']), [])
  await json(['profiles', 'list'])
  await json(['api', 'GET', '/api/nodes'])
  await fail(['some', 'plugin', 'action'], 'internal_error')

  const emptyHub = await openMockHubCli(t, { 'GET /api/nodes': () => ({ body: [] }) })
  assertMatches((await emptyHub.ok(['--help'])).out, [/nodes list/, /nodes issue/, /nodes remove/, /env exec/, /api <method> <path>/])
  assert.match((await emptyHub.ok(['nodes', 'list'])).out, /\(empty\)/)

  const commands = coreCommands()
  const paths = commands.map((c) => c.path.join(' '))
  assert.equal(new Set(paths).size, paths.length)
  for (const cmd of commands) {
    for (const other of commands) {
      if (cmd === other || other.path.length >= cmd.path.length) continue
      assert.equal(other.path.every((seg, i) => seg === cmd.path[i]), false, `prefix conflict: ${cmd.path.join(' ')} vs ${other.path.join(' ')}`)
    }
  }
})

// 8. cli-token lock race: grace window vs stale empty lock

async function releaseLockEventually(lockFile: string, budgetMs = 5_000): Promise<void> {
  const deadline = Date.now() + budgetMs
  for (;;) {
    try { await fsp.rm(lockFile, { force: true }); return }
    catch (err) { if (Date.now() > deadline) throw err }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test.for([
  { label: 'empty lock', initial: '', fill: `${process.pid} holder-uuid\n`, releaseMs: 350, token: 'tok', url: 'http://127.0.0.1:1' },
  { label: 'truncated lock', initial: 'garbage ', fill: `${process.pid} filler\n`, releaseMs: 300, token: 'tok-half', url: 'http://127.0.0.1:2' },
])('cli-token lock grace window ($label) succeeds after holder completes', async ({ initial, fill, releaseMs, token, url }, t) => {
  const dir = useTempDir(t, 'helmx-cli-nodes-')
  const lockFile = path.join(dir, 'cli-token.lock')
  await fsp.writeFile(lockFile, initial, { mode: 0o600 })
  const fillTimer = setTimeout(() => { void fsp.writeFile(lockFile, fill).catch(() => {}) }, 150)
  let releaseErr: unknown
  const releaseTimer = setTimeout(() => { void releaseLockEventually(lockFile).catch((e: unknown) => { releaseErr = e }) }, releaseMs)
  try {
    await updateCliCredentials(dir, { hubUrl: url, token })
  } finally {
    clearTimeout(fillTimer)
    clearTimeout(releaseTimer)
  }
  assert.equal(releaseErr, undefined)
  assert.equal((JSON.parse(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8')) as { token: string }).token, token)
  assert.deepEqual((await fsp.readdir(dir)).filter((f) => f.includes('.lock') || f.includes('.tmp')), [])
})

test('cli-token lock: stale empty lock throws credentials_lock_broken', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-nodes-')
  const lockFile = path.join(dir, 'cli-token.lock')
  await fsp.writeFile(lockFile, '', { mode: 0o600 })
  const old = new Date(Date.now() - 60_000)
  await fsp.utimes(lockFile, old, old)
  await assert.rejects(
    updateCliCredentials(dir, { token: 'tok2' }),
    (err: unknown) => err instanceof CliError && err.code === 'credentials_lock_broken',
  )
})
